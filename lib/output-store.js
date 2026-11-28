/**
 * Full Markdown transcript persistence (`outputs/<task_id>.md`) and usage aggregation.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir } from './agy-env.js'
import { truncateText } from './stream-parser.js'
import { computeUsageStats, formatUsageMarkdown, isZeroUsage, normalizeRawUsage } from './usage-stats.js'

export { computeUsageStats }

const MAX_OUTPUT_FILES = 100
const MAX_PERSISTED_TASKS = 100
const SAFE_TASK_ID_RE = /^[a-zA-Z0-9_-]+$/

/** Load persisted tasks from disk and convert orphaned `running` entries to `interrupted`. */
export function loadTasksFile(tasksFile, tasksMap) {
  if (!existsSync(tasksFile)) return
  try {
    const items = JSON.parse(readFileSync(tasksFile, 'utf8'))
    if (!Array.isArray(items)) return
    let changed = false
    for (const item of items) {
      if (!item || typeof item !== 'object' || !item.task_id) continue
      if (item.status === 'running' || item.status === 'queued') {
        item.status = 'interrupted'
        item.error = item.error || 'DeepSeek Harness restarted before task completed.'
        item.updated_at = new Date().toISOString()
        if (item.usage && typeof item.usage === 'object') {
          const norm = normalizeRawUsage(item.usage)
          if (!norm || isZeroUsage(norm)) {
            item.usage = null
          } else {
            item.usage = {
              ...norm,
              scope: item.usage.scope || 'step_sum',
              ...(item.usage.upstream_cumulative ? { upstream_cumulative: item.usage.upstream_cumulative } : {}),
              partial: true,
              partial_reason: 'interrupted',
            }
          }
        }
        changed = true
      }
      tasksMap.set(item.task_id, item)
    }
    if (changed) saveTasksFile(tasksFile, tasksMap)
  } catch { /* ignore corrupt tasks file */ }
}

/** Persist bounded tasks list atomically to disk. */
export function saveTasksFile(tasksFile, tasksMap, activeProcesses = null) {
  mkdirSync(dirname(tasksFile), { recursive: true })
  const all = [...tasksMap.values()].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
  const rawKeep = all.length > MAX_PERSISTED_TASKS ? all.slice(-MAX_PERSISTED_TASKS) : all
  if (rawKeep.length < all.length) {
    const keepIds = new Set(rawKeep.map((t) => t.task_id))
    for (const [id, item] of tasksMap.entries()) {
      const isLive = item && (item.status === 'running' || item.status === 'queued')
      if (!keepIds.has(id) && !isLive && !(activeProcesses && activeProcesses.has(id))) tasksMap.delete(id)
    }
  }
  const keep = rawKeep.map((item) => {
    if (!item || !Object.hasOwn(item, 'pending_question')) return item
    const copy = { ...item }
    delete copy.pending_question
    return copy
  })
  const tmp = `${tasksFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  const raw = JSON.stringify(keep, null, 2)
  writeFileSync(tmp, raw, 'utf8')
  try {
    renameSync(tmp, tasksFile)
  } catch {
    writeFileSync(tasksFile, raw, 'utf8')
    try { unlinkSync(tmp) } catch { /* ignore */ }
  }
}

function formatTaskMarkdown(record) {
  const timeoutTag = record.truncated_by_timeout || record.error_code === 'PRINT_TIMEOUT'
    ? '（被超时截断，结果不完整）'
    : ''
  const modelBase = `${record.model || 'CLI 默认'}${record.effort ? ` (effort: ${record.effort})` : ''}${record.orchestrator ? ` [Planner: ${record.orchestrator.plannerLabel || '-'} | Executor: ${record.orchestrator.executorLabel || '-'}]` : ''}`
  const modelFallbackTag = record.model_fallback?.reason
    ? ` （已从 \`${record.model_fallback.requested_model}\` 回落：${record.model_fallback.reason}）`
    : ''
  const lines = [
    `# Antigravity Task \`${record.task_id}\``,
    '',
    '| 字段 | 值 |',
    '| :--- | :--- |',
    `| 状态 | ${record.status}${record.cli_status ? ` (${record.cli_status})` : ''}${timeoutTag} |`,
    `| 模型 | ${modelBase}${modelFallbackTag} |`,
    `| 权限模式 | ${record.permission_mode} |`,
    `| 工作区 | \`${record.workspace}\` |`,
    `| AGY 会话 ID | \`${record.conversation_id || '-'}\` |`,
    `| 耗时 | ${record.duration_seconds !== undefined ? `${record.duration_seconds.toFixed(2)}s` : '-'} |`,
    `| 创建时间 | ${record.created_at || '-'} |`,
    `| 完成时间 | ${record.completed_at || '-'} |`,
    `| Token 用量 | ${formatUsageMarkdown(record.usage)} |`,
  ]

  const masked = Boolean(record.mask_persistence)
  lines.push('', '## Prompt 摘要', '', masked ? (record.prompt_preview || '[未脱敏直通 · 提示词未落盘]') : (record.prompt_preview || '(empty)'), '')

  if (!masked && Array.isArray(record.attached_files) && record.attached_files.length > 0) {
    lines.push('## 透传附件', '')
    for (const file of record.attached_files) {
      lines.push(`- ${file.name} (${file.type}) -> \`${file.path}\``)
    }
    lines.push('')
  }

  if (!masked && Array.isArray(record.file_changes) && record.file_changes.length > 0) {
    lines.push(`## 文件变更汇总 (${record.file_changes.length})`, '')
    for (const fc of record.file_changes) {
      const verb = fc.kind === 'create' ? 'Created' : fc.kind === 'delete' ? 'Deleted' : 'Edited'
      lines.push(`- \`${verb}\` \`${fc.rel_path || fc.name}\` (+${fc.added || 0} / -${fc.removed || 0})`)
    }
    lines.push('')
  }

  const steps = Array.isArray(record.steps) ? record.steps : []
  if (steps.length > 0) {
    lines.push(`## 执行步骤 (${steps.length})`, '')
    for (const step of steps) {
      const dur = step.duration_seconds !== undefined ? ` (${step.duration_seconds.toFixed(2)}s)` : ''
      const label = masked
        ? (step.tool_name || step.step_type)
        : (step.action_label
          ? `${step.action_label} ${step.target_label || ''}`.trim()
          : (step.tool_summary || step.tool_name || step.step_type))
      const diffText = !masked && step.diff ? ` [+${step.diff.added || 0} -${step.diff.removed || 0}]` : ''
      const err = !masked && step.error ? ` — ERROR: ${step.error}` : ''
      lines.push(`- [${step.step_index}] \`${step.state}\` ${label}${diffText}${dur}${err}`)
    }
    lines.push('')
  }

  if (!masked && Array.isArray(record.question_history) && record.question_history.length > 0) {
    lines.push(`## 用户问答记录 (${record.question_history.length})`, '')
    for (const q of record.question_history) {
      const statusLabel = q.outcome === 'answered'
        ? '已回答'
        : q.outcome === 'skipped'
          ? '已跳过'
          : q.outcome === 'canceled'
            ? '已取消'
            : '未回答'
      const reasonSuffix = q.reason ? ` (${q.reason})` : ''
      lines.push(`- ${statusLabel}${reasonSuffix} · ${q.count || 1} 个问题`)
      if (Array.isArray(q.items)) {
        for (const item of q.items) {
          lines.push(`  - Q: ${item.question}`)
          lines.push(`  - A: ${item.answer}`)
        }
      }
    }
    lines.push('')
  }

  const outputHeading = record.truncated_by_timeout || record.status === 'partial'
    ? '## 部分输出（被超时截断，结果不完整）'
    : '## 完整输出'
  lines.push(
    outputHeading,
    '',
    masked
      ? '(未脱敏直通任务，输出原文未落盘)'
      : (record.response ? record.response : '(无文本输出)'),
    '',
  )

  if (record.error) {
    const errHeader = record.error_code ? `## 错误信息 (${record.error_code})` : '## 错误信息'
    const safeMaskedError = record.error_code === 'CONNECTIVITY_ERROR' || record.error_code === 'PRINT_TIMEOUT'
      ? record.error
      : 'Task failed (details omitted for unredacted dispatch)'
    lines.push(errHeader, '', '```text', masked ? safeMaskedError : record.error, '```', '')
  }
  if (!masked && Array.isArray(record.file_conflicts) && record.file_conflicts.length > 0) {
    lines.push('## 文件写冲突记录', '')
    for (const fc of record.file_conflicts) {
      lines.push(`- \`${fc.file}\` 被运行中任务 \`${fc.holder_task_id}\` 占用`)
    }
    lines.push('')
  }
  if (!masked && Array.isArray(record.stderr_tail) && record.stderr_tail.length > 0) {
    lines.push('## Stderr 摘要', '', '```text', ...record.stderr_tail, '```', '')
  }
  return lines.join('\n')
}

export class OutputStore {
  constructor(stateDir = join(dshHomeDir(), 'antigravity-mode')) {
    this.outputsDir = join(stateDir, 'outputs')
  }

  pruneOldFiles() {
    if (!existsSync(this.outputsDir)) return
    try {
      const files = readdirSync(this.outputsDir)
        .filter((name) => name.endsWith('.md'))
        .map((name) => {
          const full = join(this.outputsDir, name)
          return { full, mtimeMs: statSync(full).mtimeMs }
        })
        .sort((a, b) => a.mtimeMs - b.mtimeMs)
      if (files.length <= MAX_OUTPUT_FILES) return
      for (const old of files.slice(0, files.length - MAX_OUTPUT_FILES)) {
        try { unlinkSync(old.full) } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  writeTaskOutput(record) {
    if (!record || !SAFE_TASK_ID_RE.test(String(record.task_id || ''))) return null
    mkdirSync(this.outputsDir, { recursive: true })
    const dest = join(this.outputsDir, `${record.task_id}.md`)
    const tmp = `${dest}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    const raw = formatTaskMarkdown(record)
    writeFileSync(tmp, raw, 'utf8')
    try {
      renameSync(tmp, dest)
    } catch {
      writeFileSync(dest, raw, 'utf8')
      try { unlinkSync(tmp) } catch { /* ignore */ }
    }
    this.pruneOldFiles()
    return dest
  }

  readTaskOutput(taskId, maxChars = 60000) {
    const clean = String(taskId || '').trim()
    if (!SAFE_TASK_ID_RE.test(clean)) {
      return { ok: false, error: 'Invalid task_id' }
    }
    const target = join(this.outputsDir, `${clean}.md`)
    if (!existsSync(target)) {
      return { ok: false, error: 'Output log file not found', path: target }
    }
    const raw = readFileSync(target, 'utf8')
    const { text, truncated } = truncateText(raw, maxChars)
    return {
      ok: true,
      path: target,
      content: text,
      truncated,
      totalChars: raw.length,
    }
  }
}
