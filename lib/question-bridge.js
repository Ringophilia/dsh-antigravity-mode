/**
 * Direct bridge between Antigravity ACP interactive requests (`elicitation/create`,
 * `session/request_permission`) and DeepSeek Harness `ctx.userQuestions` + HTTP fallback.
 *
 * Questions and user answers pass straight through without LLM mediation.
 */
import { randomUUID } from 'node:crypto'

function createAbortError(message = 'Aborted') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function normalizeLabelList(schemaNode) {
  if (!schemaNode || typeof schemaNode !== 'object') return []
  if (Array.isArray(schemaNode.oneOf)) {
    return schemaNode.oneOf
      .filter((item) => item && typeof item === 'object')
      .map((item, idx) => ({
        constValue: item.const !== undefined ? String(item.const) : String(idx + 1),
        rawLabel: String(item.title ?? item.const ?? `Option ${idx + 1}`),
        ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      }))
  }
  if (Array.isArray(schemaNode.anyOf)) {
    return schemaNode.anyOf
      .filter((item) => item && typeof item === 'object')
      .map((item, idx) => ({
        constValue: item.const !== undefined ? String(item.const) : String(idx + 1),
        rawLabel: String(item.title ?? item.const ?? `Option ${idx + 1}`),
        ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      }))
  }
  if (Array.isArray(schemaNode.enum)) {
    const names = Array.isArray(schemaNode.enumNames) ? schemaNode.enumNames : null
    return schemaNode.enum.map((val, idx) => ({
      constValue: String(val),
      rawLabel: names && names[idx] !== undefined ? String(names[idx]) : String(val),
    }))
  }
  return []
}

/**
 * Parse ACP `elicitation/create` `requestedSchema` into paired question groups
 * and DSH `AskUserQuestionItem[]`, optionally rehydrating redacted placeholders
 * for display to the user.
 */
export function parseAcpElicitationSchema(
  params = {},
  toolCallArgs = null,
  { rehydrateText = null, header = 'Antigravity 提问' } = {},
) {
  const schema = params?.requestedSchema && typeof params.requestedSchema === 'object'
    ? params.requestedSchema
    : {}
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
  const propKeys = Object.keys(props)
  const propSet = new Set(propKeys)
  const pairedOtherKeys = new Set()

  for (const key of propKeys) {
    if (key.endsWith('_other') && key.length > 6) {
      const base = key.slice(0, -6)
      if (propSet.has(base)) pairedOtherKeys.add(key)
    }
  }

  const rehydrate = (text) => {
    const raw = String(text ?? '')
    if (!raw || typeof rehydrateText !== 'function') return raw
    try { return String(rehydrateText(raw)) } catch { return raw }
  }

  const rawToolQuestions = Array.isArray(toolCallArgs?.questions) ? toolCallArgs.questions : []
  const groups = []
  const dshQuestions = []
  const uiQuestions = []

  let qIdx = 0
  for (const key of propKeys) {
    if (pairedOtherKeys.has(key)) continue
    const node = props[key]
    if (!node || typeof node !== 'object') continue

    const otherKey = `${key}_other`
    const hasOther = pairedOtherKeys.has(otherKey)
    const toolQ = rawToolQuestions[qIdx] && typeof rawToolQuestions[qIdx] === 'object' ? rawToolQuestions[qIdx] : null
    qIdx += 1

    const isArray = node.type === 'array'
    const optionSource = isArray ? (node.items || {}) : node
    const optionsMeta = normalizeLabelList(optionSource)
    const rawQuestion = String(node.title || toolQ?.question || node.description || params?.message || '请确认需求细节')
    const displayQuestion = rehydrate(rawQuestion)
    const rawHeader = typeof toolQ?.header === 'string' && toolQ.header.trim() ? toolQ.header.trim() : header
    const displayHeader = rehydrate(rawHeader)
    const rawDetail = typeof toolQ?.detail === 'string' && toolQ.detail.trim() ? toolQ.detail.trim() : ''
    const displayDetail = rawDetail ? rehydrate(rawDetail) : ''

    const mappedOptions = optionsMeta.map((opt) => {
      const displayLabel = rehydrate(opt.rawLabel)
      const toolOpt = Array.isArray(toolQ?.options)
        ? toolQ.options.find((o) => o && (o.label === opt.rawLabel || o === opt.rawLabel))
        : null
      const rawDesc = opt.description || (typeof toolOpt?.description === 'string' ? toolOpt.description : '')
      const displayDesc = rawDesc ? rehydrate(rawDesc) : ''
      return {
        constValue: opt.constValue,
        rawLabel: opt.rawLabel,
        displayLabel,
        ...(displayDesc ? { description: displayDesc } : {}),
      }
    })

    const multiSelect = Boolean(isArray || toolQ?.is_multi_select || toolQ?.multiSelect)
    groups.push({
      id: key,
      baseKey: key,
      otherKey: hasOther ? otherKey : null,
      multiSelect,
      rawQuestion,
      displayQuestion,
      options: mappedOptions,
    })

    const dshItem = {
      id: key,
      question: displayQuestion,
      ...(displayHeader ? { header: displayHeader } : {}),
      ...(displayDetail ? { detail: displayDetail } : {}),
      ...(mappedOptions.length > 0
        ? {
            options: mappedOptions.map((o) => ({
              label: o.displayLabel,
              ...(o.description ? { description: o.description } : {}),
            })),
          }
        : {}),
      multiSelect,
    }
    dshQuestions.push(dshItem)
    uiQuestions.push({
      id: key,
      question: displayQuestion,
      ...(displayHeader ? { header: displayHeader } : {}),
      ...(displayDetail ? { detail: displayDetail } : {}),
      ...(mappedOptions.length > 0
        ? {
            options: mappedOptions.map((o) => ({
              label: o.displayLabel,
              ...(o.description ? { description: o.description } : {}),
            })),
          }
        : {}),
      multiSelect,
      allowCustom: hasOther || mappedOptions.length === 0,
    })
  }

  return {
    message: rehydrate(params?.message || ''),
    groups,
    dshQuestions,
    uiQuestions,
  }
}

function resolveOptionConst(group, selectedValue) {
  const target = String(selectedValue ?? '')
  for (const opt of group.options) {
    if (opt.displayLabel === target || opt.rawLabel === target || opt.constValue === target) {
      return opt.constValue
    }
  }
  return target
}

/**
 * Encode a DSH `AskUserQuestionAnswer` batch back into ACP `elicitation/create` response.
 */
export function encodeAcpElicitationAnswer(parsed, answerBatch, { redactText = null } = {}) {
  const answers = Array.isArray(answerBatch?.answers) ? answerBatch.answers : []
  const byId = new Map()
  for (const item of answers) {
    if (item && typeof item.id === 'string') byId.set(item.id, item)
  }

  const maybeRedact = (text) => {
    const clean = String(text ?? '')
    if (!clean || typeof redactText !== 'function') return clean
    try { return String(redactText(clean)) } catch { return clean }
  }

  const content = {}
  const summaryItems = []

  for (const group of parsed?.groups || []) {
    const ans = byId.get(group.id)
    const selected = Array.isArray(ans?.selected) ? ans.selected.map((s) => String(s)).filter(Boolean) : []
    const custom = typeof ans?.custom === 'string' ? ans.custom.trim() : ''

    if (selected.length === 0 && !custom) {
      summaryItems.push({ question: group.displayQuestion, answer: '(跳过)' })
      continue
    }

    if (group.options.length === 0) {
      const textVal = custom || selected.join(', ')
      if (textVal) {
        content[group.baseKey] = maybeRedact(textVal)
        summaryItems.push({ question: group.displayQuestion, answer: textVal })
      }
      continue
    }

    if (group.multiSelect) {
      const mapped = selected.map((label) => resolveOptionConst(group, label)).filter(Boolean)
      if (mapped.length > 0) content[group.baseKey] = mapped
      if (custom && group.otherKey) content[group.otherKey] = maybeRedact(custom)
      else if (custom && mapped.length === 0) content[group.baseKey] = [maybeRedact(custom)]
      const parts = [...selected, ...(custom ? [custom] : [])]
      summaryItems.push({ question: group.displayQuestion, answer: parts.join('、') })
      continue
    }

    if (custom) {
      if (group.otherKey) content[group.otherKey] = maybeRedact(custom)
      else content[group.baseKey] = maybeRedact(custom)
      summaryItems.push({ question: group.displayQuestion, answer: custom })
    } else if (selected.length > 0) {
      content[group.baseKey] = resolveOptionConst(group, selected[0])
      summaryItems.push({ question: group.displayQuestion, answer: selected[0] })
    }
  }

  if (Object.keys(content).length === 0) {
    return { acpResult: { action: 'decline' }, outcome: 'skipped', summaryItems }
  }
  return { acpResult: { action: 'accept', content }, outcome: 'answered', summaryItems }
}

/**
 * Coordinates interactive user-question delivery per DSH session and bridges both
 * native DSH `ctx.userQuestions` cards and HTTP UI fallback replies.
 */
export class AntigravityQuestionBridge {
  constructor({ allowHttpOnlyFallback = false, httpClientGraceMs = 15000 } = {}) {
    this.hostCtx = null
    this.customAskHandler = null
    this.allowHttpOnlyFallback = Boolean(allowHttpOnlyFallback)
    this.httpClientGraceMs = httpClientGraceMs
    this.lastHttpClientAt = 0
    this.sessionAgents = new Map()
    this.pendingByTaskId = new Map()
    this.sessionQueues = new Map()
    this.disposed = false
  }

  markHttpClientSeen() {
    this.lastHttpClientAt = Date.now()
  }

  hasRecentHttpClient() {
    return this.lastHttpClientAt > 0 && (Date.now() - this.lastHttpClientAt) <= this.httpClientGraceMs
  }

  attachHostContext(ctx) {
    this.hostCtx = ctx || null
  }

  setCustomAskHandler(handler) {
    this.customAskHandler = typeof handler === 'function' ? handler : null
  }

  registerSessionAgent(sessionId, agent) {
    const sid = String(sessionId || '').trim()
    if (!sid || !agent) return
    if (agent.session?.header?.origin === 'subagent') return
    if (agent.id !== undefined && String(agent.id) !== sid && String(agent.session?.id || '') !== sid) return
    this.sessionAgents.set(sid, agent)
    if (this.sessionAgents.size > 200) {
      const oldest = this.sessionAgents.keys().next().value
      if (oldest !== undefined) this.sessionAgents.delete(oldest)
    }
  }

  resolveLiveRootAgent(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return null
    let agents = null
    try {
      agents = this.hostCtx?.get?.('agents') || null
    } catch {
      agents = null
    }
    if (agents && typeof agents.get === 'function') {
      const live = agents.get(sid)
      if (live && live.session?.header?.origin !== 'subagent') return live
      return null
    }
    const cached = this.sessionAgents.get(sid) || null
    if (cached && cached.session?.header?.origin !== 'subagent') return cached
    return null
  }

  hasInteractiveProvider(sessionId) {
    if (this.customAskHandler) return true
    if (this.allowHttpOnlyFallback || this.hasRecentHttpClient()) return true
    let uq = null
    try { uq = this.hostCtx?.get?.('userQuestions') || null } catch { uq = null }
    if (!uq || typeof uq.ask !== 'function') return false
    return Boolean(this.resolveLiveRootAgent(sessionId))
  }

  getPendingQuestion(taskId) {
    const entry = this.pendingByTaskId.get(String(taskId || '').trim())
    return entry ? entry.publicView : null
  }

  getPendingQuestionsForSession(sessionId) {
    const sid = String(sessionId || '').trim()
    const out = []
    for (const entry of this.pendingByTaskId.values()) {
      if (!sid || entry.effectiveSessionId === sid || entry.dshSessionId === sid) {
        out.push(entry.publicView)
      }
    }
    return out
  }

  submitHttpAnswer({ taskId = '', questionId = '', answers = [] } = {}) {
    const entry = this.pendingByTaskId.get(String(taskId || '').trim())
    if (!entry) return false
    if (questionId && entry.questionId !== questionId) return false
    if (!Array.isArray(answers)) return false
    return entry.settleHttp({ type: 'answer', answers })
  }

  skipHttpQuestion({ taskId = '', questionId = '' } = {}) {
    const entry = this.pendingByTaskId.get(String(taskId || '').trim())
    if (!entry) return false
    if (questionId && entry.questionId !== questionId) return false
    return entry.settleHttp({ type: 'skip' })
  }

  cancelTaskQuestions(taskId) {
    const entry = this.pendingByTaskId.get(String(taskId || '').trim())
    if (!entry) return false
    return entry.settleAbort('task_canceled')
  }

  async enqueueForSession(sessionKey, work) {
    const key = sessionKey || '__global__'
    const prev = this.sessionQueues.get(key) || Promise.resolve()
    const current = prev.catch(() => {}).then(() => work())
    this.sessionQueues.set(key, current)
    try {
      return await current
    } finally {
      if (this.sessionQueues.get(key) === current) {
        this.sessionQueues.delete(key)
      }
    }
  }

  async askFromAcp({
    taskId,
    dshSessionId = '',
    originSessionId = '',
    activeTaskCount = 1,
    elicitationParams = {},
    toolCallArgs = null,
    signal = null,
    maskPersistence = false,
    purgeCodec = null,
    onStateChange = null,
  }) {
    if (this.disposed || signal?.aborted) {
      return { acpResult: { action: 'cancel' }, outcome: 'canceled', reason: 'aborted', summaryItems: [] }
    }
    const effectiveSessionId = originSessionId || dshSessionId || ''
    const header = activeTaskCount > 1
      ? `Antigravity 提问 · #${String(taskId || '').slice(0, 6)}`
      : 'Antigravity 提问'
    const parsed = parseAcpElicitationSchema(elicitationParams, toolCallArgs, {
      rehydrateText: purgeCodec?.rehydrateText || null,
      header,
    })

    if (parsed.dshQuestions.length === 0) {
      return { acpResult: { action: 'decline' }, outcome: 'skipped', reason: 'empty_schema', summaryItems: [] }
    }

    return this.enqueueForSession(effectiveSessionId, async () => {
      if (this.disposed || signal?.aborted) {
        return { acpResult: { action: 'cancel' }, outcome: 'canceled', reason: 'aborted', summaryItems: [] }
      }

      const questionId = randomUUID().replace(/-/g, '').slice(0, 12)
      let uq = null
      try { uq = this.hostCtx?.get?.('userQuestions') || null } catch { uq = null }
      const liveAgent = this.resolveLiveRootAgent(effectiveSessionId)
      const useCustom = Boolean(this.customAskHandler)
      const useNative = !useCustom && Boolean(uq && typeof uq.ask === 'function' && liveAgent)
      const httpFallbackAllowed = this.allowHttpOnlyFallback || this.hasRecentHttpClient()
      const channel = useCustom ? 'native' : (useNative ? 'native' : 'http')

      if (!useCustom && !useNative && !httpFallbackAllowed) {
        const reason = !uq ? 'no_ui_provider' : 'caller_not_live'
        onStateChange?.({
          phase: 'resolved',
          outcome: 'unanswered',
          reason,
          count: parsed.uiQuestions.length,
          summaryItems: [],
        })
        return {
          acpResult: { action: 'decline' },
          outcome: 'unanswered',
          reason,
          summaryItems: [],
        }
      }

      const publicView = {
        question_id: questionId,
        task_id: taskId,
        session_id: effectiveSessionId || null,
        status: 'waiting',
        channel,
        count: parsed.uiQuestions.length,
        created_at: new Date().toISOString(),
        questions: parsed.uiQuestions,
      }
      const recordView = maskPersistence
        ? {
            question_id: questionId,
            task_id: taskId,
            session_id: effectiveSessionId || null,
            status: 'waiting',
            channel,
            count: parsed.uiQuestions.length,
            created_at: publicView.created_at,
            masked: true,
          }
        : publicView

      const nativeCtrl = new AbortController()
      let settled = false
      let resolveWinner
      const winnerPromise = new Promise((resolve) => { resolveWinner = resolve })

      const finish = (resolution) => {
        if (settled) return false
        settled = true
        try { nativeCtrl.abort(createAbortError('question resolved')) } catch { /* ignore */ }
        resolveWinner(resolution)
        return true
      }

      const entry = {
        questionId,
        taskId,
        dshSessionId,
        effectiveSessionId,
        publicView,
        settleHttp: (payload) => finish({ source: 'http', payload }),
        settleAbort: (reason) => finish({ source: 'abort', reason }),
      }
      this.pendingByTaskId.set(taskId, entry)

      const onOuterAbort = () => finish({ source: 'abort', reason: 'task_aborted' })
      if (signal) {
        if (signal.aborted) onOuterAbort()
        else signal.addEventListener('abort', onOuterAbort, { once: true })
      }

      try {
        onStateChange?.({ phase: 'asking', pendingQuestion: recordView, publicView })

        if (useCustom) {
          void Promise.resolve()
            .then(() => this.customAskHandler({
              questions: parsed.dshQuestions,
              sessionId: effectiveSessionId,
              taskId,
              questionId,
              signal: nativeCtrl.signal,
            }))
            .then(
              (answer) => finish({ source: 'native', answer }),
              (err) => finish({ source: 'native_error', error: err }),
            )
        } else if (useNative) {
          void uq.ask({
            questions: parsed.dshQuestions,
            agent: liveAgent,
            signal: nativeCtrl.signal,
          }).then(
            (answer) => finish({ source: 'native', answer }),
            (err) => finish({ source: 'native_error', error: err }),
          )
        }

        const win = await winnerPromise
        let result
        if (win.source === 'abort') {
          result = { acpResult: { action: 'cancel' }, outcome: 'canceled', reason: win.reason || 'aborted', summaryItems: [] }
        } else if (win.source === 'http') {
          if (win.payload.type === 'skip') {
            result = { acpResult: { action: 'decline' }, outcome: 'skipped', reason: 'user_skipped', summaryItems: [] }
          } else {
            const encoded = encodeAcpElicitationAnswer(parsed, { answers: win.payload.answers }, {
              redactText: purgeCodec?.redactText || null,
            })
            result = { ...encoded, reason: encoded.outcome === 'skipped' ? 'user_skipped' : undefined }
          }
        } else if (win.source === 'native') {
          const encoded = encodeAcpElicitationAnswer(parsed, win.answer, {
            redactText: purgeCodec?.redactText || null,
          })
          result = { ...encoded, reason: encoded.outcome === 'skipped' ? 'user_skipped' : undefined }
        } else {
          const code = win.error?.code || ''
          if (code === 'ASK_CANCELLED') {
            result = { acpResult: { action: 'decline' }, outcome: 'skipped', reason: 'user_cancelled', summaryItems: [] }
          } else if (code === 'ASK_ABORTED' || signal?.aborted) {
            result = { acpResult: { action: 'cancel' }, outcome: 'canceled', reason: 'aborted', summaryItems: [] }
          } else if (code === 'NO_PROVIDER' || code === 'CALLER_NOT_LIVE' || code === 'DELEGATED_CALLER') {
            if (this.allowHttpOnlyFallback || this.hasRecentHttpClient()) {
              // Switch to HTTP-only wait if native UI had no connected provider
              publicView.channel = 'http'
              recordView.channel = 'http'
              onStateChange?.({ phase: 'asking', pendingQuestion: recordView, publicView })
              let onHttpAbort = null
              let httpWin
              try {
                httpWin = await new Promise((resolve) => {
                  let settledHttp = false
                  const finishHttp = (res) => {
                    if (settledHttp) return false
                    settledHttp = true
                    resolve(res)
                    return true
                  }
                  entry.settleHttp = (payload) => finishHttp({ source: 'http', payload })
                  entry.settleAbort = (reason) => finishHttp({ source: 'abort', reason })
                  onHttpAbort = () => finishHttp({ source: 'abort', reason: 'task_aborted' })
                  if (signal) {
                    if (signal.aborted) onHttpAbort()
                    else signal.addEventListener('abort', onHttpAbort, { once: true })
                  }
                })
              } finally {
                if (signal && onHttpAbort) signal.removeEventListener('abort', onHttpAbort)
              }
              if (httpWin.source === 'abort') {
                result = { acpResult: { action: 'cancel' }, outcome: 'canceled', reason: httpWin.reason, summaryItems: [] }
              } else if (httpWin.payload.type === 'skip') {
                result = { acpResult: { action: 'decline' }, outcome: 'skipped', reason: 'user_skipped', summaryItems: [] }
              } else {
                const encoded = encodeAcpElicitationAnswer(parsed, { answers: httpWin.payload.answers }, {
                  redactText: purgeCodec?.redactText || null,
                })
                result = { ...encoded, reason: encoded.outcome === 'skipped' ? 'user_skipped' : undefined }
              }
            } else {
              result = {
                acpResult: { action: 'decline' },
                outcome: 'unanswered',
                reason: code.toLowerCase(),
                summaryItems: [],
              }
            }
          } else {
            result = {
              acpResult: { action: 'decline' },
              outcome: 'unanswered',
              reason: win.error?.message || 'ask_failed',
              summaryItems: [],
            }
          }
        }

        const safeSummary = maskPersistence
          ? []
          : (result.summaryItems || []).map((item) => ({
              question: purgeCodec?.redactText ? purgeCodec.redactText(item.question) : item.question,
              answer: purgeCodec?.redactText ? purgeCodec.redactText(item.answer) : item.answer,
            }))

        onStateChange?.({
          phase: 'resolved',
          outcome: result.outcome,
          reason: result.reason || null,
          count: parsed.uiQuestions.length,
          summaryItems: safeSummary,
        })
        return { ...result, summaryItems: safeSummary }
      } finally {
        if (signal) signal.removeEventListener('abort', onOuterAbort)
        if (this.pendingByTaskId.get(taskId)?.questionId === questionId) {
          this.pendingByTaskId.delete(taskId)
        }
      }
    })
  }

  async askPermissionFromAcp({
    taskId,
    dshSessionId = '',
    originSessionId = '',
    permissionMode = 'yolo',
    params = {},
    signal = null,
    maskPersistence = false,
    onStateChange = null,
  }) {
    const options = Array.isArray(params?.options) ? params.options : []
    if (permissionMode === 'yolo') {
      const allow = options.find((o) => /allow/i.test(o?.kind || '') || /allow/i.test(o?.optionId || '')) || options[0]
      return allow
        ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
        : { outcome: { outcome: 'cancelled' } }
    }
    if (options.length === 0) return { outcome: { outcome: 'cancelled' } }
    const title = params?.toolCall?.title || params?.toolCall?.name || 'Antigravity 工具执行权限'
    const syntheticSchema = {
      message: `Antigravity 请求执行授权：${title}`,
      requestedSchema: {
        type: 'object',
        properties: {
          permission: {
            type: 'string',
            title: `是否允许 Antigravity 执行：${title}`,
            oneOf: options.map((opt) => ({
              const: String(opt.optionId),
              title: String(opt.name || opt.optionId),
            })),
          },
        },
      },
    }
    const res = await this.askFromAcp({
      taskId,
      dshSessionId,
      originSessionId,
      elicitationParams: syntheticSchema,
      signal,
      maskPersistence,
      onStateChange,
    })
    const chosenId = res?.acpResult?.action === 'accept' ? res.acpResult?.content?.permission : null
    if (chosenId) {
      return { outcome: { outcome: 'selected', optionId: String(chosenId) } }
    }
    return { outcome: { outcome: 'cancelled' } }
  }

  dispose() {
    this.disposed = true
    for (const entry of [...this.pendingByTaskId.values()]) {
      entry.settleAbort('disposed')
    }
    this.pendingByTaskId.clear()
    this.sessionAgents.clear()
  }
}
