/**
 * Subprocess launcher and transport selector (`acp` vs `stream-json`) for `AntigravityRunner`.
 */
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { launchAcpTaskProcess } from './acp-transport.js'
import { resolveProxyEnv } from './agy-env.js'
import { buildAgyArgs } from './agy-process.js'
import { isDefaultOrchestratorSettings, resolveCliModelAndEffort } from './model-catalog.js'
import { spawnManagedProcess } from './process-tree.js'
import { classifyConnectivityFailure } from './reliability.js'
import {
  finalizeConnectivityFailure,
  resolveRetryPolicy,
  scheduleConnectivityRetry,
} from './runner-recovery.js'
import { attachLineReader, parseNdjsonLine } from './stream-parser.js'
import {
  createTaskRuntimeBridge,
  sanitizeStepsForDisk,
  UNREDACTED_ERR,
} from './task-stream-context.js'

export { sanitizeStepsForDisk }

export function launchTaskProcess(runner, launchParams) {
  const {
    record,
    binary,
    prompt,
    agent,
    addDirs,
    timeoutSeconds,
    disableSlashCommands,
    interactiveQuestions = true,
    sessionCfg,
    cliSettings = null,
    requestedSelection = null,
    diffRedactor = null,
    purgeQuestionCodec = null,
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
    interactiveQuestions,
    sessionCfg,
    cliSettings,
    requestedSelection,
    diffRedactor,
    purgeQuestionCodec,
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

    const wantsInteractive = interactiveQuestions !== false && sessionCfg.interactiveQuestions !== false
    const needsCliSettings = Boolean(
      activeCliSettings && !isDefaultOrchestratorSettings(record.model, record.orchestrator, activeCliSettings),
    )
    const useAcp = Boolean(
      wantsInteractive
      && !needsCliSettings
      && !disableSlashCommands
      && await runner.checkAcpSupport(binary, env),
    )
    if (runner.disposed || runner.canceledIds.has(record.task_id)) {
      runner.finalizeTask(record, 'canceled')
      return
    }
    record.transport = useAcp ? 'acp' : 'stream-json'

    if (useAcp) {
      launchAcpTaskProcess(runner, {
        record,
        binary,
        prompt,
        agent,
        addDirs,
        timeoutSeconds,
        env,
        effectiveProxy,
        proxyMeta,
        diffRedactor,
        purgeQuestionCodec,
        currentLaunchParams,
        connectivityAttempt,
        maxConnectivityRetries,
        backoffMs,
      })
      return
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

    const bridge = createTaskRuntimeBridge(runner, {
      record,
      diffRedactor,
      onConflict: () => {
        void procHandle.terminate()
      },
    })

    if (procHandle.stdout) {
      procHandle.stdout.once('data', () => procHandle.onFirstOutput())
    }
    const flushOut = procHandle.stdout
      ? attachLineReader(procHandle.stdout, (line) => {
        const eventType = parseNdjsonLine(line, bridge.state, 100, bridge.tracker)
        if (bridge.state.conversationId) bridge.bindConversationId(bridge.state.conversationId)
        if (eventType) bridge.syncRecordFromStream({ emitStep: true })
      })
      : () => {}
    const flushErr = procHandle.stderr
      ? attachLineReader(procHandle.stderr, (line) => bridge.pushStderrLine(line))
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

        await bridge.finalizeSettled({
          exitCode,
          timeoutSeconds,
          effectiveProxy,
          proxyMeta,
          currentLaunchParams,
          connectivityAttempt,
          maxConnectivityRetries,
          backoffMs,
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
        bridge.syncTaskUsage(nextStatus, true)
        bridge.persistDiffs()
        if (record.mask_persistence) {
          bridge.syncEphemeral(rawError)
          record.stderr_tail = []
          runner.finalizeTask(record, nextStatus, {
            error: nextStatus === 'canceled' ? null : UNREDACTED_ERR,
            effectiveProxy,
          })
          return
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
