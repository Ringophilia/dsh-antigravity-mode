/**
 * Persistent per-task unified diff store (`diffs/<task_id>.json`).
 * Never invoked for `mask_persistence` (unredacted) tasks.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { dshHomeDir } from './agy-env.js'

const MAX_DIFF_FILES = 100
const SAFE_TASK_ID_RE = /^[a-zA-Z0-9_-]+$/

function normPath(p) {
  const s = String(p || '').trim().replace(/\\/g, '/')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

/** Redact sensitive values and absolute paths inside a file-diff or step-diff record before persistence. */
export function redactDiffRecord(entry, redactFn) {
  if (!entry || typeof entry !== 'object' || typeof redactFn !== 'function') return entry
  const out = { ...entry }
  if (typeof out.path === 'string' && out.path) out.path = redactFn(out.path, { isPath: true })
  if (typeof out.rel_path === 'string' && out.rel_path) out.rel_path = redactFn(out.rel_path, { isPath: false })
  if (typeof out.name === 'string' && out.name) out.name = redactFn(out.name, { isPath: false })
  if (Array.isArray(out.hunks)) {
    out.hunks = out.hunks.map((hk) => {
      if (!hk || typeof hk !== 'object') return hk
      return {
        ...hk,
        ...(typeof hk.header === 'string' ? { header: redactFn(hk.header, { isPath: false }) } : {}),
        lines: Array.isArray(hk.lines)
          ? hk.lines.map((ln) => {
              if (!ln || typeof ln !== 'object') return ln
              return {
                ...ln,
                text: typeof ln.text === 'string' ? redactFn(ln.text, { isPath: true }) : ln.text,
              }
            })
          : [],
      }
    })
  }
  return out
}

/** Match a changed-file entry by full path, workspace-relative path, or filename. */
export function matchDiffFile(files, filePath = '') {
  const list = Array.isArray(files) ? files : []
  const query = String(filePath || '').trim()
  if (!query) return null
  const qNorm = normPath(query)
  const qBase = normPath(basename(query))
  return list.find((f) => normPath(f.path) === qNorm)
    || list.find((f) => normPath(f.rel_path) === qNorm)
    || list.find((f) => normPath(f.name) === qNorm || normPath(f.name) === qBase)
    || null
}

function writeJsonAtomic(dest, data) {
  const tmp = `${dest}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  const raw = JSON.stringify(data, null, 2)
  writeFileSync(tmp, raw, 'utf8')
  try {
    renameSync(tmp, dest)
  } catch {
    writeFileSync(dest, raw, 'utf8')
    try { unlinkSync(tmp) } catch { /* ignore */ }
  }
}

export class DiffStore {
  constructor(stateDir = join(dshHomeDir(), 'antigravity-mode')) {
    this.diffsDir = join(stateDir, 'diffs')
  }

  pruneOldFiles() {
    if (!existsSync(this.diffsDir)) return
    try {
      const files = readdirSync(this.diffsDir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
          const full = join(this.diffsDir, name)
          return { full, mtimeMs: statSync(full).mtimeMs }
        })
        .sort((a, b) => a.mtimeMs - b.mtimeMs)
      if (files.length <= MAX_DIFF_FILES) return
      for (const old of files.slice(0, files.length - MAX_DIFF_FILES)) {
        try { unlinkSync(old.full) } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  writeTaskDiffs(taskId, files, steps = []) {
    const clean = String(taskId || '').trim()
    if (!SAFE_TASK_ID_RE.test(clean)) return null
    const fileList = Array.isArray(files) ? files : []
    const stepList = Array.isArray(steps) ? steps : []
    mkdirSync(this.diffsDir, { recursive: true })
    const dest = join(this.diffsDir, `${clean}.json`)
    writeJsonAtomic(dest, { task_id: clean, updated_at: new Date().toISOString(), files: fileList, steps: stepList })
    this.pruneOldFiles()
    return dest
  }

  readTaskDiff(taskId, filePath = '') {
    const clean = String(taskId || '').trim()
    if (!SAFE_TASK_ID_RE.test(clean)) {
      return { ok: false, error: 'Invalid task_id' }
    }
    const target = join(this.diffsDir, `${clean}.json`)
    if (!existsSync(target)) {
      return { ok: false, error: 'Diff record not found for task', task_id: clean }
    }
    try {
      const parsed = JSON.parse(readFileSync(target, 'utf8'))
      const files = Array.isArray(parsed?.files) ? parsed.files : []
      const steps = Array.isArray(parsed?.steps) ? parsed.steps : []
      if (!String(filePath || '').trim()) {
        return { ok: true, task_id: clean, files, steps }
      }
      const hit = matchDiffFile(files, filePath)
      if (!hit) {
        return { ok: false, error: `Diff not found for file: ${filePath}`, task_id: clean }
      }
      return { ok: true, task_id: clean, file: hit }
    } catch {
      return { ok: false, error: 'Failed to parse diff record', task_id: clean }
    }
  }

  readStepDiff(taskId, stepIndex) {
    const clean = String(taskId || '').trim()
    if (!SAFE_TASK_ID_RE.test(clean)) {
      return { ok: false, error: 'Invalid task_id' }
    }
    const idx = Number(stepIndex)
    if (!Number.isInteger(idx)) {
      return { ok: false, error: 'Invalid step_index' }
    }
    const target = join(this.diffsDir, `${clean}.json`)
    if (!existsSync(target)) {
      return { ok: false, no_diff: true, error: '该步骤无 diff 记录', task_id: clean, step_index: idx }
    }
    try {
      const parsed = JSON.parse(readFileSync(target, 'utf8'))
      const steps = Array.isArray(parsed?.steps) ? parsed.steps : []
      const hit = steps.find((s) => s && Number(s.step_index) === idx)
      if (!hit) {
        return { ok: false, no_diff: true, error: '该步骤无 diff 记录', task_id: clean, step_index: idx }
      }
      return { ok: true, task_id: clean, step: hit }
    } catch {
      return { ok: false, error: 'Failed to parse diff record', task_id: clean }
    }
  }
}
