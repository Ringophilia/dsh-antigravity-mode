/**
 * Ephemeral caches, diff lookups, active-task sorting, and task-log filtering helpers for `AntigravityRunner`.
 */
import { matchDiffFile } from './diff-store.js'
import { resolveTasksUsageMap } from './usage-stats.js'

const TIME_WINDOWS_MS = {
  '1h': 3600_000,
  '24h': 24 * 3600_000,
  '7d': 7 * 24 * 3600_000,
}

export function setBoundedMapEntry(map, key, value, maxSize = 50) {
  if (!key) return
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value
    if (oldestKey === undefined) break
    map.delete(oldestKey)
  }
}

export function normalizeEphemeralDiffEntry(filesOrObj, steps = []) {
  if (Array.isArray(filesOrObj)) {
    return { files: filesOrObj, steps: Array.isArray(steps) ? steps : [] }
  }
  if (filesOrObj && typeof filesOrObj === 'object') {
    return {
      files: Array.isArray(filesOrObj.files) ? filesOrObj.files : [],
      steps: Array.isArray(filesOrObj.steps) ? filesOrObj.steps : (Array.isArray(steps) ? steps : []),
    }
  }
  return { files: [], steps: [] }
}

export function readRunnerTaskDiff(runner, taskId, filePath = '') {
  const cleanId = String(taskId || '').trim()
  if (!cleanId) return { ok: false, error: 'Missing task_id' }
  const cleanFile = String(filePath || '').trim()

  const tracker = runner.activeTrackers.get(cleanId)
  if (tracker) {
    const files = tracker.getFileDiffs()
    if (!cleanFile) return { ok: true, task_id: cleanId, files, steps: tracker.getStepDiffs() }
    const hit = matchDiffFile(files, cleanFile)
    return hit
      ? { ok: true, task_id: cleanId, file: hit }
      : { ok: false, error: `Diff not yet available for file: ${cleanFile}`, task_id: cleanId }
  }

  if (runner.ephemeralDiffs.has(cleanId)) {
    const entry = normalizeEphemeralDiffEntry(runner.ephemeralDiffs.get(cleanId))
    if (!cleanFile) return { ok: true, task_id: cleanId, files: entry.files, steps: entry.steps }
    const hit = matchDiffFile(entry.files, cleanFile)
    return hit
      ? { ok: true, task_id: cleanId, file: hit }
      : { ok: false, error: `Diff not found for file: ${cleanFile}`, task_id: cleanId }
  }

  return runner.diffStore.readTaskDiff(cleanId, cleanFile)
}

export function readRunnerStepDiff(runner, taskId, stepIndex) {
  const cleanId = String(taskId || '').trim()
  if (!cleanId) return { ok: false, error: 'Missing task_id' }
  const idx = Number(stepIndex)
  if (!Number.isInteger(idx)) return { ok: false, error: 'Invalid step_index' }

  const tracker = runner.activeTrackers.get(cleanId)
  if (tracker) {
    const hit = tracker.getStepDiff(idx)
    return hit
      ? { ok: true, task_id: cleanId, step: hit }
      : { ok: false, no_diff: true, error: '该步骤无 diff 记录', task_id: cleanId, step_index: idx }
  }

  if (runner.ephemeralDiffs.has(cleanId)) {
    const entry = normalizeEphemeralDiffEntry(runner.ephemeralDiffs.get(cleanId))
    const hit = entry.steps.find((s) => s && Number(s.step_index) === idx) || null
    return hit
      ? { ok: true, task_id: cleanId, step: hit }
      : { ok: false, no_diff: true, error: '该步骤无 diff 记录', task_id: cleanId, step_index: idx }
  }

  return runner.diffStore.readStepDiff(cleanId, idx)
}

export function listRunnerTasks(runner, { status = '', sessionId = '', query = '', timeRange = '', limit = 40 } = {}) {
  let items = [...runner.tasks.values()]
  const cleanStatus = String(status || '').trim().toLowerCase()
  if (cleanStatus && cleanStatus !== 'all') {
    if (cleanStatus === 'active') {
      items = items.filter((t) => t.status === 'running' || t.status === 'queued')
    } else if (cleanStatus.includes(',')) {
      const set = new Set(cleanStatus.split(',').map((s) => s.trim()).filter(Boolean))
      items = items.filter((t) => set.has(t.status))
    } else {
      items = items.filter((t) => t.status === cleanStatus)
    }
  }
  if (sessionId) {
    items = items.filter((t) => t.dsh_session_id === sessionId || t.origin_session_id === sessionId)
  }
  const cleanRange = String(timeRange || '').trim().toLowerCase()
  const windowMs = TIME_WINDOWS_MS[cleanRange] || 0
  if (windowMs > 0) {
    const cutoff = Date.now() - windowMs
    items = items.filter((t) => {
      const ms = Date.parse(t.created_at || '')
      return Number.isFinite(ms) && ms >= cutoff
    })
  }
  const q = String(query || '').trim().toLowerCase()
  if (q) {
    items = items.filter(
      (t) => String(t.task_id || '').toLowerCase().includes(q)
        || String(t.prompt_preview || '').toLowerCase().includes(q),
    )
  }
  items.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 40))
  const usageMap = resolveTasksUsageMap(runner.tasks.values())
  return items.slice(0, safeLimit).map((t) =>
    runner.snapshot(t, { includeSteps: true, maxSteps: 100, maxResponseChars: 1200, resolvedUsage: usageMap.get(t.task_id) ?? null }),
  )
}

export function getActiveRunnerTasks(runner, dshSessionId = '', { maxSteps = 100, maxResponseChars = 1000 } = {}) {
  const active = []
  for (const task of runner.tasks.values()) {
    if (task.status !== 'running' && task.status !== 'queued') continue
    if (dshSessionId && task.dsh_session_id !== dshSessionId && task.origin_session_id !== dshSessionId) continue
    active.push(task)
  }
  active.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'running' ? -1 : 1
    if (a.status === 'queued') {
      const qpDiff = Number(a.queue_position || 999) - Number(b.queue_position || 999)
      if (qpDiff !== 0) return qpDiff
    }
    const seqDiff = Number(b.started_seq || 0) - Number(a.started_seq || 0)
    if (seqDiff !== 0) return seqDiff
    const startDiff = String(b.started_at || b.created_at || '').localeCompare(String(a.started_at || a.created_at || ''))
    if (startDiff !== 0) return startDiff
    return String(b.created_at || '').localeCompare(String(a.created_at || ''))
  })
  const usageMap = resolveTasksUsageMap(runner.tasks.values())
  return active.map((t) => runner.snapshot(t, {
    includeSteps: true,
    maxSteps,
    maxResponseChars,
    resolvedUsage: usageMap.get(t.task_id) ?? null,
  }))
}
