/**
 * Agent Client Protocol (`agy acp --stdio`) JSON-RPC 2.0 transport with interactive
 * `elicitation/create` & `session/request_permission` bridging, pausable turn timeout,
 * and unified stream-event / diff / usage reporting.
 */
import { isEffortUnsupportedModel } from './model-catalog.js'
import { spawnManagedProcess } from './process-tree.js'
import { attachLineReader, currentResponseText, parseNdjsonLine } from './stream-parser.js'
import { createTaskRuntimeBridge, UNREDACTED_ERR } from './task-stream-context.js'

const PROTOCOL_VERSION = 1
const CLIENT_INFO = { name: 'dsh-antigravity-mode', version: '1.3.1' }
const ACP_MODES = new Set(['auto', 'accept-edits', 'plan', 'default'])

/** Build CLI arguments for `agy acp --stdio`. */
export function buildAgyAcpArgs({ permissionMode = 'yolo', agent = '', addDirs = [] } = {}) {
  const args = ['acp', '--stdio']
  if (permissionMode === 'yolo') {
    args.push('--dangerously-skip-permissions')
  }
  const cleanAgent = String(agent || '').trim()
  if (cleanAgent) args.push('--agent', cleanAgent)
  if (Array.isArray(addDirs)) {
    for (const dir of addDirs) {
      const cleaned = String(dir || '').trim()
      if (cleaned) args.push('--add-dir', cleaned)
    }
  }
  return args
}

/** Probe and cache whether the target `agy` binary supports the `acp` subcommand. */
export async function probeAcpSupport(runner, binary, env) {
  if (!binary) return false
  if (runner?.acpSupportCache?.has(binary)) {
    return runner.acpSupportCache.get(binary)
  }
  try {
    const res = await runner.runQuickCli(binary, ['acp', '--help'], env, 8000)
    const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`
    const supported = res?.exitCode === 0 && /agent client protocol|\bacp\b/i.test(combined)
    runner?.acpSupportCache?.set(binary, supported)
    return supported
  } catch {
    return false
  }
}

function createPausableDeadlineTimer(durationMs, onExpire) {
  if (!(durationMs > 0)) {
    return { start() {}, pause() {}, resume() {}, stop() {} }
  }
  let remaining = Math.max(1, Math.round(durationMs))
  let pauseDepth = 0
  let startedAt = 0
  let timer = null
  let stopped = false

  const schedule = () => {
    if (stopped || pauseDepth > 0 || timer) return
    startedAt = Date.now()
    timer = setTimeout(() => {
      timer = null
      if (stopped || pauseDepth > 0) return
      stopped = true
      onExpire()
    }, remaining)
    if (typeof timer.unref === 'function') timer.unref()
  }

  return {
    start: () => schedule(),
    pause: () => {
      if (stopped) return
      if (pauseDepth === 0 && timer) {
        clearTimeout(timer)
        timer = null
        remaining = Math.max(1, remaining - Math.max(0, Date.now() - startedAt))
      }
      pauseDepth += 1
    },
    resume: () => {
      if (stopped || pauseDepth === 0) return
      pauseDepth -= 1
      if (pauseDepth === 0) schedule()
    },
    stop: () => {
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}

function mapAcpToolStatus(status) {
  const low = String(status || '').trim().toLowerCase()
  if (low === 'completed' || low === 'done' || low === 'succeeded') return 'DONE'
  if (low === 'failed' || low === 'error' || low === 'canceled' || low === 'cancelled') return 'ERROR'
  return 'ACTIVE'
}

function mapAcpUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const inTok = Number(usage.inputTokens ?? usage.input_tokens)
  const outTok = Number(usage.outputTokens ?? usage.output_tokens)
  const cacheTok = Number(usage.cachedReadTokens ?? usage.cache_read_tokens ?? 0)
  const thinkTok = Number(usage.thoughtTokens ?? usage.thinking_tokens ?? 0)
  const hasBreakdown = Number.isFinite(inTok) || Number.isFinite(outTok)
  const input_tokens = Number.isFinite(inTok) ? Math.max(0, Math.round(inTok)) : 0
  const output_tokens = Number.isFinite(outTok) ? Math.max(0, Math.round(outTok)) : 0
  const totalRaw = Number(usage.totalTokens ?? usage.total_tokens)
  const total_tokens = hasBreakdown
    ? input_tokens + output_tokens
    : (Number.isFinite(totalRaw) ? Math.max(0, Math.round(totalRaw)) : 0)
  return {
    ...(hasBreakdown ? { input_tokens, output_tokens } : {}),
    cache_read_tokens: Number.isFinite(cacheTok) ? Math.max(0, Math.round(cacheTok)) : 0,
    thinking_tokens: Number.isFinite(thinkTok) ? Math.max(0, Math.round(thinkTok)) : 0,
    total_tokens,
    usage_scope: 'turn',
    is_cumulative: false,
  }
}

function raceTimeout(promise, ms, fallback = null) {
  let timer = null
  const t = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, t]).finally(() => {
    if (timer) { clearTimeout(timer); timer = null }
  })
}

/**
 * Launch and drive one Antigravity task over `agy acp --stdio`.
 */
export function launchAcpTaskProcess(runner, {
  record,
  binary,
  prompt,
  agent,
  addDirs,
  timeoutSeconds,
  env,
  effectiveProxy,
  proxyMeta,
  diffRedactor = null,
  purgeQuestionCodec = null,
  currentLaunchParams,
  connectivityAttempt = 0,
  maxConnectivityRetries = 5,
  backoffMs = [],
}) {
  const args = buildAgyAcpArgs({
    permissionMode: record.permission_mode,
    agent,
    addDirs,
  })
  const procHandle = spawnManagedProcess({
    binary,
    args,
    cwd: record.workspace,
    env,
    stdinPayload: '',
    interactiveStdin: true,
    subprocessRuntime: runner.subprocessRuntime,
  })

  const taskAbortCtrl = new AbortController()
  const bridge = createTaskRuntimeBridge(runner, {
    record,
    diffRedactor,
    onConflict: () => {
      try { taskAbortCtrl.abort() } catch { /* ignore */ }
      void controlledHandle.terminate()
    },
  })

  let activeSessionId = record.conversation_id || ''
  let nextRpcId = 1
  const pendingRpc = new Map()
  const toolCallIndexMap = new Map()
  const toolCallMetaMap = new Map()
  let nextStepIndex = 1
  let acpTimedOut = false
  let sessionClosed = false

  const writeJsonLine = (obj) => {
    if (!procHandle.stdin || procHandle.stdin.destroyed || procHandle.stdin.writableEnded) return false
    try {
      procHandle.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8')
      return true
    } catch {
      return false
    }
  }

  const rpcRequest = (method, params) => new Promise((resolve, reject) => {
    const id = nextRpcId++
    pendingRpc.set(id, { resolve, reject, method })
    if (!writeJsonLine({ jsonrpc: '2.0', id, method, params })) {
      pendingRpc.delete(id)
      reject(new Error(`Failed to send ACP request ${method}: stdin closed`))
    }
  })

  const rpcNotify = (method, params) => {
    writeJsonLine({ jsonrpc: '2.0', method, params })
  }

  const rpcRespond = (id, result) => {
    writeJsonLine({ jsonrpc: '2.0', id, result })
  }

  const rpcRespondError = (id, code, message) => {
    writeJsonLine({ jsonrpc: '2.0', id, error: { code, message } })
  }

  const rejectAllPendingRpc = (err) => {
    for (const [id, entry] of pendingRpc.entries()) {
      pendingRpc.delete(id)
      entry.reject(err)
    }
  }

  const turnStartedAt = Date.now()
  const deadlineTimer = createPausableDeadlineTimer(
    timeoutSeconds > 0 ? timeoutSeconds * 1000 : 0,
    () => {
      acpTimedOut = true
      if (activeSessionId) rpcNotify('session/cancel', { sessionId: activeSessionId })
      try { taskAbortCtrl.abort() } catch { /* ignore */ }
      setTimeout(() => {
        if (!sessionClosed) void procHandle.terminate()
      }, 1200).unref?.()
    },
  )

  const controlledHandle = {
    ...procHandle,
    async terminate() {
      deadlineTimer.stop()
      try { taskAbortCtrl.abort() } catch { /* ignore */ }
      runner.questionBridge?.cancelTaskQuestions?.(record.task_id)
      if (activeSessionId && !sessionClosed) {
        rpcNotify('session/cancel', { sessionId: activeSessionId })
      }
      try { procHandle.stdin?.end?.() } catch { /* ignore */ }
      await procHandle.terminate()
    },
    stop() {
      deadlineTimer.stop()
      try { taskAbortCtrl.abort() } catch { /* ignore */ }
      procHandle.stop?.()
    },
  }
  runner.processes.set(record.task_id, controlledHandle)

  if (procHandle.stdout) {
    procHandle.stdout.once('data', () => procHandle.onFirstOutput())
  }

  const handleSessionUpdate = (params) => {
    const upd = params?.update
    if (!upd || typeof upd !== 'object') return
    if (typeof params?.sessionId === 'string' && params.sessionId) {
      activeSessionId = params.sessionId
      bridge.bindConversationId(activeSessionId)
    }
    const kind = upd.sessionUpdate
    if (kind === 'agent_message_chunk') {
      const text = upd.content?.type === 'text' ? upd.content.text : ''
      if (typeof text === 'string' && text.length > 0) {
        bridge.state.responseChunks.push(text)
        bridge.syncRecordFromStream({ emitStep: true })
      }
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const tcId = String(upd.toolCallId || upd.tool_call_id || `tc-${nextStepIndex}`)
      let stepIndex = toolCallIndexMap.get(tcId)
      if (stepIndex === undefined) {
        stepIndex = nextStepIndex++
        toolCallIndexMap.set(tcId, stepIndex)
      }
      const prev = toolCallMetaMap.get(tcId) || {}
      const toolName = String(upd.name || prev.name || upd.title || 'tool')
      const paramsObj = (upd.rawInput && typeof upd.rawInput === 'object' ? upd.rawInput : null)
        || (upd.args && typeof upd.args === 'object' ? upd.args : null)
        || prev.args
        || {}
      toolCallMetaMap.set(tcId, { name: toolName, args: paramsObj })

      const mappedState = mapAcpToolStatus(upd.status)
      const errMessage = mappedState === 'ERROR'
        ? String(upd.error?.message || upd.rawOutput?.error || upd.title || 'tool failed')
        : null
      const synth = {
        event: 'step_update',
        conversation_id: activeSessionId,
        step_update: {
          conversation_id: activeSessionId,
          step_index: stepIndex,
          step_type: toolName === 'invoke_subagent' ? 'subagent' : 'tool',
          state: mappedState,
          tool_name: toolName,
          tool_info: {
            name: toolName,
            parameters: paramsObj,
            ...(errMessage ? { error: { message: errMessage } } : {}),
          },
        },
      }
      const evType = parseNdjsonLine(JSON.stringify(synth), bridge.state, 100, bridge.tracker)
      if (evType) bridge.syncRecordFromStream({ emitStep: true })
    }
  }

  const handleQuestionStateChange = (ev) => {
    if (!ev) return
    if (ev.phase === 'asking') {
      record.pending_question = ev.pendingQuestion
      record.updated_at = new Date().toISOString()
      runner.appendLifecycle(record, 'question_asked', { count: ev.pendingQuestion?.count || 1 })
      runner.emitTaskEvent(record.task_id, {
        type: 'question',
        record,
        pendingQuestion: ev.pendingQuestion,
      })
      return
    }
    if (ev.phase === 'resolved') {
      delete record.pending_question
      if (!Array.isArray(record.question_history)) record.question_history = []
      record.question_history.push({
        at: new Date().toISOString(),
        count: ev.count || 1,
        outcome: ev.outcome || 'answered',
        ...(ev.reason ? { reason: ev.reason } : {}),
        ...(ev.summaryItems?.length && !record.mask_persistence ? { items: ev.summaryItems } : {}),
        ...(record.mask_persistence ? { masked: true } : {}),
      })
      if (record.question_history.length > 20) {
        record.question_history = record.question_history.slice(-20)
      }
      record.updated_at = new Date().toISOString()
      const lc = ev.outcome === 'answered'
        ? 'question_answered'
        : ev.outcome === 'skipped'
          ? 'question_skipped'
          : 'question_resolved'
      runner.appendLifecycle(record, lc, { outcome: ev.outcome, ...(ev.reason ? { reason: ev.reason } : {}) })
      runner.emitTaskEvent(record.task_id, { type: 'question_resolved', record, outcome: ev.outcome })
    }
  }

  const handleServerRequest = async (msg) => {
    const { id, method, params } = msg
    deadlineTimer.pause()
    try {
      if (method === 'elicitation/create') {
        const tcId = String(params?.toolCallId || '')
        const toolCallArgs = tcId ? (toolCallMetaMap.get(tcId)?.args || null) : null
        const activeCount = runner.getSessionConcurrency(record.dsh_session_id)?.running || 1
        const qBridge = runner.questionBridge
        if (!qBridge) {
          rpcRespond(id, { action: 'decline' })
          return
        }
        const res = await qBridge.askFromAcp({
          taskId: record.task_id,
          dshSessionId: record.dsh_session_id || '',
          originSessionId: record.origin_session_id || '',
          activeTaskCount: activeCount,
          elicitationParams: params || {},
          toolCallArgs,
          signal: taskAbortCtrl.signal,
          maskPersistence: Boolean(record.mask_persistence),
          purgeCodec: purgeQuestionCodec,
          onStateChange: handleQuestionStateChange,
        })
        rpcRespond(id, res.acpResult)
        return
      }

      if (method === 'session/request_permission') {
        const qBridge = runner.questionBridge
        if (!qBridge) {
          const opts = Array.isArray(params?.options) ? params.options : []
          const allow = record.permission_mode === 'yolo'
            ? (opts.find((o) => /allow/i.test(o?.kind || '') || /allow/i.test(o?.optionId || '')) || opts[0])
            : null
          rpcRespond(id, allow
            ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
            : { outcome: { outcome: 'cancelled' } })
          return
        }
        const permRes = await qBridge.askPermissionFromAcp({
          taskId: record.task_id,
          dshSessionId: record.dsh_session_id || '',
          originSessionId: record.origin_session_id || '',
          permissionMode: record.permission_mode,
          params: params || {},
          signal: taskAbortCtrl.signal,
          maskPersistence: Boolean(record.mask_persistence),
          onStateChange: handleQuestionStateChange,
        })
        rpcRespond(id, permRes)
        return
      }

      rpcRespondError(id, -32601, `Method not found: ${method}`)
    } catch (err) {
      rpcRespondError(id, -32000, err instanceof Error ? err.message : String(err))
    } finally {
      deadlineTimer.resume()
    }
  }

  const flushOut = procHandle.stdout
    ? attachLineReader(procHandle.stdout, (line) => {
      const trimmed = String(line || '').trim()
      if (!trimmed) return
      let msg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        bridge.state.nonJsonLines.push(trimmed.slice(0, 500))
        if (bridge.state.nonJsonLines.length > 20) {
          bridge.state.nonJsonLines = bridge.state.nonJsonLines.slice(-20)
        }
        return
      }
      if (!msg || typeof msg !== 'object') return

      if (msg.id !== undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) && !msg.method) {
        const pending = pendingRpc.get(msg.id)
        if (!pending) return
        pendingRpc.delete(msg.id)
        if (msg.error) {
          const err = new Error(msg.error.message || `ACP error (${pending.method})`)
          err.code = msg.error.code
          err.data = msg.error.data
          pending.reject(err)
        } else {
          pending.resolve(msg.result)
        }
        return
      }

      if (typeof msg.method === 'string' && msg.id !== undefined) {
        void handleServerRequest(msg)
        return
      }

      if (msg.method === 'session/update') {
        handleSessionUpdate(msg.params)
      }
    })
    : () => {}

  const flushErr = procHandle.stderr
    ? attachLineReader(procHandle.stderr, (line) => bridge.pushStderrLine(line))
    : () => {}

  const driveAcpSession = async () => {
    await rpcRequest('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: CLIENT_INFO,
      clientCapabilities: { elicitation: { form: {} } },
    })

    const sessionBase = {
      cwd: record.workspace,
      mcpServers: [],
      ...(Array.isArray(addDirs) && addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
    }
    let sessionRes
    if (activeSessionId) {
      try {
        sessionRes = await rpcRequest('session/resume', { sessionId: activeSessionId, ...sessionBase })
      } catch (err) {
        if (err?.code === -32601) {
          sessionRes = await rpcRequest('session/load', { sessionId: activeSessionId, ...sessionBase })
        } else {
          throw err
        }
      }
    } else {
      sessionRes = await rpcRequest('session/new', sessionBase)
    }

    if (typeof sessionRes?.sessionId === 'string' && sessionRes.sessionId) {
      activeSessionId = sessionRes.sessionId
    }
    if (activeSessionId) bridge.bindConversationId(activeSessionId)

    if (record.permission_mode && record.permission_mode !== 'yolo' && ACP_MODES.has(record.permission_mode)) {
      await rpcRequest('session/set_mode', { sessionId: activeSessionId, modeId: record.permission_mode })
    }
    if (record.model) {
      await rpcRequest('session/set_model', { sessionId: activeSessionId, modelId: record.model })
    }
    if (record.effort && !isEffortUnsupportedModel(record.model)) {
      try {
        await rpcRequest('session/set_config_option', {
          sessionId: activeSessionId,
          configId: 'thought_level',
          value: record.effort,
        })
      } catch { /* ignore if model has no thought_level option */ }
    }

    deadlineTimer.start()
    const promptRes = await rpcRequest('session/prompt', {
      sessionId: activeSessionId,
      prompt: [{ type: 'text', text: prompt }],
    })
    deadlineTimer.stop()

    const stopReason = String(promptRes?.stopReason || '')
    const mappedUsage = mapAcpUsage(promptRes?.usage)
    const durationSec = Math.round(((Date.now() - turnStartedAt) / 1000) * 1000) / 1000
    bridge.state.resultPayload = {
      conversation_id: activeSessionId,
      status: acpTimedOut
        ? 'DEADLINE_EXCEEDED'
        : (stopReason === 'cancelled' || runner.canceledIds.has(record.task_id))
          ? 'CANCELED'
          : 'SUCCESS',
      response: currentResponseText(bridge.state),
      duration_seconds: durationSec,
      num_turns: 1,
      ...(mappedUsage ? { usage: mappedUsage } : {}),
    }

    if (activeSessionId && !sessionClosed) {
      sessionClosed = true
      await raceTimeout(rpcRequest('session/close', { sessionId: activeSessionId }).catch(() => {}), 1500, null)
    }
    try { procHandle.stdin?.end?.() } catch { /* ignore */ }
  }

  let protocolError = null
  const sessionPromise = driveAcpSession().catch(async (err) => {
    deadlineTimer.stop()
    protocolError = err instanceof Error ? err.message : String(err)
    if (activeSessionId && !sessionClosed) {
      sessionClosed = true
      rpcNotify('session/cancel', { sessionId: activeSessionId })
      await raceTimeout(rpcRequest('session/close', { sessionId: activeSessionId }).catch(() => {}), 500, null)
    }
    try { procHandle.stdin?.end?.() } catch { /* ignore */ }
  })

  void procHandle.done.then(
    async ({ exitCode }) => {
      rejectAllPendingRpc(new Error(protocolError || `ACP process exited with code ${exitCode ?? -1}`))
      await sessionPromise
      deadlineTimer.stop()
      await procHandle.waitForTreeExit({
        onWaiting: (descendants) => {
          if (runner.isTerminalStatus(record.status)) return
          record.waiting_for_tree = true
          record.updated_at = new Date().toISOString()
          runner.appendLifecycle(record, 'waiting_tree', { descendant_count: descendants.length })
          runner.emitTaskEvent(record.task_id, {
            type: 'waiting_tree',
            record,
            descendantCount: descendants.length,
          })
        },
      })
      controlledHandle.stop()
      delete record.waiting_for_tree
      delete record.pending_question
      flushOut()
      flushErr()
      runner.processes.delete(record.task_id)

      const explicitError = acpTimedOut
        ? `print_timeout after ${timeoutSeconds}s`
        : protocolError
      const explicitOk = acpTimedOut
        ? false
        : (protocolError ? false : (bridge.state.resultPayload ? bridge.state.resultPayload.status === 'SUCCESS' : null))

      await bridge.finalizeSettled({
        exitCode,
        explicitOk,
        explicitError,
        timeoutSeconds,
        effectiveProxy,
        proxyMeta,
        currentLaunchParams,
        connectivityAttempt,
        maxConnectivityRetries,
        backoffMs,
      })
    },
    async (err) => {
      rejectAllPendingRpc(err)
      await sessionPromise
      deadlineTimer.stop()
      controlledHandle.stop()
      delete record.pending_question
      flushOut()
      flushErr()
      runner.processes.delete(record.task_id)

      const nextStatus = runner.canceledIds.has(record.task_id) ? 'canceled' : 'failed'
      const rawError = `${err?.name || 'Error'}: ${err?.message || String(err)}`
      if (nextStatus === 'failed' && !record.error && !record.mask_persistence) record.error = rawError
      bridge.syncTaskUsage(nextStatus, true)
      bridge.persistDiffs()
      if (record.mask_persistence) {
        bridge.syncEphemeral(rawError)
        record.stderr_tail = []
        runner.finalizeTask(record, nextStatus, {
          error: nextStatus === 'canceled' ? null : UNREDACTED_ERR,
          effectiveProxy,
        })
        return
      }
      runner.finalizeTask(record, nextStatus, { error: rawError, effectiveProxy })
    },
  )
}
