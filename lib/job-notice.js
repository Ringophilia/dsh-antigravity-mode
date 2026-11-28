/**
 * Structured, UTF-8 byte-bounded, privacy-safe completion notice and live progress
 * formatters for host `ctx.jobs` integration.
 */

export const HOST_DEFAULT_NOTICE_BYTES = 2048

export function utf8ByteLength(text) {
  return Buffer.byteLength(String(text || ''), 'utf8')
}

/**
 * Truncate a string cleanly on UTF-16 code-unit / surrogate boundaries so its
 * UTF-8 byte length never exceeds `maxBytes`.
 */
export function truncateUtf8Bytes(text, maxBytes, suffix = '…') {
  const str = String(text || '')
  if (maxBytes <= 0) return ''
  if (utf8ByteLength(str) <= maxBytes) return str
  const suffixStr = String(suffix || '')
  const suffixBytes = utf8ByteLength(suffixStr)
  if (suffixBytes >= maxBytes) {
    let out = ''
    let bytes = 0
    for (const ch of str) {
      const chBytes = utf8ByteLength(ch)
      if (bytes + chBytes > maxBytes) break
      out += ch
      bytes += chBytes
    }
    return out
  }
  const budget = maxBytes - suffixBytes
  let out = ''
  let bytes = 0
  for (const ch of str) {
    const chBytes = utf8ByteLength(ch)
    if (bytes + chBytes > budget) break
    out += ch
    bytes += chBytes
  }
  return out + suffixStr
}

export function formatDurationSeconds(seconds) {
  const s = Number(seconds)
  if (!Number.isFinite(s) || s < 0) return '0.00s'
  if (s < 60) return `${s.toFixed(2)}s`
  const mins = Math.floor(s / 60)
  const rem = (s - mins * 60).toFixed(1)
  return `${mins}m${rem}s`
}

export function resolveElapsedSeconds(record) {
  if (!record) return 0
  if (typeof record.duration_seconds === 'number' && Number.isFinite(record.duration_seconds) && record.duration_seconds >= 0) {
    return record.duration_seconds
  }
  const startIso = record.started_at || record.created_at
  const endIso = record.completed_at || record.updated_at
  const startMs = startIso ? Date.parse(startIso) : NaN
  const endMs = endIso ? Date.parse(endIso) : Date.now()
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
    return (endMs - startMs) / 1000
  }
  return 0
}

/**
 * Build a single-line, privacy-safe job label bounded to <= 72 UTF-8 bytes.
 * Never includes unredacted plaintext or raw delegate goals.
 */
export function buildJobLabel({
  taskId = '',
  runId = '',
  promptPreview = '',
  maskPersistence = false,
  unitCount = 1,
  level = 'L1',
} = {}) {
  if (runId) {
    const raw = maskPersistence
      ? `delegate ${runId} (直转·未脱敏)`
      : `delegate ${runId} (${unitCount}切片·${level || 'L1'})`
    return truncateUtf8Bytes(raw.replace(/[\r\n]+/g, ' '), 72)
  }
  if (maskPersistence) {
    return truncateUtf8Bytes(`task ${taskId} (未脱敏直通)`, 72)
  }
  const cleanPreview = String(promptPreview || '').replace(/[\r\n]+/g, ' ').trim()
  const raw = cleanPreview ? `task ${taskId}: ${cleanPreview}` : `task ${taskId}`
  return truncateUtf8Bytes(raw, 72)
}

/**
 * Format a concise single-line progress string for `jobHandle.updateProgress()`.
 */
export function formatTaskProgress(record) {
  if (!record) return '执行中'
  if (record.status === 'queued') {
    const pos = record.queue_position || 1
    const why = record.queued_reason === 'file_conflict' ? '等待文件释放' : '等待并发槽位'
    return truncateUtf8Bytes(`排队中 · 第 ${pos} 位 (${why})`, 120)
  }
  if (record.pending_question) {
    const count = Number(record.pending_question.count || 1)
    return truncateUtf8Bytes(`等待用户直接回答 Antigravity 提问（${count} 个问题）`, 120)
  }
  if (record.waiting_for_tree) {
    return '主进程已返回 · 等待子代理进程树退出'
  }
  if (record.retrying_connection) {
    const r = record.retrying_connection
    return truncateUtf8Bytes(
      `连接失败 · 等待代理重连 (${r.attempt || 1}/${r.max_retries || 5} · 探测 ${r.target_proxy || '7897'})`,
      120,
    )
  }
  const steps = Array.isArray(record.steps) ? record.steps : []
  if (record.mask_persistence) {
    return truncateUtf8Bytes(`执行中 · 已完成 ${steps.length} 步`, 120)
  }
  const last = steps.length > 0 ? steps[steps.length - 1] : null
  if (last) {
    if (last.activity_kind === 'subagent') {
      const target = last.target_label || last.tool_summary || 'subagent'
      return truncateUtf8Bytes(`执行中 · 子代理活动中 (${target}) · 第 ${steps.length} 步`, 120)
    }
    const verb = last.action_label || last.tool_name || last.step_type || 'Step'
    const target = last.target_label || last.tool_summary || ''
    return truncateUtf8Bytes(`执行中 · 第 ${steps.length} 步 · ${verb}${target ? ` ${target}` : ''}`, 120)
  }
  return '执行中 · 正在启动 Antigravity'
}

/**
 * Compute exact UTF-8 byte length of `@deepseek-ai/dsh-tool-jobs`'s inline wrapper
 * around `JobOutcome.result` so the combined notice stays within `hostLimitBytes`.
 */
export function computeToolJobsHeaderBytes({
  jobId = '',
  kind = 'antigravity',
  label = '',
  jobStatus = 'completed',
  detail = '',
} = {}) {
  const cleanLabel = String(label || '').trimStart().replace(/[\r\n]+/g, ' ')
  const statusStr = detail ? `[status: ${jobStatus}, ${detail}]` : `[status: ${jobStatus}]`
  const head = `background job ${jobId} (${kind}: ${cleanLabel}) finished ${statusStr}. Output:\n`
  return utf8ByteLength(head)
}

function formatFileEntry(fc) {
  const rel = String(fc?.rel_path || fc?.name || fc?.path || 'unknown').replace(/[\r\n]+/g, ' ')
  const add = Number(fc?.added || 0)
  const del = Number(fc?.removed || 0)
  const tag = fc?.kind === 'create' ? ' [新增]' : fc?.kind === 'delete' ? ' [删除]' : ''
  return `${rel}${tag}(+${add}/-${del})`
}

function formatFileChangesLine(fileChanges, { maskPersistence, diffAvailable, maxItems = 6 } = {}) {
  const list = Array.isArray(fileChanges) ? fileChanges : []
  const diffStr = diffAvailable ? '可用（readDiff/任务卡片）' : '无'
  if (list.length === 0) {
    return diffAvailable
      ? `无；diff: ${diffStr}`
      : '无；diff: 无'
  }
  if (maskPersistence) {
    const diffMasked = diffAvailable ? '可用（仅内存态）' : '无'
    return `已变更 ${list.length} 个文件（未脱敏直通，路径已省略）；diff: ${diffMasked}`
  }
  const shown = list.slice(0, maxItems).map(formatFileEntry)
  const rest = list.length - shown.length
  const tail = rest > 0 ? ` 等共 ${list.length} 个文件` : ''
  return `${shown.join('、')}${tail}；diff: ${diffStr}`
}

function assembleNoticeLines({ statusText, durationText, filesText, unresolvedText, reasonText, nextText }) {
  return [
    `状态: ${statusText}`,
    `耗时: ${durationText}`,
    `文件变更与 diff: ${filesText}`,
    `未还原占位符: ${unresolvedText}`,
    `拒答或失败原因: ${reasonText}`,
    `下一步建议: ${nextText}`,
  ].join('\n')
}

function fitSixSectionNotice({
  statusText,
  durationText,
  fileChanges,
  maskPersistence,
  diffAvailable,
  extraFileNote = '',
  unresolvedText,
  reasonText,
  nextText,
  bodyBudget,
}) {
  const countsToTry = [8, 5, 3, 2, 1]
  for (const maxItems of countsToTry) {
    const filesText = formatFileChangesLine(fileChanges, { maskPersistence, diffAvailable, maxItems }) + extraFileNote
    const candidate = assembleNoticeLines({ statusText, durationText, filesText, unresolvedText, reasonText, nextText })
    if (utf8ByteLength(candidate) <= bodyBudget) return candidate
  }

  const compactFiles = (Array.isArray(fileChanges) && fileChanges.length > 0
    ? `共 ${fileChanges.length} 个文件；diff: ${diffAvailable ? '可用' : '无'}`
    : `无；diff: ${diffAvailable ? '可用' : '无'}`) + extraFileNote

  const shrinkOrder = [
    { key: 'reasonText', max: 240 },
    { key: 'reasonText', max: 120 },
    { key: 'unresolvedText', max: 120 },
    { key: 'nextText', max: 160 },
    { key: 'reasonText', max: 64 },
    { key: 'nextText', max: 96 },
  ]
  const cur = {
    statusText,
    durationText,
    filesText: compactFiles,
    unresolvedText,
    reasonText,
    nextText,
  }
  let text = assembleNoticeLines(cur)
  if (utf8ByteLength(text) <= bodyBudget) return text

  for (const step of shrinkOrder) {
    cur[step.key] = truncateUtf8Bytes(cur[step.key], step.max)
    text = assembleNoticeLines(cur)
    if (utf8ByteLength(text) <= bodyBudget) return text
  }
  return truncateUtf8Bytes(text, bodyBudget)
}

/**
 * Build a 6-field completion notice for a single Antigravity task (`antigravity_run` / `antigravity_continue`).
 */
export function buildTaskCompletionNotice({
  snapshot,
  jobId = '',
  kind = 'antigravity',
  label = '',
  jobStatus = 'completed',
  detail = '',
  diffAvailable = false,
  unresolvedPlaceholders = [],
  hostLimitBytes = HOST_DEFAULT_NOTICE_BYTES,
} = {}) {
  const snap = snapshot || {}
  const masked = Boolean(snap.mask_persistence)
  const headerBytes = computeToolJobsHeaderBytes({ jobId, kind, label, jobStatus, detail })
  const bodyBudget = Math.max(200, hostLimitBytes - headerBytes - 16)

  const isPrintTimeout = Boolean(
    snap.truncated_by_timeout ||
    snap.error_code === 'PRINT_TIMEOUT' ||
    (snap.status === 'partial' && snap.partial_reason === 'timeout'),
  )
  const isConnectivity = snap.error_code === 'CONNECTIVITY_ERROR' || Boolean(snap.connectivity_failure)

  const convPart = snap.conversation_id ? `, conv: ${snap.conversation_id}` : ''
  const timeoutTag = isPrintTimeout ? ' · 被超时截断，结果不完整' : ''
  const fallbackTag = snap.model_fallback ? ' · 模型已回落至 CLI 默认模型' : ''
  const statusText = `${snap.status || jobStatus} (task_id: ${snap.task_id || '-'}${jobId ? `, job_id: ${jobId}` : ''}${convPart})${timeoutTag}${fallbackTag}`

  const wasQueued = Array.isArray(snap.lifecycle_events) && snap.lifecycle_events.some((e) => e?.type === 'queued')
  const durationText = `${formatDurationSeconds(resolveElapsedSeconds(snap))}${wasQueued ? '（含排队）' : ''}`

  const unresolvedList = Array.isArray(unresolvedPlaceholders) ? unresolvedPlaceholders.filter(Boolean) : []
  const unresolvedText = unresolvedList.length > 0
    ? `${unresolvedList.length} 处 (${unresolvedList.slice(0, 6).join(', ')})`
    : '无'

  let reasonText = '无'
  if (snap.status === 'canceled') {
    reasonText = '任务已中止'
  } else if (isPrintTimeout) {
    reasonText = `被超时截断，结果不完整（CLI 打印超时 / ${snap.cli_status || 'DEADLINE_EXCEEDED'}，已保留超时前的部分输出、步骤与用量数据）`
  } else if (isConnectivity) {
    const connBase = snap.hint || snap.connectivity_failure?.reason || '请先启动 Clash Verge 或检查代理配置'
    const retryPart = snap.retry_attempts ? `（已重试 ${snap.retry_attempts} 次）` : ''
    reasonText = `连接失败：${connBase}${retryPart}`
  } else if (snap.status === 'failed') {
    if (masked) {
      reasonText = snap.error_code === 'FILE_CONFLICT'
        ? '并发文件写冲突（未脱敏直通，路径已省略）'
        : '未脱敏直通任务失败（详情已省略）'
    } else {
      const parts = [snap.error, snap.hint].filter(Boolean)
      reasonText = parts.length > 0 ? parts.join('；').replace(/[\r\n]+/g, ' ') : '执行失败'
    }
  }

  let nextText = `调用 antigravity_status(task_id: "${snap.task_id || ''}") 查看完整输出，或用 antigravity_continue(task_id: "${snap.task_id || ''}") 继续追问。`
  if (isPrintTimeout) {
    nextText = `已保留超时前产生的部分输出、步骤与用量数据；调用 antigravity_status(task_id: "${snap.task_id || ''}") 查看部分结果，或用 antigravity_continue(task_id: "${snap.task_id || ''}") 续跑，也可调大 defaultTimeoutSeconds。`
  } else if (isConnectivity) {
    const expPort = snap.connectivity_failure?.expected_port || 7897
    nextText = `请先启动代理（如 Clash Verge / 确认端口 ${expPort} 监听）或修正代理地址配置后重新派发任务。`
  } else if (snap.status === 'failed') {
    nextText = masked
      ? `请调用 antigravity_status(task_id: "${snap.task_id || ''}") 检查内存态错误后重试或调整策略。`
      : `请查看失败原因并调用 antigravity_status(task_id: "${snap.task_id || ''}")，必要时用 antigravity_continue(task_id: "${snap.task_id || ''}") 修正。`
  } else if (snap.status === 'canceled') {
    nextText = `任务已中止；如需重启请重新派发 antigravity_run 或 antigravity_continue(task_id: "${snap.task_id || ''}")。`
  }
  if (snap.model_fallback?.reason) {
    nextText = `模型回落说明：${snap.model_fallback.reason}；${nextText}`
  }
  const hasUnansweredQ = Array.isArray(snap.question_history) && snap.question_history.some((q) => q?.outcome === 'unanswered')
  if (hasUnansweredQ) {
    nextText = `${nextText}（提示：任务中存在因未连接交互界面而跳过的提问）`
  }

  return fitSixSectionNotice({
    statusText,
    durationText,
    fileChanges: snap.file_changes,
    maskPersistence: masked,
    diffAvailable,
    unresolvedText,
    reasonText,
    nextText,
    bodyBudget,
  })
}

/**
 * Build a 6-field completion notice for a delegated PurgePipeline run (`antigravity_delegate`).
 * Strictly omits raw goals, restored plaintext responses, and unredacted errors.
 */
export function buildDelegateCompletionNotice({
  runResult = null,
  runRecord = null,
  jobId = '',
  taskId = '',
  kind = 'antigravity',
  label = '',
  jobStatus = 'completed',
  detail = '',
  diffAvailable = false,
  error = null,
  hostLimitBytes = HOST_DEFAULT_NOTICE_BYTES,
} = {}) {
  const runId = runResult?.run_id || runRecord?.run_id || '-'
  const enabled = runRecord ? runRecord.enabled !== false : runResult?.enabled !== false
  const masked = !enabled
  const status = runResult?.status || runRecord?.status || (error ? 'failed' : jobStatus)
  const headerBytes = computeToolJobsHeaderBytes({ jobId, kind, label, jobStatus, detail })
  const bodyBudget = Math.max(200, hostLimitBytes - headerBytes - 16)

  const stats = runResult?.stats || runRecord?.stats || null
  const statsPart = stats ? ` [${stats.completed || 0}/${stats.dispatched || 0} 完成]` : ''
  const taskPart = taskId ? `, task_id: ${taskId}` : ''

  const startMs = runRecord?.created_at ? Date.parse(runRecord.created_at) : NaN
  const endMs = runRecord?.updated_at ? Date.parse(runRecord.updated_at) : Date.now()
  const elapsedSec = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
    ? (endMs - startMs) / 1000
    : 0
  const durationText = formatDurationSeconds(elapsedSec)

  const diskResults = Array.isArray(runRecord?.results) ? runRecord.results : []
  const liveResults = Array.isArray(runResult?.results) ? runResult.results : []
  const noticeResults = diskResults.length > 0 ? diskResults : liveResults
  const diskUnits = Array.isArray(runRecord?.units) ? runRecord.units : []
  const fileChanges = []
  const seenFiles = new Set()
  for (const item of [...diskResults, ...diskUnits]) {
    for (const fc of item?.file_changes || []) {
      const key = String(fc?.rel_path || fc?.name || fc?.path || '')
      if (!key || seenFiles.has(key)) continue
      seenFiles.add(key)
      fileChanges.push(fc)
    }
  }
  const wb = runResult?.writeback || runRecord?.writeback
  const wbNote = wb
    ? `；镜像回填 written=${wb.written || 0}, refused=${wb.refused || 0}, skipped=${wb.skipped || 0}`
    : ''

  const unresolved = Array.isArray(runResult?.unresolved_placeholders)
    ? runResult.unresolved_placeholders.filter(Boolean)
    : []
  const unresolvedText = unresolved.length > 0
    ? `${unresolved.length} 处 (${unresolved.slice(0, 6).join(', ')})`
    : '无'

  const reasons = []
  const fallbackReasons = []
  let hasPrintTimeout = false
  let hasConnectivityError = false
  if (error) {
    reasons.push(masked ? '未脱敏直通委派异常（详情已省略）' : String(error instanceof Error ? error.message : error))
  }
  if (wb?.refused > 0) reasons.push(`镜像写回拒绝 ${wb.refused} 个文件`)
  if (wb?.error) reasons.push(masked ? '镜像写回异常' : String(wb.error))
  for (const r of noticeResults) {
    if (r?.model_fallback?.reason) fallbackReasons.push(r.model_fallback.reason)
    if (r?.refusal?.isRefusal) {
      const rsn = Array.isArray(r.refusal.reasons) ? r.refusal.reasons.slice(0, 2).join(',') : 'refusal'
      reasons.push(`${r.slice_id}: 拒答(${rsn})`)
    } else if (r?.truncated_by_timeout || r?.error_code === 'PRINT_TIMEOUT') {
      hasPrintTimeout = true
      reasons.push(`${r.slice_id}: 被超时截断，结果不完整（已保留部分输出与用量）`)
    } else if (r?.error_code === 'CONNECTIVITY_ERROR' || r?.connectivity_failure) {
      hasConnectivityError = true
      const connHint = r.hint || r.connectivity_failure?.reason || '请先启动代理'
      reasons.push(`${r.slice_id}: 连接失败：${connHint}`)
    } else if (r?.empty_output) {
      reasons.push(`${r.slice_id}: 空产出(${r.empty_output.cause || r.empty_output.code || 'EMPTY_OUTPUT'})`)
    } else if (r?.error && (r.status === 'failed' || r.status === 'blocked' || r.status === 'partial')) {
      reasons.push(masked ? `${r.slice_id}: 执行失败（详情已省略）` : `${r.slice_id}: ${String(r.error).replace(/[\r\n]+/g, ' ')}`)
    }
  }
  const reasonText = reasons.length > 0 ? reasons.join('；') : (status === 'canceled' ? '任务已中止' : '无')
  const timeoutTag = hasPrintTimeout ? ' · 被超时截断，结果不完整' : ''
  const fallbackTag = fallbackReasons.length > 0 ? ' · 模型已回落至 CLI 默认模型' : ''
  const statusText = `${status}${statsPart} (run_id: ${runId}${taskPart}${jobId ? `, job_id: ${jobId}` : ''})${timeoutTag}${fallbackTag}`

  let nextText = `调用 antigravity_delegate_status(run_id: "${runId}") 获取已还原完整结果与验收建议。`
  if (status === 'blocked') {
    nextText = `部分/全部切片被拒答，请调用 antigravity_delegate_status(run_id: "${runId}") 核查后缩小范围或补充 glossary 重跑。`
  } else if (hasPrintTimeout) {
    nextText = `部分/全部切片被超时截断，结果不完整；调用 antigravity_delegate_status(run_id: "${runId}") 查看已保留的部分输出与用量，或调大 defaultTimeoutSeconds 后重跑。`
  } else if (hasConnectivityError && status === 'failed') {
    nextText = '连接或代理异常，请先启动 Clash Verge（默认端口 7897）或检查代理地址配置后重新派发。'
  } else if (unresolved.length > 0 || wb?.refused > 0) {
    nextText = `存在未还原占位符或写回拒绝，请立即调用 antigravity_delegate_status(run_id: "${runId}") 核验并人工复查。`
  }
  if (fallbackReasons.length > 0) {
    nextText = `模型回落说明：${fallbackReasons.join('；')}；${nextText}`
  }

  return fitSixSectionNotice({
    statusText,
    durationText,
    fileChanges,
    maskPersistence: masked,
    diffAvailable,
    extraFileNote: wbNote,
    unresolvedText,
    reasonText,
    nextText,
    bodyBudget,
  })
}
