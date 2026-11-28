import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { detectClashProxy, resolveAgyBinary, resolveProxyEnv } from '../lib/agy-env.js'
import { ConfigStore } from '../lib/config-store.js'
import { AntigravityRunner } from '../lib/agy-runner.js'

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

test('detectClashProxy reads verge.yaml and respects explicit proxy precedence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-proxy-'))
  try {
    const vergeDir = join(dir, 'io.github.clash-verge-rev.clash-verge-rev')
    mkdirSync(vergeDir, { recursive: true })
    writeFileSync(join(vergeDir, 'verge.yaml'), 'verge_mixed_port: 17897\n', 'utf8')

    const detected = await detectClashProxy({
      appdata: dir,
      portProbe: async (h, p) => h === '127.0.0.1' && p === 17897,
    })
    assert.equal(detected, 'http://127.0.0.1:17897')

    const disabled = await resolveProxyEnv({}, { proxyUrl: 'off', autoClashProxy: true, clashDetector: async () => detected })
    assert.equal(disabled.effectiveProxy, null)

    const auto = await resolveProxyEnv({}, { proxyUrl: '', autoClashProxy: true, clashDetector: async () => detected })
    assert.equal(auto.effectiveProxy, 'http://127.0.0.1:17897')
    assert.equal(auto.env.HTTPS_PROXY, 'http://127.0.0.1:17897')

    const sysFallback = await detectClashProxy({
      appdata: dir,
      portProbe: async (h, p) => h === '127.0.0.1' && p === 18888,
      winProxyReader: () => 'http://127.0.0.1:18888',
    })
    if (process.platform === 'win32') {
      assert.equal(sysFallback, 'http://127.0.0.1:18888')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('runner executes fast task, binds session conversation, continues, and cancels slow tasks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-run-'))
  let runner = null
  try {
    const fakeBin = makeFakeBinary(dir)
    const stateDir = join(dir, 'state')
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })

    const store = new ConfigStore(stateDir)
    store.updateConfig({
      scope: 'global',
      patch: { cliPath: fakeBin, autoClashProxy: false, permissionMode: 'yolo', defaultWaitSeconds: 10 },
    })
    store.updateConfig({
      scope: 'session',
      sessionId: 'sess-1',
      patch: { modelFamily: 'gemini-4-neon', effort: 'xhigh' },
    })

    runner = new AntigravityRunner(store, { stateDir })
    const health = await runner.healthCheck({ includeModels: true })
    assert.equal(health.ok, true)
    assert.equal(health.agy_version, '1.5.18-test')
    assert.equal(health.models_count, 8)

    const r1 = await runner.startTask({
      prompt: 'Build feature X',
      workspace,
      dshSessionId: 'sess-1',
      waitSeconds: 10,
    })
    assert.equal(r1.status, 'completed')
    assert.equal(r1.conversation_id, 'conv-dsh-001')
    assert.equal(store.getBoundConversation('sess-1'), 'conv-dsh-001')
    const p1 = JSON.parse(r1.response)
    assert.ok(p1.args.includes('--dangerously-skip-permissions'))
    assert.ok(p1.args.includes('gemini-4-neon-xhigh'))

    const r2 = await runner.startTask({
      prompt: 'Add tests',
      workspace,
      dshSessionId: 'sess-1',
      waitSeconds: 10,
    })
    assert.equal(r2.status, 'completed')
    const p2 = JSON.parse(r2.response)
    assert.ok(p2.args.includes('--conversation'))
    assert.ok(p2.args.includes('conv-dsh-001'))

    const slow = await runner.startTask({
      prompt: 'SLEEP:0.4 woke',
      workspace,
      dshSessionId: 'sess-2',
      waitSeconds: 0.05,
    })
    assert.equal(slow.status, 'running')
    const waited = await runner.getTask({ taskId: slow.task_id, waitSeconds: 5 })
    assert.equal(waited.status, 'completed')

    const toCancel = await runner.startTask({
      prompt: 'SLEEP:10 long',
      workspace,
      dshSessionId: 'sess-3',
      waitSeconds: 0.05,
    })
    assert.equal(toCancel.status, 'running')
    const canceled = await runner.cancelTask({ taskId: toCancel.task_id })
    assert.equal(canceled.status, 'canceled')

    // Standalone model with stale session effort strips --effort cleanly
    store.updateConfig({
      scope: 'session',
      sessionId: 'sess-orch',
      patch: { modelFamily: 'gemini-pro-orchestrator-neon', modelSlug: 'gemini-pro-orchestrator-neon', effort: 'xhigh' },
    })
    const orchRun = await runner.startTask({
      prompt: 'Test orchestrator without effort',
      workspace,
      dshSessionId: 'sess-orch',
      waitSeconds: 10,
    })
    assert.equal(orchRun.status, 'completed')
    const orchPayload = JSON.parse(orchRun.response)
    assert.equal(orchPayload.args.includes('--effort'), false)

    // Orchestrator custom Planner + Executor model/effort passes --settings display labels and persists cleanly
    store.updateConfig({
      scope: 'session',
      sessionId: 'sess-orch-custom',
      patch: {
        modelFamily: 'gemini-pro-orchestrator-neon',
        modelSlug: 'gemini-pro-orchestrator-neon',
        effort: 'xhigh',
        orchestratorPlanner: 'gemini-4-neon-xhigh',
        orchestratorExecutor: 'gemini-4-hydrogen-high',
      },
    })
    const reloadedStore = new ConfigStore(stateDir)
    const reloadedCfg = reloadedStore.getSessionConfig('sess-orch-custom')
    assert.equal(reloadedCfg.orchestratorPlanner, 'gemini-4-neon-xhigh')
    assert.equal(reloadedCfg.orchestratorExecutor, 'gemini-4-hydrogen-high')

    const customOrchRun = await runner.startTask({
      prompt: 'Test orchestrator custom planner and executor',
      workspace,
      dshSessionId: 'sess-orch-custom',
      waitSeconds: 10,
    })
    assert.equal(customOrchRun.status, 'completed')
    assert.equal(customOrchRun.effort, undefined)
    assert.deepEqual(customOrchRun.orchestrator, {
      plannerSlug: 'gemini-4-neon-xhigh',
      plannerLabel: 'Gemini 4 Neon (XHigh)',
      executorSlug: 'gemini-4-hydrogen-high',
      executorLabel: 'Gemini 4 Hydrogen (High)',
    })
    const customOrchPayload = JSON.parse(customOrchRun.response)
    assert.equal(customOrchPayload.args.includes('--effort'), false)
    assert.ok(customOrchPayload.args.includes('--settings'))
    assert.deepEqual(customOrchPayload.settings, {
      orchestrator: {
        planner: 'Gemini 4 Neon (XHigh)',
        executor: 'Gemini 4 Hydrogen (High)',
      },
    })
    const mdOut = readFileSync(customOrchRun.full_output_path, 'utf8')
    assert.match(mdOut, /Planner: Gemini 4 Neon \(XHigh\) \| Executor: Gemini 4 Hydrogen \(High\)/)

    // Unknown standalone model passed explicitly with effort auto-retries once without --effort
    const retryRun = await runner.startTask({
      prompt: 'Test retry without effort',
      workspace,
      dshSessionId: 'sess-retry',
      model: 'custom-orchestrator-v1',
      effort: 'xhigh',
      waitSeconds: 10,
    })
    assert.equal(retryRun.status, 'completed')
    assert.equal(retryRun.effort, undefined)
  } finally {
    await runner?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('orchestrator overrides coexist with maskPersistence and preset-tools purge context', async () => {
  const { createAntigravityService } = await import('../lib/index.js')
  const { apply: applyPresetTools } = await import('../lib/preset-tools.js')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-orch-purge-'))
  let service = null
  try {
    const fakeBin = makeFakeBinary(dir)
    const stateDir = join(dir, 'state')
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })

    service = createAntigravityService({ stateDir })
    service.configStore.updateConfig({
      scope: 'global',
      patch: { cliPath: fakeBin, autoClashProxy: false, permissionMode: 'yolo', defaultWaitSeconds: 10 },
    })
    await service.runner.getModels()

    service.configStore.updateConfig({
      scope: 'session',
      sessionId: 'sess-orch-purge',
      patch: {
        modelFamily: 'gemini-pro-orchestrator-neon',
        modelSlug: 'gemini-pro-orchestrator-neon',
        orchestratorPlanner: 'gemini-4-neon-xhigh',
        orchestratorExecutor: 'gemini-4-hydrogen-high',
      },
    })

    const maskedRun = await service.runner.startTask({
      prompt: 'SecretPromptToken123 for masked orchestrator',
      workspace,
      dshSessionId: 'sess-orch-purge',
      orchestratorExecutor: 'gemini-4-hydrogen-xhigh',
      maskPersistence: true,
      includeEphemeral: true,
      waitSeconds: 10,
    })
    assert.equal(maskedRun.status, 'completed')
    assert.deepEqual(maskedRun.orchestrator, {
      plannerSlug: 'gemini-4-neon-xhigh',
      plannerLabel: 'Gemini 4 Neon (XHigh)',
      executorSlug: 'gemini-4-hydrogen-xhigh',
      executorLabel: 'Gemini 4 Hydrogen (XHigh)',
    })
    const maskedMd = readFileSync(maskedRun.full_output_path, 'utf8')
    assert.match(maskedMd, /Planner: Gemini 4 Neon \(XHigh\) \| Executor: Gemini 4 Hydrogen \(XHigh\)/)
    assert.equal(maskedMd.includes('SecretPromptToken123'), false)

    const contexts = []
    applyPresetTools({
      tools: { register() {}, guard() { return () => {} } },
      systemPrompt: { context(entry) { contexts.push(entry); return () => {} } },
      get(key) {
        if (key === 'antigravityMode') return service
        if (key === 'systemPrompt') return this.systemPrompt
        return undefined
      },
    }, { defineTool: (d) => d })
    const ctxText = contexts[0].text({ scope: { session: { id: 'sess-orch-purge' } } })
    assert.match(ctxText, /Planner: Gemini 4 Neon \(XHigh\)/)
    assert.match(ctxText, /Executor: Gemini 4 Hydrogen \(High\)/)
    assert.match(ctxText, /脱敏委派通道/)
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('orchestrator display-label selection, stale-slug version recovery, and proxy env normalization', async () => {
  const normalized = await resolveProxyEnv({ http_proxy: 'http://127.0.0.1:7897' }, { autoClashProxy: false })
  assert.equal(normalized.effectiveProxy, 'http://127.0.0.1:7897')
  assert.equal(normalized.env.HTTPS_PROXY, 'http://127.0.0.1:7897')
  assert.equal(normalized.env.https_proxy, 'http://127.0.0.1:7897')
  assert.equal(normalized.env.HTTP_PROXY, 'http://127.0.0.1:7897')

  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-orch-compat-'))
  let runner = null
  const prevSlugOverride = process.env.FAKE_AGY_ORCH_NEON_SLUG
  try {
    const fakeBin = makeFakeBinary(dir)
    const stateDir = join(dir, 'state')
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })

    const store = new ConfigStore(stateDir)
    store.updateConfig({
      scope: 'global',
      patch: { cliPath: fakeBin, autoClashProxy: false, permissionMode: 'yolo', defaultWaitSeconds: 10 },
    })
    runner = new AntigravityRunner(store, { stateDir })

    // Display label "Orchestrator (Neon)" resolves to live slug, omits --effort, passes valid --settings
    const byLabel = await runner.startTask({
      prompt: 'Display label orchestrator task',
      workspace,
      dshSessionId: 'sess-orch-label',
      model: 'Orchestrator (Neon)',
      effort: 'xhigh',
      orchestratorPlanner: 'gemini-4-neon-xhigh',
      orchestratorExecutor: 'gemini-4-hydrogen-high',
      waitSeconds: 10,
    })
    assert.equal(byLabel.status, 'completed')
    assert.equal(byLabel.model, 'gemini-pro-orchestrator-neon')
    assert.equal(byLabel.effort, undefined)
    const labelPayload = JSON.parse(byLabel.response)
    assert.equal(labelPayload.args.includes('--effort'), false)
    assert.equal(labelPayload.args[labelPayload.args.indexOf('--model') + 1], 'gemini-pro-orchestrator-neon')
    assert.deepEqual(labelPayload.settings, {
      orchestrator: {
        planner: 'Gemini 4 Neon (XHigh)',
        executor: 'Gemini 4 Hydrogen (High)',
      },
    })

    // Simulate CLI version renaming Orchestrator (Neon) slug while runner has a stale cache
    process.env.FAKE_AGY_ORCH_NEON_SLUG = 'orchestrator-neon-v2'
    const recovered = await runner.startTask({
      prompt: 'Version-shifted orchestrator slug recovery',
      workspace,
      dshSessionId: 'sess-orch-version',
      model: 'gemini-pro-orchestrator-neon',
      orchestratorPlanner: 'gemini-4-neon-xhigh',
      orchestratorExecutor: 'gemini-4-hydrogen-high',
      waitSeconds: 10,
    })
    assert.equal(recovered.status, 'completed')
    assert.equal(recovered.model, 'orchestrator-neon-v2')
    assert.equal(recovered.effort, undefined)
    const recPayload = JSON.parse(recovered.response)
    assert.equal(recPayload.args.includes('--effort'), false)
    assert.equal(recPayload.args[recPayload.args.indexOf('--model') + 1], 'orchestrator-neon-v2')
    assert.deepEqual(recPayload.settings, {
      orchestrator: {
        planner: 'Gemini 4 Neon (XHigh)',
        executor: 'Gemini 4 Hydrogen (High)',
      },
    })

    // Empty failed modelsCache recovers on subsequent getModels() after cooldown instead of staying empty forever
    runner.modelsCache = {
      rawModels: [],
      families: [],
      updatedAt: new Date(Date.now() - 10_000).toISOString(),
      error: 'transient startup failure',
    }
    const refetched = await runner.getModels()
    assert.equal(refetched.error, null)
    assert.ok(refetched.rawModels.length > 0)
  } finally {
    if (prevSlugOverride === undefined) delete process.env.FAKE_AGY_ORCH_NEON_SLUG
    else process.env.FAKE_AGY_ORCH_NEON_SLUG = prevSlugOverride
    await runner?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('real agy CLI minimal invocation succeeds with Orchestrator (Neon)', { timeout: 60000 }, async (t) => {
  if (process.env.SKIP_REAL_AGY_TEST === '1') {
    t.skip('Skipped via SKIP_REAL_AGY_TEST=1')
    return
  }
  const realBin = resolveAgyBinary('')
  if (!realBin) {
    t.skip('Real agy binary not installed on this machine')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-real-agy-orch-'))
  let runner = null
  try {
    const store = new ConfigStore(dir)
    store.updateConfig({
      scope: 'global',
      patch: {
        modelFamily: 'gemini-pro-orchestrator-neon',
        modelSlug: 'gemini-pro-orchestrator-neon',
        effort: 'xhigh',
        orchestratorPlanner: 'gemini-4-neon-xhigh',
        orchestratorExecutor: 'gemini-4-hydrogen-high',
        permissionMode: 'yolo',
        autoClashProxy: true,
        defaultWaitSeconds: 45,
      },
    })
    runner = new AntigravityRunner(store, { stateDir: dir })
    const res = await runner.startTask({
      prompt: 'Reply with OK only. Do not run any tools.',
      workspace: process.cwd(),
      dshSessionId: 'real-cli-orch-smoke',
      waitSeconds: 45,
    })
    assert.equal(res.status, 'completed', `Real agy Orchestrator (Neon) failed: ${res.error || JSON.stringify(res.stderr_tail)}`)
    assert.equal(res.effort, undefined)
    assert.match(String(res.model || ''), /orchestrator/i)
    assert.ok(String(res.response || '').trim().length > 0, 'Expected non-empty response from real agy')
  } finally {
    await runner?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
