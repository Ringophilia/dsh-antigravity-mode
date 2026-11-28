/**
 * Mirror workspace: a redacted copy of the real tree that `agy` is allowed to read and edit.
 *
 * Why this exists: prompt redaction alone still leaves the model reading real files through
 * `view_file` / `grep_search` / `ls`. The mirror closes that path.
 *
 * Strategy (v0.1): whitelist copy with per-file redaction, conservative on purpose —
 *   - path names are NOT renamed (renaming breaks imports, snapshots and build configs);
 *   - binaries are copied verbatim but never written back;
 *   - non-UTF-8 text is copied verbatim and marked no-redact (we cannot encode it back);
 *   - changes come home as whole-file restores, guarded by a hash of the original file.
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { redactText } from './redact.js'
import { rehydrateText, findResidualPlaceholders } from './rehydrate.js'

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_REDACT_BYTES = 512 * 1024

export const EXCLUDED_DIRS = new Set([
  '.git', '.hg', '.svn',
  'node_modules', '.venv', 'venv', 'vendor', 'site-packages',
  'dist', 'build', 'out', 'target', '.next', '.nuxt', '.svelte-kit',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.cache',
  'coverage', '.nyc_output', '.turbo',
  '.dsh', '.agy', '.gemini', '.codex', '.claude', '.ssh', '.aws',
  'mirror', '.purge-backup',
])

export const EXCLUDED_FILE_PATTERNS = [
  /^\.env$/i,
  /^\.env\.(?!example|sample|template)/i,
  /\.(pem|key|pfx|p12|kdbx|keystore|jks)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^\.(npmrc|pypirc|netrc|git-credentials)$/i,
  /^(credentials|service-account)[\w.-]*\.json$/i,
  /\.log$/i,
  /^vault\.(json|key)$/i,
]

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Windows needs the extended prefix to exceed MAX_PATH, which is disabled on many hosts. */
export function longPath(absPath) {
  if (process.platform !== 'win32') return absPath
  const abs = resolve(absPath)
  if (abs.startsWith('\\\\?\\')) return abs
  if (abs.startsWith('\\\\')) return `\\\\?\\UNC\\${abs.slice(2)}`
  return `\\\\?\\${abs}`
}

export function decodeText(buffer) {
  if (!buffer || buffer.length === 0) return { ok: true, text: '', encoding: 'utf8', bom: false }
  if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
    return { ok: true, text: buffer.subarray(3).toString('utf8'), encoding: 'utf8', bom: true }
  }
  // Binary probe: NUL bytes in the first 4KB.
  const probe = buffer.subarray(0, Math.min(4096, buffer.length))
  for (let i = 0; i < probe.length; i += 1) {
    if (probe[i] === 0) return { ok: false, text: '', encoding: 'binary', bom: false }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    return { ok: true, text, encoding: 'utf8', bom: false }
  } catch { /* fall through to legacy encodings */ }
  for (const encoding of ['gbk', 'gb18030', 'big5']) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(buffer)
      return { ok: true, text, encoding, bom: false, noRedact: true }
    } catch { /* try next */ }
  }
  return { ok: false, text: '', encoding: 'binary', bom: false }
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

function walkFiles(root, { maxDepth = 24 } = {}) {
  const out = []
  const stack = [{ abs: root, rel: '', depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = readdirSync(longPath(current.abs), { withFileTypes: true })
    } catch { continue }
    for (const entry of entries) {
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name
      const abs = join(current.abs, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name.toLowerCase())) continue
        if (current.depth >= maxDepth) continue
        stack.push({ abs, rel, depth: current.depth + 1 })
        continue
      }
      if (!entry.isFile()) continue
      if (EXCLUDED_FILE_PATTERNS.some((re) => re.test(entry.name))) continue
      out.push({ abs, rel })
    }
  }
  return out
}

/**
 * Materialize a redacted mirror of `workspace`.
 * @returns {{ mirrorRoot, files: Array, skipped: Array, redacted: number, copied: number, bytes: number, baselinePath }}
 */
export function buildMirror({
  workspace,
  mirrorRoot,
  vault,
  scope,
  level = 'L1',
  glossary = [],
  onEvent = null,
} = {}) {
  if (!workspace || !existsSync(workspace)) throw new Error(`mirror source does not exist: ${workspace}`)
  const realRoot = resolve(workspace)
  mkdirSync(longPath(mirrorRoot), { recursive: true })

  const files = []
  const skipped = []
  let redacted = 0
  let copied = 0
  let bytes = 0

  for (const item of walkFiles(realRoot)) {
    let stat
    try { stat = statSync(longPath(item.abs)) } catch { skipped.push({ rel: item.rel, reason: 'stat' }); continue }
    if (stat.size > MAX_FILE_BYTES) { skipped.push({ rel: item.rel, reason: 'too-large' }); continue }

    const target = join(mirrorRoot, item.rel)
    mkdirSync(dirname(longPath(target)), { recursive: true })

    const record = {
      rel: item.rel,
      realAbs: item.abs,
      mirrorAbs: target,
      bytes: stat.size,
      encoding: 'copy',
      eol: '',
      noWriteback: false,
      redacted: false,
      realSha: '',
      mirrorSha: '',
    }

    let buffer
    try { buffer = readFileSync(longPath(item.abs)) } catch { skipped.push({ rel: item.rel, reason: 'read' }); continue }
    record.realSha = sha256(buffer)

    if (stat.size > MAX_REDACT_BYTES) {
      copyFileSync(longPath(item.abs), longPath(target))
      record.mirrorSha = record.realSha
      record.noWriteback = true
      copied += 1
      files.push(record)
      continue
    }

    const decoded = decodeText(buffer)
    if (!decoded.ok) {
      copyFileSync(longPath(item.abs), longPath(target))
      record.mirrorSha = record.realSha
      record.noWriteback = true
      copied += 1
      files.push(record)
      continue
    }
    if (decoded.noRedact) {
      copyFileSync(longPath(item.abs), longPath(target))
      record.mirrorSha = record.realSha
      record.noWriteback = true
      record.encoding = decoded.encoding
      copied += 1
      files.push(record)
      continue
    }

    record.encoding = decoded.encoding
    record.eol = detectEol(decoded.text)
    const result = redactText(decoded.text, { vault, scope, level, glossary, includePaths: true })
    const body = decoded.bom ? Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(result.text, 'utf8')]) : Buffer.from(result.text, 'utf8')
    writeFileSync(longPath(target), body)
    record.mirrorSha = sha256(body)
    record.redacted = result.hits > 0
    if (record.redacted) redacted += 1
    else copied += 1
    bytes += body.length
    files.push(record)
    if (result.hits > 0 && onEvent) onEvent({ type: 'mirror.redacted', rel: item.rel, hits: result.hits })
  }

  const baselinePath = join(mirrorRoot, '.purge-baseline.json')
  writeFileSync(baselinePath, JSON.stringify({
    version: 1,
    realRoot,
    mirrorRoot,
    createdAt: new Date().toISOString(),
    files,
  }, null, 2), 'utf8')

  return {
    mirrorRoot,
    baselinePath,
    files,
    skipped,
    redacted,
    copied,
    bytes,
    fileCount: files.length,
  }
}

export function loadBaseline(mirrorRoot) {
  const path = join(mirrorRoot, '.purge-baseline.json')
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return Array.isArray(parsed?.files) ? parsed : null
  } catch { return null }
}

/**
 * Compare the mirror against its baseline and report what the remote model changed.
 * @returns {Array<{rel,kind,realAbs,mirrorAbs,noWriteback,encoding,eol,realSha,mirrorSha}>}
 */
export function collectChanges(mirrorRoot) {
  const baseline = loadBaseline(mirrorRoot)
  if (!baseline) return []
  const changes = []
  for (const file of baseline.files) {
    let exists = true
    let currentSha = ''
    try {
      const buf = readFileSync(longPath(file.mirrorAbs))
      currentSha = sha256(buf)
    } catch {
      exists = false
    }
    if (!exists) {
      changes.push({ rel: file.rel, kind: 'delete', realAbs: file.realAbs, mirrorAbs: file.mirrorAbs, noWriteback: file.noWriteback, encoding: file.encoding, eol: file.eol, realSha: file.realSha, mirrorSha: '' })
      continue
    }
    if (currentSha !== file.mirrorSha) {
      changes.push({
        rel: file.rel,
        kind: 'edit',
        realAbs: file.realAbs,
        mirrorAbs: file.mirrorAbs,
        noWriteback: file.noWriteback,
        encoding: file.encoding,
        eol: file.eol,
        realSha: file.realSha,
        mirrorSha: currentSha,
      })
    }
  }
  // New files created inside the mirror are picked up too.
  const known = new Set(baseline.files.map((f) => f.rel))
  for (const item of walkFiles(mirrorRoot)) {
    if (item.rel.startsWith('.purge-')) continue
    if (known.has(item.rel)) continue
    let buf
    try { buf = readFileSync(longPath(item.abs)) } catch { continue }
    changes.push({
      rel: item.rel,
      kind: 'create',
      realAbs: join(baseline.realRoot, item.rel),
      mirrorAbs: item.abs,
      noWriteback: false,
      encoding: 'utf8',
      eol: '\n',
      realSha: '',
      mirrorSha: sha256(buf),
    })
  }
  return changes
}

/**
 * Copy changes back into the real tree.
 *
 * Every changed file is restored (placeholder -> real value) and refused if any
 * placeholder survives, because writing a half-restored file is worse than not writing.
 * A concurrent edit on the real file aborts that file instead of overwriting it.
 */
export function writeBack({
  mirrorRoot,
  workspace,
  backupDir,
  entries = [],
  allowUnresolved = false,
} = {}) {
  const baseline = loadBaseline(mirrorRoot)
  const changes = collectChanges(mirrorRoot)
  const written = []
  const refused = []
  const skipped = []

  for (const change of changes) {
    if (change.noWriteback && change.kind !== 'create') {
      skipped.push({ rel: change.rel, reason: 'mirror-only (binary/large/legacy-encoding)' })
      continue
    }
    if (change.kind === 'delete') {
      if (!existsSync(change.realAbs)) { skipped.push({ rel: change.rel, reason: 'already absent' }); continue }
      const current = sha256(readFileSync(longPath(change.realAbs)))
      if (change.realSha && current !== change.realSha) {
        refused.push({ rel: change.rel, reason: 'concurrent modification on real file' })
        continue
      }
      backupFile(change.realAbs, backupDir, change.rel)
      try { unlinkSync(longPath(change.realAbs)) } catch { /* ignore */ }
      written.push({ rel: change.rel, kind: 'delete' })
      continue
    }

    let raw
    try { raw = readFileSync(longPath(change.mirrorAbs)) } catch {
      refused.push({ rel: change.rel, reason: 'mirror file unreadable' })
      continue
    }
    const decoded = decodeText(raw)
    if (!decoded.ok) {
      skipped.push({ rel: change.rel, reason: 'binary' })
      continue
    }
    const restored = rehydrateText(decoded.text, entries)
    const residual = findResidualPlaceholders(restored.text)
    if (residual.length > 0 && !allowUnresolved) {
      refused.push({ rel: change.rel, reason: `unresolved placeholders: ${residual.slice(0, 3).join(', ')}` })
      continue
    }

    const eol = change.eol || '\n'
    const normalised = eol === '\r\n' ? restored.text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : restored.text.replace(/\r\n/g, '\n')

    if (change.kind === 'edit' && existsSync(change.realAbs)) {
      const current = sha256(readFileSync(longPath(change.realAbs)))
      if (change.realSha && current !== change.realSha) {
        refused.push({ rel: change.rel, reason: 'concurrent modification on real file' })
        continue
      }
    }

    const outBuffer = decoded.bom ? Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(normalised, 'utf8')]) : Buffer.from(normalised, 'utf8')
    const target = change.realAbs || join(resolve(workspace), change.rel)
    mkdirSync(dirname(longPath(target)), { recursive: true })
    if (existsSync(target)) backupFile(target, backupDir, change.rel)
    writeFileSync(longPath(target), outBuffer)
    written.push({ rel: change.rel, kind: change.kind, bytes: outBuffer.length, restored: restored.hits })
  }

  return { written, refused, skipped, changes: changes.length, baseline: Boolean(baseline) }
}

function backupFile(absPath, backupDir, rel) {
  if (!backupDir) return
  try {
    const dest = join(backupDir, rel)
    mkdirSync(dirname(longPath(dest)), { recursive: true })
    copyFileSync(longPath(absPath), longPath(dest))
  } catch { /* backup is best-effort; write itself already required the hash guard */ }
}

export function removeMirror(mirrorRoot) {
  try {
    rmSync(longPath(mirrorRoot), { recursive: true, force: true, maxRetries: 3, retryDelay: 120 })
    return true
  } catch {
    return false
  }
}

/** Mirror roots live under stateDir; anything older than the TTL is garbage. */
export function gcMirrors(baseDir, { maxAgeMs = 24 * 3600_000 } = {}) {
  if (!existsSync(baseDir)) return 0
  let removed = 0
  const now = Date.now()
  for (const name of readdirSync(longPath(baseDir), { withFileTypes: true })) {
    if (!name.isDirectory()) continue
    const abs = join(baseDir, name.name)
    try {
      const st = statSync(longPath(abs))
      if (now - st.mtimeMs > maxAgeMs && removeMirror(abs)) removed += 1
    } catch { /* ignore */ }
  }
  return removed
}

export function relativeTo(root, absPath) {
  const rel = relative(resolve(root), resolve(absPath))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return ''
  return rel.split(sep).join('/')
}
