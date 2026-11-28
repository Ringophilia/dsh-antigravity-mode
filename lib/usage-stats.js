/**
 * Unified token usage normalization, continuation deduplication, partial/missing handling,
 * and session/global statistical reconciliation.
 */

export const USAGE_FORMULA_TEXT =
  '总 Token = 实际输入 + 输出（不含缓存命中，思考 Token 单独列出不重复叠加）'

export const KNOWN_USAGE_SCOPES = new Set([
  'single_turn',
  'turn_delta',
  'turn_direct',
  'step_sum',
  'unsplit_cumulative',
  'total_only',
])

const PARTIAL_REASON_LABELS = {
  canceled: '已中止',
  timeout: '超时',
  partial: '不完整',
  failed: '失败',
  interrupted: '已中断',
  running: '进行中',
}

function finiteNonNeg(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0
}

function stripCounters(norm) {
  if (!norm) return null
  return {
    input_tokens: norm.input_tokens,
    output_tokens: norm.output_tokens,
    thinking_tokens: norm.thinking_tokens,
    cache_read_tokens: norm.cache_read_tokens,
    total_tokens: norm.total_tokens,
    has_breakdown: Boolean(norm.has_breakdown),
  }
}

export function detectPartialReason(record, statusOverride = '') {
  const status = String(statusOverride || record?.status || '').trim().toLowerCase()
  if (status === 'canceled') return 'canceled'
  if (status === 'interrupted') return 'interrupted'
  if (status === 'running' || status === 'queued') return 'running'
  if (status === 'partial' || status === 'failed') {
    if (record?.error_code === 'PRINT_TIMEOUT' || record?.truncated_by_timeout) return 'timeout'
    const cliStatus = String(record?.cli_status || '').trim().toUpperCase()
    if (cliStatus === 'TIMEOUT' || cliStatus === 'DEADLINE_EXCEEDED') return 'timeout'
    const errText = `${record?.error || ''} ${Array.isArray(record?.stderr_tail) ? record.stderr_tail.join(' ') : ''}`
    if (/print[\s_-]*timeout|deadline_exceeded|timed?\s*out|timeout/i.test(errText)) return 'timeout'
    return status === 'partial' ? 'partial' : 'failed'
  }
  return null
}

/**
 * Normalize a raw usage object into reconciled counters.
 * Enforces `total_tokens = input_tokens + output_tokens` whenever breakdown exists
 * so cache_read_tokens and thinking_tokens are never double-counted into total.
 */
export function normalizeRawUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const hasIn = finiteNonNeg(raw.input_tokens)
  const hasOut = finiteNonNeg(raw.output_tokens)
  const hasTotal = finiteNonNeg(raw.total_tokens)
  const hasThink = finiteNonNeg(raw.thinking_tokens)
  const hasCache = finiteNonNeg(raw.cache_read_tokens)

  if (!hasIn && !hasOut && !hasTotal && !hasThink && !hasCache) return null

  const thinking_tokens = Math.round(hasThink ? raw.thinking_tokens : 0)
  const cache_read_tokens = Math.round(hasCache ? raw.cache_read_tokens : 0)

  if (hasIn || hasOut) {
    const input_tokens = Math.round(hasIn ? raw.input_tokens : 0)
    const output_tokens = Math.round(hasOut ? raw.output_tokens : 0)
    return {
      input_tokens,
      output_tokens,
      thinking_tokens,
      cache_read_tokens,
      total_tokens: input_tokens + output_tokens,
      has_breakdown: true,
    }
  }

  return {
    input_tokens: null,
    output_tokens: null,
    thinking_tokens,
    cache_read_tokens,
    total_tokens: Math.round(hasTotal ? raw.total_tokens : 0),
    has_breakdown: false,
  }
}

export function isZeroUsage(norm) {
  if (!norm || typeof norm !== 'object') return true
  return (
    (norm.input_tokens || 0) === 0
    && (norm.output_tokens || 0) === 0
    && (norm.total_tokens || 0) === 0
    && (norm.thinking_tokens || 0) === 0
    && (norm.cache_read_tokens || 0) === 0
  )
}

export function isMonotonicGte(next, prev) {
  if (!next || !prev) return false
  if (next.has_breakdown && prev.has_breakdown) {
    return (
      next.input_tokens >= prev.input_tokens
      && next.output_tokens >= prev.output_tokens
      && next.thinking_tokens >= prev.thinking_tokens
      && next.cache_read_tokens >= prev.cache_read_tokens
      && next.total_tokens >= prev.total_tokens
    )
  }
  return (
    next.total_tokens >= prev.total_tokens
    && next.thinking_tokens >= prev.thinking_tokens
    && next.cache_read_tokens >= prev.cache_read_tokens
  )
}

function isStrictlyGreater(a, b) {
  if (!a || !b) return false
  if (a.total_tokens > b.total_tokens) return true
  if (a.has_breakdown && b.has_breakdown) {
    return a.input_tokens > b.input_tokens || a.output_tokens > b.output_tokens
  }
  return false
}

export function subtractCounters(next, prev) {
  if (!next) return null
  if (!prev) return stripCounters(next)
  const thinking_tokens = Math.max(0, (next.thinking_tokens || 0) - (prev.thinking_tokens || 0))
  const cache_read_tokens = Math.max(0, (next.cache_read_tokens || 0) - (prev.cache_read_tokens || 0))

  if (next.has_breakdown && prev.has_breakdown) {
    const input_tokens = Math.max(0, next.input_tokens - prev.input_tokens)
    const output_tokens = Math.max(0, next.output_tokens - prev.output_tokens)
    return {
      input_tokens,
      output_tokens,
      thinking_tokens,
      cache_read_tokens,
      total_tokens: input_tokens + output_tokens,
      has_breakdown: true,
    }
  }

  if (next.has_breakdown && (prev.total_tokens || 0) === 0) {
    return {
      input_tokens: next.input_tokens,
      output_tokens: next.output_tokens,
      thinking_tokens,
      cache_read_tokens,
      total_tokens: next.input_tokens + next.output_tokens,
      has_breakdown: true,
    }
  }

  return {
    input_tokens: null,
    output_tokens: null,
    thinking_tokens,
    cache_read_tokens,
    total_tokens: Math.max(0, (next.total_tokens || 0) - (prev.total_tokens || 0)),
    has_breakdown: false,
  }
}

export function addCounters(a, b) {
  if (!a) return stripCounters(b)
  if (!b) return stripCounters(a)
  const thinking_tokens = (a.thinking_tokens || 0) + (b.thinking_tokens || 0)
  const cache_read_tokens = (a.cache_read_tokens || 0) + (b.cache_read_tokens || 0)
  if (a.has_breakdown && b.has_breakdown) {
    const input_tokens = a.input_tokens + b.input_tokens
    const output_tokens = a.output_tokens + b.output_tokens
    return {
      input_tokens,
      output_tokens,
      thinking_tokens,
      cache_read_tokens,
      total_tokens: input_tokens + output_tokens,
      has_breakdown: true,
    }
  }
  return {
    input_tokens: null,
    output_tokens: null,
    thinking_tokens,
    cache_read_tokens,
    total_tokens: (a.total_tokens || 0) + (b.total_tokens || 0),
    has_breakdown: false,
  }
}

export function sumStepUsages(stepUsagesIterable) {
  let acc = null
  for (const item of stepUsagesIterable) {
    const norm = normalizeRawUsage(item)
    if (!norm) continue
    acc = addCounters(acc, norm)
  }
  if (!acc) return null
  return { ...acc, scope: 'step_sum' }
}

function taskTimeKey(t) {
  const ms = Date.parse(t?.created_at || t?.started_at || '')
  return Number.isFinite(ms) ? ms : 0
}

function sortTasksChronologically(tasks) {
  const indexed = tasks.map((task, idx) => ({ task, idx }))
  indexed.sort((a, b) => {
    const ta = taskTimeKey(a.task)
    const tb = taskTimeKey(b.task)
    if (ta !== tb) return ta - tb
    const seqA = Number(a.task?.started_seq || 0)
    const seqB = Number(b.task?.started_seq || 0)
    if (seqA !== seqB) return seqA - seqB
    const turnA = Number(a.task?.num_turns || 0)
    const turnB = Number(b.task?.num_turns || 0)
    if (turnA !== turnB) return turnA - turnB
    return a.idx - b.idx
  })

  // Ensure parent_task_id always precedes child when timestamps tie or invert.
  const byId = new Map()
  for (const entry of indexed) {
    if (entry.task?.task_id) byId.set(entry.task.task_id, entry)
  }
  const visited = new Set()
  const ordered = []
  const visit = (entry, stack = new Set()) => {
    if (visited.has(entry)) return
    const pid = entry.task?.parent_task_id
    if (pid && byId.has(pid) && !stack.has(pid)) {
      stack.add(entry.task?.task_id || entry)
      visit(byId.get(pid), stack)
    }
    visited.add(entry)
    ordered.push(entry.task)
  }
  for (const entry of indexed) visit(entry)
  return ordered
}

function advanceBaseline(prevBaseline, resolvedUsage) {
  if (!resolvedUsage) return prevBaseline
  const upCum = resolvedUsage.upstream_cumulative
    ? normalizeRawUsage(resolvedUsage.upstream_cumulative)
    : null
  if (upCum) return upCum
  const norm = normalizeRawUsage(resolvedUsage)
  if (!norm) return prevBaseline
  if (resolvedUsage.scope === 'step_sum' || resolvedUsage.scope === 'turn_direct') {
    return addCounters(prevBaseline, norm)
  }
  return norm
}

export function findPriorConversationBaseline(tasksIterable, conversationId, excludeTaskId = '') {
  const cleanConv = String(conversationId || '').trim()
  if (!cleanConv) return { baseline: null, lastNumTurns: 0, count: 0 }
  const candidates = []
  for (const t of tasksIterable) {
    if (!t || t.conversation_id !== cleanConv) continue
    if (excludeTaskId && t.task_id === excludeTaskId) continue
    candidates.push(t)
  }
  if (candidates.length === 0) return { baseline: null, lastNumTurns: 0, count: 0 }

  const sorted = sortTasksChronologically(candidates)
  const resolvedMap = resolveTasksUsageMap(sorted)
  let baseline = null
  let lastNumTurns = 0
  let count = 0
  for (const t of sorted) {
    count += 1
    if (Number.isInteger(t.num_turns) && t.num_turns > lastNumTurns) {
      lastNumTurns = t.num_turns
    }
    const key = t.task_id || t
    const u = resolvedMap.get(key) || t.usage || null
    if (u) baseline = advanceBaseline(baseline, u)
  }
  return { baseline, lastNumTurns, count }
}

function applyPartialGate(chosen, record, status) {
  if (!chosen) return null
  const partialReason = detectPartialReason(record, status)
  if (!partialReason) {
    const out = { ...chosen }
    delete out.partial
    delete out.partial_reason
    return out
  }
  if (isZeroUsage(chosen)) return null
  return {
    ...chosen,
    partial: true,
    partial_reason: partialReason,
  }
}

/**
 * Resolve usage for an active or newly-finished task using live stream state and
 * prior conversation baseline (deduplicating cumulative upstream `result.usage`).
 */
export function resolveLiveTaskUsage({
  record,
  status,
  resultUsage = null,
  stepUsageSum = null,
  priorBaseline = null,
  isFinal: _isFinal = false,
} = {}) {
  const resNorm = normalizeRawUsage(resultUsage)
  const stepNorm = normalizeRawUsage(stepUsageSum)
  const isContinuation = Boolean(
    record?.is_continuation
    || record?.parent_task_id
    || (priorBaseline && priorBaseline.count > 0)
    || Number(record?.num_turns) > 1,
  )

  let chosen = null
  if (resNorm) {
    if (!isContinuation) {
      chosen = {
        ...resNorm,
        scope: resNorm.has_breakdown ? 'single_turn' : 'total_only',
      }
    } else if (resultUsage?.usage_scope === 'turn' || resultUsage?.is_cumulative === false) {
      chosen = {
        ...resNorm,
        scope: 'turn_direct',
      }
    } else if (priorBaseline?.baseline) {
      if (isMonotonicGte(resNorm, priorBaseline.baseline)) {
        const delta = subtractCounters(resNorm, priorBaseline.baseline)
        const counters = stepNorm && isStrictlyGreater(stepNorm, delta) ? stepNorm : delta
        chosen = {
          ...counters,
          scope: 'turn_delta',
          upstream_cumulative: stripCounters(resNorm),
        }
      } else {
        chosen = {
          ...resNorm,
          scope: 'turn_direct',
        }
      }
    } else if (stepNorm) {
      if (isMonotonicGte(resNorm, stepNorm) && resNorm.total_tokens > stepNorm.total_tokens) {
        chosen = {
          ...stepNorm,
          scope: 'turn_delta',
          upstream_cumulative: stripCounters(resNorm),
        }
      } else {
        chosen = {
          ...resNorm,
          scope: 'turn_direct',
        }
      }
    } else {
      chosen = {
        ...resNorm,
        scope: 'unsplit_cumulative',
        upstream_cumulative: stripCounters(resNorm),
      }
    }
  } else if (stepNorm) {
    chosen = {
      ...stepNorm,
      scope: 'step_sum',
    }
  }

  return applyPartialGate(chosen, record, status || record?.status)
}

/**
 * Resolve per-task usage across all tasks in chronological/parent-child order.
 * Returns a Map keyed by `task.task_id` (or the task object when `task_id` is absent).
 */
export function resolveTasksUsageMap(tasksIterable) {
  const tasks = [...tasksIterable].filter(Boolean)
  const ordered = sortTasksChronologically(tasks)
  const convTrack = new Map()
  const result = new Map()

  for (const task of ordered) {
    const key = task.task_id || task
    const raw = task.usage
    const norm = normalizeRawUsage(raw)
    if (!norm) {
      result.set(key, null)
      if (task.conversation_id) {
        const prev = convTrack.get(task.conversation_id) || { baseline: null, lastNumTurns: 0, count: 0 }
        convTrack.set(task.conversation_id, {
          baseline: prev.baseline,
          lastNumTurns: Math.max(prev.lastNumTurns, Number(task.num_turns) || 0),
          count: prev.count + 1,
        })
      }
      continue
    }

    const convId = String(task.conversation_id || '').trim()
    const prev = convId ? convTrack.get(convId) : null
    let resolved = null

    if (raw && typeof raw === 'object' && KNOWN_USAGE_SCOPES.has(raw.scope)) {
      const upCum = raw.upstream_cumulative ? normalizeRawUsage(raw.upstream_cumulative) : null
      resolved = {
        ...norm,
        scope: raw.scope,
        ...(upCum ? { upstream_cumulative: stripCounters(upCum) } : {}),
      }
    } else if (prev && prev.baseline) {
      if (raw?.is_cumulative === false || raw?.usage_scope === 'turn') {
        resolved = { ...norm, scope: 'turn_direct' }
      } else if (isMonotonicGte(norm, prev.baseline)) {
        const delta = subtractCounters(norm, prev.baseline)
        resolved = {
          ...delta,
          scope: 'turn_delta',
          upstream_cumulative: stripCounters(norm),
        }
      } else {
        resolved = { ...norm, scope: 'turn_direct' }
      }
    } else {
      const isCont = Boolean(
        raw?.is_cumulative === true
        || task.is_continuation
        || task.parent_task_id
        || Number(task.num_turns) > 1
        || (prev && prev.count > 0),
      )
      if (isCont) {
        if (raw?.is_cumulative === false || raw?.usage_scope === 'turn') {
          resolved = { ...norm, scope: 'turn_direct' }
        } else {
          resolved = {
            ...norm,
            scope: 'unsplit_cumulative',
            upstream_cumulative: stripCounters(norm),
          }
        }
      } else {
        resolved = {
          ...norm,
          scope: norm.has_breakdown ? 'single_turn' : 'total_only',
        }
      }
    }

    resolved = applyPartialGate(resolved, task, task.status)
    result.set(key, resolved)

    if (convId) {
      const nextBase = resolved
        ? advanceBaseline(prev?.baseline || null, resolved)
        : (prev?.baseline || null)
      convTrack.set(convId, {
        baseline: nextBase,
        lastNumTurns: Math.max(prev?.lastNumTurns || 0, Number(task.num_turns) || 0),
        count: (prev?.count || 0) + 1,
      })
    }
  }

  return result
}

/**
 * Aggregate cumulative task & token statistics globally or for one DSH session.
 * Always resolves cross-task continuation baselines across the full iterable before filtering.
 */
export function computeUsageStats(tasksIterable, dshSessionId = '') {
  const allTasks = [...tasksIterable].filter(Boolean)
  const resolvedMap = resolveTasksUsageMap(allTasks)

  const stats = {
    scope: dshSessionId ? 'session' : 'global',
    sessionId: dshSessionId || null,
    totalTasks: 0,
    completed: 0,
    partial: 0,
    failed: 0,
    running: 0,
    queued: 0,
    canceled: 0,
    interrupted: 0,
    totalDurationSeconds: 0,
    tokens: {
      input: 0,
      output: 0,
      thinking: 0,
      cacheRead: 0,
      total: 0,
      unclassified: 0,
    },
    usageCoverage: {
      hasUsage: false,
      tasksWithUsage: 0,
      tasksWithoutUsage: 0,
      partialTasks: 0,
      unsplitCumulativeTasks: 0,
      deltaTasks: 0,
      totalOnlyTasks: 0,
    },
    formula: USAGE_FORMULA_TEXT,
  }

  for (const task of allTasks) {
    if (dshSessionId && task.dsh_session_id !== dshSessionId && task.origin_session_id !== dshSessionId) continue
    stats.totalTasks += 1
    if (task.status === 'completed') stats.completed += 1
    else if (task.status === 'partial') stats.partial += 1
    else if (task.status === 'failed') stats.failed += 1
    else if (task.status === 'running') stats.running += 1
    else if (task.status === 'queued') stats.queued += 1
    else if (task.status === 'canceled') stats.canceled += 1
    else if (task.status === 'interrupted') stats.interrupted += 1

    if (typeof task.duration_seconds === 'number' && Number.isFinite(task.duration_seconds)) {
      stats.totalDurationSeconds += task.duration_seconds
    }

    const u = resolvedMap.get(task.task_id || task) ?? null
    if (!u) {
      stats.usageCoverage.tasksWithoutUsage += 1
      continue
    }

    stats.usageCoverage.tasksWithUsage += 1
    stats.usageCoverage.hasUsage = true

    if (u.has_breakdown) {
      stats.tokens.input += u.input_tokens || 0
      stats.tokens.output += u.output_tokens || 0
      stats.tokens.total += u.total_tokens || 0
    } else {
      stats.tokens.unclassified += u.total_tokens || 0
      stats.tokens.total += u.total_tokens || 0
      stats.usageCoverage.totalOnlyTasks += 1
    }

    stats.tokens.thinking += u.thinking_tokens || 0
    stats.tokens.cacheRead += u.cache_read_tokens || 0

    if (u.partial) stats.usageCoverage.partialTasks += 1
    if (u.scope === 'unsplit_cumulative') stats.usageCoverage.unsplitCumulativeTasks += 1
    if (u.scope === 'turn_delta') stats.usageCoverage.deltaTasks += 1
  }

  stats.totalDurationSeconds = Math.round(stats.totalDurationSeconds * 100) / 100
  return stats
}

/** Merge usages across independent execution slices (e.g. T3 resplit sub-units). */
export function mergeIndependentUsages(snapshots) {
  let acc = null
  let anyPartial = false
  let partialReason = null
  for (const s of snapshots || []) {
    const norm = normalizeRawUsage(s?.usage)
    if (!norm) continue
    acc = addCounters(acc, norm)
    if (s?.usage?.partial) {
      anyPartial = true
      partialReason = partialReason || s.usage.partial_reason || detectPartialReason(s)
    }
  }
  if (!acc) return null
  return {
    ...acc,
    scope: acc.has_breakdown ? 'single_turn' : 'total_only',
    ...(anyPartial ? { partial: true, partial_reason: partialReason || 'failed' } : {}),
  }
}

export function formatUsageMarkdown(usage) {
  const norm = normalizeRawUsage(usage)
  if (!norm) return '-'

  const base = norm.has_breakdown
    ? `实际总计=${norm.total_tokens} (输入=${norm.input_tokens} + 输出=${norm.output_tokens})`
    : `仅总计=${norm.total_tokens}`
  const separate = `另计：缓存命中=${norm.cache_read_tokens}, 思考=${norm.thinking_tokens}`
  const tags = []
  if (usage?.scope === 'turn_delta') tags.push('本轮增量')
  else if (usage?.scope === 'unsplit_cumulative') tags.push('会话累计·未拆增量')
  else if (usage?.scope === 'step_sum') tags.push('步骤汇总')
  else if (usage?.scope === 'turn_direct') tags.push('按轮回报')
  if (usage?.partial) {
    const reasonText = PARTIAL_REASON_LABELS[usage.partial_reason] || '部分'
    tags.push(`部分数据·${reasonText}`)
  }
  const tagText = tags.length > 0 ? ` [${tags.join(' / ')}]` : ''
  return `${base}；${separate}${tagText}`
}
