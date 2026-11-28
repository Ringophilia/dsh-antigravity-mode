/**
 * Status assembly helper for PurgePipeline (`antigravity_delegate_status`).
 */
import { rehydrateSplitAudit } from './audit.js'
import { rewritePaths, truncate } from './helpers.js'
import { rehydrateDeep } from './rehydrate.js'

const OMITTED_ERROR_NOTE = 'Task failed (details omitted for unredacted dispatch)'

export async function buildDelegateStatus(pipeline, { runId, waitSeconds = 0, dshSessionId = '', signal } = {}) {
  const run = pipeline.store.load(runId)
  if (!run) throw new Error(`Unknown run_id: ${runId}`)
  const runEnabled = run.enabled !== false
  const scope = runEnabled ? pipeline.vault.resolveScope({ dshSessionId: dshSessionId || run.session_id, create: false }) : null
  const entries = runEnabled && scope ? pipeline.vault.decryptedEntries(scope) : []
  const rawWait = Number(waitSeconds)
  const wait = Number.isFinite(rawWait) ? Math.max(0, Math.min(300, rawWait)) : 0
  const ephemeralBySlice = new Map()
  const liveStepsBySlice = new Map()

  const runningRecords = (run.units || []).filter((r) => r.task_id && (r.status === 'running' || r.status === 'queued'))
  await Promise.all(runningRecords.map(async (record) => {
    try {
      const snapshot = await pipeline.runner.getTask({
        taskId: record.task_id,
        waitSeconds: wait,
        includeEphemeral: !runEnabled,
        signal,
      })
      record.status = snapshot.status || record.status
      if (snapshot.error_code) record.error_code = snapshot.error_code
      if (snapshot.truncated_by_timeout) record.truncated_by_timeout = true
      if (snapshot.partial) record.partial = true
      if (snapshot.partial_reason) record.partial_reason = snapshot.partial_reason
      if (snapshot.model_fallback) record.model_fallback = snapshot.model_fallback
      if (snapshot.connectivity_failure) record.connectivity_failure = snapshot.connectivity_failure
      if (snapshot.usage) record.usage = snapshot.usage
      liveStepsBySlice.set(record.slice_id, {
        total_steps: snapshot.total_steps || 0,
        ...(snapshot.last_step ? { last_step: snapshot.last_step } : {}),
        ...(snapshot.recent_steps?.length ? { recent_steps: snapshot.recent_steps } : {}),
      })
      if (runEnabled) {
        record.response = truncate(snapshot.response || '', 8000).text
        record.file_changes = snapshot.file_changes || []
        if (snapshot.error) record.error = snapshot.error
        if (snapshot.hint) record.hint = snapshot.hint
      } else {
        ephemeralBySlice.set(record.slice_id, snapshot)
        if (snapshot.error) {
          record.error = (snapshot.error_code === 'CONNECTIVITY_ERROR' || snapshot.error_code === 'PRINT_TIMEOUT')
            ? snapshot.error
            : OMITTED_ERROR_NOTE
        }
        if (snapshot.hint && (snapshot.error_code === 'CONNECTIVITY_ERROR' || snapshot.error_code === 'PRINT_TIMEOUT')) {
          record.hint = snapshot.hint
        }
      }
    } catch (err) {
      record.error = runEnabled ? (err instanceof Error ? err.message : String(err)) : OMITTED_ERROR_NOTE
    }
  }))

  for (const record of run.units || []) {
    if (!record.task_id || liveStepsBySlice.has(record.slice_id)) continue
    if (!runEnabled && pipeline.runner?.getEphemeralOutput) {
      const eph = pipeline.runner.getEphemeralOutput(record.task_id)
      if (eph) ephemeralBySlice.set(record.slice_id, eph)
    } else if (runEnabled && pipeline.runner?.getTaskSnapshot) {
      const snap = pipeline.runner.getTaskSnapshot({ taskId: record.task_id, maxSteps: 100, maxResponseChars: 1200 })
      if (snap) {
        liveStepsBySlice.set(record.slice_id, {
          total_steps: snap.total_steps || 0,
          ...(snap.last_step ? { last_step: snap.last_step } : {}),
          ...(snap.recent_steps?.length ? { recent_steps: snap.recent_steps } : {}),
        })
      }
    }
  }
  pipeline.store.save(run)

  const stillRunning = (run.units || []).some((u) => u.status === 'running' || u.status === 'queued')
  const dispatchMode = run.dispatch_mode || (runEnabled ? 'redacted_direct' : 'direct')
  const splitAudit = runEnabled
    ? rehydrateSplitAudit(run.split_audit, { entries, mirrorRoot: run.mirror_root, workspace: run.workspace })
    : (run.split_audit || null)

  const baseStatus = {
    ok: true,
    run_id: run.run_id,
    ...(run.job_id ? { job_id: run.job_id } : {}),
    status: stillRunning ? 'running' : run.status,
    enabled: runEnabled,
    level: run.level,
    effective_level: runEnabled ? run.level : 'OFF',
    dispatch_mode: dispatchMode,
    workspace: run.workspace,
    mirror: run.mirror,
    redaction: run.redaction,
    plan: run.plan || [],
    ...(splitAudit ? { split_audit: splitAudit } : {}),
    writeback: run.writeback,
    evidence_log: pipeline.store.eventsPath(run.run_id),
  }
  if (!runEnabled) {
    const baseList = run.results?.length
      ? run.results
      : (run.units || []).map((u) => ({
        slice_id: u.slice_id,
        title: u.title,
        task_id: u.task_id,
        status: u.status,
        attempts: u.attempts,
        error: u.error,
      }))
    const results = baseList.map((item) => {
      const eph = ephemeralBySlice.get(item.slice_id)
      if (!eph) return item
      const steps = Array.isArray(eph.recent_steps) ? eph.recent_steps : (Array.isArray(eph.steps) ? eph.steps : [])
      return {
        ...item,
        ...(eph.response ? { response: truncate(eph.response, 20000).text } : {}),
        ...(eph.file_changes?.length ? { file_changes: eph.file_changes } : {}),
        ...(eph.error ? { error: eph.error } : {}),
        total_steps: eph.total_steps ?? steps.length,
        ...(eph.last_step ? { last_step: eph.last_step } : (steps.length > 0 ? { last_step: steps[steps.length - 1] } : {})),
        ...(steps.length > 0 ? { recent_steps: steps } : {}),
      }
    })
    return { ...baseStatus, results, unresolved: [] }
  }

  const restored = rehydrateDeep({ units: run.units || [], results: run.results || [] }, entries)
  const payload = rewritePaths(restored.value, run.mirror_root, run.workspace)
  const baseResults = payload?.results?.length
    ? payload.results
    : (payload?.units || []).map((u) => ({
      slice_id: u.slice_id,
      title: u.title,
      task_id: u.task_id,
      status: u.status,
      attempts: u.attempts,
      response: u.response,
      file_changes: u.file_changes,
      error: u.error,
    }))
  const results = baseResults.map((item) => {
    const live = liveStepsBySlice.get(item.slice_id)
    if (!live) return item
    const restoredLive = rewritePaths(rehydrateDeep(live, entries).value, run.mirror_root, run.workspace)
    return { ...item, ...restoredLive }
  })
  return {
    ...baseStatus,
    results,
    unresolved: restored.unresolved.slice(0, 20),
  }
}
