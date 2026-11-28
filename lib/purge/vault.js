/**
 * Encrypted, append-only placeholder vault for the purge pipeline.
 *
 * Design constraints (see docs/PURGE-PIPELINE.md):
 * - Placeholder needles stay searchable in plaintext, real values are AES-256-GCM ciphertext.
 * - Entries are scoped by `dshSessionId` so a resumed `agy --conversation` keeps the exact
 *   same mapping set (append-only, never renumbered).
 * - AAD binds ciphertext to `scope|cat|id`, so an entry copied from another scope fails to
 *   decrypt instead of silently restoring the wrong value.
 * - The vault file never enters `tasks.json`, `outputs/*.md`, or any dashboard payload.
 */
import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const VAULT_VERSION = 1
const ALG = 'aes-256-gcm'
const MAX_SCOPES = 200
const DEFAULT_TTL_DAYS = 7

function b64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

function unb64(text) {
  return Buffer.from(String(text || ''), 'base64')
}

function isoNow() {
  return new Date().toISOString()
}

function normalizeSessionId(dshSessionId) {
  const sid = String(dshSessionId || '').trim()
  return sid || 'global'
}

/**
 * Scope key is per DSH session, not per Antigravity conversation: one session may open
 * several conversations (split tasks), and every one of them must reuse the same
 * placeholder -> real mapping, otherwise cross-task references break.
 */
export function scopeKey(dshSessionId) {
  return normalizeSessionId(dshSessionId)
}

export class PurgeVault {
  constructor({ stateDir, ttlDays = DEFAULT_TTL_DAYS } = {}) {
    this.dir = join(stateDir, 'purge')
    this.filePath = join(this.dir, 'vault.json')
    this.keyPath = join(this.dir, 'vault.key')
    this.ttlDays = Math.max(1, Math.min(90, Number(ttlDays) || DEFAULT_TTL_DAYS))
    this.data = { version: VAULT_VERSION, alg: ALG, keyId: '', scopes: {} }
    this.key = null
    this.load()
  }

  // ---------------------------------------------------------------- key & io

  ensureKey() {
    if (this.key) return this.key
    mkdirSync(this.dir, { recursive: true })
    if (existsSync(this.keyPath)) {
      const raw = readFileSync(this.keyPath)
      if (raw.length >= 32) {
        this.key = raw.subarray(0, 32)
        this.data.keyId = this.data.keyId || this.keyIdFor(this.key)
        return this.key
      }
    }
    const fresh = randomBytes(32)
    writeFileSync(this.keyPath, fresh, { mode: 0o600 })
    this.harden(this.keyPath)
    this.key = fresh
    this.data.keyId = this.keyIdFor(fresh)
    return this.key
  }

  keyIdFor(key) {
    return `k-${key.subarray(0, 6).toString('hex')}`
  }

  load() {
    if (!existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || parsed.version !== VAULT_VERSION) return
      this.data = {
        version: VAULT_VERSION,
        alg: ALG,
        keyId: String(parsed.keyId || ''),
        scopes: parsed.scopes && typeof parsed.scopes === 'object' ? parsed.scopes : {},
      }
    } catch { /* corrupt vault: start clean rather than risk partial mappings */ }
  }

  save() {
    mkdirSync(this.dir, { recursive: true })
    const firstWrite = !existsSync(this.filePath)
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    const raw = JSON.stringify(this.data, null, 2)
    writeFileSync(tmp, raw, 'utf8')
    try {
      renameSync(tmp, this.filePath)
    } catch {
      writeFileSync(this.filePath, raw, 'utf8')
      try { unlinkSync(tmp) } catch { /* ignore */ }
    }
    if (firstWrite) this.harden(this.filePath)
  }

  /** Best-effort ACL tightening; never let permission work break a running task. */
  harden(filePath) {
    if (process.platform !== 'win32') {
      try { chmodSync(filePath, 0o600) } catch { /* ignore */ }
      return
    }
    try {
      const st = statSync(filePath)
      if (st.size === 0) return
      const user = process.env.USERNAME || ''
      if (!user) return
      spawnSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${user}:F`], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 4000,
      })
    } catch { /* ignore */ }
  }

  // ----------------------------------------------------------------- scopes

  prune(now = new Date()) {
    const cutoff = now.getTime() - this.ttlDays * 86400_000
    let removed = 0
    for (const [key, scope] of Object.entries(this.data.scopes || {})) {
      const stamp = Date.parse(scope.updatedAt || scope.createdAt || '') || 0
      if (!scope.pinned && stamp && stamp < cutoff) {
        delete this.data.scopes[key]
        removed += 1
      }
    }
    const keys = Object.keys(this.data.scopes || {})
    if (keys.length > MAX_SCOPES) {
      keys.sort((a, b) => String(this.data.scopes[a].updatedAt || '').localeCompare(String(this.data.scopes[b].updatedAt || '')))
      for (const key of keys.slice(0, keys.length - MAX_SCOPES)) {
        if (this.data.scopes[key]?.pinned) continue
        delete this.data.scopes[key]
        removed += 1
      }
    }
    return removed
  }

  ensureScope(dshSessionId, { level = 'L1' } = {}) {
    const key = scopeKey(dshSessionId)
    const now = isoNow()
    let scope = this.data.scopes[key]
    if (!scope) {
      scope = { key, level, createdAt: now, updatedAt: now, entries: [], index: {}, paths: {} }
      this.data.scopes[key] = scope
      return scope
    }
    scope.updatedAt = now
    if (level) scope.level = level
    return scope
  }

  resolveScope({ dshSessionId = '', create = false, level = 'L1' } = {}) {
    const scope = this.data.scopes[scopeKey(dshSessionId)]
    if (scope) {
      scope.updatedAt = isoNow()
      if (level) scope.level = level
      return scope
    }
    return create ? this.ensureScope(dshSessionId, { level }) : null
  }

  // ---------------------------------------------------------------- entries

  encryptValue(value, aad) {
    const key = this.ensureKey()
    const iv = randomBytes(12)
    const cipher = createCipheriv(ALG, key, iv)
    cipher.setAAD(Buffer.from(aad, 'utf8'))
    const ct = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
    return { iv: b64(iv), tag: b64(cipher.getAuthTag()), ct: b64(ct) }
  }

  decryptValue(entry, scope) {
    const key = this.ensureKey()
    const aad = `${scope.key}|${entry.cat}|${entry.id}`
    const decipher = createDecipheriv(ALG, key, unb64(entry.iv))
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(unb64(entry.tag))
    return Buffer.concat([decipher.update(unb64(entry.ct)), decipher.final()]).toString('utf8')
  }

  nextId(scope, cat) {
    const used = new Set((scope.entries || []).map((e) => e.id))
    for (let i = 1; i <= 4096; i += 1) {
      const id = `${cat}_${i.toString(36)}`
      if (!used.has(id)) return id
    }
    return `${cat}_${Date.now().toString(36)}`
  }

  /**
   * Stable lookup key for "have I already mapped this exact real value?".
   * Hash keeps the plaintext out of the index while staying collision-safe enough
   * for a per-session entity table.
   */
  sourceKeyFor(cat, value) {
    const digest = createHash('sha256').update(`${cat}::${value}`, 'utf8').digest('hex')
    return `s-${digest.slice(0, 24)}`
  }

  findBySource(scope, sourceKey) {
    const id = scope?.index?.[sourceKey]
    if (!id) return null
    return (scope.entries || []).find((e) => e.id === id) || null
  }

  /**
   * Insert or refresh one mapping. `needle` is what the remote model sees,
   * `value` is the real text kept locally.
   */
  upsertEntry(scope, { id = '', cat, strategy = 'token', needle, value, format = '', sameAs = '' }) {
    const cleanNeedle = String(needle || '')
    if (!cleanNeedle) throw new Error('vault entry requires a needle')
    const existing = (scope.entries || []).find((e) => e.needle === cleanNeedle)
    if (existing) {
      existing.hits = (existing.hits || 0) + 1
      existing.updatedAt = isoNow()
      scope.updatedAt = isoNow()
      return existing
    }
    const sourceKey = this.sourceKeyFor(cat, value)
    const already = this.findBySource(scope, sourceKey)
    if (already) {
      already.hits = (already.hits || 0) + 1
      already.updatedAt = isoNow()
      scope.updatedAt = isoNow()
      return already
    }
    const entryId = String(id || this.nextId(scope, cat))
    const aad = `${scope.key}|${cat}|${entryId}`
    const sealed = this.encryptValue(value, aad)
    const entry = {
      id: entryId,
      cat,
      strategy,
      needle: cleanNeedle,
      format,
      ...(sameAs ? { sameAs } : {}),
      iv: sealed.iv,
      tag: sealed.tag,
      ct: sealed.ct,
      hits: 1,
      createdAt: isoNow(),
    }
    if (!Array.isArray(scope.entries)) scope.entries = []
    scope.entries.push(entry)
    if (!scope.index || typeof scope.index !== 'object') scope.index = {}
    scope.index[sourceKey] = entry.id
    scope.updatedAt = isoNow()
    return entry
  }

  /** needle -> plaintext entries for one scope; corrupt entries surface instead of throwing. */
  decryptedEntries(scope) {
    const out = []
    for (const entry of scope?.entries || []) {
      try {
        out.push({ ...entry, value: this.decryptValue(entry, scope) })
      } catch {
        out.push({ ...entry, value: null, corrupt: true })
      }
    }
    return out
  }

  getValue(scope, needle) {
    const entry = (scope?.entries || []).find((e) => e.needle === needle)
    if (!entry) return null
    try { return this.decryptValue(entry, scope) } catch { return null }
  }

  // ------------------------------------------------------------------ paths

  recordPath(scope, shadowPath, realPath) {
    if (!scope.paths || typeof scope.paths !== 'object') scope.paths = {}
    scope.paths[shadowPath] = realPath
    scope.updatedAt = isoNow()
  }

  // ------------------------------------------------------------------ stats

  statsFor(scope) {
    const entries = scope?.entries || []
    const byCat = {}
    let hits = 0
    for (const entry of entries) {
      byCat[entry.cat] = (byCat[entry.cat] || 0) + 1
      hits += entry.hits || 0
    }
    return {
      scope: scope?.key || '',
      level: scope?.level || '',
      entries: entries.length,
      hits,
      byCat,
      paths: Object.keys(scope?.paths || {}).length,
      createdAt: scope?.createdAt || null,
      updatedAt: scope?.updatedAt || null,
    }
  }

  burnScope(scope) {
    if (!scope) return 0
    const count = (scope.entries || []).length
    scope.entries = []
    scope.index = {}
    scope.paths = {}
    scope.burnedAt = isoNow()
    scope.updatedAt = isoNow()
    return count
  }

  burnAll() {
    const count = Object.values(this.data.scopes || {}).reduce((n, s) => n + (s.entries?.length || 0), 0)
    this.data.scopes = {}
    try { if (existsSync(this.filePath)) unlinkSync(this.filePath) } catch { /* ignore */ }
    return count
  }

  globalStats() {
    const scopes = Object.values(this.data.scopes || {})
    let entries = 0
    for (const scope of scopes) entries += scope.entries?.length || 0
    return {
      dir: this.dir,
      keyId: this.data.keyId || '',
      scopeCount: scopes.length,
      entryCount: entries,
      ttlDays: this.ttlDays,
    }
  }
}

export function openPurgeVault(options) {
  return new PurgeVault(options)
}
