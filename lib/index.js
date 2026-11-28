/**
 * Host Cordis plugin entry for `dsh-antigravity-mode`.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigStore } from './config-store.js'
import { AntigravityRunner } from './agy-runner.js'
import { registerHttpApi } from './http-api.js'
import { AntigravityJobBridge } from './job-bridge.js'
import { PurgePipeline } from './purge/index.js'
import { AntigravityQuestionBridge } from './question-bridge.js'
import { QuotaService } from './quota-service.js'

const SAFE_TASK_ID_RE = /^[a-zA-Z0-9_-]+$/

export const name = 'dsh-antigravity-mode'
export const inject = []

export function createAntigravityService({ stateDir, quotaService, retryConfig, portProbe, clashDetector } = {}) {
  const configStore = new ConfigStore(stateDir)
  const runner = new AntigravityRunner(configStore, {
    stateDir: configStore.stateDir,
    retryConfig,
    portProbe,
    clashDetector,
  })
  const quota = quotaService || new QuotaService(configStore)
  const purge = new PurgePipeline({ stateDir: configStore.stateDir, runner, configStore })
  const jobBridge = new AntigravityJobBridge()
  const questionBridge = new AntigravityQuestionBridge()
  runner.setQuestionBridge(questionBridge)

  const buildBaseState = async (sessionId = '', { lightweight = false } = {}) => {
    const catalog = lightweight ? runner.modelsCache : await runner.getModels()
    const activeTasks = runner.getActiveTasksForSession(sessionId)
    const activeTask = activeTasks[0] || null
    const concurrency = runner.getSessionConcurrency(sessionId)
    const lastTaskId = configStore.getLastTaskId(sessionId)
    const lastTask = !activeTask && lastTaskId
      ? runner.getTaskSnapshot({ taskId: lastTaskId, dshSessionId: sessionId, maxSteps: 100, maxResponseChars: 1000 })
      : null
    return {
      ok: true,
      defaults: configStore.getDefaults(),
      effective: configStore.getSessionConfig(sessionId),
      hasSessionOverride: configStore.hasSessionOverride(sessionId),
      families: catalog.families,
      rawModels: catalog.rawModels,
      modelsUpdatedAt: catalog.updatedAt,
      modelsError: catalog.error,
      modelsHint: catalog.hint || null,
      quota: quota.getCached(),
      purge: purge.getConfig(sessionId),
      purgeVault: purge.vaultInfo(sessionId).session,
      activeSessionId: sessionId || null,
      sessionStats: sessionId ? runner.getUsageStats(sessionId) : null,
      globalStats: runner.getUsageStats(),
      health: runner.healthCache,
      boundConversationId: configStore.getBoundConversation(sessionId),
      lastTaskId,
      concurrency,
      activeTasks,
      activeTask,
      lastTask,
      pendingQuestions: questionBridge.getPendingQuestionsForSession(sessionId),
    }
  }

  return {
    configStore,
    runner,
    quotaService: quota,
    purge,
    jobBridge,
    questionBridge,
    getState: buildBaseState,
    async getDashboardData(sessionId = '', { lightweight = false } = {}) {
      if (!lightweight) {
        if (!runner.healthCache) await runner.healthCheck({ includeModels: true })
        if (!quota.getCached().updatedAt) await quota.getQuota()
      }
      const base = await buildBaseState(sessionId, { lightweight })
      return {
        ...base,
        recentTasks: runner.listTasks({ limit: 40 }),
      }
    },
    getTaskSnapshot({ taskId = '', sessionId = '' } = {}) {
      return runner.getTaskSnapshot({ taskId, dshSessionId: sessionId })
    },
    async refreshAll(sessionId = '') {
      try { await runner.healthCheck({ includeModels: true }) } catch { /* captured in cache */ }
      try { await quota.getQuota({ forceRefresh: true }) } catch { /* captured in cache */ }
      const base = await buildBaseState(sessionId)
      return {
        ...base,
        recentTasks: runner.listTasks({ limit: 40 }),
      }
    },
    async updateConfig({ scope = 'session', sessionId = '', patch = {} } = {}) {
      return configStore.updateConfig({ scope, sessionId, patch })
    },
    readOutput(taskId, maxChars = 60000) {
      const res = runner.outputStore.readTaskOutput(taskId, maxChars)
      if (res && !res.ok) {
        const cleanId = String(taskId || '').trim()
        const rec = cleanId ? runner.tasks.get(cleanId) : null
        if (rec && (rec.status === 'running' || rec.status === 'queued')) {
          return { ok: false, pending: true, error: '任务执行中，完成后将生成完整输出文件', path: res.path }
        }
      }
      return res
    },
    readDiff(taskId, filePath = '') {
      return runner.readTaskDiff(taskId, filePath)
    },
    readStepDiff(taskId, stepIndex) {
      return runner.readStepDiff(taskId, stepIndex)
    },
    openOutputFile(taskId) {
      const cleanId = String(taskId || '').trim()
      if (!SAFE_TASK_ID_RE.test(cleanId)) return { ok: false, error: 'Invalid task_id' }
      const target = join(runner.outputStore.outputsDir, `${cleanId}.md`)
      if (!existsSync(target)) {
        const rec = runner.tasks.get(cleanId)
        if (rec && (rec.status === 'running' || rec.status === 'queued')) {
          return { ok: false, pending: true, error: '任务执行中，完成后将生成完整输出文件', path: target }
        }
        return { ok: false, error: 'Output log file not found', path: target }
      }
      try {
        if (process.platform === 'win32') {
          const child = spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', windowsHide: true })
          child.unref()
        } else if (process.platform === 'darwin') {
          const child = spawn('open', [target], { detached: true, stdio: 'ignore' })
          child.unref()
        } else {
          const child = spawn('xdg-open', [target], { detached: true, stdio: 'ignore' })
          child.unref()
        }
        return { ok: true, path: target }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), path: target }
      }
    },
    async dispose() {
      questionBridge.dispose()
      await jobBridge.dispose()
      await runner.dispose()
      if (quota.inflight) {
        let timer = null
        try {
          await Promise.race([
            Promise.allSettled([quota.inflight]),
            new Promise((resolve) => {
              timer = setTimeout(resolve, 2000)
              if (typeof timer.unref === 'function') timer.unref()
            }),
          ])
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
    },
  }
}

export function apply(ctx, config = {}) {
  const service = createAntigravityService({ stateDir: config.stateDir })
  service.questionBridge.attachHostContext(ctx)
  ctx.provide('antigravityMode', service)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => service.dispose(), 'dsh-antigravity-mode: dispose')
  }

  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (host) => {
        host.effect(() => registerHttpApi(host, service), 'dsh-antigravity-mode: http api')
      })
    } else if (ctx.webServer) {
      ctx.effect(() => registerHttpApi(ctx, service), 'dsh-antigravity-mode: http api')
    }
  } catch (err) {
    ctx.logger?.warn?.('dsh-antigravity-mode: failed to mount webServer route: %s', err?.message || String(err))
  }

  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['subprocess'], (host) => {
        service.runner.setSubprocessRuntime(host.subprocess)
        host.effect(() => () => {
          service.runner.setSubprocessRuntime(null)
        }, 'dsh-antigravity-mode: subprocess runtime')
      })
    } else if (ctx.subprocess) {
      service.runner.setSubprocessRuntime(ctx.subprocess)
      ctx.effect(() => () => {
        service.runner.setSubprocessRuntime(null)
      }, 'dsh-antigravity-mode: subprocess runtime')
    }
  } catch (err) {
    ctx.logger?.warn?.('dsh-antigravity-mode: failed to attach subprocess runtime: %s', err?.message || String(err))
  }

  void (async () => {
    try { await service.runner.healthCheck({ includeModels: true }) } catch { /* ignore */ }
    try { await service.quotaService.getQuota() } catch { /* ignore */ }
  })()
  ctx.logger?.info?.('dsh-antigravity-mode: host service ready')
}

export default { name, inject, apply }
