/**
 * Subprocess launcher and live stream/conflict handler for `AntigravityRunner`.
 */
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { resolveProxyEnv } from './agy-env.js'
import { buildAgyArgs } from './agy-process.js'
import { redactDiffRecord } from './diff-store.js'
import { resolveCliModelAndEffort } from './model-catalog.js'
import { spawnManagedProcess } from './process-tree.js'
import {
  classifyConnectivityFailure,
  detectPrintTimeout,
  parseAgyErrorJson,
} from './reliability.js'
import {
  finalizeConnectivityFailure,
  finalizePrintTimeout,
  resolveRetryPolicy,
  scheduleConnectivityRetry,
  tryRecoverModelOrFallback,
} from './runner-recovery.js'
import { TaskActivityTracker } from './activity-tracker.js'
import {
  attachLineReader,
  createStreamState,
  currentResponseText,
  currentStepUsage,
  orderedSteps,
  parseNdjsonLine,
} from './stream-parser.js'
import { isOrchSliceSession } from './task-locks.js'
import { findPriorConversationBaseline, isZeroUsage, normalizeRawUsage, resolveLiveTaskUsage } from './usage-stats.js'

const UNREDACTED_ERR = 'Task failed (details omitted for unredacted dispatch)'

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

function redactStepsForRecord(steps, diffRedactor) {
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

function redactFileChangesForRecord(fileChanges, diffRedactor) {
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

export function launchTaskProcess(runner, launchParams) {
  const {
    record,
    binary,
    prompt,
    agent,
    addDirs,
    timeoutSeconds,
    disableSlashCommands,
    sessionCfg,
    cliSettings = null,
    requestedSelection = null,
    diffRedactor = null,
    retriedWithoutEffort = false,
    retriedModelResolve = false,
    retriedDefaultModel = false,
    connectivityAttempt = 0,
    lastConnFailureKind = '',
    needsCatalogRefreshOnReconnect = false,
    originalRequestedModel = '',
  } = launchParams

  const baseLaunchParams = {
    record,
    binary,
    prompt,
    agent,
    addDirs,
    timeoutSeconds,
    disableSlashCommands,
    sessionCfg,
    cliSettings,
    requestedSelection,
    diffRedactor,
    retriedWithoutEffort,
    retriedModelResolve,
    retriedDefaultModel,
    connectivityAttempt,
    lastConnFailureKind,
    needsCatalogRefreshOnReconnect,
    originalRequestedModel,
  }
  const { maxConnectivityRetries, backoffMs } = resolveRetryPolicy(runner)

  resolveProxyEnv(process.env, {
    proxyUrl: sessionCfg.proxyUrl,
    autoClashProxy: sessionCfg.autoClashProxy,
    portProbe: runner.portProbe || undefined,
    clashDetector: runner.clashDetector || undefined,
    probeConfigured: true,
  }).then(async ({ env, effectiveProxy, proxyMeta }) => {
    if (runner.disposed || runner.canceledIds.has(record.task_id)) {
      runner.finalizeTask(record, 'canceled')
      return
    }
    if (proxyMeta?.unreachable) {
      const connInfo = classifyConnectivityFailure({ proxyMeta, effectiveProxy })
      if (scheduleConnectivityRetry(runner, {
        record,
        launchParams: baseLaunchParams,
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
        rawError: `${connInfo.expected_proxy} unreachable`,
      })
      return
    }
    if (
      connectivityAttempt > 0 &&
      !effectiveProxy &&
      sessionCfg.autoClashProxy &&
      !proxyMeta?.disabled &&
      connectivityAttempt < maxConnectivityRetries &&
      lastConnFailureKind !== 'gateway_5xx'
    ) {
      const connInfo = classifyConnectivityFailure({
        errorCode: 'CONNECTIVITY_ERROR',
        proxyMeta: { ...proxyMeta, unreachable: true },
        effectiveProxy: null,
      })
      if (scheduleConnectivityRetry(runner, {
        record,
        launchParams: baseLaunchParams,
        connInfo,
        connectivityAttempt,
        maxRetries: maxConnectivityRetries,
        backoffMs,
      })) {
        return
      }
    }

    let activeCliSettings = cliSettings
    let activeNeedsCatalogRefresh = needsCatalogRefreshOnReconnect
    if (connectivityAttempt > 0 && effectiveProxy && activeNeedsCatalogRefresh) {
      activeNeedsCatalogRefresh = false
      try {
        const fresh = await runner.refreshModels()
        if (runner.disposed || runner.canceledIds.has(record.task_id)) {
          runner.finalizeTask(record, 'canceled')
          return
        }
        if (fresh?.rawModels?.length > 0 && requestedSelection) {
          const reResolved = resolveCliModelAndEffort(requestedSelection, fresh.families)
          record.model = reResolved.model || null
          record.effort = reResolved.effort || null
          if (reResolved.orchestrator) record.orchestrator = reResolved.orchestrator
          else delete record.orchestrator
          activeCliSettings = reResolved.settings || null
        }
      } catch { /* keep current selection if refresh throws */ }
    }
    delete record.retrying_connection

    const currentLaunchParams = {
      ...baseLaunchParams,
      cliSettings: activeCliSettings,
      needsCatalogRefreshOnReconnect: activeNeedsCatalogRefresh,
    }

    let settingsArg = activeCliSettings
    let tempSettingsPath = null
    if (activeCliSettings && process.platform === 'win32' && ['.cmd', '.bat'].includes(extname(binary).toLowerCase())) {
      mkdirSync(runner.stateDir, { recursive: true })
      tempSettingsPath = join(runner.stateDir, `tmp-settings-${record.task_id}.json`)
      writeFileSync(tempSettingsPath, JSON.stringify(activeCliSettings), 'utf8')
      settingsArg = tempSettingsPath
    }
    const cleanupTempSettings = () => {
      if (!tempSettingsPath) return
      const p = tempSettingsPath
      tempSettingsPath = null
      try { unlinkSync(p) } catch { /* ignore */ }
    }
    const args = buildAgyArgs({
      permissionMode: record.permission_mode,
      model: record.model || '',
      effort: record.effort || '',
      settings: settingsArg,
      agent,
      addDirs,
      conversationId: record.conversation_id || '',
      timeoutSeconds,
      disableSlashCommands,
    })
    const stdinPayload = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`
    const procHandle = spawnManagedProcess({
      binary,
      args,
      cwd: record.workspace,
      env,
      stdinPayload,
      subprocessRuntime: runner.subprocessRuntime,
    })
    runner.processes.set(record.task_id, procHandle)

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
          void procHandle.terminate()
        }
      },
    })
    runner.activeTrackers.set(record.task_id, tracker)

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

    if (procHandle.stdout) {
      procHandle.stdout.once('data', () => procHandle.onFirstOutput())
    }
    const flushOut = procHandle.stdout
      ? attachLineReader(procHandle.stdout, (line) => {
        const eventType = parseNdjsonLine(line, state, 100, tracker)
        if (state.conversationId && state.conversationId !== record.conversation_id) {
          record.conversation_id = state.conversationId
          runner.locks.bindConversation(record.task_id, state.conversationId)
          if (record.dsh_session_id && !isOrchSliceSession(record.dsh_session_id)) {
            runner.configStore.bindConversation(record.dsh_session_id, state.conversationId, record.task_id)
          }
        }
        if (eventType) {
          const rawSteps = orderedSteps(state, 100)
          const rawFileChanges = tracker.getFileChanges()
          const rawResp = currentResponseText(state)
          if (state.stepUsageByIndex.size > 0 || state.resultPayload?.usage) {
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
          const stepForEvent = (record.mask_persistence ? record.steps : rawSteps).at(-1) || null
          runner.emitTaskEvent(record.task_id, { type: 'step', record, step: stepForEvent })
        }
      })
      : () => {}
    const flushErr = procHandle.stderr
      ? attachLineReader(procHandle.stderr, (line) => {
        const cleaned = line.trim()
        if (!cleaned) return
        rawStderr.push(cleaned.slice(0, 500))
        if (rawStderr.length > 30) rawStderr = rawStderr.slice(-30)
        if (!record.mask_persistence) {
          record.stderr_tail.push(cleaned.slice(0, 500))
          if (record.stderr_tail.length > 30) record.stderr_tail = record.stderr_tail.slice(-30)
        }
      })
      : () => {}

    void procHandle.done.then(
      async ({ exitCode }) => {
        await procHandle.waitForTreeExit({
          onWaiting: (descendants) => {
            if (runner.isTerminalStatus(record.status)) return
            record.waiting_for_tree = true
            record.updated_at = new Date().toISOString()
            runner.appendLifecycle(record, 'waiting_tree', { descendant_count: descendants.length })
            runner.emitTaskEvent(record.task_id, {
              type: 'waiting_tree',
              record,
              descendantCount: descendants.length,
            })
          },
        })
        procHandle.stop?.()
        delete record.waiting_for_tree
        cleanupTempSettings()
        flushOut()
        flushErr()
        runner.processes.delete(record.task_id)
        record.exit_code = exitCode ?? -1
        const rawSteps = orderedSteps(state, 100)
        const rawFileChanges = tracker.getFileChanges()
        const rawResp = currentResponseText(state)
        if (record.mask_persistence) {
          record.steps = sanitizeStepsForDisk(rawSteps)
          record.file_changes = []
          record.response = ''
          record.stderr_tail = []
        } else {
          record.steps = redactStepsForRecord(rawSteps, diffRedactor)
          record.file_changes = redactFileChangesForRecord(rawFileChanges, diffRedactor)
          record.response = rawResp
        }
        if (state.conversationId) {
          record.conversation_id = state.conversationId
          runner.locks.bindConversation(record.task_id, state.conversationId)
          if (record.dsh_session_id && !isOrchSliceSession(record.dsh_session_id)) {
            runner.configStore.bindConversation(record.dsh_session_id, state.conversationId, record.task_id)
          }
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
          error: rawResErr,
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

        const ok = res
          ? (record.exit_code === 0 && (cliStatus === '' || cliStatus === 'SUCCESS'))
          : record.exit_code === 0
        const fallbackErr = res
          ? `agy exited with status=${cliStatus || 'unknown'}, code=${record.exit_code}`
          : (rawStderr.at(-1) || `agy process exited with code ${record.exit_code}`)
        const rawError = ok ? null : (rawResErr || fallbackErr)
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
            if (!hasSubstantiveProgress && scheduleConnectivityRetry(runner, {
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
      },
      (err) => {
        procHandle.stop?.()
        cleanupTempSettings()
        flushOut()
        flushErr()
        runner.processes.delete(record.task_id)
        const nextStatus = runner.canceledIds.has(record.task_id) ? 'canceled' : 'failed'
        const rawError = `${err?.name || 'Error'}: ${err?.message || String(err)}`
        if (nextStatus === 'failed' && !record.error && !record.mask_persistence) record.error = rawError
        syncTaskUsage(nextStatus, true)
        const diffs = tracker.getFileDiffs()
        const stepDiffs = tracker.getStepDiffs()
        if (record.mask_persistence) {
          runner.setEphemeralDiffs(record.task_id, diffs, stepDiffs)
          syncEphemeral(rawError)
          record.stderr_tail = []
          runner.finalizeTask(record, nextStatus, {
            error: nextStatus === 'canceled' ? null : UNREDACTED_ERR,
            effectiveProxy,
          })
          return
        }
        if (diffs.length > 0 || stepDiffs.length > 0) {
          const safeFiles = typeof diffRedactor === 'function' ? diffs.map((d) => redactDiffRecord(d, diffRedactor)) : diffs
          const safeSteps = typeof diffRedactor === 'function' ? stepDiffs.map((s) => redactDiffRecord(s, diffRedactor)) : stepDiffs
          try { runner.diffStore.writeTaskDiffs(record.task_id, safeFiles, safeSteps) } catch { /* non-fatal */ }
        }
        runner.finalizeTask(record, nextStatus, { error: rawError, effectiveProxy })
      },
    )
  }).catch((err) => {
    const rawError = err instanceof Error ? err.message : String(err)
    if (record.mask_persistence) {
      runner.setEphemeralOutput(record.task_id, {
        response: '',
        steps: [],
        file_changes: [],
        error: rawError,
        stderr_tail: [],
      })
      runner.finalizeTask(record, 'failed', { error: UNREDACTED_ERR })
      return
    }
    runner.finalizeTask(record, 'failed', { error: rawError })
  })
}
