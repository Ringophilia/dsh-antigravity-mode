/**
 * Loopback HTTP bridge (`POST /antigravity/api`) for the DeepSeek Harness browser UI.
 */

const MAX_BODY_BYTES = 1024 * 1024

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) { resolve({}); return }
      try { resolve(JSON.parse(raw)) } catch { reject(new Error('Invalid JSON body')) }
    })
    req.once('error', reject)
  })
}

function isOriginAllowed(req) {
  const remote = req.socket?.remoteAddress ? String(req.socket.remoteAddress) : ''
  if (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') return true
  const host = typeof req.headers.host === 'string' ? req.headers.host : ''
  const hostLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
  const origin = req.headers.origin
  if (hostLocal) {
    if (!origin || origin === 'null' || /^app:/i.test(origin)) return true
    try {
      const oh = new URL(origin).host
      if (oh === host || oh === '') return true
    } catch { /* fall through */ }
  }
  if (typeof origin !== 'string' || !origin) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

export function registerHttpApi(ctx, service) {
  if (!ctx.webServer || typeof ctx.webServer.register !== 'function') return () => {}

  return ctx.webServer.register({
    kind: 'exact',
    path: '/antigravity/api',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'POST only' })
        return
      }
      if (!isOriginAllowed(req)) {
        sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' })
        return
      }
      try {
        const body = await readJsonBody(req)
        const op = String(body.op || 'state')
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        if (op === 'state' || op === 'dashboard' || op === 'getTask' || op === 'listTasks') {
          service.questionBridge?.markHttpClientSeen?.()
        }

        if (op === 'state') {
          sendJson(res, 200, await service.getState(sessionId, { lightweight: Boolean(body.lightweight) }))
          return
        }
        if (op === 'dashboard') {
          sendJson(res, 200, await service.getDashboardData(sessionId, { lightweight: Boolean(body.lightweight) }))
          return
        }
        if (op === 'getTask') {
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
          const rawSteps = Number(body.maxSteps)
          const maxSteps = Number.isFinite(rawSteps) ? Math.max(1, Math.min(200, Math.round(rawSteps))) : 100
          const task = service.runner.getTaskSnapshot({ taskId, dshSessionId: sessionId, maxSteps })
          sendJson(res, 200, { ok: true, task })
          return
        }
        if (op === 'updateConfig') {
          await service.updateConfig({
            scope: body.scope === 'global' ? 'global' : 'session',
            sessionId,
            patch: body.patch && typeof body.patch === 'object' ? body.patch : {},
          })
          const result = body.includeTasks
            ? await service.getDashboardData(sessionId)
            : await service.getState(sessionId)
          sendJson(res, 200, result)
          return
        }
        if (op === 'refreshModels') {
          await service.runner.refreshModels()
          sendJson(res, 200, await service.getState(sessionId))
          return
        }
        if (op === 'refreshQuota') {
          await service.quotaService.getQuota({ forceRefresh: true })
          sendJson(res, 200, await service.getDashboardData(sessionId))
          return
        }
        if (op === 'refreshAll') {
          sendJson(res, 200, await service.refreshAll(sessionId))
          return
        }
        if (op === 'listTasks') {
          const tasks = service.runner.listTasks({
            status: typeof body.status === 'string' ? body.status : '',
            sessionId: typeof body.filterSessionId === 'string' ? body.filterSessionId : '',
            query: typeof body.query === 'string' ? body.query : '',
            timeRange: typeof body.timeRange === 'string' ? body.timeRange : '',
            limit: typeof body.limit === 'number' ? body.limit : 100,
          })
          sendJson(res, 200, { ok: true, tasks })
          return
        }
        if (op === 'readOutput') {
          sendJson(res, 200, service.readOutput(body.taskId, typeof body.maxChars === 'number' ? body.maxChars : 60000))
          return
        }
        if (op === 'openOutputFile') {
          const result = service.openOutputFile(body.taskId)
          sendJson(res, result.ok ? 200 : 404, result)
          return
        }
        if (op === 'readDiff') {
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
          if (body.stepIndex !== undefined && body.stepIndex !== null && body.stepIndex !== '') {
            const idx = Number(body.stepIndex)
            const result = Number.isInteger(idx)
              ? service.readStepDiff(taskId, idx)
              : { ok: false, error: 'Invalid stepIndex' }
            sendJson(res, result.ok ? 200 : 404, result)
            return
          }
          const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : ''
          const result = service.readDiff(taskId, filePath)
          sendJson(res, result.ok ? 200 : 404, result)
          return
        }
        if (op === 'readStepDiff') {
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
          const idx = Number(body.stepIndex)
          if (!taskId || !Number.isInteger(idx)) {
            sendJson(res, 400, { ok: false, error: 'Invalid taskId or stepIndex' })
            return
          }
          const result = service.readStepDiff(taskId, idx)
          if (!result.ok && !result.no_diff) {
            sendJson(res, 400, result)
            return
          }
          if (result.ok && result.step) {
            sendJson(res, 200, { ok: true, found: true, task_id: taskId, step_index: idx, step: result.step })
          } else {
            sendJson(res, 200, {
              ok: true,
              found: false,
              no_diff: true,
              task_id: taskId,
              step_index: idx,
              step: null,
              message: '该步骤无 diff 记录',
            })
          }
          return
        }
        if (op === 'cancelTask') {
          const canceled = await service.runner.cancelTask({
            taskId: typeof body.taskId === 'string' ? body.taskId : '',
            dshSessionId: sessionId,
          })
          const next = body.includeTasks
            ? await service.getDashboardData(sessionId)
            : await service.getState(sessionId)
          sendJson(res, 200, { ...next, canceled })
          return
        }
        if (op === 'resetConversation') {
          service.configStore.resetConversation(sessionId)
          sendJson(res, 200, await service.getState(sessionId))
          return
        }
        if (op === 'answerQuestion') {
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
          const questionId = typeof body.questionId === 'string' ? body.questionId.trim() : ''
          const answers = Array.isArray(body.answers) ? body.answers : null
          if (!taskId || !answers) {
            sendJson(res, 400, { ok: false, error: 'Invalid taskId or answers' })
            return
          }
          const accepted = Boolean(service.questionBridge?.submitHttpAnswer({ taskId, questionId, answers }))
          const next = body.includeTasks
            ? await service.getDashboardData(sessionId, { lightweight: true })
            : await service.getState(sessionId, { lightweight: true })
          sendJson(res, 200, { ...next, accepted })
          return
        }
        if (op === 'skipQuestion') {
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
          const questionId = typeof body.questionId === 'string' ? body.questionId.trim() : ''
          if (!taskId) {
            sendJson(res, 400, { ok: false, error: 'Invalid taskId' })
            return
          }
          const accepted = Boolean(service.questionBridge?.skipHttpQuestion({ taskId, questionId }))
          const next = body.includeTasks
            ? await service.getDashboardData(sessionId, { lightweight: true })
            : await service.getState(sessionId, { lightweight: true })
          sendJson(res, 200, { ...next, accepted })
          return
        }

        sendJson(res, 400, { ok: false, error: `Unknown op: ${op}` })
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    },
  })
}
