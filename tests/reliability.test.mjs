import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveProxyEnv } from '../lib/agy-env.js'
import { ConfigStore, DEFAULT_CONFIG } from '../lib/config-store.js'
import { createAntigravityService } from '../lib/index.js'
import { apply as applyPresetTools } from '../lib/preset-tools.js'
import { classifyRefusal } from '../lib/purge/refusal.js'

const fakeScript = resolve(fileURLToPath(new URL('./fake-agy.mjs', import.meta.url)))

function makeFakeBinary(dir) {
  if (process.platform === 'win32') {
    const cmd = join(dir, 'fake-agy.cmd')
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`, 'ascii')
    return cmd
  }
  const sh = join(dir, 'fake-agy')
  writeFileSync(sh, `#!/usr/bin/env bash\n"${process.execPath}" "${fakeScript}" "$@"\n`, { encoding: 'utf8', mode: 0o755 })
  return sh
}

function makeService(dir, { globalPatch = {}, retryConfig, portProbe, clashDetector } = {}) {
  const stateDir = join(dir, 'state')
  const workspace = join(dir, 'ws')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(join(workspace, 'src', 'app.js'), 'export const demo = 1\n', 'utf8')
  const service = createAntigravityService({
    stateDir,
    retryConfig: retryConfig || { maxConnectivityRetries: 4, backoffMs: [60, 80, 100, 120] },
    portProbe,
    clashDetector,
  })
  service.configStore.updateConfig({
    scope: 'global',
    patch: {
      cliPath: makeFakeBinary(dir),
      autoClashProxy: false,
      defaultWaitSeconds: 15,
      permissionMode: 'yolo',
      ...globalPatch,
    },
  })
  return { service, stateDir, workspace }
}

function createNoticeCaptureJobs() {
  let seq = 0
  const notifications = []
  const jobs = {
    start(spec) {
      seq += 1
      const id = `${spec.kind}-rel-${seq}`
      const waiters = new Set()
      let settled = false
      const handle = {
        id,
        append() {},
        updateProgress() {},
      }
      const hooks = spec.run(handle)
      void hooks.done.then((outcome) => {
        if (settled) return
        settled = true
        for (const w of [...waiters]) w(outcome)
        if (waiters.size === 0) {
          notifications.push({
            jobId: id,
            status: outcome.status,
            detail: outcome.detail,
            result: outcome.result,
          })
        }
      })
      return id
    },
    wait() {
      return Promise.resolve({ status: 'running' })
    },
    kill() {
      return 'already-finished'
    },
  }
  return { jobs, notifications }
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function withSavedEnv(keys, fn) {
  const saved = new Map()
  for (const k of keys) saved.set(k, process.env[k])
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
}

async function allocateClosedPort() {
  const srv = createServer()
  await new Promise((resolveListen) => srv.listen(0, '127.0.0.1', resolveListen))
  const port = srv.address().port
  await new Promise((resolveClose) => srv.close(resolveClose))
  return port
}

test('single-sided proxy env vars normalize HTTP and HTTPS cleanly', async () => {
  const fromHttpOnly = await resolveProxyEnv({ HTTP_PROXY: 'http://127.0.0.1:7897' }, { autoClashProxy: false })
  assert.equal(fromHttpOnly.effectiveProxy, 'http://127.0.0.1:7897')
  assert.equal(fromHttpOnly.env.HTTPS_PROXY, 'http://127.0.0.1:7897')
  assert.equal(fromHttpOnly.env.https_proxy, 'http://127.0.0.1:7897')
  assert.equal(fromHttpOnly.env.HTTP_PROXY, 'http://127.0.0.1:7897')
  assert.equal(fromHttpOnly.env.http_proxy, 'http://127.0.0.1:7897')

  const fromHttpsLowerOnly = await resolveProxyEnv({ https_proxy: 'http://127.0.0.1:7897' }, { autoClashProxy: false })
  assert.equal(fromHttpsLowerOnly.effectiveProxy, 'http://127.0.0.1:7897')
  assert.equal(fromHttpsLowerOnly.env.HTTP_PROXY, 'http://127.0.0.1:7897')
  assert.equal(fromHttpsLowerOnly.env.http_proxy, 'http://127.0.0.1:7897')
  assert.equal(fromHttpsLowerOnly.env.HTTPS_PROXY, 'http://127.0.0.1:7897')
})

test('proxy port down then recovered midway auto-reconnects and completes task without re-dispatch', async () => {
  await withSavedEnv(['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ANTIGRAVITY_PROXY_URL'], async () => {
    delete process.env.HTTP_PROXY
    delete process.env.HTTPS_PROXY
    delete process.env.http_proxy
    delete process.env.https_proxy
    delete process.env.ANTIGRAVITY_PROXY_URL

    const dir = mkdtempSync(join(tmpdir(), 'dsh-rel-proxy-recover-'))
    let service = null
    let proxyServer = null
    try {
      const port = await allocateClosedPort()
      const proxyUrl = `http://127.0.0.1:${port}`
      const made = makeService(dir, {
        globalPatch: { proxyUrl, autoClashProxy: false },
        retryConfig: { maxConnectivityRetries: 6, backoffMs: [80, 100, 120, 150, 150, 150] },
      })
      service = made.service

      // Populate cache cleanly before closing/testing or let it fail fast on unreachable proxy
      let retryObserved = false
      const startPromise = service.runner.startTask({
        prompt: 'Recover once proxy port listens',
        workspace: made.workspace,
        dshSessionId: 'sess-proxy-recover',
        waitSeconds: 0,
      })
      const initialSnap = await startPromise
      const unsub = service.runner.onTaskEvent(initialSnap.task_id, (ev) => {
        if (ev.type === 'retrying_connection') retryObserved = true
      })
      await waitFor(
        () => retryObserved || (service.runner.tasks.get(initialSnap.task_id)?.retry_attempts || 0) >= 1,
        { label: 'connectivity retry to start' },
      )

      // Turn proxy port ON while runner is retrying with backoff
      proxyServer = createServer((sock) => sock.destroy())
      await new Promise((resolveListen) => proxyServer.listen(port, '127.0.0.1', resolveListen))

      const finalSnap = await service.runner.getTask({ taskId: initialSnap.task_id, waitSeconds: 10 })
      unsub()
      assert.equal(finalSnap.status, 'completed')
      assert.ok((finalSnap.retry_attempts || 0) >= 1)
      const payload = JSON.parse(finalSnap.response)
      assert.equal(payload.proxy, proxyUrl)
    } finally {
      if (proxyServer) await new Promise((r) => proxyServer.close(r))
      await service?.dispose?.()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
    }
  })
})

test('autoClashProxy detects Clash Verge opened mid-retry and completes CONN_FAIL_UNTIL_PROXY + gateway 5xx', async () => {
  await withSavedEnv(['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ANTIGRAVITY_PROXY_URL', 'FAKE_AGY_CONN_STATE'], async () => {
    delete process.env.HTTP_PROXY
    delete process.env.HTTPS_PROXY
    delete process.env.http_proxy
    delete process.env.https_proxy
    delete process.env.ANTIGRAVITY_PROXY_URL

    const dir = mkdtempSync(join(tmpdir(), 'dsh-rel-clash-midway-'))
    let service = null
    try {
      let clashOpen = false
      const made = makeService(dir, {
        globalPatch: { autoClashProxy: true, proxyUrl: '' },
        clashDetector: async () => (clashOpen ? 'http://127.0.0.1:7897' : null),
        retryConfig: { maxConnectivityRetries: 6, backoffMs: [60, 80, 100, 120, 150, 150] },
      })
      service = made.service

      const initial = await service.runner.startTask({
        prompt: 'CONN_FAIL_UNTIL_PROXY: hello clash',
        workspace: made.workspace,
        dshSessionId: 'sess-clash-midway',
        waitSeconds: 0,
      })
      await waitFor(
        () => (service.runner.tasks.get(initial.task_id)?.retry_attempts || 0) >= 1,
        { label: 'Clash retry attempt' },
      )
      clashOpen = true
      const done = await service.runner.getTask({ taskId: initial.task_id, waitSeconds: 10 })
      assert.equal(done.status, 'completed')
      assert.equal(JSON.parse(done.response).proxy, 'http://127.0.0.1:7897')

      // Gateway 503 transient failure recovers after retries
      process.env.FAKE_AGY_CONN_STATE = join(dir, 'gw-count.txt')
      const gwDone = await service.runner.startTask({
        prompt: 'GATEWAY_5XX_UNTIL:2: recover from 503',
        workspace: made.workspace,
        dshSessionId: 'sess-gw-503',
        waitSeconds: 10,
      })
      assert.equal(gwDone.status, 'completed')
      assert.equal(gwDone.retry_attempts, 2)
    } finally {
      delete process.env.FAKE_AGY_CONN_STATE
      await service?.dispose?.()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
    }
  })
})

test('exhausted connectivity failure gives actionable Clash message, preserves mask_persistence, and cancels cleanly during backoff', async () => {
  await withSavedEnv(['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ANTIGRAVITY_PROXY_URL'], async () => {
    delete process.env.HTTP_PROXY
    delete process.env.HTTPS_PROXY
    delete process.env.http_proxy
    delete process.env.https_proxy
    delete process.env.ANTIGRAVITY_PROXY_URL

    const dir = mkdtempSync(join(tmpdir(), 'dsh-rel-conn-exhaust-'))
    let service = null
    try {
      const made = makeService(dir, {
        globalPatch: { autoClashProxy: true, proxyUrl: '' },
        clashDetector: async () => null,
        retryConfig: { maxConnectivityRetries: 2, backoffMs: [40, 40] },
      })
      service = made.service
      const { jobs, notifications } = createNoticeCaptureJobs()
      const registeredTools = new Map()
      applyPresetTools({
        tools: { register(t) { registeredTools.set(t.name, t) }, guard() { return () => {} } },
        systemPrompt: { context() { return () => {} } },
        get(key) {
          if (key === 'antigravityMode') return service
          if (key === 'jobs') return jobs
          return undefined
        },
      }, { defineTool: (d) => d })

      const exec = {
        agent: { id: 'sess-conn-exhaust', session: { id: 'sess-conn-exhaust', header: { cwd: made.workspace } } },
        callId: 'c-conn-1',
      }
      const dispatched = JSON.parse(await registeredTools.get('antigravity_run').execute({
        prompt: 'CONN_FAIL_ALWAYS:refused SECRET_UNMASKED_PROMPT_42',
      }, exec))
      await waitFor(() => notifications.length === 1, { label: 'exhausted connectivity notice' })

      const notice = notifications[0]
      assert.equal(notice.status, 'failed')
      assert.match(notice.result, /Clash Verge 未运行 \/ 7897 未监听，请先启动代理/)

      const finalSnap = await service.runner.getTask({ taskId: dispatched.task_id, waitSeconds: 0 })
      assert.equal(finalSnap.status, 'failed')
      assert.equal(finalSnap.error_code, 'CONNECTIVITY_ERROR')
      assert.equal(finalSnap.retry_attempts, 2)

      // Masked persistence must not leak prompt text even on exhausted connectivity failure
      const maskedFail = await service.runner.startTask({
        prompt: 'CONN_FAIL_ALWAYS:timeout SECRET_CONN_MASKED_XYZ',
        workspace: made.workspace,
        dshSessionId: 'sess-conn-mask',
        maskPersistence: true,
        waitSeconds: 10,
      })
      assert.equal(maskedFail.status, 'failed')
      assert.equal(maskedFail.error_code, 'CONNECTIVITY_ERROR')
      const tasksDisk = readFileSync(join(made.stateDir, 'tasks.json'), 'utf8')
      const mdDisk = readFileSync(maskedFail.full_output_path, 'utf8')
      assert.equal(tasksDisk.includes('SECRET_CONN_MASKED_XYZ'), false)
      assert.equal(mdDisk.includes('SECRET_CONN_MASKED_XYZ'), false)
      assert.match(mdDisk, /Clash Verge 未运行/)

      // Cancel during long backoff settles immediately
      const slowRetrySvc = makeService(join(dir, 'slow'), {
        globalPatch: { autoClashProxy: true, proxyUrl: '' },
        clashDetector: async () => null,
        retryConfig: { maxConnectivityRetries: 3, backoffMs: [15000, 15000, 15000] },
      }).service
      try {
        const running = await slowRetrySvc.runner.startTask({
          prompt: 'CONN_FAIL_ALWAYS:refused cancel me during backoff',
          workspace: made.workspace,
          dshSessionId: 'sess-conn-cancel',
          waitSeconds: 0,
        })
        await waitFor(
          () => Boolean(slowRetrySvc.runner.tasks.get(running.task_id)?.retrying_connection),
          { label: 'long backoff entry' },
        )
        const t0 = Date.now()
        const canceled = await slowRetrySvc.runner.cancelTask({ taskId: running.task_id })
        assert.equal(canceled.status, 'canceled')
        assert.ok(Date.now() - t0 < 2000, 'Canceling during connectivity backoff must settle immediately')
      } finally {
        await slowRetrySvc.dispose()
      }
    } finally {
      await service?.dispose?.()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
    }
  })
})

test('connectivity errors are never misclassified as refusal and never escalate purge redaction levels', async () => {
  const cases = [
    { error: 'proxyconnect tcp: dial tcp 127.0.0.1:7897: connectex: No connection could be made because the target machine actively refused it.' },
    { error: 'dial tcp 142.250.4.95:443: i/o timeout' },
    { error: 'HTTP 502 Bad Gateway' },
    { error: 'HTTP 503 Service Unavailable' },
    { error: 'HTTP 504 Gateway Timeout' },
  ]
  for (const c of cases) {
    const res = classifyRefusal({ response: '', status: 'failed', error: c.error, exitCode: 1 })
    assert.equal(res.isRefusal, false, `Must not treat connectivity error as refusal: ${c.error}`)
    assert.equal(res.isConnectivityFailure, true, `Expected connectivity classification for: ${c.error}`)
  }

  await withSavedEnv(['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ANTIGRAVITY_PROXY_URL'], async () => {
    delete process.env.HTTP_PROXY
    delete process.env.HTTPS_PROXY
    delete process.env.http_proxy
    delete process.env.https_proxy
    delete process.env.ANTIGRAVITY_PROXY_URL

    const dir = mkdtempSync(join(tmpdir(), 'dsh-rel-purge-conn-'))
    let service = null
    try {
      const made = makeService(dir, {
        globalPatch: { autoClashProxy: true, proxyUrl: '', purge: { enabled: true, level: 'L0' } },
        clashDetector: async () => null,
        retryConfig: { maxConnectivityRetries: 1, backoffMs: [20] },
      })
      service = made.service
      const { jobs, notifications } = createNoticeCaptureJobs()
      const registeredTools = new Map()
      applyPresetTools({
        tools: { register(t) { registeredTools.set(t.name, t) }, guard() { return () => {} } },
        systemPrompt: { context() { return () => {} } },
        get(key) {
          if (key === 'antigravityMode') return service
          if (key === 'jobs') return jobs
          return undefined
        },
      }, { defineTool: (d) => d })

      const exec = {
        agent: { id: 'sess-purge-conn', session: { id: 'sess-purge-conn', header: { cwd: made.workspace } } },
        callId: 'c-purge-conn',
      }
      const startRes = JSON.parse(await registeredTools.get('antigravity_delegate').execute({
        prompt: 'CONN_FAIL_ALWAYS:503 Check Acme Holdings integration',
        level: 'L0',
      }, exec))
      await waitFor(() => notifications.length === 1, { label: 'delegate connectivity notice' })

      const runJson = JSON.parse(readFileSync(join(made.stateDir, 'purge', 'runs', startRes.run_id, 'run.json'), 'utf8'))
      assert.equal(runJson.status, 'failed')
      assert.equal(runJson.stats.refused, 0)
      assert.equal(runJson.results[0].level_used, 'L0')
      assert.equal(runJson.results[0].blocked, undefined)
      assert.equal(runJson.results[0].refusal.isRefusal, false)
      assert.equal(runJson.results[0].refusal.isConnectivityFailure, true)
      assert.equal(notifications[0].status, 'failed')
      assert.match(notifications[0].result, /连接失败/)
    } finally {
      await service?.dispose?.()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
    }
  })
})

test('CLI print timeout / DEADLINE_EXCEEDED becomes partial/failed, preserves partial output & usage, and keeps defaultTimeoutSeconds=3600 configurable', async () => {
  assert.equal(DEFAULT_CONFIG.defaultTimeoutSeconds, 3600)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-rel-timeout-'))
  let service = null
  try {
    const made = makeService(dir, {
      globalPatch: { defaultTimeoutSeconds: 420 },
    })
    service = made.service
    assert.equal(service.configStore.getDefaults().defaultTimeoutSeconds, 420)

    const { jobs, notifications } = createNoticeCaptureJobs()
    const registeredTools = new Map()
    applyPresetTools({
      tools: { register(t) { registeredTools.set(t.name, t) }, guard() { return () => {} } },
      systemPrompt: { context() { return () => {} } },
      get(key) {
        if (key === 'antigravityMode') return service
        if (key === 'jobs') return jobs
        return undefined
      },
    }, { defineTool: (d) => d })

    const exec = {
      agent: { id: 'sess-timeout', session: { id: 'sess-timeout', header: { cwd: made.workspace } } },
      callId: 'c-to-1',
    }

    // Verify configured defaultTimeoutSeconds=420 passes --print-timeout 420s (not hardcoded)
    const normalTimeoutArgCheck = await service.runner.startTask({
      prompt: 'Echo configured timeout arg',
      workspace: made.workspace,
      dshSessionId: 'sess-timeout-cfg',
      waitSeconds: 10,
    })
    const argsUsed = JSON.parse(normalTimeoutArgCheck.response).args
    assert.equal(argsUsed[argsUsed.indexOf('--print-timeout') + 1], '420s')

    // 1) Print timeout with partial output & usage (even though agy exited 0 with SUCCESS!)
    const partialRes = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'PRINT_TIMEOUT_PARTIAL: partial task check',
    }, exec))
    await waitFor(() => notifications.length === 1, { label: 'partial print timeout notice' })

    assert.equal(notifications[0].status, 'failed')
    assert.match(notifications[0].result, /被超时截断，结果不完整/)

    const snap = await service.runner.getTask({ taskId: partialRes.task_id, waitSeconds: 0 })
    assert.equal(snap.status, 'partial')
    assert.notEqual(snap.status, 'completed')
    assert.equal(snap.error_code, 'PRINT_TIMEOUT')
    assert.equal(snap.truncated_by_timeout, true)
    assert.equal(snap.partial, true)
    assert.equal(snap.partial_reason, 'timeout')
    assert.match(snap.response, /partial analysis before timeout/)
    assert.ok(snap.total_steps >= 2)
    assert.equal(snap.usage.total_tokens, 570)
    assert.equal(snap.usage.partial, true)
    assert.equal(snap.usage.partial_reason, 'timeout')

    // 2) Print timeout with empty output -> status: 'failed'
    const emptyTimeoutRes = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'PRINT_TIMEOUT_EMPTY: no output before deadline',
    }, exec))
    await waitFor(() => notifications.length === 2, { label: 'empty print timeout notice' })
    assert.equal(notifications[1].status, 'failed')
    assert.match(notifications[1].result, /被超时截断，结果不完整/)
    const emptySnap = await service.runner.getTask({ taskId: emptyTimeoutRes.task_id, waitSeconds: 0 })
    assert.equal(emptySnap.status, 'failed')
    assert.equal(emptySnap.error_code, 'PRINT_TIMEOUT')

    // 3) Delegate with purge ON + PRINT_TIMEOUT_PARTIAL -> run.status === 'partial', refused === 0
    service.configStore.updateConfig({ scope: 'session', sessionId: 'sess-timeout', patch: { purge: { enabled: true, level: 'L1' } } })
    const delStart = JSON.parse(await registeredTools.get('antigravity_delegate').execute({
      prompt: 'PRINT_TIMEOUT_PARTIAL: Inspect Acme Holdings config',
      glossary: 'Acme Holdings:org',
    }, exec))
    await waitFor(() => notifications.length === 3, { label: 'delegate print timeout notice' })
    assert.equal(notifications[2].status, 'failed')
    assert.match(notifications[2].result, /被超时截断，结果不完整/)
    const delRun = JSON.parse(readFileSync(join(made.stateDir, 'purge', 'runs', delStart.run_id, 'run.json'), 'utf8'))
    assert.equal(delRun.status, 'partial')
    assert.equal(delRun.stats.refused, 0)
    assert.ok(delRun.results[0].usage?.partial)

    // 4) mask_persistence: true with PRINT_TIMEOUT_PARTIAL -> status === 'partial', usage kept, plaintext omitted from disk
    const maskedTimeout = await service.runner.startTask({
      prompt: 'PRINT_TIMEOUT_PARTIAL: SECRET_TIMEOUT_PLAINTEXT_888',
      workspace: made.workspace,
      dshSessionId: 'sess-timeout-mask',
      maskPersistence: true,
      includeEphemeral: true,
      waitSeconds: 10,
    })
    assert.equal(maskedTimeout.status, 'partial')
    assert.equal(maskedTimeout.usage.partial, true)
    assert.equal(maskedTimeout.usage.partial_reason, 'timeout')
    const tasksJson = readFileSync(join(made.stateDir, 'tasks.json'), 'utf8')
    const mdOut = readFileSync(maskedTimeout.full_output_path, 'utf8')
    assert.equal(tasksJson.includes('SECRET_TIMEOUT_PLAINTEXT_888'), false)
    assert.equal(mdOut.includes('SECRET_TIMEOUT_PLAINTEXT_888'), false)
    assert.match(mdOut, /被超时截断，结果不完整/)
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('unknown model and catalog failure refresh catalog once then fall back to CLI default with explicit notice', async () => {
  await withSavedEnv([
    'FAKE_AGY_MODELS_COUNT_FILE',
    'FAKE_AGY_MODELS_FAIL_COUNT',
    'FAKE_AGY_MODELS_STATE_FILE',
    'FAKE_AGY_MODELS_FAIL_MSG',
    'FAKE_AGY_REJECT_MODELS',
  ], async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-rel-model-fallback-'))
    let service = null
    try {
      const countFile = join(dir, 'models-count.log')
      const failStateFile = join(dir, 'models-fail-state.txt')
      process.env.FAKE_AGY_MODELS_COUNT_FILE = countFile

      const made = makeService(dir)
      service = made.service
      const { jobs, notifications } = createNoticeCaptureJobs()
      const registeredTools = new Map()
      applyPresetTools({
        tools: { register(t) { registeredTools.set(t.name, t) }, guard() { return () => {} } },
        systemPrompt: { context() { return () => {} } },
        get(key) {
          if (key === 'antigravityMode') return service
          if (key === 'jobs') return jobs
          return undefined
        },
      }, { defineTool: (d) => d })

      const exec = {
        agent: { id: 'sess-model-fb', session: { id: 'sess-model-fb', header: { cwd: made.workspace } } },
        callId: 'c-mod-1',
      }

      // 1) Unknown model slug -> refreshes catalog, still unknown -> falls back to CLI default & notifies
      process.env.FAKE_AGY_REJECT_MODELS = 'obsolete-model-v9'
      await service.runner.getModels()
      const countBefore1 = readFileSync(countFile, 'utf8').trim().split('\n').length
      const unknownStart = JSON.parse(await registeredTools.get('antigravity_run').execute({
        prompt: 'Fallback on obsolete model',
        model: 'obsolete-model-v9',
      }, exec))
      await waitFor(() => notifications.length === 1, { label: 'unknown model fallback notice' })

      const countAfter1 = readFileSync(countFile, 'utf8').trim().split('\n').length
      assert.ok(countAfter1 > countBefore1, 'Must refresh model catalog before falling back')
      assert.equal(notifications[0].status, 'completed')
      assert.match(notifications[0].result, /回落|默认模型/)
      const snap1 = await service.runner.getTask({ taskId: unknownStart.task_id, waitSeconds: 0 })
      assert.equal(snap1.status, 'completed')
      assert.equal(snap1.model, undefined)
      assert.equal(snap1.model_fallback.requested_model, 'obsolete-model-v9')
      assert.equal(snap1.model_fallback.reason_code, 'unknown_model')
      const payload1 = JSON.parse(snap1.response)
      assert.equal(payload1.args.includes('--model'), false)
      assert.match(readFileSync(snap1.full_output_path, 'utf8'), /回落/)

      // 2) Model in catalog yet rejected by CLI -> refreshes, retries once, then falls back to CLI default
      process.env.FAKE_AGY_REJECT_MODELS = 'gemini-4-neon-xhigh'
      const inCatalogRes = await service.runner.startTask({
        prompt: 'Fallback when live catalog model rejected by CLI',
        workspace: made.workspace,
        dshSessionId: 'sess-model-fb2',
        model: 'gemini-4-neon-xhigh',
        waitSeconds: 10,
      })
      assert.equal(inCatalogRes.status, 'completed')
      assert.equal(inCatalogRes.model_fallback.requested_model, 'gemini-4-neon-xhigh')
      assert.equal(JSON.parse(inCatalogRes.response).args.includes('--model'), false)

      // 3) Catalog pull fails repeatedly -> refreshes once, still unavailable -> falls back to CLI default (no 0s failure!)
      delete process.env.FAKE_AGY_REJECT_MODELS
      const freshSvcDir = join(dir, 'cat-fail')
      const madeFail = makeService(freshSvcDir)
      try {
        process.env.FAKE_AGY_MODELS_FAIL_COUNT = 'all'
        process.env.FAKE_AGY_MODELS_FAIL_MSG = 'error: model catalog schema mismatch'
        const catFailRes = await madeFail.service.runner.startTask({
          prompt: 'Proceed via CLI default when catalog fails',
          workspace: made.workspace,
          dshSessionId: 'sess-cat-fail',
          model: 'gemini-4-neon-xhigh',
          waitSeconds: 10,
        })
        assert.equal(catFailRes.status, 'completed')
        assert.equal(catFailRes.model_fallback.reason_code, 'catalog_fetch_failed')
        assert.equal(JSON.parse(catFailRes.response).args.includes('--model'), false)

        // 4) Catalog pull fails once, succeeds on the automatic refresh retry -> keeps requested model without fallback
        const madeRecover = makeService(join(dir, 'cat-recover'))
        try {
          process.env.FAKE_AGY_MODELS_FAIL_COUNT = '1'
          process.env.FAKE_AGY_MODELS_STATE_FILE = failStateFile
          const recRes = await madeRecover.service.runner.startTask({
            prompt: 'Recover catalog on refresh retry',
            workspace: made.workspace,
            dshSessionId: 'sess-cat-rec',
            model: 'gemini-4-neon-xhigh',
            waitSeconds: 10,
          })
          assert.equal(recRes.status, 'completed')
          assert.equal(recRes.model, 'gemini-4-neon-xhigh')
          assert.equal(recRes.model_fallback, undefined)
        } finally {
          await madeRecover.service.dispose()
        }
      } finally {
        await madeFail.service.dispose()
      }
    } finally {
      await service?.dispose?.()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
    }
  })
})
