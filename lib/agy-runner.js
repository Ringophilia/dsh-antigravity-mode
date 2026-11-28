/**
 * Antigravity CLI (`agy`) subprocess runner, model catalog cache, concurrency scheduler, and task registry.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dshHomeDir, normalizePermissionMode, resolveAgyBinary } from './agy-env.js'
import { buildAgyArgs, buildDiagnosticHint as buildHint, execQuickCli, terminateChildTree } from './agy-process.js'
import { probeAcpSupport } from './acp-transport.js'
import { DiffStore } from './diff-store.js'
import { computeUsageStats, loadTasksFile, OutputStore, saveTasksFile } from './output-store.js'
import { getRunnerModels, refreshRunnerModels, resolveInitialModelSelection, runRunnerHealthCheck } from './runner-catalog.js'
import { launchTaskProcess } from './runner-process.js'
import {
  getActiveRunnerTasks,
  listRunnerTasks,
  normalizeEphemeralDiffEntry,
  readRunnerStepDiff,
  readRunnerTaskDiff,
  setBoundedMapEntry,
} from './runner-queries.js'
import { buildTaskSnapshot } from './stream-parser.js'
import { formatRelFilePath, isOrchSliceSession, TaskLockRegistry } from './task-locks.js'
import { detectPartialReason, isZeroUsage, normalizeRawUsage, resolveTasksUsageMap } from './usage-stats.js'

export { buildAgyArgs }

const MAX_WAIT_CAP = 300

export class AntigravityRunner {
  constructor(configStore, {
    stateDir = join(dshHomeDir(), 'antigravity-mode'),
    outputStore,
    retryConfig = null,
    portProbe = null,
    clashDetector = null,
    questionBridge = null,
  } = {}) {
    this.configStore = configStore
    this.stateDir = stateDir
    this.tasksFile = join(stateDir, 'tasks.json')
    this.outputStore = outputStore || new OutputStore(stateDir)
    this.diffStore = new DiffStore(stateDir)
    this.tasks = new Map()
    this.processes = new Map()
    this.waiters = new Map()
    this.canceledIds = new Set()
    this.activeTrackers = new Map()
    this.ephemeralOutputs = new Map()
    this.ephemeralDiffs = new Map()
    this.taskListeners = new Map()
    this.subprocessRuntime = null
    this.questionBridge = questionBridge || null
    this.acpSupportCache = new Map()
    this.retryConfig = retryConfig
    this.portProbe = typeof portProbe === 'function' ? portProbe : null
    this.clashDetector = typeof clashDetector === 'function' ? clashDetector : null
    this.locks = new TaskLockRegistry()
    this.modelsCache = { rawModels: [], families: [], updatedAt: null, error: null, errorCode: null }
    this.healthCache = null
    this.inflightModels = null
    this.startSeq = 0
    this.disposed = false
    loadTasksFile(this.tasksFile, this.tasks)
  }

  setEphemeralOutput(taskId, data) {
    setBoundedMapEntry(this.ephemeralOutputs, taskId, data, 50)
  }

  getEphemeralOutput(taskId) {
    if (!taskId) return null
    return this.ephemeralOutputs.get(taskId) || null
  }

  setEphemeralDiffs(taskId, files, steps = []) {
    setBoundedMapEntry(this.ephemeralDiffs, taskId, normalizeEphemeralDiffEntry(files, steps), 50)
  }

  hasActiveTaskForSession(dshSessionId) {
    return Boolean(this.locks.hasActiveTaskForSession(this.tasks, dshSessionId))
  }

  getSessionConcurrency(dshSessionId = '') {
    const cfg = this.configStore.getSessionConfig(dshSessionId)
    return this.locks.getSessionStats(dshSessionId, cfg.maxConcurrentTasks || 3)
  }

  readTaskDiff(taskId, filePath = '') {
    return readRunnerTaskDiff(this, taskId, filePath)
  }

  readStepDiff(taskId, stepIndex) {
    return readRunnerStepDiff(this, taskId, stepIndex)
  }

  saveTasks() {
    saveTasksFile(this.tasksFile, this.tasks, this.processes)
  }

  setSubprocessRuntime(runtime) {
    this.subprocessRuntime = runtime || null
  }

  setQuestionBridge(bridge) {
    this.questionBridge = bridge || null
  }

  checkAcpSupport(binary, env) {
    return probeAcpSupport(this, binary, env)
  }

  isTerminalStatus(status) {
    return status === 'completed' || status === 'failed' || status === 'partial' || status === 'canceled' || status === 'interrupted'
  }

  appendLifecycle(record, type, extra = {}) {
    if (!record) return
    if (!Array.isArray(record.lifecycle_events)) record.lifecycle_events = []
    record.lifecycle_events.push({ type, at: new Date().toISOString(), ...extra })
    if (record.lifecycle_events.length > 20) {
      record.lifecycle_events = record.lifecycle_events.slice(-20)
    }
  }

  onTaskEvent(taskId, listener) {
    if (!taskId || typeof listener !== 'function') return () => {}
    let set = this.taskListeners.get(taskId)
    if (!set) {
      set = new Set()
      this.taskListeners.set(taskId, set)
    }
    set.add(listener)
    return () => {
      const cur = this.taskListeners.get(taskId)
      if (!cur) return
      cur.delete(listener)
      if (cur.size === 0) this.taskListeners.delete(taskId)
    }
  }

  emitTaskEvent(taskId, event) {
    const set = this.taskListeners.get(taskId)
    if (!set || set.size === 0) return
    for (const fn of [...set]) {
      try { fn(event) } catch { /* contained listener */ }
    }
  }

  notifyDone(taskId) {
    const set = this.waiters.get(taskId)
    if (!set) return
    this.waiters.delete(taskId)
    for (const resolve of set) resolve()
  }

  drainQueue() {
    if (this.disposed) return
    const promoted = this.locks.drainQueue((entry) => {
      const sid = entry.sessionKey === '__global__' ? '' : entry.sessionKey
      return this.configStore.getSessionConfig(sid).maxConcurrentTasks || 3
    })
    if (promoted.length > 0) {
      for (const entry of promoted) {
        if (this.canceledIds.has(entry.taskId)) {
          this.finalizeTask(entry.record, 'canceled')
          continue
        }
        const now = new Date().toISOString()
        entry.record.status = 'running'
        entry.record.started_at = now
        entry.record.started_seq = ++this.startSeq
        delete entry.record.queue_position
        delete entry.record.queued_reason
        delete entry.record.conflicting_files
        delete entry.record.blocked_by_task_ids
        entry.record.updated_at = now
        this.appendLifecycle(entry.record, 'started', { from: 'queued' })
        entry.launchFn()
        this.emitTaskEvent(entry.taskId, { type: 'started', record: entry.record, wasQueued: true })
      }
      this.saveTasks()
    }
    for (const item of this.locks.queue) {
      if (item.record) {
        this.emitTaskEvent(item.taskId, { type: 'queued_update', record: item.record })
      }
    }
  }

  finalizeTask(record, status, { error = null, effectiveProxy = null } = {}) {
    if (!record || this.isTerminalStatus(record.status)) return false
    record.status = status
    delete record.queue_position
    delete record.queued_reason
    delete record.waiting_for_tree
    delete record.pending_question
    if (error) record.error = error
    if (record.mask_persistence) {
      if (record.error_code !== 'CONNECTIVITY_ERROR' && record.error_code !== 'PRINT_TIMEOUT') {
        record.hint = null
      }
    } else if ((status === 'failed' || status === 'partial') && !record.hint) {
      record.hint = buildHint(record.error, record.stderr_tail, effectiveProxy)
    }
    if (record.usage && typeof record.usage === 'object') {
      const norm = normalizeRawUsage(record.usage)
      if (!norm) {
        record.usage = null
      } else if (status !== 'completed') {
        if (isZeroUsage(norm)) {
          record.usage = null
        } else {
          record.usage = {
            ...norm,
            ...(record.usage.scope ? { scope: record.usage.scope } : {}),
            ...(record.usage.upstream_cumulative ? { upstream_cumulative: record.usage.upstream_cumulative } : {}),
            partial: true,
            partial_reason: detectPartialReason(record, status) || status,
          }
        }
      }
    }
    const now = new Date().toISOString()
    record.completed_at = now
    record.updated_at = now
    this.appendLifecycle(record, 'finished', { status })
    this.activeTrackers.delete(record.task_id)
    this.locks.release({
      taskId: record.task_id,
      dshSessionId: record.dsh_session_id || '',
      originSessionId: record.origin_session_id || '',
      conversationId: record.conversation_id || '',
    })
    try {
      const writtenPath = this.outputStore.writeTaskOutput(record)
      if (writtenPath) record.full_output_path = writtenPath
    } catch { /* non-fatal output log error */ }
    this.saveTasks()
    this.notifyDone(record.task_id)
    this.emitTaskEvent(record.task_id, { type: 'settled', record })
    this.taskListeners.delete(record.task_id)
    this.drainQueue()
    return true
  }

  waitForTaskSettled(taskId, signal) {
    const record = this.tasks.get(taskId)
    if (!record || (record.status !== 'running' && record.status !== 'queued')) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        const set = this.waiters.get(taskId)
        if (set) set.delete(finish)
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = () => finish()
      if (signal) {
        if (signal.aborted) { finish(); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      let set = this.waiters.get(taskId)
      if (!set) {
        set = new Set()
        this.waiters.set(taskId, set)
      }
      set.add(finish)
      if (this.isTerminalStatus(record.status)) finish()
    })
  }

  waitForTask(taskId, waitSeconds, signal) {
    const record = this.tasks.get(taskId)
    if (!record || (record.status !== 'running' && record.status !== 'queued') || waitSeconds <= 0) {
      return Promise.resolve()
    }
    const boundedMs = Math.min(waitSeconds, MAX_WAIT_CAP) * 1000
    return new Promise((resolve) => {
      let settled = false
      let timer = null
      const finish = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        const set = this.waiters.get(taskId)
        if (set) set.delete(finish)
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = () => finish()
      if (signal) {
        if (signal.aborted) { finish(); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      let set = this.waiters.get(taskId)
      if (!set) {
        set = new Set()
        this.waiters.set(taskId, set)
      }
      set.add(finish)
      timer = setTimeout(finish, boundedMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
  }

  snapshot(record, opts = {}) {
    const resolvedUsage = opts.resolvedUsage !== undefined
      ? opts.resolvedUsage
      : (record?.task_id ? (resolveTasksUsageMap(this.tasks.values()).get(record.task_id) ?? null) : record?.usage)
    if (opts.includeEphemeral && record?.mask_persistence) {
      const eph = this.getEphemeralOutput(record.task_id)
      const view = {
        ...record,
        ...(eph ? {
          response: eph.response || '',
          steps: eph.steps || record.steps,
          file_changes: eph.file_changes || [],
          error: eph.error || null,
          stderr_tail: eph.stderr_tail || [],
        } : {}),
      }
      return buildTaskSnapshot(view, { ...opts, resolvedUsage })
    }
    return buildTaskSnapshot(record, { ...opts, resolvedUsage })
  }

  runQuickCli(binary, args, env, timeoutMs = 15000) {
    return execQuickCli(binary, args, env, timeoutMs)
  }

  refreshModels() {
    return refreshRunnerModels(this)
  }

  getModels(opts = {}) {
    return getRunnerModels(this, opts)
  }

  healthCheck(opts = {}) {
    return runRunnerHealthCheck(this, opts)
  }

  async startTask({
    taskId: providedTaskId = '',
    prompt,
    workspace,
    dshSessionId = '',
    originSessionId = '',
    permissionMode,
    model,
    effort,
    orchestratorPlanner,
    orchestratorExecutor,
    agent = '',
    addDirs = [],
    attachedFiles = [],
    targetFiles = [],
    onFileConflict = '',
    maxConcurrency,
    conversationId = '',
    newConversation = false,
    parentTaskId = '',
    timeoutSeconds,
    waitSeconds,
    disableSlashCommands = false,
    interactiveQuestions = true,
    maskPersistence = false,
    promptPreview = '',
    diffRedactor = null,
    purgeQuestionCodec = null,
    includeEphemeral = false,
    signal,
  }) {
    if (!prompt || !String(prompt).trim()) throw new Error('`prompt` must not be empty.')
    const targetWorkspace = String(workspace || '').trim() || process.cwd()
    if (!existsSync(targetWorkspace) || !statSync(targetWorkspace).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${targetWorkspace}`)
    }
    const isSlice = isOrchSliceSession(dshSessionId)
    const cfgSessionId = isSlice ? (originSessionId || '') : dshSessionId
    const sessionCfg = this.configStore.getSessionConfig(cfgSessionId)
    const binary = resolveAgyBinary(sessionCfg.cliPath)
    if (!binary) throw new Error('Antigravity CLI (`agy`) 未找到，请先安装或设置 cliPath。')

    let effectiveConvId = String(conversationId || '').trim()
    if (!effectiveConvId && !newConversation && dshSessionId && !isSlice) {
      const sessionBusy = this.locks.hasActiveOrQueuedForSession(dshSessionId)
      const bound = this.configStore.getBoundConversation(dshSessionId) || ''
      if (!sessionBusy && bound && !this.locks.isConversationBusy(bound)) {
        effectiveConvId = bound
      }
    }

    const effectiveLimit = maxConcurrency !== undefined
      ? Math.max(1, Math.min(8, Math.round(Number(maxConcurrency) || 3)))
      : (sessionCfg.maxConcurrentTasks || 3)
    const effectiveConflictPolicy = onFileConflict === 'error' || onFileConflict === 'queue'
      ? onFileConflict
      : (sessionCfg.fileConflictPolicy || 'queue')

    const taskId = String(providedTaskId || '').trim() || randomUUID().replace(/-/g, '').slice(0, 12)
    let record = null

    try {
      const resolvedMode = normalizePermissionMode(permissionMode || sessionCfg.permissionMode, 'yolo')
      const {
        requestedSelection,
        resolvedCli,
        originalRequestedModel,
        initialModelFallback,
        catalogConnectivityError,
      } = await resolveInitialModelSelection(this, {
        model,
        effort,
        orchestratorPlanner,
        orchestratorExecutor,
        sessionCfg,
      })
      const effectiveTimeout = timeoutSeconds !== undefined
        ? Math.max(0, Math.round(timeoutSeconds))
        : (sessionCfg.defaultTimeoutSeconds ?? 3600)
      const effectiveWait = waitSeconds !== undefined
        ? Math.max(0, Math.min(MAX_WAIT_CAP, Number(waitSeconds)))
        : sessionCfg.defaultWaitSeconds

      const cleanTargetLabels = Array.isArray(targetFiles)
        ? targetFiles.map((f) => formatRelFilePath(targetWorkspace, f)).filter(Boolean)
        : []

      const now = new Date().toISOString()
      const previewRaw = String(prompt).trim().replace(/[\r\n]+/g, ' ')
      record = {
        task_id: taskId,
        dsh_session_id: dshSessionId || null,
        ...(originSessionId ? { origin_session_id: originSessionId } : {}),
        parent_task_id: parentTaskId || null,
        workspace: targetWorkspace,
        prompt_preview: maskPersistence
          ? (promptPreview || '[未脱敏直通 · 提示词未落盘]')
          : (previewRaw.length > 160 ? `${previewRaw.slice(0, 157)}...` : previewRaw),
        ...(maskPersistence ? { mask_persistence: true } : {}),
        permission_mode: resolvedMode,
        model: resolvedCli.model || null,
        effort: resolvedCli.effort || null,
        ...(resolvedCli.orchestrator ? { orchestrator: resolvedCli.orchestrator } : {}),
        ...(initialModelFallback ? { model_fallback: initialModelFallback } : {}),
        conversation_id: effectiveConvId || null,
        ...(effectiveConvId || parentTaskId ? { is_continuation: true } : {}),
        attached_files: Array.isArray(attachedFiles) ? attachedFiles : [],
        ...(!maskPersistence && cleanTargetLabels.length > 0 ? { target_files: cleanTargetLabels } : {}),
        file_changes: [],
        full_output_path: null,
        status: 'running',
        cli_status: null,
        response: '',
        error: null,
        hint: null,
        usage: null,
        steps: [],
        stderr_tail: [],
        lifecycle_events: [],
        created_at: now,
        updated_at: now,
      }
      if (initialModelFallback) {
        this.appendLifecycle(record, 'model_fallback', {
          from: initialModelFallback.requested_model,
          to: 'cli_default',
          reason_code: initialModelFallback.reason_code,
        })
      }

      const launchPayload = {
        record,
        binary,
        prompt: String(prompt),
        agent: String(agent || '').trim(),
        addDirs,
        timeoutSeconds: effectiveTimeout,
        disableSlashCommands,
        interactiveQuestions,
        sessionCfg,
        cliSettings: resolvedCli.settings || null,
        requestedSelection,
        originalRequestedModel,
        needsCatalogRefreshOnReconnect: catalogConnectivityError,
        retriedDefaultModel: Boolean(initialModelFallback),
        diffRedactor: typeof diffRedactor === 'function' ? diffRedactor : null,
        purgeQuestionCodec: purgeQuestionCodec || null,
      }

      const lease = this.locks.acquireOrEnqueue({
        taskId,
        dshSessionId,
        originSessionId,
        conversationId: effectiveConvId,
        workspace: targetWorkspace,
        targetFiles,
        readOnly: resolvedMode === 'plan',
        maxConcurrency: effectiveLimit,
        conflictPolicy: effectiveConflictPolicy,
        record,
        launchFn: () => this.launchProcess(launchPayload),
      })

      if (lease.state === 'queued') {
        record.status = 'queued'
        record.queue_position = lease.queuePosition
        record.queued_reason = lease.reason
        if (!maskPersistence && lease.conflictingFiles.length > 0) {
          record.conflicting_files = lease.conflictingFiles
          record.blocked_by_task_ids = lease.holderTaskIds
        }
        this.appendLifecycle(record, 'queued', { queue_position: lease.queuePosition, reason: lease.reason })
        this.tasks.set(taskId, record)
        if (dshSessionId && !isSlice) this.configStore.bindConversation(dshSessionId, effectiveConvId || null, taskId)
        this.saveTasks()
      } else {
        record.started_at = now
        record.started_seq = ++this.startSeq
        this.appendLifecycle(record, 'started', { from: 'immediate' })
        this.tasks.set(taskId, record)
        if (dshSessionId && !isSlice) this.configStore.bindConversation(dshSessionId, effectiveConvId || null, taskId)
        this.saveTasks()
        this.launchProcess(launchPayload)
      }

      if (effectiveWait > 0) await this.waitForTask(taskId, effectiveWait, signal)
      return this.snapshot(record, { includeEphemeral })
    } catch (err) {
      if (!record || err?.code === 'FILE_CONFLICT' || err?.code === 'CONVERSATION_TASK_ACTIVE') {
        this.locks.release({ taskId, dshSessionId, originSessionId, conversationId: effectiveConvId })
        if (record) this.tasks.delete(taskId)
      }
      throw err
    }
  }

  launchProcess(params) {
    launchTaskProcess(this, params)
  }

  async getTask({ taskId = '', dshSessionId = '', waitSeconds = 0, includeSteps = true, maxResponseChars = 30000, includeEphemeral = false, signal } = {}) {
    let targetId = String(taskId || '').trim()
    if (!targetId && dshSessionId) targetId = this.configStore.getLastTaskId(dshSessionId) || ''
    const record = targetId ? this.tasks.get(targetId) : null
    if (!record) throw new Error(targetId ? `Unknown task_id: ${targetId}` : 'No task found for this session.')
    const rawWait = Number(waitSeconds)
    const waitVal = Number.isFinite(rawWait) ? Math.max(0, Math.min(MAX_WAIT_CAP, rawWait)) : 0
    if ((record.status === 'running' || record.status === 'queued') && waitVal > 0) {
      await this.waitForTask(record.task_id, waitVal, signal)
    }
    return this.snapshot(record, { includeSteps, maxResponseChars, includeEphemeral })
  }

  async cancelTask({ taskId = '', dshSessionId = '' } = {}) {
    let targetId = String(taskId || '').trim()
    if (!targetId && dshSessionId) targetId = this.configStore.getLastTaskId(dshSessionId) || ''
    const record = targetId ? this.tasks.get(targetId) : null
    if (!record) throw new Error(targetId ? `Unknown task_id: ${targetId}` : 'No task found to cancel.')
    if (record.status !== 'running' && record.status !== 'queued') {
      return this.snapshot(record, { includeSteps: false, maxResponseChars: 2000 })
    }

    this.canceledIds.add(record.task_id)
    this.questionBridge?.cancelTaskQuestions?.(record.task_id)
    if (record.status === 'queued') {
      this.locks.cancelQueued(record.task_id)
      this.finalizeTask(record, 'canceled')
      return this.snapshot(record, { includeSteps: false, maxResponseChars: 2000 })
    }

    const proc = this.processes.get(record.task_id)
    if (proc) {
      if (typeof proc.terminate === 'function') await proc.terminate()
      else await terminateChildTree(proc)
    }
    if (!this.isTerminalStatus(record.status)) this.finalizeTask(record, 'canceled')
    return this.snapshot(record, { includeSteps: false, maxResponseChars: 2000 })
  }

  listTasks(opts = {}) {
    return listRunnerTasks(this, opts)
  }

  getActiveTasksForSession(dshSessionId = '', opts = {}) {
    return getActiveRunnerTasks(this, dshSessionId, opts)
  }

  getActiveTaskForSession(dshSessionId) {
    const active = this.getActiveTasksForSession(dshSessionId, { maxSteps: 100, maxResponseChars: 1000 })
    return active[0] || null
  }

  getTaskSnapshot({ taskId = '', dshSessionId = '', maxSteps = 100, maxResponseChars = 12000 } = {}) {
    const cleanId = String(taskId || '').trim()
    if (cleanId) {
      const record = this.tasks.get(cleanId)
      return record ? this.snapshot(record, { includeSteps: true, maxSteps, maxResponseChars }) : null
    }
    return this.getActiveTaskForSession(dshSessionId)
  }

  getUsageStats(dshSessionId = '') {
    return computeUsageStats(this.tasks.values(), dshSessionId)
  }

  async dispose() {
    this.disposed = true
    while (this.locks.queue.length > 0) {
      const entry = this.locks.queue.shift()
      if (entry?.taskId) this.canceledIds.add(entry.taskId)
      if (entry?.record && !this.isTerminalStatus(entry.record.status)) {
        this.finalizeTask(entry.record, 'canceled')
      }
    }
    const procs = [...this.processes.entries()]
    this.processes.clear()
    const termOps = []
    for (const [taskId, proc] of procs) {
      this.canceledIds.add(taskId)
      try { proc?.stop?.() } catch { /* ignore */ }
      termOps.push(
        Promise.resolve().then(() =>
          typeof proc?.terminate === 'function' ? proc.terminate() : terminateChildTree(proc),
        ),
      )
    }
    if (termOps.length > 0) {
      let timer = null
      try {
        await Promise.race([
          Promise.allSettled(termOps),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 3000)
            if (typeof timer.unref === 'function') timer.unref()
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    for (const task of this.tasks.values()) {
      if (task && !this.isTerminalStatus(task.status)) {
        this.finalizeTask(task, 'canceled')
      }
    }
    for (const set of this.waiters.values()) {
      for (const resolve of set) resolve()
    }
    this.waiters.clear()
    this.taskListeners.clear()
    this.activeTrackers.clear()
    if (this.inflightModels) {
      let timer = null
      try {
        await Promise.race([
          Promise.allSettled([this.inflightModels]),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 2000)
            if (typeof timer.unref === 'function') timer.unref()
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }
}
