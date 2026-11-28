/**
 * Background execution, cancellation, and status assembly helpers for PurgePipeline.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { formatTaskProgress } from '../job-notice.js'
import { buildDirectPrompt, buildSplitAudit, rehydrateSplitAudit } from './audit.js'
import { PURGE_DEFAULTS } from './config.js'
import { resolveScoutPermissionMode } from './dispatch.js'
import { clampInt, runPool, truncate } from './helpers.js'
import { buildMirror, removeMirror, writeBack } from './mirror.js'
import { buildPrompt, planUnits } from './planner.js'
import { redactText } from './redact.js'
import { assessSensitiveIntent } from './sensitivity.js'
import { newRunId } from './store.js'

const SCOUT_CONTEXT_CHARS = 4000
const OMITTED_PROMPT_NOTE = '[redaction disabled: prompt omitted from persistence]'
const OMITTED_ERROR_NOTE = 'Task failed (details omitted for unredacted dispatch)'

function cleanupSessionRun(pipeline, dshSessionId, runId) {
  if (!dshSessionId) return
  const set = pipeline.activeSessionRuns.get(dshSessionId)
  if (!set) return
  set.delete(runId)
  if (set.size === 0) pipeline.activeSessionRuns.delete(dshSessionId)
}

export async function prepareDelegateContext(pipeline, {
  goal,
  workspace,
  dshSessionId = '',
  enabled,
  level = '',
  glossary = [],
  intentRewrite,
  mirror,
  scout,
  maxSlices,
  concurrency,
  waitSeconds,
  acceptance = [],
  forbidden = [],
  targetFiles = [],
  model = '',
  effort = '',
  permissionMode = '',
  attachmentsBlock = '',
  addDirs = [],
  attachedFiles = [],
  dryRun = false,
  signal,
} = {}) {
  if (!goal || !String(goal).trim()) throw new Error('delegate requires a non-empty goal')
  if (!pipeline.runner) throw new Error('delegate requires a runner')
  pipeline.housekeeping()

  const cleanGoal = String(goal).trim()
  const sessionCfg = pipeline.configStore?.getSessionConfig?.(dshSessionId) || {}
  const cfg = pipeline.getConfig(dshSessionId)
  const effEnabled = enabled === undefined ? cfg.enabled === true : Boolean(enabled)
  const effLevel = (level || cfg.level || 'L1').toUpperCase()
  const effMirror = effEnabled ? (mirror === undefined ? Boolean(cfg.mirror) : Boolean(mirror)) : false
  const sensitivity = effEnabled
    ? assessSensitiveIntent(cleanGoal)
    : { isSensitive: false, shouldSplit: false, domain: 'none', reasons: [], security: null, framingHits: [], narrativeHits: [] }
  const effIntent = effEnabled
    ? (intentRewrite === undefined
      ? (cfg.intentRewrite === null ? Boolean(sensitivity.isSensitive) : Boolean(cfg.intentRewrite))
      : Boolean(intentRewrite))
    : false
  const effScout = effEnabled
    ? (scout === undefined ? Boolean(cfg.scout && sensitivity.shouldSplit) : Boolean(scout))
    : false
  const effMaxSlices = clampInt(maxSlices ?? cfg.maxSlices, 1, 8, PURGE_DEFAULTS.maxSlices)
  const effWait = clampInt(waitSeconds ?? cfg.waitSeconds, 0, 300, PURGE_DEFAULTS.waitSeconds)
  const effConcurrency = clampInt(concurrency ?? cfg.concurrency, 1, 3, PURGE_DEFAULTS.concurrency)
  const dispatchMode = !effEnabled
    ? 'direct'
    : (sensitivity.shouldSplit ? 'redacted_split' : 'redacted_direct')

  const scope = effEnabled ? pipeline.vault.ensureScope(dshSessionId, { level: effLevel }) : null
  const runId = newRunId()

  if (!dryRun && dshSessionId) {
    let set = pipeline.activeSessionRuns.get(dshSessionId)
    if (!set) {
      set = new Set()
      pipeline.activeSessionRuns.set(dshSessionId, set)
    }
    set.add(runId)
  }

  try {
    let families = []
    try {
      let catalog = await pipeline.runner.getModels()
      if ((catalog?.error || !catalog?.rawModels?.length) && catalog?.errorCode !== 'CONNECTIVITY_ERROR') {
        catalog = await pipeline.runner.refreshModels()
      }
      families = Array.isArray(catalog?.families) ? catalog.families : []
    } catch { families = [] }

    const units = !effEnabled
      ? [{
          slice_id: 'direct',
          kind: 'build',
          axis: 'direct',
          slice_role: 'direct',
          title: 'direct',
          instruction: cleanGoal,
          prompt: buildDirectPrompt({ goal: cleanGoal, acceptance, forbidden }),
          direct: true,
        }]
      : planUnits({
          goal: cleanGoal,
          maxUnits: sensitivity.shouldSplit ? effMaxSlices : 1,
          scout: effScout,
          acceptance,
          forbidden,
          splitPolicy: 'sensitive-only',
          sensitivity,
        })
    const preparedBySlice = new Map()
    for (const unit of units) {
      preparedBySlice.set(unit.slice_id, pipeline.prepareUnit({
        unit,
        scope,
        level: effLevel,
        glossary,
        intentEnabled: effIntent,
        attachmentsBlock,
        enabled: effEnabled,
        acceptance,
        forbidden,
      }))
    }

    let mirrorInfo = null
    let mirrorRoot = ''
    let effectiveWorkspace = workspace
    if (effMirror) {
      mirrorRoot = join(pipeline.mirrorBase, runId)
      try {
        mirrorInfo = buildMirror({
          workspace,
          mirrorRoot,
          vault: pipeline.vault,
          scope,
          level: effLevel,
          glossary,
          onEvent: (event) => pipeline.store.event(runId, event),
        })
        effectiveWorkspace = mirrorRoot
      } catch (err) {
        mirrorInfo = { error: err instanceof Error ? err.message : String(err) }
        mirrorRoot = ''
        effectiveWorkspace = workspace
      }
    }

    const redactAuditText = effEnabled
      ? (text) => {
          const r = redactText(text, { vault: pipeline.vault, scope, level: effLevel, glossary, includePaths: true })
          if (r.hits > 0) {
            try { pipeline.vault.save() } catch { /* non-fatal */ }
          }
          return r.text
        }
      : null

    const run = pipeline.store.create({
      runId,
      goal: cleanGoal,
      sessionId: dshSessionId,
      enabled: effEnabled,
      level: effLevel,
      dispatchMode,
      workspace,
      mirrorRoot,
      units: units.map((unit) => ({
        slice_id: unit.slice_id,
        kind: unit.kind,
        title: effEnabled ? redactAuditText(unit.title) : unit.title,
        prompt: preparedBySlice.get(unit.slice_id)?.promptForDisk || OMITTED_PROMPT_NOTE,
      })),
    })
    const redactionStats = effEnabled ? pipeline.vault.statsFor(scope) : { enabled: false, entries: 0, hits: 0, byCat: {} }
    run.redaction = redactionStats
    run.mirror = mirrorInfo ? {
      root: mirrorRoot,
      files: mirrorInfo.fileCount ?? 0,
      redacted: mirrorInfo.redacted ?? 0,
      copied: mirrorInfo.copied ?? 0,
      skipped: (mirrorInfo.skipped || []).length,
      ...(mirrorInfo.error ? { error: mirrorInfo.error } : {}),
    } : null
    run.split_audit = buildSplitAudit({
      goal: cleanGoal,
      goalHash: run.goal_hash,
      units,
      preparedBySlice,
      sensitivity,
      enabled: effEnabled,
      redactFn: redactAuditText,
    })
    run.plan = units.map((unit) => {
      const prepared = preparedBySlice.get(unit.slice_id)
      if (!effEnabled) {
        return {
          slice_id: unit.slice_id,
          kind: unit.kind,
          axis: unit.axis || 'direct',
          title: unit.title,
          hits: 0,
          byCat: {},
          intent: null,
        }
      }
      return {
        slice_id: unit.slice_id,
        kind: unit.kind,
        ...(unit.axis ? { axis: unit.axis } : {}),
        ...(unit.slice_role ? { slice_role: unit.slice_role } : {}),
        title: redactAuditText(unit.title),
        ...(unit.contract?.outcome ? { goal: redactAuditText(unit.contract.outcome) } : {}),
        ...(unit.contract?.acceptance?.length ? { acceptance: unit.contract.acceptance.map(redactAuditText) } : {}),
        ...(unit.contract?.forbidden?.length ? { forbidden: unit.contract.forbidden.map(redactAuditText) } : {}),
        hits: prepared?.hits || 0,
        byCat: prepared?.byCat || {},
        intent: prepared?.intent || null,
      }
    })
    pipeline.store.save(run)
    pipeline.store.event(run.run_id, {
      type: 'plan.created',
      data: { units: units.length, level: effLevel, enabled: effEnabled, dispatch_mode: dispatchMode, mirror: effMirror },
    })

    const baseResult = () => ({
      ok: true,
      run_id: run.run_id,
      status: run.status || 'running',
      enabled: effEnabled,
      level: effLevel,
      effective_level: effEnabled ? effLevel : 'OFF',
      dispatch_mode: dispatchMode,
      intent_rewrite: effIntent,
      workspace,
      effective_workspace: effectiveWorkspace,
      mirror: run.mirror,
      redaction: effEnabled ? pipeline.vault.statsFor(scope) : { enabled: false, entries: 0, hits: 0, byCat: {} },
      plan: run.plan,
      split_audit: run.split_audit,
      evidence_log: pipeline.store.eventsPath(run.run_id),
    })

    if (dryRun) {
      run.status = 'planned'
      pipeline.store.save(run)
      return {
        dryRun: true,
        dryRunResult: {
          ...baseResult(),
          dry_run: true,
          note: 'Nothing was dispatched. Review plan/mirror, then call again without dry_run.',
        },
      }
    }

    const firstTaskId = randomUUID().replace(/-/g, '').slice(0, 12)
    return {
      dryRun: false,
      ctx: {
        run,
        runId,
        firstTaskId,
        workspace,
        effectiveWorkspace,
        mirrorRoot,
        effMirror,
        dshSessionId,
        sessionCfg,
        cfg,
        effEnabled,
        effLevel,
        effIntent,
        effWait,
        effConcurrency,
        dispatchMode,
        scope,
        families,
        units,
        preparedBySlice,
        glossary,
        acceptance,
        forbidden,
        targetFiles,
        model,
        effort,
        permissionMode,
        attachmentsBlock,
        addDirs,
        attachedFiles,
        signal,
        baseResult,
        dispatchedTaskIds: new Set(),
      },
    }
  } catch (err) {
    if (!dryRun) cleanupSessionRun(pipeline, dshSessionId, runId)
    throw err
  }
}

export async function executeDelegateContext(pipeline, ctx, {
  backgroundMode = false,
  onFirstTask = null,
  onProgress = null,
  abortController = null,
} = {}) {
  const {
    run,
    runId,
    firstTaskId,
    workspace,
    effectiveWorkspace,
    mirrorRoot,
    effMirror,
    dshSessionId,
    sessionCfg,
    cfg,
    effEnabled,
    effLevel,
    effIntent,
    effWait,
    effConcurrency,
    scope,
    families,
    units,
    preparedBySlice,
    glossary,
    acceptance,
    forbidden,
    targetFiles,
    model,
    effort,
    permissionMode,
    attachmentsBlock,
    addDirs = [],
    attachedFiles = [],
  } = ctx
  const effectiveSignal = abortController ? abortController.signal : ctx.signal
  let firstReported = false
  let usedPreallocated = false

  const nextPreallocatedId = () => {
    if (usedPreallocated) return ''
    usedPreallocated = true
    return firstTaskId
  }
  const reportStarted = (snap) => {
    if (snap?.task_id) ctx.dispatchedTaskIds.add(snap.task_id)
    if (!firstReported && snap?.task_id) {
      firstReported = true
      try { onFirstTask?.(snap) } catch { /* ignore */ }
    }
  }
  const forwardTaskEvent = (ev) => {
    if (typeof onProgress !== 'function' || !ev?.record) return
    try { onProgress(formatTaskProgress(ev.record)) } catch { /* ignore */ }
  }

  try {
    const scoutUnit = units.find((u) => u.kind === 'scout')
    let scoutContext = ''
    let scoutResult = null

    if (scoutUnit) {
      const prepared = preparedBySlice.get(scoutUnit.slice_id)
      const record = run.units.find((u) => u.slice_id === scoutUnit.slice_id)
      record.status = 'running'
      pipeline.store.save(run)
      const scoutPerm = resolveScoutPermissionMode(permissionMode, sessionCfg.permissionMode)
      if (onProgress) onProgress(`侦察中 · ${scoutUnit.slice_id}`)
      let outcome
      try {
        outcome = await pipeline.dispatchUnit({
          runId,
          unit: scoutUnit,
          prepared,
          workspace: effectiveWorkspace,
          orchSessionId: `orch:${runId}:${scoutUnit.slice_id}`,
          originSessionId: dshSessionId,
          scope,
          level: effLevel,
          glossary,
          intentEnabled: effIntent,
          enabled: effEnabled,
          permissionMode: scoutPerm.mode,
          model,
          effort,
          waitSeconds: effWait,
          waitUntilSettled: backgroundMode,
          preallocatedTaskId: backgroundMode ? nextPreallocatedId() : '',
          onTaskStarted: reportStarted,
          onTaskEvent: forwardTaskEvent,
          signal: effectiveSignal,
          families,
          acceptance,
          forbidden,
          attachmentsBlock,
          addDirs,
          attachedFiles,
          interactiveQuestions: false,
          onAttempt: ({ attempt, level: lv, reason }) => {
            pipeline.store.event(run.run_id, { type: 'retry', data: { slice: scoutUnit.slice_id, attempt, level: lv, reason } })
          },
          onEvent: (ev) => pipeline.store.event(run.run_id, ev),
        })
      } catch (err) {
        outcome = {
          snapshot: null,
          attempts: 0,
          refusal: null,
          emptyOutput: null,
          level: effEnabled ? effLevel : 'OFF',
          blocked: true,
          error: err instanceof Error ? err.message : String(err),
        }
      }
      pipeline.applyOutcome({ run, record, outcome, sliceId: scoutUnit.slice_id, enabled: effEnabled })
      const scoutText = String(outcome.snapshot?.response || '').trim()
      if (!outcome.blocked && scoutText) scoutContext = truncate(scoutText, SCOUT_CONTEXT_CHARS).text
      scoutResult = {
        slice_id: scoutUnit.slice_id,
        task_id: record.task_id,
        status: record.status,
        permission_mode: scoutPerm.mode,
        ...(outcome.emptyOutput ? { empty_output: outcome.emptyOutput } : {}),
      }
      pipeline.store.save(run)
    }

    if (!effectiveSignal?.aborted && scoutContext) {
      for (const unit of units.filter((u) => u.kind === 'build')) {
        const rebuilt = buildPrompt({
          instruction: unit.instruction,
          scoutNotes: scoutContext,
          acceptance,
          forbidden,
          unit,
        })
        preparedBySlice.set(unit.slice_id, pipeline.prepareUnit({
          unit: { ...unit, prompt: rebuilt },
          scope,
          level: effLevel,
          glossary,
          intentEnabled: effIntent,
          attachmentsBlock,
          enabled: effEnabled,
          acceptance,
          forbidden,
          scoutNotes: scoutContext,
        }))
        const record = run.units.find((u) => u.slice_id === unit.slice_id)
        if (record) record.prompt = preparedBySlice.get(unit.slice_id).promptForDisk
      }
      pipeline.store.save(run)
    }

    const buildUnits = units.filter((u) => u.kind === 'build')
    let outcomes = []
    if (!effectiveSignal?.aborted) {
      let doneSlices = 0
      outcomes = await runPool(buildUnits, effConcurrency, async (unit) => {
        if (effectiveSignal?.aborted) {
          return {
            unit,
            outcome: { snapshot: { status: 'canceled' }, attempts: 0, refusal: null, emptyOutput: null, level: effEnabled ? effLevel : 'OFF', blocked: false, canceled: true },
            record: run.units.find((u) => u.slice_id === unit.slice_id),
          }
        }
        const prepared = preparedBySlice.get(unit.slice_id)
        const record = run.units.find((u) => u.slice_id === unit.slice_id)
        record.status = 'running'
        pipeline.store.event(run.run_id, { type: 'task.dispatched', data: { slice: unit.slice_id } })
        if (onProgress) onProgress(`执行切片 (${doneSlices}/${buildUnits.length}) · ${unit.slice_id}`)
        let outcome
        try {
          outcome = await pipeline.dispatchUnit({
            runId,
            unit,
            prepared,
            workspace: effectiveWorkspace,
            orchSessionId: `orch:${runId}:${unit.slice_id}`,
            originSessionId: dshSessionId,
            scope,
            level: effLevel,
            glossary,
            intentEnabled: effIntent,
            enabled: effEnabled,
            permissionMode: permissionMode || '',
            model,
            effort,
            waitSeconds: effWait,
            waitUntilSettled: backgroundMode,
            preallocatedTaskId: backgroundMode ? nextPreallocatedId() : '',
            onTaskStarted: reportStarted,
            onTaskEvent: forwardTaskEvent,
            targetFiles,
            signal: effectiveSignal,
            families,
            acceptance,
            forbidden,
            scoutNotes: scoutContext,
            attachmentsBlock,
            addDirs,
            attachedFiles,
            onAttempt: ({ attempt, level: lv, reason }) => {
              pipeline.store.event(run.run_id, { type: 'retry', data: { slice: unit.slice_id, attempt, level: lv, reason } })
            },
            onEvent: (ev) => pipeline.store.event(run.run_id, ev),
          })
        } catch (err) {
          outcome = {
            snapshot: null,
            attempts: 0,
            refusal: null,
            emptyOutput: null,
            level: effEnabled ? effLevel : 'OFF',
            blocked: true,
            error: err instanceof Error ? err.message : String(err),
          }
        }
        doneSlices += 1
        pipeline.applyOutcome({ run, record, outcome, sliceId: unit.slice_id, enabled: effEnabled })
        pipeline.store.save(run)
        if (onProgress) onProgress(`切片进度 (${doneSlices}/${buildUnits.length})`)
        return { unit, outcome, record }
      })
    }

    if (effectiveSignal?.aborted) {
      for (const tid of [...ctx.dispatchedTaskIds]) {
        try { await pipeline.runner.cancelTask({ taskId: tid }) } catch { /* ignore */ }
      }
      run.status = 'canceled'
      run.stats = {
        dispatched: ctx.dispatchedTaskIds.size,
        completed: 0,
        failed: 0,
        refused: 0,
        retried: 0,
      }
      pipeline.store.save(run)
      pipeline.store.event(run.run_id, { type: 'run.settled', data: { status: 'canceled', enabled: effEnabled, stats: run.stats } })
      return {
        ...ctx.baseResult(),
        status: 'canceled',
        stats: run.stats,
        results: [],
        writeback: null,
        unresolved_placeholders: [],
        verification: {
          note: 'Delegated run was canceled before completion.',
          suggested: acceptance,
        },
        ...(scoutResult ? { scout: scoutResult } : {}),
      }
    }

    const entries = effEnabled && scope ? pipeline.vault.decryptedEntries(scope) : []
    let writeback = null
    if (effMirror && mirrorRoot) {
      if (onProgress) onProgress('镜像回填与校验中')
      try {
        writeback = writeBack({
          mirrorRoot,
          workspace,
          backupDir: join(pipeline.backupBase, run.run_id),
          entries,
        })
      } catch (err) {
        writeback = { error: err instanceof Error ? err.message : String(err), written: [], refused: [], skipped: [] }
      }
      run.writeback = {
        written: writeback.written?.length || 0,
        refused: writeback.refused?.length || 0,
        skipped: writeback.skipped?.length || 0,
        ...(writeback.error ? { error: writeback.error } : {}),
        ...(writeback.refused?.length ? { refused_files: writeback.refused.slice(0, 10) } : {}),
      }
    }

    const results = []
    const persistedResults = []
    const unresolvedAll = new Set()
    for (const item of outcomes) {
      const rawSnap = item.outcome.snapshot || {}
      const viewSnap = effEnabled
        ? (() => {
          const restored = pipeline.restore(rawSnap, { entries, mirrorRoot, workspace })
          for (const token of restored.unresolved) unresolvedAll.add(token)
          return restored.snapshot
        })()
        : rawSnap

      const makeEntry = (snap, redactForDisk) => {
        const body = redactForDisk && !effEnabled ? { text: '', truncated: false } : truncate(snap.response || '', 20000)
        const safeErrAllowed = snap.error_code === 'CONNECTIVITY_ERROR' || snap.error_code === 'PRINT_TIMEOUT'
        return {
          slice_id: item.unit.slice_id,
          title: item.unit.title,
          task_id: snap.task_id || '',
          conversation_id: snap.conversation_id || null,
          status: item.record.status,
          attempts: item.outcome.attempts,
          level_used: item.outcome.level,
          route: item.outcome.route || null,
          refusal: item.outcome.refusal,
          ...(snap.error_code ? { error_code: snap.error_code } : {}),
          ...(snap.truncated_by_timeout ? { truncated_by_timeout: true } : {}),
          ...(snap.partial ? { partial: true } : {}),
          ...(snap.partial_reason ? { partial_reason: snap.partial_reason } : {}),
          ...(snap.model_fallback ? { model_fallback: snap.model_fallback } : {}),
          ...(snap.connectivity_failure ? { connectivity_failure: snap.connectivity_failure } : {}),
          ...(item.outcome.emptyOutput ? { empty_output: item.outcome.emptyOutput } : {}),
          ...(item.outcome.resplit ? { resplit: item.outcome.resplit } : {}),
          ...(redactForDisk && !effEnabled
            ? { response_omitted: true }
            : (body.text ? { response: body.text, ...(body.truncated ? { response_truncated: true } : {}) } : {})),
          ...(!(redactForDisk && !effEnabled) && snap.file_changes?.length ? { file_changes: snap.file_changes } : {}),
          ...(snap.error ? {
            error: redactForDisk && !effEnabled
              ? (safeErrAllowed ? snap.error : OMITTED_ERROR_NOTE)
              : snap.error,
          } : {}),
          ...((!(redactForDisk && !effEnabled) || safeErrAllowed) && snap.hint ? { hint: snap.hint } : {}),
          ...(snap.usage ? { usage: snap.usage } : {}),
          ...(item.outcome.blocked ? { blocked: true } : {}),
        }
      }
      results.push(makeEntry(viewSnap, false))
      persistedResults.push(makeEntry(rawSnap, true))
    }

    const allBlocked = results.length > 0 && results.every((r) => r.blocked)
    const allCompleted = results.length > 0 && results.every((r) => r.status === 'completed')
    const allFailed = results.length > 0 && results.every((r) => r.status === 'failed')
    const anyCompletedOrPartial = results.some((r) => r.status === 'completed' || r.status === 'partial')
    run.status = allBlocked
      ? 'blocked'
      : allCompleted
        ? 'completed'
        : allFailed
          ? 'failed'
          : anyCompletedOrPartial
            ? 'partial'
            : 'failed'
    run.stats = {
      dispatched: results.length + (scoutUnit ? 1 : 0),
      completed: results.filter((r) => r.status === 'completed').length,
      partial: results.filter((r) => r.status === 'partial').length,
      failed: results.filter((r) => r.status === 'failed' || r.status === 'blocked').length,
      refused: results.filter((r) => r.refusal?.isRefusal).length,
      connectivity_failed: results.filter((r) => r.error_code === 'CONNECTIVITY_ERROR' || r.refusal?.isConnectivityFailure).length,
      retried: results.reduce((n, r) => n + Math.max(0, (r.attempts || 1) - 1), 0),
    }
    run.results = persistedResults
    run.scout = scoutResult
    pipeline.store.save(run)
    pipeline.store.event(run.run_id, {
      type: 'run.settled',
      data: { status: run.status, enabled: effEnabled, stats: run.stats },
    })

    if (mirrorRoot && Number(cfg.keepMirrorHours) <= 0) removeMirror(mirrorRoot)

    const finalSplitAudit = effEnabled
      ? rehydrateSplitAudit(run.split_audit, { entries, mirrorRoot, workspace })
      : run.split_audit

    return {
      ...ctx.baseResult(),
      status: run.status,
      stats: run.stats,
      results,
      split_audit: finalSplitAudit,
      writeback: run.writeback,
      unresolved_placeholders: [...unresolvedAll].slice(0, 20),
      verification: {
        note: 'Acceptance commands are not executed here. Run them from the DSH shell against the real workspace.',
        suggested: acceptance,
      },
      ...(scoutResult ? { scout: scoutResult } : {}),
      ...(scoutContext ? { scout_context_used: true } : {}),
    }
  } finally {
    cleanupSessionRun(pipeline, dshSessionId, runId)
  }
}
