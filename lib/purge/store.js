/**
 * Run store for the purge pipeline.
 *
 * `tasks.json` keeps only 100 records and is trimmed on every save, so orchestration
 * state cannot live there. Each run gets its own directory with a JSON snapshot plus an
 * append-only event log, mirroring the Orca run/dispatch model.
 *
 * The snapshot never contains real entity values: prompts are stored redacted, responses
 * are stored as the remote model produced them (placeholders intact).
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'

const MAX_RUNS = 50

export function newRunId() {
  return `r-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
}

function hashText(text) {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16)
}

export class RunStore {
  constructor(stateDir) {
    this.baseDir = join(stateDir, 'purge', 'runs')
  }

  runDir(runId) {
    return join(this.baseDir, runId)
  }

  filePath(runId) {
    return join(this.runDir(runId), 'run.json')
  }

  eventsPath(runId) {
    return join(this.runDir(runId), 'events.ndjson')
  }

  create({ runId = '', goal, sessionId, enabled = false, level, dispatchMode = '', splitAudit = null, workspace, mirrorRoot = '', units = [] }) {
    const id = runId || newRunId()
    const now = new Date().toISOString()
    const isEnabled = Boolean(enabled)
    const record = {
      run_id: id,
      session_id: String(sessionId || 'global'),
      enabled: isEnabled,
      level,
      effective_level: isEnabled ? level : 'OFF',
      dispatch_mode: dispatchMode || (isEnabled ? 'redacted_direct' : 'direct'),
      workspace,
      mirror_root: mirrorRoot,
      goal_hash: hashText(goal),
      goal_chars: String(goal || '').length,
      created_at: now,
      updated_at: now,
      units: units.map((unit) => ({
        slice_id: unit.slice_id,
        kind: unit.kind,
        title: unit.title,
        status: 'pending',
        prompt: unit.prompt,
        task_id: '',
        conversation_id: '',
        attempts: 0,
        refusal: null,
        response: '',
        file_changes: [],
        model: '',
        effort: '',
        error: '',
      })),
      stats: { dispatched: 0, completed: 0, failed: 0, refused: 0, retried: 0 },
      redaction: null,
      mirror: null,
      writeback: null,
      ...(splitAudit ? { split_audit: splitAudit } : {}),
    }
    mkdirSync(this.runDir(id), { recursive: true })
    this.save(record)
    this.event(id, { type: 'run.created', level: 'info', data: { units: record.units.length, level, enabled: isEnabled } })
    return record
  }

  save(record) {
    if (!record?.run_id) return
    mkdirSync(this.runDir(record.run_id), { recursive: true })
    record.updated_at = new Date().toISOString()
    const dest = this.filePath(record.run_id)
    const tmp = `${dest}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    const raw = JSON.stringify(record, null, 2)
    writeFileSync(tmp, raw, 'utf8')
    try {
      renameSync(tmp, dest)
    } catch {
      writeFileSync(dest, raw, 'utf8')
      try { unlinkSync(tmp) } catch { /* ignore */ }
    }
  }

  event(runId, { type, level = 'info', data = {} }) {
    try {
      mkdirSync(this.runDir(runId), { recursive: true })
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        type,
        level,
        ...data,
      })
      appendFileSync(this.eventsPath(runId), `${line}\n`, 'utf8')
    } catch { /* event log is diagnostic, never fatal */ }
  }

  load(runId) {
    if (!runId) return null
    const path = this.filePath(String(runId))
    if (!existsSync(path)) return null
    try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
  }

  list({ limit = 20 } = {}) {
    if (!existsSync(this.baseDir)) return []
    const items = []
    for (const entry of readdirSync(this.baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const record = this.load(entry.name)
      if (record) items.push(record)
    }
    items.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    return items.slice(0, limit)
  }

  prune({ maxRuns = MAX_RUNS, maxAgeMs = 14 * 86400_000 } = {}) {
    if (!existsSync(this.baseDir)) return 0
    const now = Date.now()
    const entries = readdirSync(this.baseDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        const abs = join(this.baseDir, e.name)
        let mtime = 0
        try { mtime = statSync(abs).mtimeMs } catch { /* ignore */ }
        return { name: e.name, abs, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)

    let removed = 0
    entries.forEach((entry, index) => {
      const tooOld = maxAgeMs > 0 && now - entry.mtime > maxAgeMs
      const tooMany = index >= maxRuns
      if (!tooOld && !tooMany) return
      try {
        rmSync(entry.abs, { recursive: true, force: true, maxRetries: 2, retryDelay: 80 })
        removed += 1
      } catch { /* ignore */ }
    })
    return removed
  }
}
