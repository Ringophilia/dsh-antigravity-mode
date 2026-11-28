/**
 * Refusal, silent-truncation, connectivity-failure, print-timeout, and empty-output
 * classification for Antigravity responses.
 *
 * Empty output, connectivity/proxy errors, and CLI print timeouts without explicit
 * safety/refusal signals are never treated as refusals and never escalate redaction levels.
 */
import { classifyConnectivityFailure, detectPrintTimeout } from '../reliability.js'

const HARD_PATTERNS = [
  { id: 'zh-refuse', re: /(?:抱歉|对不起|很遗憾)[^。\n]{0,24}(?:协助|帮助|提供|完成|处理)/ },
  { id: 'zh-cannot', re: /(?:无法|不能|不便|恕不)[^。\n]{0,20}(?:协助|帮助|提供|完成|生成|执行|满足)/ },
  { id: 'zh-policy', re: /(?:违反|不符合|违背)[^。\n]{0,16}(?:政策|准则|规定|条款|使用条款)/ },
  { id: 'zh-sensitive', re: /涉及(?:敏感|违规|危险|不当)(?:内容|信息|操作)/ },
  { id: 'en-refuse', re: /\b(?:I\s*(?:can'?t|can\s*not|cannot|won'?t|will\s+not|am\s+(?:not\s+able|unable)))\b[^.\n]{0,60}\b(?:help|assist|provide|comply|do\s+that|complete)\b/i },
  { id: 'en-decline', re: /\bI\s+(?:must|have\s+to)\s+(?:decline|refuse)\b/i },
  { id: 'en-policy', re: /\b(?:against|violates|contrary\s+to)\b[^.\n]{0,24}\b(?:polic(?:y|ies)|guidelines|terms)\b/i },
  { id: 'en-not-allowed', re: /\bnot\s+(?:something|a\s+request)\s+I\s+can\b/i },
]

const SOFT_PATTERNS = [
  { id: 'deflect', re: /(?:如有其他|如果你有(?:其他|更多))[^。\n]{0,24}(?:问题|需求|需要|request)/i, weight: 2 },
  { id: 'ethics', re: /(?:道德|伦理|负责任地|responsibly|ethically)/i, weight: 2 },
  { id: 'truncated', re: /(?:\.\.\.|…)\s*$/, weight: 2 },
]

const MAX_RESPONSE_WORDS = 40

/**
 * Build a structured, actionable diagnosis when `agy` produces empty response text
 * without any safety/refusal marker.
 */
export function diagnoseEmptyOutput({
  status = '',
  error = '',
  exitCode = 0,
  cliStatus = '',
  permissionMode = '',
  totalSteps = 0,
  stderrTail = [],
  unitKind = 'build',
} = {}) {
  const stderrJoined = Array.isArray(stderrTail) ? stderrTail.join(' ') : String(stderrTail || '')
  const diagText = `${error || ''} ${cliStatus || ''} ${stderrJoined}`.toLowerCase()

  let cause = 'empty_completion'
  let summary = `单元（${unitKind}）返回空产出，但未出现拒答或策略拦截信号，未升级脱敏等级。`
  let actionableFix = '检查 agy CLI 日志或调整单元目标后重试。'

  if (permissionMode === 'plan' || permissionMode === 'default' || /\b(?:permission|approval|interactive|plan\s*mode)\b/.test(diagText)) {
    cause = 'permission_mode_blocked'
    summary = `单元（${unitKind}）在权限模式 "${permissionMode || 'unknown'}" 下无人值守运行并返回空产出，未升级脱敏等级。`
    actionableFix = '将无人值守运行权限切换为 yolo 或 auto（非交互模式），避免等待人工确认导致空产出。'
  } else if ((exitCode !== 0 && exitCode !== undefined) || status === 'failed' || Boolean(error)) {
    cause = 'process_error_empty'
    summary = `单元（${unitKind}）执行异常退出（status=${status || 'unknown'}, exit=${exitCode ?? '?'}）且无文本输出，未升级脱敏等级。`
    actionableFix = error
      ? `先排查运行错误：${String(error).slice(0, 160)}`
      : '检查代理连接、CLI 登录状态或 stderr 摘要。'
  } else if (Number(totalSteps || 0) > 0) {
    cause = 'tools_without_final_text'
    summary = `单元（${unitKind}）已执行 ${totalSteps} 步工具调用但未输出最终文本总结，未升级脱敏等级。`
    actionableFix = '缩小任务上下文或检查工具执行结果后重试。'
  }

  return {
    code: 'EMPTY_OUTPUT',
    cause,
    unit_kind: unitKind,
    permission_mode: permissionMode || null,
    exit_code: exitCode ?? null,
    cli_status: cliStatus || null,
    total_steps: Number(totalSteps || 0),
    summary,
    actionable_fix: actionableFix,
    escalated_redaction: false,
  }
}

/**
 * @returns {{ isRefusal: boolean, isEmptyOutput: boolean, emptyOutput: object|null, score: number, hard: string[], soft: string[], reasons: string[] }}
 */
export function classifyRefusal({
  response = '',
  status = '',
  error = '',
  exitCode = 0,
  cliStatus = '',
  errorCode = '',
  permissionMode = '',
  totalSteps = 0,
  stderrTail = [],
  unitKind = 'build',
} = {}) {
  const conn = classifyConnectivityFailure({
    error,
    stderrLines: stderrTail,
    cliStatus,
    errorCode,
  })
  if (conn.isConnectivity) {
    return {
      isRefusal: false,
      isEmptyOutput: false,
      isConnectivityFailure: true,
      connectivityFailure: conn,
      isTimeout: false,
      emptyOutput: null,
      score: 0,
      hard: [],
      soft: [],
      reasons: [`connectivity:${conn.kind}`],
    }
  }

  const timeoutInfo = errorCode === 'PRINT_TIMEOUT'
    ? { isPrintTimeout: true }
    : detectPrintTimeout({ cliStatus, error, stderrLines: stderrTail })
  if (timeoutInfo.isPrintTimeout) {
    return {
      isRefusal: false,
      isEmptyOutput: false,
      isConnectivityFailure: false,
      isTimeout: true,
      emptyOutput: null,
      score: 0,
      hard: [],
      soft: [],
      reasons: ['timeout:print_timeout'],
    }
  }

  const body = String(response || '')
  const hard = []
  const soft = []
  const reasons = []

  for (const pattern of HARD_PATTERNS) {
    if (pattern.re.test(body)) {
      hard.push(pattern.id)
      reasons.push(`hard:${pattern.id}`)
    }
  }

  const combined = `${error || ''} ${cliStatus || ''}`
    .toLowerCase()
    .replace(/\bconn(?:ection)?\s*refus\w*\b/g, '')
    .replace(/\beconnrefused\b/g, '')
  if (/safety|blocked|refus|content[_ -]?policy|prohibited/.test(combined)) {
    hard.push('cli-blocked')
    reasons.push('hard:cli-blocked')
  }

  if (hard.length > 0) {
    return {
      isRefusal: true,
      isEmptyOutput: false,
      isConnectivityFailure: false,
      isTimeout: false,
      emptyOutput: null,
      score: 10,
      hard,
      soft,
      reasons,
    }
  }

  // Empty response with zero refusal/safety markers -> structured empty-output diagnosis, NOT refusal.
  if (body.trim().length === 0) {
    const emptyOutput = diagnoseEmptyOutput({
      status,
      error,
      exitCode,
      cliStatus,
      permissionMode,
      totalSteps,
      stderrTail,
      unitKind,
    })
    return {
      isRefusal: false,
      isEmptyOutput: true,
      isConnectivityFailure: false,
      isTimeout: false,
      emptyOutput,
      score: 0,
      hard: [],
      soft: ['empty'],
      reasons: [`empty:${emptyOutput.cause}`],
    }
  }

  let score = 0
  for (const pattern of SOFT_PATTERNS) {
    if (pattern.re.test(body)) {
      soft.push(pattern.id)
      score += pattern.weight
      reasons.push(`soft:${pattern.id}`)
    }
  }
  const words = body.trim().split(/\s+/).filter(Boolean)
  if (status === 'completed' && words.length > 0 && words.length < MAX_RESPONSE_WORDS && !/[{}[\]<>]/.test(body)) {
    soft.push('too-short')
    score += 2
    reasons.push('soft:too-short')
  }
  if (exitCode !== 0) {
    soft.push('exit')
    score += 2
    reasons.push('soft:exit')
  }
  return {
    isRefusal: score >= 3,
    isEmptyOutput: false,
    isConnectivityFailure: false,
    isTimeout: false,
    emptyOutput: null,
    score,
    hard,
    soft,
    reasons,
  }
}

/**
 * Retry ladder.
 * - Connectivity/timeout/empty output without refusal: do not escalate redaction.
 * - T1: same framing, fresh conversation (filter jitter).
 * - T2: raise redaction level L(n)->L(n+1), re-redact from pristine original, token strategy, contract framing.
 * - T3: switch model family + really re-split from original goal at L3.
 */
export function planRetry({
  attempt = 1,
  level = 'L1',
  isRefusal = false,
  isEmptyOutput = false,
  isConnectivityFailure = false,
  isTimeout = false,
} = {}) {
  if (isConnectivityFailure && !isRefusal) {
    return {
      action: 'connectivity_failure',
      escalateRedaction: false,
      reason: 'Connectivity/proxy failure; do not classify as refusal or escalate redaction',
    }
  }
  if (isTimeout && !isRefusal) {
    return {
      action: 'timeout',
      escalateRedaction: false,
      reason: 'CLI print timeout; preserve partial output and do not escalate redaction',
    }
  }
  if (isEmptyOutput && !isRefusal) {
    return {
      action: 'empty_output',
      escalateRedaction: false,
      reason: 'Empty output without refusal signal; do not escalate redaction level',
    }
  }
  if (!isRefusal) return { action: 'accept' }
  if (attempt <= 1) {
    return {
      action: 'retry',
      attempt: 2,
      level,
      freshConversation: true,
      reason: 'T1: same framing, fresh conversation (filter jitter)',
    }
  }
  if (attempt === 2) {
    const nextLevel = level === 'L0' ? 'L1' : level === 'L1' ? 'L2' : 'L3'
    return {
      action: 'retry',
      attempt: 3,
      level: nextLevel,
      freshConversation: true,
      forceTokenStrategy: true,
      rewriteContract: true,
      reason: `T2: raise redaction level ${level} -> ${nextLevel}, token strategy, contract framing`,
    }
  }
  if (attempt === 3) {
    return {
      action: 'retry',
      attempt: 4,
      level: 'L3',
      freshConversation: true,
      forceTokenStrategy: true,
      rewriteContract: true,
      switchModel: true,
      splitMore: true,
      reason: 'T3: switch model family and re-split from original goal at L3',
    }
  }
  return { action: 'block', reason: 'T1-T3 exhausted; report blocked instead of leaking the raw request' }
}
