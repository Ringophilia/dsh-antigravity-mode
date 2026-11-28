/**
 * Minimal Agent Client Protocol (ACP) stdio mock server used by tests when FAKE_AGY_ACP=1.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import readline from 'node:readline'

function writeMsg(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

function sendRespond(id, result) {
  writeMsg({ jsonrpc: '2.0', id, result })
}

function sendError(id, code, message) {
  writeMsg({ jsonrpc: '2.0', id, error: { code, message } })
}

function sendUpdate(sessionId, update) {
  writeMsg({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
}

function loadPersistedSession(sessionId) {
  const dir = process.env.FAKE_AGY_ACP_STATE_DIR || ''
  if (!dir || !sessionId) return null
  const file = join(dir, `${sessionId}.json`)
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function savePersistedSession(sessionId, data) {
  const dir = process.env.FAKE_AGY_ACP_STATE_DIR || ''
  if (!dir || !sessionId) return
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${sessionId}.json`), JSON.stringify(data), 'utf8')
  } catch { /* ignore */ }
}

function extractPromptText(params) {
  if (!Array.isArray(params?.prompt)) return ''
  return params.prompt
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

export async function runFakeAgyAcp(args) {
  if (process.env.FAKE_AGY_ACP !== '1') {
    process.stderr.write("error: unknown subcommand 'acp'\n")
    process.exit(1)
  }

  if (args.includes('--help')) {
    process.stderr.write('Start the Agent Client Protocol (ACP) stdio server\n')
    process.exit(0)
  }

  const sessions = new Map()
  const pendingClientReqs = new Map()
  const activePromptCancels = new Map()
  let nextServerReqId = 1

  const callClient = (method, params) => new Promise((resolve, reject) => {
    const id = `srv-${nextServerReqId++}`
    pendingClientReqs.set(id, { resolve, reject })
    writeMsg({ jsonrpc: '2.0', id, method, params })
  })

  const rejectAllPendingClientReqs = (msg) => {
    for (const [id, entry] of pendingClientReqs.entries()) {
      pendingClientReqs.delete(id)
      entry.reject(new Error(msg))
    }
  }

  const runPromptScenario = async (sessionId, state, promptText) => {
    let canceled = false
    let rejectCancel = null
    const cancelPromise = new Promise((_, reject) => {
      rejectCancel = reject
    })
    activePromptCancels.set(sessionId, () => {
      canceled = true
      rejectCancel?.(new Error('__CANCELLED__'))
    })

    const raceWithCancel = (promise) => Promise.race([promise, cancelPromise])

    try {
      if (promptText.includes('ASK_EDIT_AND_USAGE')) {
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-ask-1',
          name: 'ask_question',
          status: 'in_progress',
          rawInput: { questions: [{ header: '确认写入', question: 'Write which target file?' }] },
        })
        const resp = await raceWithCancel(callClient('elicitation/create', {
          sessionId,
          toolCallId: 'tc-ask-1',
          mode: 'form',
          message: 'Write which target file?',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: 'Write which target file?',
                oneOf: [
                  { const: 'Staging (Recommended)', title: 'Staging (Recommended)' },
                  { const: 'Production', title: 'Production' },
                ],
              },
              q1_other: { type: 'string', title: 'Other answer' },
            },
          },
        }))
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-ask-1',
          name: 'ask_question',
          status: 'completed',
        })
        if (state.cwd) {
          mkdirSync(state.cwd, { recursive: true })
          writeFileSync(join(state.cwd, 'acp-created.txt'), `Answer:${JSON.stringify(resp)}\n`, 'utf8')
        }
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-write-1',
          name: 'write_file',
          status: 'in_progress',
          rawInput: { path: 'acp-created.txt' },
        })
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-write-1',
          name: 'write_file',
          status: 'completed',
        })
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `RECEIVED_ELICITATION:${JSON.stringify(resp)}\nWROTE:acp-created.txt` },
        })
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 200, outputTokens: 80, cachedReadTokens: 50, thoughtTokens: 15 },
        }
      }

      if (promptText.includes('ASK_MULTI')) {
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-multi-1',
          name: 'ask_question',
          status: 'in_progress',
        })
        const resp = await raceWithCancel(callClient('elicitation/create', {
          sessionId,
          toolCallId: 'tc-multi-1',
          mode: 'form',
          message: 'Please answer multi-part question',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: 'Select mode',
                oneOf: [
                  { const: 'Fast (Recommended)', title: 'Fast (Recommended)' },
                  { const: 'Safe', title: 'Safe' },
                ],
              },
              q1_other: { type: 'string', title: 'Other mode' },
              q2: {
                type: 'array',
                title: 'Select targets',
                items: {
                  anyOf: [
                    { const: 'Web', title: 'Web' },
                    { const: 'API', title: 'API' },
                    { const: 'Mobile', title: 'Mobile' },
                  ],
                },
              },
              q2_other: { type: 'string', title: 'Other target' },
            },
          },
        }))
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-multi-1',
          name: 'ask_question',
          status: 'completed',
        })
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `RECEIVED_ELICITATION:${JSON.stringify(resp)}` },
        })
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 140, outputTokens: 55, cachedReadTokens: 15, thoughtTokens: 8 },
        }
      }

      if (promptText.includes('ASK_OPTIONLESS')) {
        const resp = await raceWithCancel(callClient('elicitation/create', {
          sessionId,
          toolCallId: 'tc-optless-1',
          mode: 'form',
          message: 'Custom branch name',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: { type: 'string', title: 'What custom branch name should we use?' },
            },
          },
        }))
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `RECEIVED_ELICITATION:${JSON.stringify(resp)}` },
        })
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 90, outputTokens: 30, cachedReadTokens: 0, thoughtTokens: 5 },
        }
      }

      if (promptText.includes('ASK_PURGE')) {
        const tokenMatch = promptText.match(/«[^»]+»|\[\[[^\]]+\]\]/)
        const token = tokenMatch ? tokenMatch[0] : '«ORG_1»'
        const resp = await raceWithCancel(callClient('elicitation/create', {
          sessionId,
          toolCallId: 'tc-purge-1',
          mode: 'form',
          message: `Confirm action for ${token}`,
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: `Target environment for ${token}?`,
                oneOf: [
                  { const: `${token} Staging`, title: `${token} Staging` },
                  { const: 'Prod', title: 'Prod' },
                ],
              },
              q1_other: { type: 'string', title: 'Custom detail' },
            },
          },
        }))
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `PURGE_ANSWER_RECEIVED:${JSON.stringify(resp)}` },
        })
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 110, outputTokens: 40 },
        }
      }

      if (promptText.includes('ASK_SLOW_WAIT')) {
        const resp = await raceWithCancel(callClient('elicitation/create', {
          sessionId,
          toolCallId: 'tc-slow-1',
          mode: 'form',
          message: 'Continue deployment?',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: 'Continue deployment?',
                oneOf: [
                  { const: 'Proceed (Recommended)', title: 'Proceed (Recommended)' },
                  { const: 'Abort', title: 'Abort' },
                ],
              },
              q1_other: { type: 'string', title: 'Other' },
            },
          },
        }))
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `RECEIVED_ELICITATION:${JSON.stringify(resp)}` },
        })
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 35 },
        }
      }

      if (promptText.includes('ASK_SINGLE')) {
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-single-1',
          name: 'ask_question',
          status: 'in_progress',
        })
        const resp = await raceWithCancel(callClient('elicitation/create', {
          sessionId,
          toolCallId: 'tc-single-1',
          mode: 'form',
          message: 'Choose target environment',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: 'Choose target environment',
                oneOf: [
                  { const: 'Staging (Recommended)', title: 'Staging (Recommended)' },
                  { const: 'Production', title: 'Production' },
                ],
              },
              q1_other: { type: 'string', title: 'Custom environment' },
            },
          },
        }))
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-single-1',
          name: 'ask_question',
          status: 'completed',
        })
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `RECEIVED_ELICITATION:${JSON.stringify(resp)}` },
        })
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 45, cachedReadTokens: 20, thoughtTokens: 10 },
        }
      }

      if (promptText.includes('ASK_PERMISSION')) {
        const permResp = await raceWithCancel(callClient('session/request_permission', {
          sessionId,
          toolCall: { toolCallId: 'tc-perm-1', title: 'Run deployment script', name: 'run_command' },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        }))
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `PERM_OUTCOME:${JSON.stringify(permResp)}` },
        })
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 80, outputTokens: 25 },
        }
      }

      const rememberMatch = promptText.match(/REMEMBER:([A-Za-z0-9_-]+)/)
      if (rememberMatch) {
        state.remembered = rememberMatch[1]
        savePersistedSession(sessionId, state)
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `REMEMBERED:${state.remembered}` },
        })
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 30, cachedReadTokens: 10, thoughtTokens: 4 },
        }
      }

      if (promptText.includes('RECALL')) {
        const persisted = state.remembered ? state : (loadPersistedSession(sessionId) || state)
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `RECALLED:${persisted.remembered || 'NONE'}` },
        })
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 40, outputTokens: 15, cachedReadTokens: 5, thoughtTokens: 2 },
        }
      }

      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `ACP_OK:${promptText.slice(0, 60)}` },
      })
      return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 20 } }
    } catch (err) {
      if (canceled || err?.message === '__CANCELLED__') {
        return { stopReason: 'cancelled' }
      }
      throw err
    } finally {
      activePromptCancels.delete(sessionId)
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

  await new Promise((resolveDone) => {
    rl.on('line', async (line) => {
      const trimmed = String(line || '').trim()
      if (!trimmed) return
      let msg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        return
      }

      if (msg.id !== undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) && !msg.method) {
        const pending = pendingClientReqs.get(msg.id)
        if (!pending) return
        pendingClientReqs.delete(msg.id)
        if (msg.error) pending.reject(new Error(msg.error.message || 'Client RPC error'))
        else pending.resolve(msg.result)
        return
      }

      const { id, method, params } = msg
      if (!method) return

      try {
        if (method === 'initialize') {
          sendRespond(id, {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: {}, close: {} },
            },
          })
          return
        }

        if (method === 'session/new') {
          const sessionId = `acp-conv-${randomUUID().slice(0, 8)}`
          const state = { cwd: params?.cwd || process.cwd(), remembered: null }
          sessions.set(sessionId, state)
          savePersistedSession(sessionId, state)
          sendRespond(id, {
            sessionId,
            modes: { currentModeId: 'default' },
            models: { currentModelId: 'gemini-4-neon-high' },
          })
          return
        }

        if (method === 'session/resume' || method === 'session/load') {
          const sid = String(params?.sessionId || '')
          const state = sessions.get(sid) || loadPersistedSession(sid) || { cwd: params?.cwd || process.cwd(), remembered: null }
          if (params?.cwd) state.cwd = params.cwd
          sessions.set(sid, state)
          savePersistedSession(sid, state)
          sendRespond(id, { sessionId: sid })
          return
        }

        if (method === 'session/set_model') {
          const rejected = String(process.env.FAKE_AGY_REJECT_MODELS || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
          if (rejected.includes(String(params?.modelId || '').trim())) {
            sendError(id, -32602, `Unknown model ID: ${params?.modelId}`)
            return
          }
          sendRespond(id, {})
          return
        }

        if (method === 'session/set_mode' || method === 'session/set_config_option') {
          sendRespond(id, {})
          return
        }

        if (method === 'session/cancel') {
          const sid = String(params?.sessionId || '')
          activePromptCancels.get(sid)?.()
          if (id !== undefined) sendRespond(id, {})
          return
        }

        if (method === 'session/close') {
          if (id !== undefined) sendRespond(id, {})
          return
        }

        if (method === 'session/prompt') {
          const sid = String(params?.sessionId || '')
          const state = sessions.get(sid) || loadPersistedSession(sid) || { cwd: process.cwd(), remembered: null }
          sessions.set(sid, state)
          const text = extractPromptText(params)
          const res = await runPromptScenario(sid, state, text)
          sendRespond(id, res)
          return
        }

        if (id !== undefined) {
          sendError(id, -32601, `Method not found: ${method}`)
        }
      } catch (err) {
        if (id !== undefined) {
          sendError(id, -32000, err instanceof Error ? err.message : String(err))
        }
      }
    })

    rl.on('close', () => {
      rejectAllPendingClientReqs('stdin closed')
      resolveDone()
    })
  })
}
