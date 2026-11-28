/**
 * Purge pipeline: plan -> redact -> dispatch -> observe -> restore -> write back.
 *
 * Everything handed to `agy` passes through `redactText` before dispatch when enabled,
 * and unredacted dispatches (`enabled: false`) never persist plaintext prompts, responses,
 * or diffs to disk.
 */
import { join } from 'node:path'
import { buildDirectPrompt } from './audit.js'
import { executeDelegateContext, prepareDelegateContext } from './background.js'
import { PURGE_DEFAULTS, mergePurgeConfig } from './config.js'
import { dispatchUnitWithLadder } from './dispatch.js'
import { rewritePaths, truncate } from './helpers.js'
import { neutralizeIntent, stripNarration } from './intent.js'
import { gcMirrors } from './mirror.js'
import { buildPrompt, SCOUT_TEMPLATE } from './planner.js'
import { createDiffRedactor, redactText } from './redact.js'
import { rehydrateDeep } from './rehydrate.js'
import { buildDelegateStatus } from './status.js'
import { RunStore } from './store.js'
import { PurgeVault } from './vault.js'

const MAX_PROMPT_CHARS = 28000
const OMITTED_PROMPT_NOTE = '[redaction disabled: prompt omitted from persistence]'
const OMITTED_ERROR_NOTE = 'Task failed (details omitted for unredacted dispatch)'

export class PurgePipeline {
  constructor({ stateDir, runner, configStore, logger = null } = {}) {
    if (!stateDir) throw new Error('PurgePipeline requires stateDir')
    this.stateDir = stateDir
    this.runner = runner
    this.configStore = configStore
    this.logger = logger
    this.vault = new PurgeVault({ stateDir, ttlDays: 7 })
    this.store = new RunStore(stateDir)
    this.mirrorBase = join(stateDir, 'purge', 'mirror')
    this.backupBase = join(stateDir, 'purge', 'backup')
    this.activeSessionRuns = new Map()
    this.activeRunsById = new Map()
  }

  getConfig(dshSessionId = '') {
    let raw = {}
    try {
      raw = this.configStore?.getSessionConfig?.(dshSessionId)?.purge || {}
    } catch { raw = {} }
    return mergePurgeConfig(PURGE_DEFAULTS, raw)
  }

  /** Periodic hygiene; cheap enough to run at the start of every delegate. */
  housekeeping() {
    try { this.vault.prune() } catch { /* ignore */ }
    try { gcMirrors(this.mirrorBase, { maxAgeMs: 24 * 3600_000 }) } catch { /* ignore */ }
    try { this.store.prune({ maxRuns: 50 }) } catch { /* ignore */ }
  }

  /**
   * Neutralize framing on goal/scope prose only (preserving acceptance/forbidden verbatim),
   * assemble the prompt, append attachments, and replace every detected entity.
   */
  prepareUnit({
    unit,
    scope,
    level,
    glossary = [],
    intentEnabled = false,
    attachmentsBlock = '',
    enabled = true,
    forceToken = false,
    acceptance = [],
    forbidden = [],
    scoutNotes = '',
  }) {
    let text = unit.prompt
    let intentReport = null

    if (enabled && intentEnabled) {
      const neutralizeProse = (raw) => {
        const stripped = stripNarration(raw)
        const neutral = neutralizeIntent(stripped.text)
        return { stripped, neutral }
      }

      if (unit.kind === 'scout') {
        const { stripped, neutral } = neutralizeProse(unit.instruction || unit.prompt)
        text = SCOUT_TEMPLATE({ goal: neutral.text })
        intentReport = { removed: stripped.removed.length, applied: neutral.applied }
      } else if (unit.direct) {
        const { stripped, neutral } = neutralizeProse(unit.instruction || unit.prompt)
        text = buildDirectPrompt({ goal: neutral.text, acceptance, forbidden })
        intentReport = { removed: stripped.removed.length, applied: neutral.applied }
      } else if (unit.contract) {
        const { stripped, neutral } = neutralizeProse(unit.contract.scope || unit.instruction)
        const outNeutral = unit.contract.outcome ? neutralizeProse(unit.contract.outcome) : null
        const patchedUnit = {
          ...unit,
          contract: {
            ...unit.contract,
            scope: neutral.text,
            ...(outNeutral ? { outcome: outNeutral.neutral.text } : {}),
          },
        }
        text = buildPrompt({
          instruction: neutral.text,
          scoutNotes,
          acceptance,
          forbidden,
          unit: patchedUnit,
        })
        const allApplied = [...neutral.applied, ...(outNeutral ? outNeutral.neutral.applied : [])]
        intentReport = {
          removed: stripped.removed.length + (outNeutral ? outNeutral.stripped.removed.length : 0),
          applied: allApplied,
        }
      } else {
        const { stripped, neutral } = neutralizeProse(unit.instruction || unit.prompt)
        text = buildPrompt({ instruction: neutral.text, scoutNotes, acceptance, forbidden })
        intentReport = { removed: stripped.removed.length, applied: neutral.applied }
      }
    }

    if (attachmentsBlock) text = `${text}\n\n${attachmentsBlock}`
    if (text.length > MAX_PROMPT_CHARS) text = `${text.slice(0, MAX_PROMPT_CHARS)}\n\n(truncated)`
    if (!enabled) {
      return {
        rawPrompt: text,
        promptToSend: text,
        promptForDisk: OMITTED_PROMPT_NOTE,
        promptRedacted: OMITTED_PROMPT_NOTE,
        hits: 0,
        byCat: {},
        intent: null,
      }
    }
    const redacted = redactText(text, { vault: this.vault, scope, level, glossary, includePaths: true, forceToken })
    if (redacted.hits > 0) {
      try { this.vault.save() } catch { /* non-fatal */ }
    }

    const safeReport = intentReport
      ? {
          removed: intentReport.removed,
          applied: intentReport.applied.map((a) => a.id),
          samples: intentReport.applied.slice(0, 4).map((a) => ({
            id: a.id,
            before: redactText(a.before, { vault: this.vault, scope, level, glossary, includePaths: true, forceToken: true }).text,
            after: redactText(a.after, { vault: this.vault, scope, level, glossary, includePaths: true, forceToken: true }).text,
          })),
        }
      : null

    return {
      rawPrompt: text,
      promptToSend: redacted.text,
      promptForDisk: redacted.text,
      promptRedacted: redacted.text,
      hits: redacted.hits,
      byCat: redacted.byCat,
      intent: safeReport,
    }
  }

  createDiffRedactorForSession(dshSessionId = '', { scope = null, level = '', glossary = [] } = {}) {
    const cfg = this.getConfig(dshSessionId)
    const effLevel = (level || cfg.level || 'L1').toUpperCase()
    const effScope = scope || this.vault.ensureScope(dshSessionId, { level: effLevel })
    return createDiffRedactor({ vault: this.vault, scope: effScope, level: effLevel, glossary })
  }

  createQuestionCodecForSession(dshSessionId = '', { scope = null, level = '', glossary = [] } = {}) {
    const cfg = this.getConfig(dshSessionId)
    const effLevel = (level || cfg.level || 'L1').toUpperCase()
    const effScope = scope || this.vault.ensureScope(dshSessionId, { level: effLevel })
    return {
      rehydrateText: (text) => {
        const raw = String(text ?? '')
        if (!raw) return raw
        const entries = this.vault.decryptedEntries(effScope)
        return entries.length > 0 ? String(rehydrateDeep(raw, entries).value) : raw
      },
      redactText: (text) => {
        const raw = String(text ?? '')
        if (!raw) return raw
        const r = redactText(raw, { vault: this.vault, scope: effScope, level: effLevel, glossary, includePaths: true })
        if (r.hits > 0) {
          try { this.vault.save() } catch { /* non-fatal */ }
        }
        return r.text
      },
    }
  }

  dispatchOnce({
    taskId = '',
    prompt,
    promptRedacted,
    workspace,
    orchSessionId,
    originSessionId = '',
    conversationId = '',
    newConversation = false,
    permissionMode = '',
    model = '',
    effort = '',
    waitSeconds = 180,
    targetFiles = [],
    addDirs = [],
    attachedFiles = [],
    interactiveQuestions = true,
    maskPersistence = false,
    diffRedactor = null,
    purgeQuestionCodec = null,
    includeEphemeral = false,
    signal,
  }) {
    return this.runner.startTask({
      ...(taskId ? { taskId } : {}),
      prompt: prompt ?? promptRedacted,
      workspace,
      dshSessionId: orchSessionId,
      ...(originSessionId ? { originSessionId } : {}),
      ...(conversationId ? { conversationId } : {}),
      newConversation,
      ...(permissionMode ? { permissionMode } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(Array.isArray(addDirs) && addDirs.length > 0 ? { addDirs } : {}),
      ...(Array.isArray(attachedFiles) && attachedFiles.length > 0 ? { attachedFiles } : {}),
      ...(Array.isArray(targetFiles) && targetFiles.length > 0 ? { targetFiles } : {}),
      waitSeconds,
      interactiveQuestions,
      maskPersistence,
      ...(maskPersistence ? { promptPreview: '[未脱敏直通 · 提示词未落盘]' } : {}),
      ...(diffRedactor ? { diffRedactor } : {}),
      ...(purgeQuestionCodec ? { purgeQuestionCodec } : {}),
      includeEphemeral,
      signal,
    })
  }

  dispatchUnit(params) {
    return dispatchUnitWithLadder(this, params)
  }

  restore(snapshot, { entries, mirrorRoot, workspace }) {
    const { value, hits, unresolved } = rehydrateDeep(snapshot || {}, entries)
    const mapped = mirrorRoot ? rewritePaths(value, mirrorRoot, workspace) : value
    return { snapshot: mapped, hits, unresolved }
  }

  applyOutcome({ run, record, outcome, sliceId, enabled = true }) {
    const snapshot = outcome.snapshot || {}
    record.status = outcome.blocked
      ? (outcome.error ? 'failed' : 'blocked')
      : (snapshot.status === 'running' || snapshot.status === 'queued'
        ? snapshot.status
        : (snapshot.status || 'completed'))
    record.task_id = snapshot.task_id || ''
    record.conversation_id = snapshot.conversation_id || ''
    record.attempts = outcome.attempts || 0
    record.level_used = enabled ? (outcome.level || run.level) : 'OFF'
    record.refusal = outcome.refusal ? {
      isRefusal: outcome.refusal.isRefusal,
      isEmptyOutput: Boolean(outcome.refusal.isEmptyOutput),
      ...(outcome.refusal.isConnectivityFailure ? { isConnectivityFailure: true } : {}),
      ...(outcome.refusal.isTimeout ? { isTimeout: true } : {}),
      score: outcome.refusal.score,
      reasons: outcome.refusal.reasons,
    } : null
    if (outcome.emptyOutput) record.empty_output = outcome.emptyOutput
    if (outcome.resplit) record.resplit = outcome.resplit
    if (snapshot.error_code) record.error_code = snapshot.error_code
    if (snapshot.truncated_by_timeout) record.truncated_by_timeout = true
    if (snapshot.partial) record.partial = true
    if (snapshot.partial_reason) record.partial_reason = snapshot.partial_reason
    if (snapshot.model_fallback) record.model_fallback = snapshot.model_fallback
    if (snapshot.connectivity_failure) record.connectivity_failure = snapshot.connectivity_failure
    if (snapshot.hint && (enabled || snapshot.error_code === 'CONNECTIVITY_ERROR' || snapshot.error_code === 'PRINT_TIMEOUT')) {
      record.hint = snapshot.hint
    }
    if (enabled) {
      record.response = truncate(snapshot.response || '', 8000).text
      record.file_changes = snapshot.file_changes || []
      record.error = snapshot.error || outcome.error || ''
    } else {
      record.response = ''
      record.file_changes = []
      const safeMaskedErr = snapshot.error_code === 'CONNECTIVITY_ERROR' || snapshot.error_code === 'PRINT_TIMEOUT'
        ? (snapshot.error || '')
        : (snapshot.error || outcome.error ? OMITTED_ERROR_NOTE : '')
      record.error = safeMaskedErr
    }
    record.model = snapshot.model || ''
    record.effort = snapshot.effort || ''
    this.store.event(run.run_id, {
      type: record.status === 'running' || record.status === 'queued' ? 'task.pending' : 'task.settled',
      level: record.status === 'blocked' || record.status === 'failed' || outcome.emptyOutput ? 'warn' : 'info',
      data: { slice: sliceId, status: record.status, attempts: record.attempts },
    })
  }

  attachRunJobId(runId, jobId) {
    if (!runId || !jobId) return
    const run = this.activeRunsById.get(runId) || this.store.load(runId)
    if (!run) return
    run.job_id = jobId
    this.store.save(run)
  }

  /**
   * Main entry. Returns a JSON-serializable result whose responses are already restored.
   */
  async delegate(params = {}) {
    const prep = await prepareDelegateContext(this, params)
    if (prep.dryRun) return prep.dryRunResult
    this.activeRunsById.set(prep.ctx.runId, prep.ctx.run)
    try {
      return await executeDelegateContext(this, prep.ctx, { backgroundMode: false })
    } finally {
      this.activeRunsById.delete(prep.ctx.runId)
    }
  }

  /**
   * Prepare a delegated run for background execution via host `ctx.jobs`.
   */
  async startBackgroundDelegate(params = {}) {
    const prep = await prepareDelegateContext(this, params)
    if (prep.dryRun) return { dryRun: true, result: prep.dryRunResult }

    const { ctx } = prep
    this.activeRunsById.set(ctx.runId, ctx.run)
    const abortController = new AbortController()
    let resolveFirstTask
    const firstTaskReady = new Promise((r) => { resolveFirstTask = r })
    let execPromise = null
    let finalResult = null

    const startExecution = (onProgress = null) => {
      if (execPromise) return execPromise
      execPromise = executeDelegateContext(this, ctx, {
        backgroundMode: true,
        onFirstTask: (snap) => resolveFirstTask(snap),
        onProgress,
        abortController,
      })
        .then((res) => {
          finalResult = res
          resolveFirstTask({ task_id: ctx.firstTaskId, status: res?.status || 'completed' })
          return res
        })
        .catch((err) => {
          resolveFirstTask({ task_id: ctx.firstTaskId, status: 'failed' })
          throw err
        })
        .finally(() => {
          this.activeRunsById.delete(ctx.runId)
        })
      return execPromise
    }

    const cancel = async (reason = 'canceled') => {
      if (!abortController.signal.aborted) {
        abortController.abort(reason)
      }
      for (const tid of [...ctx.dispatchedTaskIds]) {
        try { await this.runner.cancelTask({ taskId: tid }) } catch { /* ignore */ }
      }
      if (execPromise) {
        try { await execPromise } catch { /* ignore */ }
      }
    }

    return {
      dryRun: false,
      runId: ctx.runId,
      firstTaskId: ctx.firstTaskId,
      enabled: ctx.effEnabled,
      level: ctx.effLevel,
      unitCount: ctx.units.length,
      baseResult: ctx.baseResult(),
      firstTaskReady,
      startExecution,
      cancel,
      getRunRecord: () => ctx.run,
      getFinalResult: async () => finalResult || (execPromise ? await execPromise : null),
    }
  }

  /** Poll or wait for every dispatched unit of one run, restoring text before returning. */
  async status(params = {}) {
    return buildDelegateStatus(this, params)
  }

  listRuns({ limit = 20 } = {}) {
    return this.store.list({ limit }).map((run) => ({
      run_id: run.run_id,
      status: run.status,
      level: run.level,
      workspace: run.workspace,
      created_at: run.created_at,
      units: (run.units || []).length,
      stats: run.stats,
    }))
  }

  vaultInfo(dshSessionId = '') {
    const scope = this.vault.resolveScope({ dshSessionId, create: false })
    return {
      ok: true,
      global: this.vault.globalStats(),
      session: scope ? this.vault.statsFor(scope) : null,
    }
  }

  burnVault(dshSessionId = '') {
    const scope = this.vault.resolveScope({ dshSessionId, create: false })
    if (!scope) return { ok: true, burned: 0, note: 'no mapping table for this session' }
    const burned = this.vault.burnScope(scope)
    this.vault.save()
    return { ok: true, burned }
  }
}
