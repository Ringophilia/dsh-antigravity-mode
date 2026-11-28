/**
 * Error classification, connectivity diagnostics, CLI print-timeout detection,
 * and cancelable backoff helpers for Antigravity runner and purge pipeline.
 */

const TRANSPORT_HINT_RE = /\b(?:dial\s+tcp|proxyconnect|connectex|connection\s+refused|econnrefused|tls\s+handshake|proxy|upstream\s+connect|gateway\s+time-?out|bad\s+gateway|service\s+unavailable)\b|status(?:\s*code)?[\s:=]+5\d\d\b|http(?:\/[\d.]+)?\s+5\d\d\b/i
const GATEWAY_CODE_RE = /\b(500|502|503|504|520|521|522|523|524)\b/
const GATEWAY_CTX_RE = /\b(?:http(?:\/[\d.]+)?|gateway|server|upstream|unavailable|timeout|time-out|error|status|response|code)\b/i

const CONNECTIVITY_KIND_LABELS = {
  proxy_port_unavailable: '代理端口不可用',
  connection_refused: '连接被拒',
  connection_timeout: '连接超时',
  gateway_5xx: '网关 5xx 异常',
  connection_reset: '连接中断',
  connectivity_error: '网络或代理连接失败',
}

/**
 * Extract the last `AGY_ERROR: {...}` JSON object emitted on stderr by `agy`, if any.
 */
export function parseAgyErrorJson(stderrLines) {
  const lines = Array.isArray(stderrLines)
    ? stderrLines
    : (stderrLines ? [String(stderrLines)] : [])
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = String(lines[i] || '')
    const match = /AGY_ERROR:\s*(\{.*\})/i.exec(line)
    if (!match) continue
    try {
      const parsed = JSON.parse(match[1])
      if (parsed && typeof parsed === 'object') return parsed
    } catch { /* ignore malformed line */ }
  }
  return null
}

/** Return true when `text` indicates an authentication / login failure. */
export function isAuthError(text) {
  const low = String(text || '').toLowerCase()
  return (
    low.includes('authentication required') ||
    low.includes('unauthenticated') ||
    low.includes('please login') ||
    low.includes('invalid_grant') ||
    /\b401\s+unauthorized\b/.test(low)
  )
}

/** Return true when `text` indicates the requested model slug/name is unknown or unconfigured. */
export function isUnknownModelError(text) {
  const low = String(text || '').toLowerCase()
  return (
    low.includes('not recognized as a known model') ||
    low.includes('no model configuration is available') ||
    /\bunknown\s+model\b/.test(low) ||
    /\bmodel\b[^.\n]{0,60}\bnot\s+found\b/.test(low) ||
    /\bunsupported\s+model\b/.test(low)
  )
}

/** Return true when `text` indicates `--effort` is rejected for the selected model. */
export function isEffortUnsupportedError(text) {
  const low = String(text || '').toLowerCase()
  if (low.includes('--effort is not supported')) return true
  if (isUnknownModelError(low)) return false
  return low.includes('invalid model selection') && low.includes('--effort')
}

/** Return true when `text` indicates a model selection/catalog failure (excluding effort-only rejections). */
export function isModelSelectionError(text) {
  if (isUnknownModelError(text)) return true
  if (isEffortUnsupportedError(text)) return false
  return String(text || '').toLowerCase().includes('invalid model selection')
}

/**
 * Detect whether `agy` hit CLI print timeout / `DEADLINE_EXCEEDED`.
 * Deliberately excludes bare transport/request timeouts that do not carry print-timeout or DEADLINE_EXCEEDED markers.
 */
export function detectPrintTimeout({
  cliStatus = '',
  error = '',
  stderrLines = [],
  agyError = null,
  resultPayload = null,
} = {}) {
  const parsedErr = agyError || parseAgyErrorJson(stderrLines)
  const stderrText = Array.isArray(stderrLines) ? stderrLines.join(' ') : String(stderrLines || '')
  const combined = `${error || ''} ${resultPayload?.error || ''} ${stderrText} ${parsedErr?.short_error || ''}`.trim()
  const agyReason = String(parsedErr?.reason || resultPayload?.reason || '').trim().toLowerCase()
  const agyStatus = String(parsedErr?.status || '').trim().toUpperCase()
  const rawCliStatus = String(cliStatus || '').trim().toUpperCase()
  const isTransport = TRANSPORT_HINT_RE.test(combined)

  const hasExplicitPrintTimeout = (
    agyReason === 'print_timeout' ||
    /print[\s_-]*timeout/i.test(combined) ||
    /turn\s+(?:still\s+)?in\s+progress.*partial/i.test(combined) ||
    /returning\s+partial\s+output/i.test(combined)
  )
  const hasDeadlineStatus = !isTransport && (
    agyStatus === 'DEADLINE_EXCEEDED' ||
    rawCliStatus === 'DEADLINE_EXCEEDED' ||
    rawCliStatus === 'TIMEOUT' ||
    /\bDEADLINE_EXCEEDED\b/i.test(combined)
  )

  const isPrintTimeout = hasExplicitPrintTimeout || hasDeadlineStatus
  if (!isPrintTimeout) {
    return {
      isPrintTimeout: false,
      cliStatus: rawCliStatus || agyStatus || '',
      shortError: '',
      durationText: '',
    }
  }

  const durMatch = /print[\s_-]*timeout\s+after\s+([0-9]+(?:\.[0-9]+)?(?:ms|s|m|h)(?:[0-9]+(?:\.[0-9]+)?(?:ms|s|m))?)/i.exec(combined)
  const shortError = String(
    parsedErr?.short_error ||
    resultPayload?.error ||
    error ||
    'print timeout with turn in progress; returning partial output',
  ).trim()

  return {
    isPrintTimeout: true,
    cliStatus: agyStatus || rawCliStatus || 'DEADLINE_EXCEEDED',
    shortError,
    durationText: durMatch ? durMatch[1] : '',
  }
}

/**
 * Build actionable Chinese diagnostics for connectivity/proxy failures without including user plaintext.
 */
export function buildConnectivityDiagnostic({
  kind = 'connectivity_error',
  effectiveProxy = null,
  proxyMeta = null,
  attempts = 0,
} = {}) {
  const port = Number(proxyMeta?.expectedPort) > 0 ? Number(proxyMeta.expectedPort) : 7897
  const host = String(proxyMeta?.expectedHost || '127.0.0.1').trim() || '127.0.0.1'
  const configuredProxy = proxyMeta?.configuredProxy || null
  const kindLabel = CONNECTIVITY_KIND_LABELS[kind] || CONNECTIVITY_KIND_LABELS.connectivity_error

  let hint
  if (configuredProxy && (proxyMeta?.unreachable || kind === 'proxy_port_unavailable' || kind === 'connection_refused')) {
    hint = `代理 ${configuredProxy} 不可用 / ${port} 未监听，请先启动代理或检查代理地址配置`
  } else if (!effectiveProxy) {
    hint = `Clash Verge 未运行 / ${port} 未监听，请先启动代理`
  } else if (kind === 'gateway_5xx') {
    hint = `通过代理 ${effectiveProxy} 访问上游返回网关 5xx 异常，请检查 Clash Verge 节点或稍后重试`
  } else {
    hint = `通过代理 ${effectiveProxy} 连接上游失败（${kindLabel}），请检查 Clash Verge 节点连通性或重启代理`
  }

  return {
    kind,
    reason: hint,
    hint,
    action: hint,
    expected_proxy: configuredProxy || `http://${host}:${port}`,
    expected_port: port,
    effective_proxy: effectiveProxy || null,
    ...(attempts > 0 ? { attempts } : {}),
  }
}

/**
 * Classify proxy/network/gateway-5xx failures into structured `CONNECTIVITY_ERROR` diagnostics.
 */
export function classifyConnectivityFailure({
  error = '',
  stderrLines = [],
  cliStatus = '',
  errorCode = '',
  effectiveProxy = null,
  proxyMeta = null,
  agyError = null,
} = {}) {
  if (errorCode === 'FILE_CONFLICT') return { isConnectivity: false }

  const parsedErr = agyError || parseAgyErrorJson(stderrLines)
  const stderrText = Array.isArray(stderrLines) ? stderrLines.join(' ') : String(stderrLines || '')
  const combined = `${error || ''} ${stderrText} ${cliStatus || ''} ${parsedErr?.short_error || ''} ${parsedErr?.status || ''}`.trim()
  const low = combined.toLowerCase()

  if (isAuthError(low)) return { isConnectivity: false }
  if (detectPrintTimeout({ cliStatus, error, stderrLines, agyError: parsedErr }).isPrintTimeout) {
    return { isConnectivity: false }
  }

  let kind = null
  if (errorCode === 'CONNECTIVITY_ERROR') {
    kind = proxyMeta?.unreachable ? 'proxy_port_unavailable' : 'connectivity_error'
  } else if (proxyMeta?.unreachable === true) {
    kind = 'proxy_port_unavailable'
  } else if (
    /\b(?:proxyconnect|econnrefused|connectex|err_proxy_connection_failed)\b/.test(low) ||
    low.includes('connection refused') ||
    low.includes('no connection could be made') ||
    low.includes('target machine actively refused') ||
    low.includes('unable to connect to proxy') ||
    low.includes('proxy error') ||
    low.includes('bad proxy') ||
    /\bsocks5h?\b/.test(low)
  ) {
    kind = (low.includes('proxy') || proxyMeta?.unreachable) ? 'proxy_port_unavailable' : 'connection_refused'
  } else if (
    /\b(?:bad\s+gateway|service\s+unavailable|gateway\s+time-?out|internal\s+server\s+error|upstream\s+connect\s+error)\b/.test(low) ||
    /status(?:\s*code)?[\s:=]+5\d\d\b/.test(low) ||
    /http(?:\/[\d.]+)?\s+5\d\d\b/.test(low) ||
    (GATEWAY_CODE_RE.test(low) && GATEWAY_CTX_RE.test(low)) ||
    String(parsedErr?.status || '').toUpperCase() === 'UNAVAILABLE'
  ) {
    kind = 'gateway_5xx'
  } else if (
    /\b(?:dial\s+tcp|i\/o\s+timeout|etimedout|esockettimedout|tls\s+handshake\s+timeout|awaiting\s+headers|network\s+timeout)\b/.test(low) ||
    /connect(?:ion)?\s+timed?\s*out/.test(low) ||
    /connect\s+timeout/.test(low) ||
    /client\.timeout\s+exceeded/.test(low) ||
    (/\bdeadline_exceeded\b/.test(low) && TRANSPORT_HINT_RE.test(low))
  ) {
    kind = 'connection_timeout'
  } else if (
    /\b(?:econnreset|ehostunreach|enetunreach|enotfound|socket\s+hang\s+up|unexpected\s+eof|err_connection_)\b/.test(low) ||
    low.includes('connection reset') ||
    low.includes('no such host') ||
    low.includes('failed to connect') ||
    low.includes('fetch failed') ||
    low.includes('network error')
  ) {
    kind = 'connection_reset'
  }

  if (!kind) return { isConnectivity: false }

  const diag = buildConnectivityDiagnostic({ kind, effectiveProxy, proxyMeta })
  return {
    isConnectivity: true,
    errorCode: 'CONNECTIVITY_ERROR',
    expectedProxy: diag.expected_proxy,
    expectedPort: diag.expected_port,
    ...diag,
  }
}

/**
 * Build static + actionable print-timeout diagnostic strings.
 */
export function buildPrintTimeoutDiagnostic({
  cliStatus = 'DEADLINE_EXCEEDED',
  durationText = '',
  timeoutSeconds = 0,
  shortError = '',
  maskPersistence = false,
} = {}) {
  const limitPart = durationText
    ? `（${durationText}）`
    : (Number(timeoutSeconds) > 0 ? `（${Math.round(Number(timeoutSeconds))}s）` : '')
  const safeMessage = `任务被超时截断，结果不完整（${cliStatus || 'DEADLINE_EXCEEDED'}${limitPart}），已保留超时前的部分输出、步骤与用量数据。`
  const hint = '被超时截断，结果不完整；已保留超时前的部分输出、步骤与用量数据。可用 antigravity_continue 续跑，或调大 defaultTimeoutSeconds 配置。'
  const cleanShort = String(shortError || '').trim()
  const error = maskPersistence
    ? safeMessage
    : (cleanShort ? `${safeMessage} ${cleanShort}` : safeMessage)
  return { error, hint, safeMessage }
}

/**
 * Unified diagnostic hint builder for `agy` CLI errors (replaces inline string heuristics).
 */
export function buildDiagnosticHintFromText(errorText, stderrTail = [], effectiveProxy = null, proxyMeta = null) {
  const stderrLines = Array.isArray(stderrTail) ? stderrTail : (stderrTail ? [String(stderrTail)] : [])
  const combined = `${errorText || ''} ${stderrLines.join(' ')}`.trim()
  if (isAuthError(combined)) {
    return 'Antigravity CLI 尚未登录，请在终端运行一次 `agy` 完成 Google 登录认证。'
  }
  const timeoutInfo = detectPrintTimeout({ error: errorText, stderrLines })
  if (timeoutInfo.isPrintTimeout) {
    return buildPrintTimeoutDiagnostic({
      cliStatus: timeoutInfo.cliStatus,
      durationText: timeoutInfo.durationText,
      shortError: timeoutInfo.shortError,
      maskPersistence: true,
    }).hint
  }
  const conn = classifyConnectivityFailure({
    error: errorText,
    stderrLines,
    effectiveProxy,
    proxyMeta,
  })
  if (conn.isConnectivity) {
    return conn.hint
  }
  if (isUnknownModelError(combined)) {
    return effectiveProxy
      ? `模型列表解析失败（代理 ${effectiveProxy}）：请先确认代理可连通 Google API，并在 Antigravity 面板点击「刷新」同步最新模型列表。`
      : '模型列表解析失败：agy 启动时未能从服务端拉取模型列表（常见原因是未连上代理或模型标识版本不一致），请确认 Clash 代理正常后刷新模型列表。'
  }
  if (combined.toLowerCase().includes('timeout') || combined.toLowerCase().includes('proxy')) {
    return buildConnectivityDiagnostic({ kind: 'connection_timeout', effectiveProxy, proxyMeta }).hint
  }
  return null
}

/**
 * Sleep for `ms` milliseconds with immediate cancellation support and `.unref()`.
 */
export function sleepCancelable(ms) {
  const delay = Math.max(0, Number(ms) || 0)
  let timer = null
  let settled = false
  let resolveFn = null

  const finish = (canceled) => {
    if (settled) return
    settled = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    resolveFn?.({ canceled })
  }

  const promise = new Promise((resolve) => {
    resolveFn = resolve
    timer = setTimeout(() => finish(false), delay)
    if (typeof timer.unref === 'function') timer.unref()
  })

  return {
    promise,
    cancel: () => finish(true),
  }
}
