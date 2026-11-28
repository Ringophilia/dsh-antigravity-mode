/**
 * Subprocess recovery helpers for `AntigravityRunner`:
 * connectivity backoff/reprobe, CLI print-timeout reclassification, and model fallback.
 */
import { isOrchestratorSlug, resolveCliModelAndEffort } from './model-catalog.js'
import {
  buildConnectivityDiagnostic,
  buildPrintTimeoutDiagnostic,
  isEffortUnsupportedError,
  isModelSelectionError,
  sleepCancelable,
} from './reliability.js'

export const DEFAULT_CONNECTIVITY_BACKOFF_MS = [1500, 3000, 5000, 8000, 12000]

export function resolveRetryPolicy(runner) {
  const cfg = runner?.retryConfig && typeof runner.retryConfig === 'object' ? runner.retryConfig : {}
  const maxConnectivityRetries = Number.isFinite(Number(cfg.maxConnectivityRetries))
    ? Math.max(0, Math.round(Number(cfg.maxConnectivityRetries)))
    : 5
  const backoffMs = Array.isArray(cfg.backoffMs) && cfg.backoffMs.length > 0
    ? cfg.backoffMs.map((n) => Math.max(0, Math.round(Number(n) || 0)))
    : DEFAULT_CONNECTIVITY_BACKOFF_MS
  return { maxConnectivityRetries, backoffMs }
}

/**
 * Finalize a task that failed due to proxy/network/gateway-5xx connectivity loss.
 * Keeps persisted error/hint safe even when `mask_persistence` is true.
 */
export function finalizeConnectivityFailure(runner, {
  record,
  connInfo,
  attempts = 0,
  effectiveProxy = null,
  rawError = '',
  persistDiffs = null,
  syncTaskUsage = null,
  syncEphemeral = null,
}) {
  record.error_code = 'CONNECTIVITY_ERROR'
  record.cli_status = record.cli_status || 'CONNECTIVITY_ERROR'
  record.hint = connInfo.hint
  record.retry_attempts = attempts
  delete record.retrying_connection
  record.connectivity_failure = {
    kind: connInfo.kind,
    attempts,
    expected_proxy: connInfo.expected_proxy,
    expected_port: connInfo.expected_port,
    effective_proxy: effectiveProxy || null,
    reason: connInfo.hint,
  }

  syncTaskUsage?.('failed', true)
  persistDiffs?.()

  const retrySuffix = attempts > 0 ? `（已自动重试 ${attempts} 次）` : ''
  const safeErr = `连接失败：${connInfo.hint}${retrySuffix}`

  if (record.mask_persistence) {
    syncEphemeral?.(rawError || safeErr)
    record.stderr_tail = []
    runner.finalizeTask(record, 'failed', { error: safeErr, effectiveProxy })
    return
  }

  const combinedErr = rawError ? `${safeErr} [${rawError}]` : safeErr
  runner.finalizeTask(record, 'failed', { error: combinedErr, effectiveProxy })
}

/**
 * Finalize a task interrupted by `agy` print timeout / `DEADLINE_EXCEEDED`.
 * Preserves pre-timeout response, steps, diffs, and usage as `partial` (when data exists) or `failed`.
 */
export function finalizePrintTimeout(runner, {
  record,
  timeoutInfo,
  timeoutSeconds = 0,
  effectiveProxy = null,
  hasPartialData = false,
  persistDiffs = null,
  syncTaskUsage = null,
  syncEphemeral = null,
}) {
  const finalStatus = hasPartialData ? 'partial' : 'failed'
  record.cli_status = timeoutInfo.cliStatus || 'DEADLINE_EXCEEDED'
  record.error_code = 'PRINT_TIMEOUT'
  record.truncated_by_timeout = true
  record.partial = true
  record.partial_reason = 'timeout'
  delete record.retrying_connection

  const diag = buildPrintTimeoutDiagnostic({
    cliStatus: record.cli_status,
    durationText: timeoutInfo.durationText,
    timeoutSeconds,
    shortError: timeoutInfo.shortError,
    maskPersistence: Boolean(record.mask_persistence),
  })
  record.hint = diag.hint

  syncTaskUsage?.(finalStatus, true)
  persistDiffs?.()
  if (record.mask_persistence) {
    record.stderr_tail = []
    syncEphemeral?.(timeoutInfo.shortError || diag.safeMessage)
  }

  runner.appendLifecycle(record, 'print_timeout', {
    status: finalStatus,
    cli_status: record.cli_status,
    has_partial_data: hasPartialData,
  })
  runner.finalizeTask(record, finalStatus, { error: diag.error, effectiveProxy })
}

/**
 * Schedule a cancelable backoff retry that re-probes proxy settings on wake-up.
 */
export function scheduleConnectivityRetry(runner, {
  record,
  launchParams,
  connInfo,
  connectivityAttempt = 0,
  maxRetries = 5,
  backoffMs = DEFAULT_CONNECTIVITY_BACKOFF_MS,
}) {
  if (runner.disposed || runner.canceledIds.has(record.task_id) || connectivityAttempt >= maxRetries) {
    return false
  }
  const nextAttempt = connectivityAttempt + 1
  const delayMs = backoffMs[Math.min(connectivityAttempt, backoffMs.length - 1)] ?? 1500

  record.retrying_connection = {
    attempt: nextAttempt,
    max_retries: maxRetries,
    delay_ms: delayMs,
    kind: connInfo.kind,
    target_proxy: connInfo.expected_proxy,
    reason: connInfo.hint,
  }
  record.retry_attempts = nextAttempt
  record.error = null
  record.stderr_tail = []
  record.cli_status = null
  record.exit_code = undefined
  record.updated_at = new Date().toISOString()
  runner.appendLifecycle(record, 'retrying_connection', {
    attempt: nextAttempt,
    max_retries: maxRetries,
    delay_ms: delayMs,
    kind: connInfo.kind,
    target_proxy: connInfo.expected_proxy,
  })
  runner.emitTaskEvent(record.task_id, { type: 'retrying_connection', record })
  runner.saveTasks()

  const sleep = sleepCancelable(delayMs)
  const retryHandle = {
    terminate: () => {
      sleep.cancel()
      return Promise.resolve()
    },
    stop: () => sleep.cancel(),
  }
  runner.processes.set(record.task_id, retryHandle)

  void sleep.promise.then(({ canceled }) => {
    if (runner.processes.get(record.task_id) === retryHandle) {
      runner.processes.delete(record.task_id)
    }
    if (canceled || runner.disposed || runner.canceledIds.has(record.task_id)) {
      if (!runner.isTerminalStatus(record.status)) {
        runner.finalizeTask(record, 'canceled')
      }
      return
    }
    runner.launchProcess({
      ...launchParams,
      connectivityAttempt: nextAttempt,
      lastConnFailureKind: connInfo.kind,
    })
  })
  return true
}

/**
 * Recover from unsupported `--effort`, stale/unknown model slugs (via catalog refresh + retry),
 * or fall back to CLI default model when the model remains unavailable.
 */
export async function tryRecoverModelOrFallback(runner, {
  record,
  launchParams,
  errSummary,
  proxyMeta = null,
  effectiveProxy = null,
  hasSubstantiveProgress = false,
}) {
  if (runner.disposed || runner.canceledIds.has(record.task_id)) {
    return { handled: 'none' }
  }

  if (record.effort && !launchParams.retriedWithoutEffort && isEffortUnsupportedError(errSummary)) {
    record.effort = null
    record.error = null
    record.usage = null
    record.stderr_tail = []
    record.cli_status = null
    record.exit_code = undefined
    record.updated_at = new Date().toISOString()
    runner.launchProcess({
      ...launchParams,
      retriedWithoutEffort: true,
    })
    return { handled: 'retry_model' }
  }

  if (!isModelSelectionError(errSummary)) {
    return { handled: 'none' }
  }

  let freshCatalog = null
  try {
    freshCatalog = await runner.refreshModels()
  } catch {
    freshCatalog = null
  }
  if (runner.disposed || runner.canceledIds.has(record.task_id)) {
    return { handled: 'none' }
  }

  if (freshCatalog?.errorCode === 'CONNECTIVITY_ERROR' && !hasSubstantiveProgress) {
    const diag = buildConnectivityDiagnostic({
      kind: freshCatalog.connectivityKind || 'connectivity_error',
      effectiveProxy: freshCatalog.effectiveProxy ?? effectiveProxy,
      proxyMeta: freshCatalog.proxyMeta || proxyMeta,
    })
    return {
      handled: 'connectivity_retry',
      connInfo: {
        isConnectivity: true,
        errorCode: 'CONNECTIVITY_ERROR',
        expectedProxy: diag.expected_proxy,
        expectedPort: diag.expected_port,
        ...diag,
      },
    }
  }

  const families = Array.isArray(freshCatalog?.families) ? freshCatalog.families : []
  const rawModels = Array.isArray(freshCatalog?.rawModels) ? freshCatalog.rawModels : []

  if (record.model && !launchParams.retriedModelResolve && rawModels.length > 0) {
    const requestedSelection = launchParams.requestedSelection
    const baseSelection = requestedSelection && typeof requestedSelection === 'object'
      ? { ...requestedSelection, effort: isOrchestratorSlug(record.model) ? '' : requestedSelection.effort }
      : { modelFamily: '', modelSlug: record.model, effort: '' }
    const reResolved = resolveCliModelAndEffort(baseSelection, families)
    const nextModel = String(reResolved?.model || '').trim()

    const liveSlugs = new Set(rawModels.map((m) => String(m.slug || '').trim().toLowerCase()))
    const liveLabels = new Set(rawModels.map((m) => String(m.label || '').trim().toLowerCase()))
    const isRecognizedLive = (val) => {
      const low = String(val || '').trim().toLowerCase()
      return Boolean(low) && (liveSlugs.has(low) || liveLabels.has(low))
    }

    if (nextModel && isRecognizedLive(nextModel)) {
      record.model = nextModel
      record.effort = reResolved.effort || null
      if (reResolved.orchestrator) record.orchestrator = reResolved.orchestrator
      record.error = null
      record.usage = null
      record.stderr_tail = []
      record.cli_status = null
      record.exit_code = undefined
      record.updated_at = new Date().toISOString()
      runner.launchProcess({
        ...launchParams,
        cliSettings: reResolved.settings || launchParams.cliSettings || null,
        retriedWithoutEffort: true,
        retriedModelResolve: true,
      })
      return { handled: 'retry_model' }
    }
  }

  if (!launchParams.retriedDefaultModel && (record.model || record.effort)) {
    const fromModel = launchParams.originalRequestedModel || record.model || '(unknown)'
    const catalogUnavailable = Boolean(freshCatalog?.error) || rawModels.length === 0
    const reasonCode = catalogUnavailable ? 'catalog_fetch_failed' : 'unknown_model'
    const reason = reasonCode === 'catalog_fetch_failed'
      ? `模型目录拉取失败（刷新重试后仍不可用），已从 "${fromModel}" 回落至 CLI 默认模型`
      : `模型 "${fromModel}" 未被识别（刷新目录并重试后仍不可用），已回落至 CLI 默认模型`

    record.model_fallback = {
      requested_model: fromModel,
      ...(record.model && record.model !== fromModel ? { retried_model: record.model } : {}),
      fallback_model: null,
      reason_code: reasonCode,
      reason,
    }
    record.model = null
    record.effort = null
    delete record.orchestrator
    record.error = null
    record.usage = null
    record.stderr_tail = []
    record.cli_status = null
    record.exit_code = undefined
    record.updated_at = new Date().toISOString()
    runner.appendLifecycle(record, 'model_fallback', {
      from: fromModel,
      to: 'cli_default',
      reason_code: reasonCode,
    })
    runner.emitTaskEvent(record.task_id, { type: 'model_fallback', record })
    runner.launchProcess({
      ...launchParams,
      cliSettings: null,
      needsCatalogRefreshOnReconnect: false,
      retriedWithoutEffort: true,
      retriedModelResolve: true,
      retriedDefaultModel: true,
    })
    return { handled: 'fallback_default' }
  }

  return { handled: 'none' }
}
