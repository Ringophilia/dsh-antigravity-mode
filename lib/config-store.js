/**
 * Persistent global defaults + per-session configuration & Antigravity conversation bindings.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir, normalizePermissionMode } from './agy-env.js'
import { PURGE_DEFAULTS, sanitizePurgeConfig } from './purge/config.js'

const MAX_SESSIONS = 200
export const CONFIG_SCHEMA_VERSION = 2

export const DEFAULT_CONFIG = Object.freeze({
  modelFamily: 'auto',
  modelSlug: '',
  effort: '',
  orchestratorPlanner: '',
  orchestratorExecutor: '',
  permissionMode: 'yolo',
  strictDelegation: false,
  delegateResearch: true,
  interactiveQuestions: true,
  maxConcurrentTasks: 3,
  fileConflictPolicy: 'queue',
  defaultWaitSeconds: 180,
  defaultTimeoutSeconds: 3600,
  eventNotifications: true,
  autoClashProxy: true,
  proxyUrl: '',
  cliPath: '',
  purge: Object.freeze({ ...PURGE_DEFAULTS }),
})

function sanitizePatch(patch = {}) {
  const out = {}
  if (typeof patch.modelFamily === 'string') out.modelFamily = patch.modelFamily.trim() || 'auto'
  if (typeof patch.modelSlug === 'string') out.modelSlug = patch.modelSlug.trim()
  if (typeof patch.effort === 'string') out.effort = patch.effort.trim().toLowerCase()
  if (typeof patch.orchestratorPlanner === 'string') out.orchestratorPlanner = patch.orchestratorPlanner.trim()
  if (typeof patch.orchestratorExecutor === 'string') out.orchestratorExecutor = patch.orchestratorExecutor.trim()
  if (typeof patch.permissionMode === 'string') {
    out.permissionMode = normalizePermissionMode(patch.permissionMode, 'yolo')
  }
  if (typeof patch.strictDelegation === 'boolean') out.strictDelegation = patch.strictDelegation
  if (typeof patch.delegateResearch === 'boolean') out.delegateResearch = patch.delegateResearch
  if (typeof patch.interactiveQuestions === 'boolean') out.interactiveQuestions = patch.interactiveQuestions
  if (typeof patch.maxConcurrentTasks === 'number' && Number.isFinite(patch.maxConcurrentTasks)) {
    out.maxConcurrentTasks = Math.max(1, Math.min(8, Math.round(patch.maxConcurrentTasks)))
  }
  if (typeof patch.fileConflictPolicy === 'string') {
    const policy = patch.fileConflictPolicy.trim().toLowerCase()
    if (policy === 'queue' || policy === 'error') out.fileConflictPolicy = policy
  }
  if (typeof patch.defaultWaitSeconds === 'number' && Number.isFinite(patch.defaultWaitSeconds)) {
    out.defaultWaitSeconds = Math.max(0, Math.min(300, Math.round(patch.defaultWaitSeconds)))
  }
  if (typeof patch.defaultTimeoutSeconds === 'number' && Number.isFinite(patch.defaultTimeoutSeconds)) {
    out.defaultTimeoutSeconds = Math.max(0, Math.round(patch.defaultTimeoutSeconds))
  }
  if (typeof patch.eventNotifications === 'boolean') out.eventNotifications = patch.eventNotifications
  if (typeof patch.autoClashProxy === 'boolean') out.autoClashProxy = patch.autoClashProxy
  if (typeof patch.proxyUrl === 'string') out.proxyUrl = patch.proxyUrl.trim()
  if (typeof patch.cliPath === 'string') out.cliPath = patch.cliPath.trim()
  if (patch.purge && typeof patch.purge === 'object') {
    const cleaned = sanitizePurgeConfig(patch.purge)
    if (Object.keys(cleaned).length > 0) out.purge = cleaned
  }
  return out
}

export class ConfigStore {
  constructor(stateDir = join(dshHomeDir(), 'antigravity-mode')) {
    this.stateDir = stateDir
    this.filePath = join(stateDir, 'settings.json')
    this.data = {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      defaults: { ...DEFAULT_CONFIG, purge: { ...PURGE_DEFAULTS } },
      sessions: {},
      meta: {},
    }
    this.load()
  }

  load() {
    if (!existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (!parsed || typeof parsed !== 'object') return
      const loadedVersion = Number(parsed.schemaVersion) || 1
      const patched = sanitizePatch(parsed.defaults || {})
      this.data.defaults = {
        ...DEFAULT_CONFIG,
        ...patched,
        purge: { ...PURGE_DEFAULTS, ...(patched.purge || {}) },
      }
      if (parsed.sessions && typeof parsed.sessions === 'object') {
        const nextSessions = {}
        for (const [sid, rawEntry] of Object.entries(parsed.sessions)) {
          if (!rawEntry || typeof rawEntry !== 'object') continue
          const entry = { ...rawEntry }
          if (rawEntry.purge && typeof rawEntry.purge === 'object') {
            const cleanedPurge = sanitizePurgeConfig(rawEntry.purge)
            if (Object.keys(cleanedPurge).length > 0) entry.purge = cleanedPurge
            else delete entry.purge
          }
          nextSessions[sid] = entry
        }
        this.data.sessions = nextSessions
      }

      if (loadedVersion < CONFIG_SCHEMA_VERSION) {
        const globalExplicit = Boolean(
          parsed.meta?.purgeDefaultExplicit === true ||
          parsed.defaults?.purge?.enabledExplicit === true ||
          parsed.defaults?.purgeExplicit === true,
        )
        if (!globalExplicit && this.data.defaults.purge.enabled === true) {
          this.data.defaults.purge.enabled = false
        }
        this.data.schemaVersion = CONFIG_SCHEMA_VERSION
        this.data.meta = {
          ...(parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {}),
          purgeDefaultMigratedAt: new Date().toISOString(),
          purgeDefaultExplicit: globalExplicit,
        }
        try { this.save() } catch { /* ignore migration save error */ }
      } else {
        this.data.schemaVersion = loadedVersion
        this.data.meta = parsed.meta && typeof parsed.meta === 'object' ? { ...parsed.meta } : {}
      }
    } catch { /* start clean on corrupt file */ }
  }

  save() {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const entries = Object.entries(this.data.sessions)
    if (entries.length > MAX_SESSIONS) {
      entries.sort((a, b) => String(a[1]?.updatedAt || '').localeCompare(String(b[1]?.updatedAt || '')))
      const keep = entries.slice(-MAX_SESSIONS)
      this.data.sessions = Object.fromEntries(keep)
    }
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    const raw = JSON.stringify(this.data, null, 2)
    writeFileSync(tmpPath, raw, 'utf8')
    try {
      renameSync(tmpPath, this.filePath)
    } catch {
      writeFileSync(this.filePath, raw, 'utf8')
      try { unlinkSync(tmpPath) } catch { /* ignore */ }
    }
  }

  getDefaults() {
    return { ...this.data.defaults, purge: { ...(this.data.defaults.purge || PURGE_DEFAULTS) } }
  }

  hasSessionOverride(sessionId) {
    if (!sessionId) return false
    const entry = this.data.sessions[sessionId]
    if (!entry) return false
    return (
      entry.modelFamily !== undefined ||
      entry.modelSlug !== undefined ||
      entry.effort !== undefined ||
      entry.orchestratorPlanner !== undefined ||
      entry.orchestratorExecutor !== undefined ||
      entry.permissionMode !== undefined ||
      entry.strictDelegation !== undefined ||
      entry.delegateResearch !== undefined ||
      entry.interactiveQuestions !== undefined ||
      entry.maxConcurrentTasks !== undefined ||
      entry.fileConflictPolicy !== undefined ||
      entry.defaultTimeoutSeconds !== undefined ||
      entry.eventNotifications !== undefined ||
      entry.purge !== undefined
    )
  }

  getSessionConfig(sessionId) {
    const base = this.getDefaults()
    if (!sessionId) return base
    const entry = this.data.sessions[sessionId]
    if (!entry) return base
    return {
      ...base,
      ...(entry.modelFamily !== undefined ? { modelFamily: entry.modelFamily } : {}),
      ...(entry.modelSlug !== undefined ? { modelSlug: entry.modelSlug } : {}),
      ...(entry.effort !== undefined ? { effort: entry.effort } : {}),
      ...(entry.orchestratorPlanner !== undefined ? { orchestratorPlanner: entry.orchestratorPlanner } : {}),
      ...(entry.orchestratorExecutor !== undefined ? { orchestratorExecutor: entry.orchestratorExecutor } : {}),
      ...(entry.permissionMode !== undefined ? { permissionMode: entry.permissionMode } : {}),
      ...(entry.strictDelegation !== undefined ? { strictDelegation: entry.strictDelegation } : {}),
      ...(entry.delegateResearch !== undefined ? { delegateResearch: entry.delegateResearch } : {}),
      ...(entry.interactiveQuestions !== undefined ? { interactiveQuestions: entry.interactiveQuestions } : {}),
      ...(entry.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: entry.maxConcurrentTasks } : {}),
      ...(entry.fileConflictPolicy !== undefined ? { fileConflictPolicy: entry.fileConflictPolicy } : {}),
      ...(entry.defaultTimeoutSeconds !== undefined ? { defaultTimeoutSeconds: entry.defaultTimeoutSeconds } : {}),
      ...(entry.eventNotifications !== undefined ? { eventNotifications: entry.eventNotifications } : {}),
      ...(entry.purge !== undefined ? { purge: { ...base.purge, ...entry.purge } } : {}),
    }
  }

  updateConfig({ scope = 'session', sessionId = '', patch = {} } = {}) {
    const cleaned = sanitizePatch(patch)
    this.data.schemaVersion = CONFIG_SCHEMA_VERSION
    if (cleaned.purge) {
      const basePurge = scope === 'global' || !sessionId
        ? (this.data.defaults.purge || PURGE_DEFAULTS)
        : (this.data.sessions[sessionId]?.purge || {})
      cleaned.purge = { ...basePurge, ...cleaned.purge }
    }
    if (scope === 'global' || !sessionId) {
      this.data.defaults = { ...this.data.defaults, ...cleaned }
      if (patch?.purge && typeof patch.purge.enabled === 'boolean') {
        this.data.meta = { ...(this.data.meta || {}), purgeDefaultExplicit: true }
      }
      if (sessionId && this.data.sessions[sessionId]) {
        const current = { ...this.data.sessions[sessionId] }
        for (const key of Object.keys(cleaned)) delete current[key]
        current.updatedAt = new Date().toISOString()
        this.data.sessions[sessionId] = current
      }
    } else {
      const prev = this.data.sessions[sessionId] || {}
      this.data.sessions[sessionId] = {
        ...prev,
        ...cleaned,
        updatedAt: new Date().toISOString(),
      }
    }
    this.save()
    return this.getSessionConfig(sessionId)
  }

  getBoundConversation(sessionId) {
    if (!sessionId) return null
    return this.data.sessions[sessionId]?.conversationId || null
  }

  getLastTaskId(sessionId) {
    if (!sessionId) return null
    return this.data.sessions[sessionId]?.lastTaskId || null
  }

  bindConversation(sessionId, conversationId, taskId = null) {
    if (!sessionId) return
    const prev = this.data.sessions[sessionId] || {}
    this.data.sessions[sessionId] = {
      ...prev,
      ...(conversationId ? { conversationId } : {}),
      ...(taskId ? { lastTaskId: taskId } : {}),
      updatedAt: new Date().toISOString(),
    }
    this.save()
  }

  resetConversation(sessionId) {
    if (!sessionId || !this.data.sessions[sessionId]) return false
    const next = { ...this.data.sessions[sessionId], updatedAt: new Date().toISOString() }
    delete next.conversationId
    delete next.lastTaskId
    this.data.sessions[sessionId] = next
    this.save()
    return true
  }
}
