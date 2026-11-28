/**
 * Refusal-ladder dispatcher & unattended scout permission resolver for PurgePipeline.
 */
import { normalizePermissionMode } from '../agy-env.js'
import { mergeIndependentUsages } from '../usage-stats.js'
import { runPool, truncate } from './helpers.js'
import { resplitUnitForRetry } from './security-planner.js'
import { classifyRefusal, planRetry } from './refusal.js'
import { chooseRoute } from './router.js'

/**
 * Resolve scout permission mode for unattended local execution.
 * `plan` / `default` can pause or return empty output in headless `agy`;
 * scout tasks already enforce read-only behavior via prompt & non-mutating intent.
 */
export function resolveScoutPermissionMode(explicitPermissionMode = '', sessionPermissionMode = '') {
  const explicit = explicitPermissionMode ? normalizePermissionMode(explicitPermissionMode, 'yolo') : ''
  const session = sessionPermissionMode ? normalizePermissionMode(sessionPermissionMode, 'yolo') : ''

  if (explicit === 'yolo' || explicit === 'auto') {
    return { mode: explicit, adjusted: false, reason: 'explicit_non_interactive' }
  }
  if (session === 'yolo' || session === 'auto') {
    return {
      mode: session,
      adjusted: Boolean(explicit && explicit !== session),
      reason: explicit ? 'avoid_interactive_plan_for_unattended_scout' : 'session_non_interactive',
    }
  }
  return {
    mode: 'yolo',
    adjusted: true,
    reason: 'unattended_scout_requires_non_interactive_mode',
  }
}

async function dispatchAndWait(pipeline, {
  dispatchParams,
  waitUntilSettled,
  enabled,
  signal,
  onTaskStarted,
  onTaskEvent,
}) {
  if (!waitUntilSettled) {
    const snap = await pipeline.dispatchOnce(dispatchParams)
    if (typeof onTaskStarted === 'function') onTaskStarted(snap)
    return snap
  }
  const initialSnap = await pipeline.dispatchOnce({
    ...dispatchParams,
    waitSeconds: 0,
    signal: undefined,
  })
  if (typeof onTaskStarted === 'function') onTaskStarted(initialSnap)
  const unsubscribe = typeof onTaskEvent === 'function' && typeof pipeline.runner?.onTaskEvent === 'function'
    ? pipeline.runner.onTaskEvent(initialSnap.task_id, onTaskEvent)
    : () => {}
  try {
    await pipeline.runner.waitForTaskSettled(initialSnap.task_id, signal)
    if (signal?.aborted) {
      try { await pipeline.runner.cancelTask({ taskId: initialSnap.task_id }) } catch { /* ignore */ }
    }
    return await pipeline.runner.getTask({
      taskId: initialSnap.task_id,
      waitSeconds: 0,
      includeEphemeral: !enabled,
    })
  } finally {
    unsubscribe()
  }
}

async function runResplitT3(pipeline, {
  runId,
  unit,
  workspace,
  orchSessionId,
  originSessionId,
  scope,
  glossary,
  enabled,
  permissionMode,
  model,
  effort,
  waitSeconds,
  waitUntilSettled = false,
  onTaskStarted = null,
  onTaskEvent = null,
  targetFiles,
  signal,
  families,
  acceptance,
  forbidden,
  scoutNotes,
  attachmentsBlock,
  addDirs = [],
  attachedFiles = [],
  interactiveQuestions = true,
  onEvent,
}) {
  const resplit = resplitUnitForRetry(unit, { acceptance, forbidden, scoutNotes, maxSubSlices: 3 })
  if (onEvent) {
    onEvent({
      type: 'retry.resplit',
      level: 'info',
      data: {
        slice: unit.slice_id,
        strategy: resplit.strategy,
        boundary: resplit.boundary,
        sub_slices: resplit.units.map((u) => u.slice_id),
        level: enabled ? 'L3' : 'OFF',
      },
    })
  }

  const subOutcomes = await runPool(resplit.units, Math.min(2, resplit.units.length), async (sub, idx) => {
    const subPrepared = pipeline.prepareUnit({
      unit: sub,
      scope,
      level: 'L3',
      glossary,
      intentEnabled: enabled,
      attachmentsBlock,
      enabled,
      forceToken: true,
      acceptance,
      forbidden,
      scoutNotes,
    })
    const route = chooseRoute({ kind: sub.kind, attempt: 4, families, model, effort })
    const snapshot = await dispatchAndWait(pipeline, {
      dispatchParams: {
        prompt: subPrepared.promptToSend ?? subPrepared.promptRedacted,
        workspace,
        orchSessionId: `${orchSessionId}:t3:${idx + 1}`,
        originSessionId,
        conversationId: '',
        newConversation: true,
        permissionMode,
        model: route.model || model,
        effort: route.effort || effort,
        addDirs,
        attachedFiles,
        waitSeconds,
        targetFiles,
        interactiveQuestions,
        maskPersistence: !enabled,
        ...(enabled ? {
          diffRedactor: pipeline.createDiffRedactorForSession(originSessionId, { scope, level: 'L3', glossary }),
          purgeQuestionCodec: pipeline.createQuestionCodecForSession(originSessionId, { scope, level: 'L3', glossary }),
        } : {}),
        includeEphemeral: !enabled,
        signal,
      },
      waitUntilSettled,
      enabled,
      signal,
      onTaskStarted,
      onTaskEvent,
    })
    const refusal = classifyRefusal({
      response: snapshot.response,
      status: snapshot.status,
      error: snapshot.error,
      exitCode: snapshot.exit_code,
      cliStatus: snapshot.cli_status,
      errorCode: snapshot.error_code,
      permissionMode: snapshot.permission_mode || permissionMode,
      totalSteps: snapshot.total_steps,
      stderrTail: snapshot.stderr_tail,
      unitKind: sub.kind,
    })
    return { sub, snapshot, refusal, route }
  })

  const completedSubs = subOutcomes.filter((x) => !x.refusal.isRefusal && !x.refusal.isEmptyOutput && x.snapshot.status === 'completed')
  const anyPartial = subOutcomes.some((x) => !x.refusal.isRefusal && x.snapshot.status === 'partial')
  const anyEmpty = subOutcomes.find((x) => x.refusal.isEmptyOutput && !x.refusal.isRefusal)
  const anyRefusal = subOutcomes.some((x) => x.refusal.isRefusal)
  const allCompleted = completedSubs.length === subOutcomes.length
  const anyCompleted = completedSubs.length > 0
  const blocked = !anyCompleted && !anyPartial && !anyEmpty && anyRefusal

  const mergedResponses = subOutcomes
    .filter((x) => String(x.snapshot?.response || '').trim())
    .map((x) => `[${x.sub.slice_id} · ${x.sub.title}]\n${x.snapshot.response}`)
    .join('\n\n')
  const mergedChanges = subOutcomes.flatMap((x) => x.snapshot?.file_changes || [])
  const lastOutcome = subOutcomes[subOutcomes.length - 1]
  const aggStatus = allCompleted ? 'completed' : (anyCompleted || anyPartial) ? 'partial' : (anyEmpty ? 'completed' : 'failed')

  const aggregatedSnapshot = {
    ...(lastOutcome?.snapshot || {}),
    task_id: lastOutcome?.snapshot?.task_id || '',
    conversation_id: lastOutcome?.snapshot?.conversation_id || null,
    status: aggStatus,
    response: mergedResponses,
    file_changes: mergedChanges,
    usage: mergeIndependentUsages(subOutcomes.map((x) => x.snapshot)),
    error: anyCompleted ? null : (lastOutcome?.snapshot?.error || null),
  }

  return {
    snapshot: aggregatedSnapshot,
    attempts: 4,
    refusal: anyCompleted
      ? { isRefusal: false, isEmptyOutput: false, emptyOutput: null, score: 0, hard: [], soft: [], reasons: [] }
      : (lastOutcome?.refusal || null),
    emptyOutput: !anyCompleted && anyEmpty ? anyEmpty.refusal.emptyOutput : null,
    level: enabled ? 'L3' : 'OFF',
    blocked,
    route: lastOutcome?.route || null,
    resplit: {
      strategy: resplit.strategy,
      boundary: resplit.boundary,
      sub_units: subOutcomes.map((x) => ({
        slice_id: x.sub.slice_id,
        title: x.sub.title,
        task_id: x.snapshot?.task_id || '',
        conversation_id: x.snapshot?.conversation_id || null,
        status: x.snapshot?.status || 'unknown',
        refusal: x.refusal.isRefusal,
        empty_output: Boolean(x.refusal.isEmptyOutput),
        route: x.route,
      })),
    },
  }
}

/**
 * Dispatch one unit with T1 / T2 / T3 refusal ladder and non-escalating empty-output guard.
 */
export async function dispatchUnitWithLadder(pipeline, {
  runId = '',
  unit,
  prepared,
  workspace,
  orchSessionId,
  originSessionId = '',
  scope,
  level,
  glossary,
  intentEnabled,
  enabled = true,
  permissionMode,
  model,
  effort,
  waitSeconds,
  waitUntilSettled = false,
  preallocatedTaskId = '',
  onTaskStarted = null,
  onTaskEvent = null,
  targetFiles = [],
  signal,
  families = [],
  acceptance = [],
  forbidden = [],
  scoutNotes = '',
  attachmentsBlock = '',
  addDirs = [],
  attachedFiles = [],
  interactiveQuestions = true,
  onAttempt = null,
  onEvent = null,
}) {
  let attempt = 0
  let currentLevel = level
  let currentPrompt = prepared.promptToSend ?? prepared.promptRedacted
  let lastSnapshot = null
  let lastRefusal = null
  let lastRoute = null

  if (!enabled) {
    const snapshot = await dispatchAndWait(pipeline, {
      dispatchParams: {
        taskId: preallocatedTaskId,
        prompt: currentPrompt,
        workspace,
        orchSessionId,
        originSessionId,
        conversationId: '',
        newConversation: true,
        permissionMode,
        model: model || '',
        effort: effort || '',
        addDirs,
        attachedFiles,
        waitSeconds,
        targetFiles,
        interactiveQuestions,
        maskPersistence: true,
        includeEphemeral: true,
        signal,
      },
      waitUntilSettled,
      enabled: false,
      signal,
      onTaskStarted,
      onTaskEvent,
    })
    return {
      snapshot,
      attempts: 1,
      refusal: null,
      emptyOutput: null,
      level: 'OFF',
      blocked: false,
      ...(snapshot?.status === 'canceled' || signal?.aborted ? { canceled: true } : {}),
      route: {
        model: model || '',
        effort: effort || '',
        family: 'session',
        reason: 'purge disabled: direct pass-through',
      },
    }
  }

  while (attempt < 4) {
    if (signal?.aborted) break
    attempt += 1
    if (attempt > 1) {
      const next = planRetry({
        attempt: attempt - 1,
        level: currentLevel,
        isRefusal: Boolean(lastRefusal?.isRefusal),
        isEmptyOutput: Boolean(lastRefusal?.isEmptyOutput),
      })
      if (next.action !== 'retry') break
      currentLevel = next.level || currentLevel
      if (onAttempt) onAttempt({ attempt, level: enabled ? currentLevel : 'OFF', reason: next.reason })

      if (next.splitMore) {
        return runResplitT3(pipeline, {
          runId,
          unit,
          workspace,
          orchSessionId,
          originSessionId,
          scope,
          glossary,
          enabled,
          permissionMode,
          model,
          effort,
          waitSeconds,
          waitUntilSettled,
          onTaskStarted,
          onTaskEvent,
          targetFiles,
          signal,
          families,
          acceptance,
          forbidden,
          scoutNotes,
          attachmentsBlock,
          addDirs,
          attachedFiles,
          interactiveQuestions,
          onEvent,
        })
      }

      if (enabled && next.rewriteContract) {
        // Re-redact from pristine original unit at higher level; never double-redact.
        const again = pipeline.prepareUnit({
          unit,
          scope,
          level: currentLevel,
          glossary,
          intentEnabled: true,
          attachmentsBlock,
          enabled: true,
          forceToken: Boolean(next.forceTokenStrategy),
          acceptance,
          forbidden,
          scoutNotes,
        })
        currentPrompt = again.promptToSend
      }
    }

    const route = chooseRoute({ kind: unit.kind, attempt, families, model, effort })
    lastRoute = route
    const snapshot = await dispatchAndWait(pipeline, {
      dispatchParams: {
        taskId: attempt === 1 ? preallocatedTaskId : '',
        prompt: currentPrompt,
        workspace,
        orchSessionId,
        originSessionId,
        conversationId: '',
        newConversation: true,
        permissionMode,
        model: route.model || model,
        effort: route.effort || effort,
        addDirs,
        attachedFiles,
        waitSeconds,
        targetFiles,
        interactiveQuestions,
        maskPersistence: !enabled,
        ...(enabled ? {
          diffRedactor: pipeline.createDiffRedactorForSession(originSessionId, { scope, level: currentLevel, glossary }),
          purgeQuestionCodec: pipeline.createQuestionCodecForSession(originSessionId, { scope, level: currentLevel, glossary }),
        } : {}),
        includeEphemeral: !enabled,
        signal,
      },
      waitUntilSettled,
      enabled,
      signal,
      onTaskStarted,
      onTaskEvent,
    })
    lastSnapshot = snapshot
    if (snapshot.status === 'canceled' || signal?.aborted) {
      return { snapshot, attempts: attempt, refusal: null, emptyOutput: null, level: enabled ? currentLevel : 'OFF', blocked: false, canceled: true, route }
    }
    if (snapshot.status === 'running' || snapshot.status === 'queued') {
      return { snapshot, attempts: attempt, refusal: null, emptyOutput: null, level: enabled ? currentLevel : 'OFF', blocked: false, route }
    }

    lastRefusal = classifyRefusal({
      response: snapshot.response,
      status: snapshot.status,
      error: snapshot.error,
      exitCode: snapshot.exit_code,
      cliStatus: snapshot.cli_status,
      errorCode: snapshot.error_code,
      permissionMode: snapshot.permission_mode || permissionMode,
      totalSteps: snapshot.total_steps,
      stderrTail: snapshot.stderr_tail,
      unitKind: unit.kind,
    })

    if (lastRefusal.isConnectivityFailure && !lastRefusal.isRefusal) {
      if (onEvent) {
        onEvent({
          type: 'task.connectivity_failure',
          level: 'warn',
          data: {
            slice: unit.slice_id,
            kind: lastRefusal.connectivityFailure?.kind || 'connectivity_error',
            escalated_redaction: false,
          },
        })
      }
      return {
        snapshot,
        attempts: attempt,
        refusal: lastRefusal,
        emptyOutput: null,
        connectivityFailure: snapshot.connectivity_failure || lastRefusal.connectivityFailure || null,
        level: enabled ? currentLevel : 'OFF',
        blocked: false,
        route,
      }
    }

    if (lastRefusal.isTimeout && !lastRefusal.isRefusal) {
      if (onEvent) {
        onEvent({
          type: 'task.print_timeout',
          level: 'warn',
          data: {
            slice: unit.slice_id,
            status: snapshot.status,
            escalated_redaction: false,
          },
        })
      }
      return {
        snapshot,
        attempts: attempt,
        refusal: lastRefusal,
        emptyOutput: null,
        level: enabled ? currentLevel : 'OFF',
        blocked: false,
        route,
      }
    }

    if (lastRefusal.isEmptyOutput && !lastRefusal.isRefusal) {
      if (onEvent) {
        onEvent({
          type: 'task.empty_output',
          level: 'warn',
          data: {
            slice: unit.slice_id,
            cause: lastRefusal.emptyOutput.cause,
            permission_mode: snapshot.permission_mode || permissionMode || '',
            escalated_redaction: false,
          },
        })
      }
      return {
        snapshot,
        attempts: attempt,
        refusal: lastRefusal,
        emptyOutput: lastRefusal.emptyOutput,
        level: enabled ? currentLevel : 'OFF',
        blocked: false,
        route,
      }
    }

    if (!lastRefusal.isRefusal) {
      return { snapshot, attempts: attempt, refusal: lastRefusal, emptyOutput: null, level: enabled ? currentLevel : 'OFF', blocked: false, route }
    }
  }

  return {
    snapshot: lastSnapshot,
    attempts: attempt,
    refusal: lastRefusal,
    emptyOutput: null,
    level: enabled ? currentLevel : 'OFF',
    blocked: true,
    route: lastRoute,
  }
}
