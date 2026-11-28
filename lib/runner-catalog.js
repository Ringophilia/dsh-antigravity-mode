/**
 * Model catalog refresh, CLI health check, and initial model selection / fallback for `AntigravityRunner`.
 */
import { resolveAgyBinary, resolveProxyEnv } from './agy-env.js'
import { buildDiagnosticHint as buildHint } from './agy-process.js'
import { groupModelFamilies, isOrchestratorSlug, parseModelsOutput, resolveCliModelAndEffort } from './model-catalog.js'
import { classifyConnectivityFailure } from './reliability.js'

export async function refreshRunnerModels(runner) {
  if (runner.inflightModels) return runner.inflightModels
  const op = (async () => {
    const defaults = runner.configStore.getDefaults()
    const binary = resolveAgyBinary(defaults.cliPath)
    if (!binary) {
      runner.modelsCache = {
        rawModels: [],
        families: [],
        updatedAt: new Date().toISOString(),
        error: '未找到 agy.exe，请先安装 Antigravity CLI 或配置 cliPath。',
        errorCode: null,
        connectivityKind: null,
        hint: '请先安装 Antigravity CLI 或在配置中设置 cliPath。',
      }
      return runner.modelsCache
    }

    const { env, effectiveProxy, proxyMeta } = await resolveProxyEnv(process.env, {
      proxyUrl: defaults.proxyUrl,
      autoClashProxy: defaults.autoClashProxy,
      portProbe: runner.portProbe || undefined,
      clashDetector: runner.clashDetector || undefined,
      probeConfigured: true,
    })

    if (proxyMeta?.unreachable) {
      const conn = classifyConnectivityFailure({ proxyMeta, effectiveProxy })
      runner.modelsCache = {
        ...runner.modelsCache,
        updatedAt: new Date().toISOString(),
        error: conn.hint,
        errorCode: 'CONNECTIVITY_ERROR',
        connectivityKind: conn.kind,
        effectiveProxy,
        proxyMeta,
        hint: conn.hint,
      }
      return runner.modelsCache
    }

    try {
      const res = await runner.runQuickCli(binary, ['models'], env, 25000)
      if (res.exitCode !== 0) {
        const errText = (res.stderr || res.stdout || `agy models exited ${res.exitCode}`).trim()
        const conn = classifyConnectivityFailure({
          error: errText,
          stderrLines: [res.stderr, res.stdout].filter(Boolean),
          effectiveProxy,
          proxyMeta,
        })
        runner.modelsCache = {
          ...runner.modelsCache,
          updatedAt: new Date().toISOString(),
          error: errText,
          errorCode: conn.isConnectivity ? 'CONNECTIVITY_ERROR' : null,
          connectivityKind: conn.isConnectivity ? conn.kind : null,
          effectiveProxy,
          proxyMeta,
          hint: conn.isConnectivity ? conn.hint : buildHint(res.stderr, [res.stdout], effectiveProxy, proxyMeta),
        }
        return runner.modelsCache
      }
      const rawModels = parseModelsOutput(res.stdout)
      runner.modelsCache = {
        rawModels,
        families: groupModelFamilies(rawModels),
        updatedAt: new Date().toISOString(),
        error: null,
        errorCode: null,
        connectivityKind: null,
        effectiveProxy,
        proxyMeta,
        hint: null,
      }
      return runner.modelsCache
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err)
      const conn = classifyConnectivityFailure({
        error: errText,
        effectiveProxy,
        proxyMeta,
      })
      runner.modelsCache = {
        ...runner.modelsCache,
        updatedAt: new Date().toISOString(),
        error: errText,
        errorCode: conn.isConnectivity ? 'CONNECTIVITY_ERROR' : null,
        connectivityKind: conn.isConnectivity ? conn.kind : null,
        effectiveProxy,
        proxyMeta,
        hint: conn.isConnectivity ? conn.hint : buildHint(errText, [], effectiveProxy, proxyMeta),
      }
      return runner.modelsCache
    }
  })().finally(() => {
    runner.inflightModels = null
  })
  runner.inflightModels = op
  return op
}

export async function getRunnerModels(runner, { forceRefresh = false } = {}) {
  if (forceRefresh) return runner.refreshModels()
  if (runner.modelsCache.rawModels.length === 0) {
    if (!runner.modelsCache.updatedAt) return runner.refreshModels()
    const lastTs = Date.parse(runner.modelsCache.updatedAt)
    if (!Number.isFinite(lastTs) || Date.now() - lastTs >= 5000) {
      return runner.refreshModels()
    }
  }
  return runner.modelsCache
}

export async function runRunnerHealthCheck(runner, { includeModels = true } = {}) {
  const defaults = runner.configStore.getDefaults()
  const binary = resolveAgyBinary(defaults.cliPath)
  const { env, effectiveProxy, proxyMeta } = await resolveProxyEnv(process.env, {
    proxyUrl: defaults.proxyUrl,
    autoClashProxy: defaults.autoClashProxy,
    portProbe: runner.portProbe || undefined,
    clashDetector: runner.clashDetector || undefined,
    probeConfigured: true,
  })
  const report = {
    ok: false,
    agy_found: Boolean(binary),
    agy_path: binary,
    agy_version: null,
    effective_proxy: effectiveProxy,
    running_tasks: runner.processes.size,
    queued_tasks: runner.locks.queue.length,
  }
  if (!binary) {
    report.error = '未找到 agy.exe'
    report.hint = '请先安装 Antigravity CLI 或在配置中设置 cliPath。'
    runner.healthCache = report
    return report
  }
  if (runner.healthCache?.agy_version && runner.healthCache.agy_path === binary) {
    report.agy_version = runner.healthCache.agy_version
  } else {
    try {
      const ver = await runner.runQuickCli(binary, ['--version'], env, 10000)
      if (ver.exitCode !== 0) {
        report.error = (ver.stderr || ver.stdout).trim() || `agy --version exited ${ver.exitCode}`
        report.hint = buildHint(report.error, [], effectiveProxy, proxyMeta)
        runner.healthCache = report
        return report
      }
      report.agy_version = ver.stdout.trim() || ver.stderr.trim()
    } catch (err) {
      report.error = err instanceof Error ? err.message : String(err)
      report.hint = buildHint(report.error, [], effectiveProxy, proxyMeta)
      runner.healthCache = report
      return report
    }
  }
  if (includeModels) {
    const catalog = await runner.getModels({ forceRefresh: runner.modelsCache.rawModels.length === 0 })
    report.models_count = catalog.rawModels.length
    if (catalog.error) {
      report.error = catalog.error
      if (catalog.hint) report.hint = catalog.hint
      runner.healthCache = report
      return report
    }
  }
  report.ok = true
  runner.healthCache = report
  return report
}

export async function resolveInitialModelSelection(runner, {
  model,
  effort,
  orchestratorPlanner,
  orchestratorExecutor,
  sessionCfg,
}) {
  let catalog = await runner.getModels()
  const isCatalogMissing = (c) => Boolean(c?.error) || !Array.isArray(c?.rawModels) || c.rawModels.length === 0

  if (isCatalogMissing(catalog)) {
    if (catalog.errorCode !== 'CONNECTIVITY_ERROR') {
      catalog = await runner.refreshModels()
    } else if (catalog.updatedAt) {
      const ageMs = Date.now() - Date.parse(catalog.updatedAt)
      if (!Number.isFinite(ageMs) || ageMs > 200) {
        catalog = await runner.refreshModels()
      }
    }
  }

  const catalogUnavailable = isCatalogMissing(catalog)
  const catalogConnectivityError = Boolean(catalogUnavailable && catalog.errorCode === 'CONNECTIVITY_ERROR')

  const hasExplicitModel = typeof model === 'string' && model.trim().length > 0
  const requestedEffort = effort !== undefined ? String(effort).trim() : (hasExplicitModel ? '' : sessionCfg.effort)
  const allowSessionOrch = !hasExplicitModel || isOrchestratorSlug(model)
  const requestedPlanner = orchestratorPlanner !== undefined
    ? String(orchestratorPlanner).trim()
    : (allowSessionOrch ? sessionCfg.orchestratorPlanner : '')
  const requestedExecutor = orchestratorExecutor !== undefined
    ? String(orchestratorExecutor).trim()
    : (allowSessionOrch ? sessionCfg.orchestratorExecutor : '')
  const requestedSelection = {
    modelFamily: hasExplicitModel ? '' : sessionCfg.modelFamily,
    modelSlug: hasExplicitModel ? model.trim() : sessionCfg.modelSlug,
    effort: requestedEffort,
    orchestratorPlanner: requestedPlanner,
    orchestratorExecutor: requestedExecutor,
  }

  let resolvedCli = resolveCliModelAndEffort(requestedSelection, catalog.families || [])
  const originalRequestedModel = String(
    resolvedCli.model ||
    requestedSelection.modelSlug ||
    (requestedSelection.modelFamily && requestedSelection.modelFamily !== 'auto' ? requestedSelection.modelFamily : ''),
  ).trim()

  let initialModelFallback = null
  if (catalogUnavailable && !catalogConnectivityError && resolvedCli.model) {
    initialModelFallback = {
      requested_model: originalRequestedModel,
      requested_effort: resolvedCli.effort || requestedEffort || null,
      fallback_model: null,
      reason_code: 'catalog_fetch_failed',
      reason: `模型目录拉取失败（已刷新重试一次仍不可用），已从 "${originalRequestedModel}" 回落至 CLI 默认模型`,
    }
    resolvedCli = { model: undefined, effort: undefined, settings: null, orchestrator: null }
  }

  return {
    catalog,
    requestedSelection,
    resolvedCli,
    originalRequestedModel,
    initialModelFallback,
    catalogConnectivityError,
  }
}
