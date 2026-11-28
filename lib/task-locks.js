/**
 * Multi-agent session concurrency scheduler, conversation locks, and
 * workspace+file write-conflict locks for Antigravity task dispatch.
 */
import { isAbsolute, relative, resolve } from 'node:path'

export function isOrchSliceSession(sessionId) {
  return String(sessionId || '').startsWith('orch:')
}

/**
 * Canonical workspace+file key so concurrent tasks in different workspaces
 * (or touching different files in the same workspace) never collide.
 */
export function normalizeWorkspaceFileKey(workspace, filePath) {
  const cleanFile = String(filePath || '').trim()
  if (!cleanFile) return ''
  const ws = String(workspace || '').trim() || process.cwd()
  const abs = isAbsolute(cleanFile) ? resolve(cleanFile) : resolve(ws, cleanFile)
  const norm = abs.replace(/\\/g, '/')
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

/** Human-readable workspace-relative path using forward slashes. */
export function formatRelFilePath(workspace, filePath) {
  const cleanFile = String(filePath || '').trim()
  if (!cleanFile) return ''
  const ws = String(workspace || '').trim() || process.cwd()
  const abs = isAbsolute(cleanFile) ? resolve(cleanFile) : resolve(ws, cleanFile)
  const rel = relative(resolve(ws), abs).replace(/\\/g, '/')
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel
  if (rel === '') return '.'
  return abs.replace(/\\/g, '/')
}

export class TaskLockRegistry {
  constructor() {
    this.activeSessionTasks = new Map() // Map<sessionKey, Set<taskId>>
    this.taskSessionKeys = new Map() // Map<taskId, sessionKey>
    this.activeConversationTasks = new Map() // Map<conversationId, taskId>
    this.activeFileLocks = new Map() // Map<canonicalFileKey, { taskId, workspace, relPath }>
    this.taskFileKeys = new Map() // Map<taskId, Set<canonicalFileKey>>
    this.queue = [] // FIFO queue of waiting task entries
  }

  sessionKeyFor({ dshSessionId = '', originSessionId = '' } = {}) {
    return String(originSessionId || dshSessionId || '__global__').trim() || '__global__'
  }

  activeCountForSession(sessionKey) {
    const key = String(sessionKey || '__global__').trim() || '__global__'
    return this.activeSessionTasks.get(key)?.size || 0
  }

  queuedCountForSession(sessionKey) {
    const key = String(sessionKey || '__global__').trim() || '__global__'
    let count = 0
    for (const item of this.queue) {
      if (item.sessionKey === key) count += 1
    }
    return count
  }

  getSessionStats(sessionKey, limit = 3) {
    const key = this.sessionKeyFor({ dshSessionId: sessionKey })
    return {
      running: this.activeCountForSession(key),
      queued: this.queuedCountForSession(key),
      limit: Math.max(1, Number(limit) || 3),
    }
  }

  hasActiveTaskForSession(tasksMap, dshSessionId) {
    const key = String(dshSessionId || '').trim()
    if (!key) return null
    const activeSet = this.activeSessionTasks.get(key)
    if (activeSet && activeSet.size > 0) {
      for (const tid of activeSet) {
        const rec = tasksMap?.get?.(tid)
        if (!rec || rec.status === 'running') return tid
        activeSet.delete(tid)
      }
      if (activeSet.size === 0) this.activeSessionTasks.delete(key)
    }
    if (tasksMap) {
      for (const task of tasksMap.values()) {
        if (task && task.status === 'running' && (task.dsh_session_id === key || task.origin_session_id === key)) {
          return task.task_id
        }
      }
    }
    return null
  }

  hasActiveOrQueuedForSession(dshSessionId) {
    const key = String(dshSessionId || '').trim()
    if (!key) return false
    if (this.activeCountForSession(key) > 0) return true
    return this.queuedCountForSession(key) > 0
  }

  isConversationBusy(conversationId) {
    const cid = String(conversationId || '').trim()
    if (!cid) return false
    if (this.activeConversationTasks.has(cid)) return true
    return this.queue.some((item) => item.conversationId === cid)
  }

  getConversationHolder(conversationId) {
    const cid = String(conversationId || '').trim()
    if (!cid) return null
    if (this.activeConversationTasks.has(cid)) return this.activeConversationTasks.get(cid)
    const queued = this.queue.find((item) => item.conversationId === cid)
    return queued ? queued.taskId : null
  }

  normalizeTargets(workspace, targetFiles, readOnly) {
    if (readOnly || !Array.isArray(targetFiles) || targetFiles.length === 0) return []
    const seen = new Set()
    const out = []
    for (const raw of targetFiles) {
      const key = normalizeWorkspaceFileKey(workspace, raw)
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push({ key, relPath: formatRelFilePath(workspace, raw) })
    }
    return out
  }

  findFileConflicts(normalizedTargets, excludeTaskId = '', priorQueuedKeys = null) {
    const conflictingFiles = []
    const holderSet = new Set()
    for (const target of normalizedTargets) {
      const active = this.activeFileLocks.get(target.key)
      if (active && active.taskId !== excludeTaskId) {
        conflictingFiles.push(target.relPath)
        holderSet.add(active.taskId)
        continue
      }
      if (priorQueuedKeys && priorQueuedKeys.has(target.key)) {
        const queued = priorQueuedKeys.get(target.key)
        if (queued && queued.taskId !== excludeTaskId) {
          conflictingFiles.push(target.relPath)
          holderSet.add(queued.taskId)
        }
      }
    }
    return { conflictingFiles, holderTaskIds: [...holderSet] }
  }

  claimResources({ taskId, sessionKey, conversationId = '', normalizedTargets = [] }) {
    let set = this.activeSessionTasks.get(sessionKey)
    if (!set) {
      set = new Set()
      this.activeSessionTasks.set(sessionKey, set)
    }
    set.add(taskId)
    this.taskSessionKeys.set(taskId, sessionKey)

    if (conversationId) {
      this.activeConversationTasks.set(conversationId, taskId)
    }
    if (normalizedTargets.length > 0) {
      let fileSet = this.taskFileKeys.get(taskId)
      if (!fileSet) {
        fileSet = new Set()
        this.taskFileKeys.set(taskId, fileSet)
      }
      for (const target of normalizedTargets) {
        this.activeFileLocks.set(target.key, {
          taskId,
          workspace: '',
          relPath: target.relPath,
        })
        fileSet.add(target.key)
      }
    }
  }

  refreshQueuePositions() {
    const countsBySession = new Map()
    for (const item of this.queue) {
      const pos = (countsBySession.get(item.sessionKey) || 0) + 1
      countsBySession.set(item.sessionKey, pos)
      if (item.record) {
        item.record.queue_position = pos
      }
    }
  }

  acquireOrEnqueue({
    taskId,
    dshSessionId = '',
    originSessionId = '',
    conversationId = '',
    workspace = '',
    targetFiles = [],
    readOnly = false,
    maxConcurrency = 3,
    conflictPolicy = 'queue',
    record = null,
    launchFn = null,
  }) {
    const cleanConv = String(conversationId || '').trim()
    if (cleanConv) {
      const holder = this.getConversationHolder(cleanConv)
      if (holder && holder !== taskId) {
        const err = new Error(`Antigravity 会话 ${cleanConv} 正被任务（${holder}）占用，请等待其结束后再继续。`)
        err.code = 'CONVERSATION_TASK_ACTIVE'
        err.activeTaskId = holder
        throw err
      }
    }

    const sessionKey = this.sessionKeyFor({ dshSessionId, originSessionId })
    const normalizedTargets = this.normalizeTargets(workspace, targetFiles, readOnly)

    const priorQueuedKeys = new Map()
    for (const item of this.queue) {
      if (item.readOnly) continue
      for (const target of item.normalizedTargets) {
        if (!priorQueuedKeys.has(target.key)) {
          priorQueuedKeys.set(target.key, { taskId: item.taskId, relPath: target.relPath })
        }
      }
    }

    const { conflictingFiles, holderTaskIds } = this.findFileConflicts(normalizedTargets, taskId, priorQueuedKeys)
    if (conflictingFiles.length > 0) {
      if (conflictPolicy === 'error') {
        const err = new Error(
          `工作区文件写冲突：${conflictingFiles.join('、')} 正被任务（${holderTaskIds.join('、')}）占用，请等待其完成或拆分为不同文件后再发起。`,
        )
        err.code = 'FILE_CONFLICT'
        err.conflictingFiles = conflictingFiles
        err.holderTaskIds = holderTaskIds
        throw err
      }
      this.queue.push({
        taskId,
        sessionKey,
        workspace,
        targetFiles,
        normalizedTargets,
        fileKeys: normalizedTargets.map((t) => t.key),
        conversationId: cleanConv,
        readOnly,
        record,
        launchFn,
      })
      this.refreshQueuePositions()
      return {
        state: 'queued',
        reason: 'file_conflict',
        sessionKey,
        queuePosition: this.queuedCountForSession(sessionKey),
        conflictingFiles,
        holderTaskIds,
      }
    }

    const limit = Math.max(1, Number(maxConcurrency) || 3)
    if (this.activeCountForSession(sessionKey) >= limit) {
      this.queue.push({
        taskId,
        sessionKey,
        workspace,
        targetFiles,
        normalizedTargets,
        fileKeys: normalizedTargets.map((t) => t.key),
        conversationId: cleanConv,
        readOnly,
        record,
        launchFn,
      })
      this.refreshQueuePositions()
      return {
        state: 'queued',
        reason: 'concurrency_limit',
        sessionKey,
        queuePosition: this.queuedCountForSession(sessionKey),
        conflictingFiles: [],
        holderTaskIds: [],
      }
    }

    this.claimResources({ taskId, sessionKey, conversationId: cleanConv, normalizedTargets })
    return { state: 'acquired', sessionKey }
  }

  bindConversation(taskId, conversationId) {
    const cid = String(conversationId || '').trim()
    if (!taskId || !cid) return
    const holder = this.activeConversationTasks.get(cid)
    if (!holder || holder === taskId) {
      this.activeConversationTasks.set(cid, taskId)
    }
  }

  claimRuntimeFile(taskId, workspace, absPath) {
    const key = normalizeWorkspaceFileKey(workspace, absPath)
    const relPath = formatRelFilePath(workspace, absPath)
    if (!key) return { ok: true, key: '', relPath }
    const holder = this.activeFileLocks.get(key)
    if (holder && holder.taskId !== taskId) {
      return { ok: false, key, relPath, holderTaskId: holder.taskId }
    }
    this.activeFileLocks.set(key, { taskId, workspace, relPath })
    let fileSet = this.taskFileKeys.get(taskId)
    if (!fileSet) {
      fileSet = new Set()
      this.taskFileKeys.set(taskId, fileSet)
    }
    fileSet.add(key)
    return { ok: true, key, relPath }
  }

  cancelQueued(taskId) {
    const idx = this.queue.findIndex((item) => item.taskId === taskId)
    if (idx === -1) return null
    const [removed] = this.queue.splice(idx, 1)
    this.refreshQueuePositions()
    return removed
  }

  release({ taskId, dshSessionId = '', originSessionId = '', conversationId = '' } = {}) {
    if (taskId) {
      const mappedKey = this.taskSessionKeys.get(taskId)
      if (mappedKey) {
        const set = this.activeSessionTasks.get(mappedKey)
        if (set) {
          set.delete(taskId)
          if (set.size === 0) this.activeSessionTasks.delete(mappedKey)
        }
        this.taskSessionKeys.delete(taskId)
      }
      const fileSet = this.taskFileKeys.get(taskId)
      if (fileSet) {
        for (const fKey of fileSet) {
          const lock = this.activeFileLocks.get(fKey)
          if (lock && lock.taskId === taskId) this.activeFileLocks.delete(fKey)
        }
        this.taskFileKeys.delete(taskId)
      }
      for (const [sid, set] of this.activeSessionTasks.entries()) {
        if (set.has(taskId)) {
          set.delete(taskId)
          if (set.size === 0) this.activeSessionTasks.delete(sid)
        }
      }
      for (const [cid, tid] of this.activeConversationTasks.entries()) {
        if (tid === taskId) this.activeConversationTasks.delete(cid)
      }
    }
    for (const sid of [dshSessionId, originSessionId]) {
      if (!sid) continue
      const set = this.activeSessionTasks.get(sid)
      if (set && taskId) {
        set.delete(taskId)
        if (set.size === 0) this.activeSessionTasks.delete(sid)
      }
    }
    if (conversationId && this.activeConversationTasks.get(conversationId) === taskId) {
      this.activeConversationTasks.delete(conversationId)
    }
  }

  drainQueue(getSessionLimit) {
    const promoted = []
    const blockedQueuedFileKeys = new Set()
    let idx = 0

    while (idx < this.queue.length) {
      const entry = this.queue[idx]
      const limit = Math.max(1, Number(typeof getSessionLimit === 'function' ? getSessionLimit(entry) : 3) || 3)
      const hasSlot = this.activeCountForSession(entry.sessionKey) < limit
      const convBusy = Boolean(entry.conversationId && this.activeConversationTasks.has(entry.conversationId))
      const fileBlocked = !entry.readOnly && entry.fileKeys.some((k) => this.activeFileLocks.has(k) || blockedQueuedFileKeys.has(k))

      if (hasSlot && !convBusy && !fileBlocked) {
        this.queue.splice(idx, 1)
        this.claimResources({
          taskId: entry.taskId,
          sessionKey: entry.sessionKey,
          conversationId: entry.conversationId,
          normalizedTargets: entry.normalizedTargets,
        })
        promoted.push(entry)
        continue
      }

      if (!entry.readOnly) {
        for (const k of entry.fileKeys) blockedQueuedFileKeys.add(k)
      }
      idx += 1
    }

    this.refreshQueuePositions()
    return promoted
  }
}
