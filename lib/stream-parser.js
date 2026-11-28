/**
 * Pure NDJSON parser for `agy --output-format stream-json`.
 */
import { normalizeRawUsage, sumStepUsages } from './usage-stats.js'

export function truncateText(text, maxChars = 30000) {
  const str = String(text || '')
  if (maxChars <= 0 || str.length <= maxChars) return { text: str, truncated: false }
  const suffix = `\n... [truncated ${str.length - maxChars} chars]`
  const keep = Math.max(0, maxChars - suffix.length)
  return { text: str.slice(0, keep) + suffix, truncated: true }
}

export function summarizeToolInfo(toolInfo, subagentInfo) {
  if (toolInfo && typeof toolInfo === 'object') {
    const name = String(toolInfo.name || '')
    const params = toolInfo.parameters && typeof toolInfo.parameters === 'object' ? toolInfo.parameters : {}
    let detail = ''
    for (const key of ['CommandLine', 'command', 'Path', 'path', 'TargetFile', 'query', 'Url', 'url']) {
      const val = params[key]
      if (typeof val === 'string' && val.trim()) {
        detail = val.trim().replace(/[\r\n]+/g, ' ')
        break
      }
    }
    if (detail.length > 120) detail = `${detail.slice(0, 117)}...`
    const errMsg = toolInfo.error?.message ? ` [error: ${String(toolInfo.error.message).replace(/\n/g, ' ').slice(0, 80)}]` : ''
    return detail ? `${name}: ${detail}${errMsg}`.trim() : `${name}${errMsg}`.trim()
  }

  if (subagentInfo && Array.isArray(subagentInfo.subagents) && subagentInfo.subagents.length > 0) {
    const labels = subagentInfo.subagents.slice(0, 3).map((s) => String(s?.role || s?.type_name || 'subagent'))
    const more = subagentInfo.subagents.length > 3 ? ` (+${subagentInfo.subagents.length - 3})` : ''
    return `subagents: ${labels.join(', ')}${more}`
  }
  return ''
}

export function createStreamState(initialConversationId = null) {
  return {
    conversationId: initialConversationId,
    initInfo: null,
    stepsByIndex: new Map(),
    stepOrder: [],
    stepUsageByIndex: new Map(),
    responseChunks: [],
    resultPayload: null,
    nonJsonLines: [],
  }
}

export function currentStepUsage(state) {
  return sumStepUsages(state.stepUsageByIndex.values())
}

export function orderedSteps(state, maxSteps = 100) {
  const list = state.stepOrder
    .map((idx) => state.stepsByIndex.get(idx))
    .filter(Boolean)
  return maxSteps > 0 && list.length > maxSteps ? list.slice(-maxSteps) : list
}

export function currentResponseText(state) {
  const resText = state.resultPayload?.response
  if (typeof resText === 'string' && resText.length > 0) return resText
  return state.responseChunks.join('')
}

export function parseNdjsonLine(rawLine, state, maxSteps = 100, activityTracker = null) {
  const line = String(rawLine || '').trim()
  if (!line) return null

  let payload
  try {
    payload = JSON.parse(line)
  } catch {
    state.nonJsonLines.push(line.slice(0, 500))
    if (state.nonJsonLines.length > 20) state.nonJsonLines = state.nonJsonLines.slice(-20)
    return null
  }

  if (!payload || typeof payload !== 'object' || typeof payload.event !== 'string') return null

  if (typeof payload.conversation_id === 'string' && payload.conversation_id) {
    state.conversationId = payload.conversation_id
  }

  if (payload.event === 'init') {
    if (payload.init && typeof payload.init === 'object') state.initInfo = payload.init
    return 'init'
  }

  if (payload.event === 'step_update') {
    const update = payload.step_update
    if (!update || typeof update !== 'object') return 'step_update'

    if (typeof update.conversation_id === 'string' && update.conversation_id) {
      state.conversationId = update.conversation_id
    }

    const stepIndex = Number.isInteger(update.step_index) ? update.step_index : state.stepOrder.length
    const stepType = String(update.step_type || '')
    const stepState = String(update.state || '')
    const toolName = (typeof update.tool_name === 'string' && update.tool_name)
      || (typeof update.tool_info?.name === 'string' ? update.tool_info.name : null)

    if (update.usage && typeof update.usage === 'object') {
      const stepNorm = normalizeRawUsage(update.usage)
      if (stepNorm) state.stepUsageByIndex.set(stepIndex, stepNorm)
    }

    if (typeof update.text_delta === 'string' && update.text_delta && stepType === 'agent_response') {
      state.responseChunks.push(update.text_delta)
    }

    const summary = summarizeToolInfo(update.tool_info, update.subagent_info)
    const errMsg = update.tool_info?.error
      ? String(update.tool_info.error.message || update.tool_info.error.type || update.tool_info.error)
      : null
    const duration = typeof update.duration_seconds === 'number' ? update.duration_seconds : null

    const existing = state.stepsByIndex.get(stepIndex)
    const now = new Date().toISOString()
    if (!existing) {
      const created = {
        step_index: stepIndex,
        step_type: stepType,
        state: stepState,
        ...(toolName ? { tool_name: toolName } : {}),
        ...(summary ? { tool_summary: summary } : {}),
        ...(duration !== null ? { duration_seconds: duration } : {}),
        ...(errMsg ? { error: errMsg } : {}),
        timestamp: now,
      }
      state.stepsByIndex.set(stepIndex, created)
      state.stepOrder.push(stepIndex)
      if (activityTracker && typeof activityTracker.processStep === 'function') {
        activityTracker.processStep(created, update)
      }
      if (maxSteps > 0 && state.stepOrder.length > maxSteps * 2) {
        const dropCount = state.stepOrder.length - maxSteps
        for (const oldIdx of state.stepOrder.slice(0, dropCount)) state.stepsByIndex.delete(oldIdx)
        state.stepOrder = state.stepOrder.slice(dropCount)
      }
    } else {
      if (stepState) existing.state = stepState
      if (stepType) existing.step_type = stepType
      if (toolName) existing.tool_name = toolName
      if (summary) existing.tool_summary = summary
      if (duration !== null) existing.duration_seconds = duration
      if (errMsg) existing.error = errMsg
      existing.timestamp = now
      if (activityTracker && typeof activityTracker.processStep === 'function') {
        activityTracker.processStep(existing, update)
      }
    }
    return 'step_update'
  }

  if (payload.event === 'result') {
    const res = payload.result
    if (res && typeof res === 'object') {
      state.resultPayload = res
      if (typeof res.conversation_id === 'string' && res.conversation_id) {
        state.conversationId = res.conversation_id
      }
    }
    return 'result'
  }

  return payload.event
}

/** Attach a line-buffered UTF-8 reader to a readable stream and return a flush callback. */
export function attachLineReader(stream, onLine) {
  let buf = ''
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let idx
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, '')
      buf = buf.slice(idx + 1)
      onLine(line)
    }
  })
  return () => {
    if (buf.trim()) onLine(buf.replace(/\r$/, ''))
    buf = ''
  }
}

/** Build a trimmed JSON-serializable snapshot of a task record. */
export function buildTaskSnapshot(record, { includeSteps = true, maxSteps = 100, maxResponseChars = 30000, resolvedUsage } = {}) {
  const { text: responseText, truncated } = truncateText(record.response, maxResponseChars)
  const steps = Array.isArray(record.steps) ? record.steps : []
  const usageObj = resolvedUsage !== undefined ? resolvedUsage : record.usage
  return {
    task_id: record.task_id,
    status: record.status,
    conversation_id: record.conversation_id || null,
    ...(record.is_continuation ? { is_continuation: true } : {}),
    workspace: record.workspace,
    permission_mode: record.permission_mode,
    ...(record.model ? { model: record.model } : {}),
    ...(record.effort ? { effort: record.effort } : {}),
    ...(record.orchestrator ? { orchestrator: record.orchestrator } : {}),
    ...(record.transport ? { transport: record.transport } : {}),
    ...(record.pending_question ? { pending_question: record.pending_question } : {}),
    ...(Array.isArray(record.question_history) && record.question_history.length > 0 ? { question_history: record.question_history } : {}),
    ...(record.dsh_session_id ? { dsh_session_id: record.dsh_session_id } : {}),
    ...(record.origin_session_id ? { origin_session_id: record.origin_session_id } : {}),
    ...(record.parent_task_id ? { parent_task_id: record.parent_task_id } : {}),
    ...(record.job_id ? { job_id: record.job_id } : {}),
    ...(record.notification_mode ? { notification_mode: record.notification_mode } : {}),
    ...(record.fallback_reason ? { fallback_reason: record.fallback_reason } : {}),
    ...(record.fallback_message ? { fallback_message: record.fallback_message } : {}),
    ...(record.waiting_for_tree ? { waiting_for_tree: true } : {}),
    ...(record.queue_position !== undefined ? { queue_position: record.queue_position } : {}),
    ...(record.queued_reason ? { queued_reason: record.queued_reason } : {}),
    ...(record.target_files?.length ? { target_files: record.target_files } : {}),
    ...(record.conflicting_files?.length ? { conflicting_files: record.conflicting_files } : {}),
    ...(record.blocked_by_task_ids?.length ? { blocked_by_task_ids: record.blocked_by_task_ids } : {}),
    ...(record.file_conflicts?.length ? { file_conflicts: record.file_conflicts } : {}),
    ...(record.error_code ? { error_code: record.error_code } : {}),
    ...(record.cli_status ? { cli_status: record.cli_status } : {}),
    ...(record.partial ? { partial: true } : {}),
    ...(record.partial_reason ? { partial_reason: record.partial_reason } : {}),
    ...(record.truncated_by_timeout ? { truncated_by_timeout: true } : {}),
    ...(record.model_fallback ? { model_fallback: record.model_fallback } : {}),
    ...(record.connectivity_failure ? { connectivity_failure: record.connectivity_failure } : {}),
    ...(record.retry_attempts ? { retry_attempts: record.retry_attempts } : {}),
    ...(record.retrying_connection ? { retrying_connection: record.retrying_connection } : {}),
    prompt_preview: record.prompt_preview,
    ...(record.mask_persistence ? { mask_persistence: true } : {}),
    created_at: record.created_at,
    ...(record.started_at ? { started_at: record.started_at } : {}),
    ...(record.started_seq !== undefined ? { started_seq: record.started_seq } : {}),
    updated_at: record.updated_at,
    ...(record.completed_at ? { completed_at: record.completed_at } : {}),
    ...(Array.isArray(record.lifecycle_events) && record.lifecycle_events.length > 0 ? { lifecycle_events: record.lifecycle_events } : {}),
    ...(record.duration_seconds !== undefined ? { duration_seconds: record.duration_seconds } : {}),
    ...(record.num_turns !== undefined ? { num_turns: record.num_turns } : {}),
    ...(record.exit_code !== undefined ? { exit_code: record.exit_code } : {}),
    ...(responseText ? { response: responseText, ...(truncated ? { response_truncated: true } : {}) } : {}),
    ...(record.full_output_path ? { full_output_path: record.full_output_path } : {}),
    ...(record.attached_files?.length ? { attached_files: record.attached_files } : {}),
    ...(record.file_changes?.length ? { file_changes: record.file_changes } : {}),
    ...(record.error ? { error: record.error } : {}),
    ...(record.hint ? { hint: record.hint } : {}),
    ...(usageObj ? { usage: usageObj } : {}),
    ...(record.stderr_tail?.length ? { stderr_tail: record.stderr_tail.slice(-10) } : {}),
    total_steps: steps.length,
    ...(steps.length > 0 ? { last_step: steps[steps.length - 1] } : {}),
    ...(includeSteps && steps.length > 0 ? { recent_steps: steps.slice(-maxSteps) } : {}),
  }
}
