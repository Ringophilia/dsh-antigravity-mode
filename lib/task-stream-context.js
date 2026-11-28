/**
 * Shared live stream state, diff tracker, conflict guard, usage sync,
 * persistence masking, and failure-recovery helpers used by both `stream-json`
 * and ACP task launchers.
 */
import { redactDiffRecord } from './diff-store.js'
import {
  classifyConnectivityFailure,
  detectPrintTimeout,
  parseAgyErrorJson,
} from './reliability.js'
import {
  finalizeConnectivityFailure,
  finalizePrintTimeout,
  scheduleConnectivityRetry,
  tryRecoverModelOrFallback,
} from './runner-recovery.js'
import { TaskActivityTracker } from './activity-tracker.js'
import {
  createStreamState,
  currentResponseText,
  currentStepUsage,
  orderedSteps,
} from './stream-parser.js'
import { isOrchSliceSession } from './task-locks.js'
import { findPriorConversationBaseline, isZeroUsage, normalizeRawUsage, resolveLiveTaskUsage } from './usage-stats.js'

export const UNREDACTED_ERR = 'Task failed (details omitted for unredacted dispatch)'

export function sanitizeStepsForDisk(steps) {
  return (Array.isArray(steps) ? steps : []).map((s) => ({
    step_index: s.step_index,
    step_type: s.step_type,
    state: s.state,
    ...(s.tool_name ? { tool_name: s.tool_name } : {}),
    ...(s.activity_kind ? { activity_kind: s.activity_kind } : {}),
    ...(s.action_label ? { action_label: s.action_label } : {}),
    ...(s.diff && typeof s.diff === 'object' ? {
      diff: {
        added: Number(s.diff.added || 0),
        removed: Number(s.diff.removed || 0),
        isNew: Boolean(s.diff.isNew),
        isDeleted: Boolean(s.diff.isDeleted),
      },
    } : {}),
    ...(s.has_diff ? { has_diff: true } : {}),
    ...(s.duration_seconds !== undefined ? { duration_seconds: s.duration_seconds } : {}),
    timestamp: s.timestamp,
  }))
}

export function redactStepsForRecord(steps, diffRedactor) {
  if (typeof diffRedactor !== 'function') return steps
  return (Array.isArray(steps) ? steps : []).map((s) => {
    if (!s || typeof s !== 'object') return s
    return {
      ...s,
      ...(typeof s.target_path === 'string' && s.target_path ? { target_path: diffRedactor(s.target_path, { isPath: true }) } : {}),
      ...(typeof s.target_label === 'string' && s.target_label ? { target_label: diffRedactor(s.target_label, { isPath: false }) } : {}),
      ...(typeof s.tool_summary === 'string' && s.tool_summary ? { tool_summary: diffRedactor(s.tool_summary, { isPath: true }) } : {}),
      ...(typeof s.detail === 'string' && s.detail ? { detail: diffRedactor(s.detail, { isPath: false }) } : {}),
      ...(typeof s.error === 'string' && s.error ? { error: diffRedactor(s.error, { isPath: true }) } : {}),
    }
  })
}

export function redactFileChangesForRecord(fileChanges, diffRedactor) {
  if (typeof diffRedactor !== 'function') return fileChanges
  return (Array.isArray(fileChanges) ? fileChanges : []).map((fc) => {
    if (!fc || typeof fc !== 'object') return fc
    return {
      ...fc,
      ...(typeof fc.path === 'string' && fc.path ? { path: diffRedactor(fc.path, { isPath: true }) } : {}),
      ...(typeof fc.rel_path === 'string' && fc.rel_path ? { rel_path: diffRedactor(fc.rel_path, { isPath: false }) } : {}),
      ...(typeof fc.name === 'string' && fc.name ? { name: diffRedactor(fc.name, { isPath: false }) } : {}),
    }
  })
}

/**
 * Create a runtime bridge connecting a live subprocess stream to task records,
 * file conflict detection, ephemeral masked snapshots, diffs, and usage stats.
 */
export function createTaskRuntimeBridge(runner, {
  record,
  diffRedactor = null,
  onConflict = null,
}) {
  const state = createStreamState(record.conversation_id)
  let runtimeConflict = null
  let rawStderr = []

  const tracker = new TaskActivityTracker(record.workspace, {
    onMutation: (info) => {
      if (runtimeConflict || !info?.targetPath || record.permission_mode === 'plan') return
      const claim = runner.locks.claimRuntimeFile(record.task_id, record.workspace, info.targetPath)
      if (!claim.ok) {
        runtimeConflict = claim
        record.error_code = 'FILE_CONFLICT'
        if (!record.mask_persistence) {
          if (!Array.isArray(record.file_conflicts)) record.file_conflicts = []
          record.file_conflicts.push({
            file: claim.relPath,
            holder_task_id: claim.holderTaskId,
            detected_at: new Date().toISOString(),
          })
        }
        onConflict?.(claim)
      }
    },
  })
  runner.activeTrackers.set(record.task_id, tracker)

  const pushStderrLine = (line) => {
    const cleaned = String(line || '').trim()
    if (!cleaned) return
    rawStderr.push(cleaned.slice(0, 500))
    if (rawStderr.length > 30) rawStderr = rawStderr.slice(-30)
    if (!record.mask_persistence) {
      record.stderr_tail.push(cleaned.slice(0, 500))
      if (record.stderr_tail.length > 30) record.stderr_tail = record.stderr_tail.slice(-30)
    }
  }

  const bindConversationId = (convId) => {
    if (!convId || convId === record.conversation_id) return
    record.conversation_id = convId
    state.conversationId = convId
    runner.locks.bindConversation(record.task_id, convId)
    if (record.dsh_session_id && !isOrchSliceSession(record.dsh_session_id)) {
      runner.configStore.bindConversation(record.dsh_session_id, convId, record.task_id)
    }
  }

  const syncEphemeral = (errText = null) => {
    runner.setEphemeralOutput(record.task_id, {
      response: currentResponseText(state),
      steps: orderedSteps(state, 100),
      file_changes: tracker.getFileChanges(),
      error: errText,
      stderr_tail: rawStderr.slice(-10),
    })
  }

  const syncTaskUsage = (targetStatus, isFinal = false) => {
    const stepUsageSum = currentStepUsage(state)
    const resultUsage = state.resultPayload?.usage && typeof state.resultPayload.usage === 'object'
      ? state.resultPayload.usage
      : null
    if (!stepUsageSum && !resultUsage) return
    const priorBaseline = record.conversation_id
      ? findPriorConversationBaseline(runner.tasks.values(), record.conversation_id, record.task_id)
      : null
    record.usage = resolveLiveTaskUsage({
      record,
      status: targetStatus,
      resultUsage,
      stepUsageSum,
      priorBaseline,
      isFinal,
    })
  }

  const syncRecordFromStream = ({ emitStep = false, hasUsageUpdate = false } = {}) => {
    const rawSteps = orderedSteps(state, 100)
    const rawFileChanges = tracker.getFileChanges()
    const rawResp = currentResponseText(state)
    if (hasUsageUpdate || state.stepUsageByIndex.size > 0 || state.resultPayload?.usage) {
      syncTaskUsage('running', false)
    }
    if (record.mask_persistence) {
      record.steps = sanitizeStepsForDisk(rawSteps)
      record.file_changes = []
      record.response = ''
      syncEphemeral(null)
    } else {
      record.steps = redactStepsForRecord(rawSteps, diffRedactor)
      record.file_changes = redactFileChangesForRecord(rawFileChanges, diffRedactor)
      record.response = rawResp
    }
    record.updated_at = new Date().toISOString()
    if (emitStep) {
      const stepForEvent = (record.mask_persistence ? record.steps : rawSteps).at(-1) || null
      runner.emitTaskEvent(record.task_id, { type: 'step', record, step: stepForEvent })
    }
    return { rawSteps, rawFileChanges, rawResp }
  }

  const persistDiffs = () => {
    const diffs = tracker.getFileDiffs()
    const stepDiffs = tracker.getStepDiffs()
    if (record.mask_persistence) {
      runner.setEphemeralDiffs(record.task_id, diffs, stepDiffs)
      return
    }
    if (diffs.length > 0 || stepDiffs.length > 0) {
      const safeFiles = typeof diffRedactor === 'function'
        ? diffs.map((d) => redactDiffRecord(d, diffRedactor))
        : diffs
      const safeSteps = typeof diffRedactor === 'function'
        ? stepDiffs.map((s) => redactDiffRecord(s, diffRedactor))
        : stepDiffs
      try { runner.diffStore.writeTaskDiffs(record.task_id, safeFiles, safeSteps) } catch { /* non-fatal diff error */ }
    }
  }

  const finalizeSettled = async ({
    exitCode = 0,
    explicitOk = null,
    explicitError = null,
    timeoutSeconds = 0,
    effectiveProxy = null,
    proxyMeta = null,
    currentLaunchParams = null,
    connectivityAttempt = 0,
    maxConnectivityRetries = 5,
    backoffMs = [],
  }) => {
    record.exit_code = exitCode ?? -1
    const { rawSteps, rawFileChanges, rawResp } = syncRecordFromStream({ emitStep: false })
    if (state.conversationId) bindConversationId(state.conversationId)

    if (runner.canceledIds.has(record.task_id)) {
      record.cli_status = state.resultPayload?.status || 'CANCELED'
      if (Number.isInteger(state.resultPayload?.num_turns)) record.num_turns = state.resultPayload.num_turns
      syncTaskUsage('canceled', true)
      if (record.mask_persistence) syncEphemeral(null)
      persistDiffs()
      runner.finalizeTask(record, 'canceled')
      return
    }

    if (runtimeConflict) {
      const conflictErr = `检测到并发文件写冲突：工作区文件 ${runtimeConflict.relPath} 正被运行中的任务（${runtimeConflict.holderTaskId}）修改，已中止当前任务以防止覆盖。`
      record.cli_status = 'FILE_CONFLICT'
      syncTaskUsage('failed', true)
      persistDiffs()
      if (record.mask_persistence) {
        syncEphemeral(conflictErr)
        runner.finalizeTask(record, 'failed', { error: UNREDACTED_ERR, effectiveProxy })
        return
      }
      runner.finalizeTask(record, 'failed', { error: conflictErr, effectiveProxy })
      return
    }

    const res = state.resultPayload || null
    const cliStatus = res ? String(res.status || '') : ''
    if (res) {
      record.cli_status = cliStatus || null
      if (typeof res.duration_seconds === 'number') record.duration_seconds = res.duration_seconds
      if (Number.isInteger(res.num_turns)) record.num_turns = res.num_turns
    }
    const rawResErr = res && typeof res.error === 'string' && res.error ? res.error : ''
    const agyError = parseAgyErrorJson(rawStderr)
    const timeoutInfo = detectPrintTimeout({
      cliStatus,
      error: explicitError || rawResErr,
      stderrLines: rawStderr,
      agyError,
      resultPayload: res,
    })

    if (timeoutInfo.isPrintTimeout) {
      const stepUsageSum = currentStepUsage(state)
      const resUsageNorm = normalizeRawUsage(res?.usage)
      const hasPartialData = (
        rawResp.trim().length > 0 ||
        rawSteps.length > 0 ||
        rawFileChanges.length > 0 ||
        Boolean(stepUsageSum && !isZeroUsage(stepUsageSum)) ||
        Boolean(resUsageNorm && !isZeroUsage(resUsageNorm))
      )
      finalizePrintTimeout(runner, {
        record,
        timeoutInfo,
        timeoutSeconds,
        effectiveProxy,
        hasPartialData,
        persistDiffs,
        syncTaskUsage,
        syncEphemeral,
      })
      return
    }

    const ok = explicitOk !== null
      ? Boolean(explicitOk)
      : (res ? (record.exit_code === 0 && (cliStatus === '' || cliStatus === 'SUCCESS')) : record.exit_code === 0)
    const fallbackErr = res
      ? `agy exited with status=${cliStatus || 'unknown'}, code=${record.exit_code}`
      : (rawStderr.at(-1) || `agy process exited with code ${record.exit_code}`)
    const rawError = ok ? null : (explicitError || rawResErr || fallbackErr)
    const errSummary = `${rawError || ''} ${rawStderr.join(' ')}`.trim()

    if (!ok) {
      const hasSubstantiveProgress = rawSteps.length > 0 || rawFileChanges.length > 0 || rawResp.trim().length > 0
      const connInfo = classifyConnectivityFailure({
        error: rawError || '',
        stderrLines: rawStderr,
        cliStatus,
        effectiveProxy,
        proxyMeta,
        agyError,
      })
      if (connInfo.isConnectivity) {
        if (!hasSubstantiveProgress && currentLaunchParams && scheduleConnectivityRetry(runner, {
          record,
          launchParams: currentLaunchParams,
          connInfo,
          connectivityAttempt,
          maxRetries: maxConnectivityRetries,
          backoffMs,
        })) {
          return
        }
        finalizeConnectivityFailure(runner, {
          record,
          connInfo,
          attempts: connectivityAttempt,
          effectiveProxy,
          rawError: rawError || '',
          persistDiffs,
          syncTaskUsage,
          syncEphemeral,
        })
        return
      }

      if (currentLaunchParams) {
        const recovery = await tryRecoverModelOrFallback(runner, {
          record,
          launchParams: currentLaunchParams,
          errSummary,
          proxyMeta,
          effectiveProxy,
          hasSubstantiveProgress,
        })
        if (recovery.handled === 'retry_model' || recovery.handled === 'fallback_default') {
          return
        }
        if (recovery.handled === 'connectivity_retry') {
          if (!hasSubstantiveProgress && scheduleConnectivityRetry(runner, {
            record,
            launchParams: currentLaunchParams,
            connInfo: recovery.connInfo,
            connectivityAttempt,
            maxRetries: maxConnectivityRetries,
            backoffMs,
          })) {
            return
          }
          finalizeConnectivityFailure(runner, {
            record,
            connInfo: recovery.connInfo,
            attempts: connectivityAttempt,
            effectiveProxy,
            rawError: rawError || '',
            persistDiffs,
            syncTaskUsage,
            syncEphemeral,
          })
          return
        }
      }
    }

    if (!ok && rawError && !record.mask_persistence) record.error = rawError
    syncTaskUsage(ok ? 'completed' : 'failed', true)
    persistDiffs()
    if (record.mask_persistence) {
      syncEphemeral(ok ? null : rawError)
      runner.finalizeTask(record, ok ? 'completed' : 'failed', {
        error: ok ? null : UNREDACTED_ERR,
        effectiveProxy,
      })
      return
    }
    runner.finalizeTask(record, ok ? 'completed' : 'failed', {
      error: ok ? null : rawError,
      effectiveProxy,
    })
  }

  return {
    state,
    tracker,
    getRuntimeConflict: () => runtimeConflict,
    getStderr: () => rawStderr,
    pushStderrLine,
    bindConversationId,
    syncEphemeral,
    syncTaskUsage,
    syncRecordFromStream,
    persistDiffs,
    finalizeSettled,
  }
}
