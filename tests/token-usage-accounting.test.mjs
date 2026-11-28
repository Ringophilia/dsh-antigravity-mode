import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAntigravityService } from '../lib/index.js'
import { registerHttpApi } from '../lib/http-api.js'
import { AntigravityRunner } from '../lib/agy-runner.js'
import { ConfigStore } from '../lib/config-store.js'
import { computeUsageStats } from '../lib/usage-stats.js'

const pluginRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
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

function makeService(dir) {
  const stateDir = join(dir, 'state')
  const workspace = join(dir, 'ws')
  mkdirSync(workspace, { recursive: true })
  const service = createAntigravityService({ stateDir })
  service.configStore.updateConfig({
    scope: 'global',
    patch: { cliPath: makeFakeBinary(dir), autoClashProxy: false, defaultWaitSeconds: 15, permissionMode: 'yolo' },
  })
  return { service, stateDir, workspace }
}

function mountApiHandler(service) {
  let registered = null
  registerHttpApi({
    webServer: {
      register(entry) { registered = entry; return () => {} },
    },
  }, service)
  return registered.handler
}

async function callApi(handler, bodyObj) {
  const req = new EventEmitter()
  req.method = 'POST'
  req.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' }
  req.socket = { remoteAddress: '127.0.0.1' }
  let statusCode = 0
  let responseBody = ''
  const done = new Promise((resolveDone) => {
    const res = {
      writeHead(code) { statusCode = code },
      end(chunk) { responseBody += String(chunk || ''); resolveDone() },
    }
    void handler(req, res)
  })
  queueMicrotask(() => {
    req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'))
    req.emit('end')
  })
  await done
  return { status: statusCode, json: JSON.parse(responseBody), text: responseBody }
}

function expandNode(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node
  if (typeof node.type === 'function') {
    return expandNode(node.type(Object.assign({}, node.props, node.children?.length ? { children: node.children } : {})))
  }
  return node
}

function collectText(rawNode, out = []) {
  const node = expandNode(rawNode)
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const item of node) collectText(item, out); return out }
  if (node && typeof node === 'object') {
    if (Array.isArray(node.children)) collectText(node.children, out)
    else if (node.props?.children !== undefined) collectText(node.props.children, out)
  }
  return out
}

function findNode(rawNode, predicate) {
  const node = expandNode(rawNode)
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findNode(item, predicate)
      if (hit) return hit
    }
    return null
  }
  if (node.props && predicate(node)) return node
  if (Array.isArray(node.children)) {
    const hit = findNode(node.children, predicate)
    if (hit) return hit
  }
  if (node.props?.children !== undefined) return findNode(node.props.children, predicate)
  return null
}

function findAllNodes(rawNode, predicate, out = []) {
  const node = expandNode(rawNode)
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const item of node) findAllNodes(item, predicate, out); return out }
  if (node.props && predicate(node)) out.push(node)
  if (Array.isArray(node.children)) findAllNodes(node.children, predicate, out)
  else if (node.props?.children !== undefined) findAllNodes(node.props.children, predicate, out)
  return out
}

function createReactHarness() {
  const components = new Map()
  let activeInstance = null
  const runEffects = (inst) => {
    for (let i = 0; i < inst.effects.length; i += 1) {
      const eff = inst.effects[i]
      if (!eff || !eff.pending) continue
      eff.pending = false
      if (typeof eff.cleanup === 'function') {
        try { eff.cleanup() } catch { /* ignore */ }
      }
      const nextCleanup = eff.fn()
      eff.cleanup = typeof nextCleanup === 'function' ? nextCleanup : null
    }
  }
  const renderInstance = (inst) => {
    inst.hookIdx = 0
    activeInstance = inst
    try { inst.tree = inst.comp(inst.props) } finally { activeInstance = null }
    runEffects(inst)
    return inst.tree
  }
  const reactStub = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(initial) {
      const inst = activeInstance
      const idx = inst.hookIdx++
      if (!(idx in inst.hooks)) inst.hooks[idx] = typeof initial === 'function' ? initial() : initial
      const setter = (valOrFn) => {
        const nextVal = typeof valOrFn === 'function' ? valOrFn(inst.hooks[idx]) : valOrFn
        if (Object.is(nextVal, inst.hooks[idx])) return
        inst.hooks[idx] = nextVal
        renderInstance(inst)
      }
      return [inst.hooks[idx], setter]
    },
    useRef(initial) {
      const inst = activeInstance
      const idx = inst.hookIdx++
      if (!(idx in inst.hooks)) inst.hooks[idx] = { current: initial }
      return inst.hooks[idx]
    },
    useCallback(fn, deps) {
      const inst = activeInstance
      const idx = inst.hookIdx++
      const prev = inst.hooks[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) inst.hooks[idx] = { fn, deps }
      return inst.hooks[idx].fn
    },
    useEffect(fn, deps) {
      const inst = activeInstance
      const idx = inst.hookIdx++
      const prev = inst.effects[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) inst.effects[idx] = { fn, deps, pending: true, cleanup: prev ? prev.cleanup : null }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const inst = activeInstance
      const idx = inst.hookIdx++
      const snap = getSnapshot()
      if (!inst.storeSubs[idx]) inst.storeSubs[idx] = subscribe(() => renderInstance(inst))
      inst.hooks[idx] = snap
      return snap
    },
  }
  return {
    reactStub,
    mount(id, comp, props) {
      const inst = { id, comp, props, hooks: [], effects: [], storeSubs: [], hookIdx: 0, tree: null }
      components.set(id, inst)
      return renderInstance(inst)
    },
    getTree(id) { return components.get(id)?.tree || null },
    unmountAll() {
      for (const inst of components.values()) {
        for (const eff of inst.effects) {
          if (typeof eff?.cleanup === 'function') { try { eff.cleanup() } catch { /* ignore */ } }
        }
        for (const unsub of inst.storeSubs) {
          if (typeof unsub === 'function') { try { unsub() } catch { /* ignore */ } }
        }
      }
      components.clear()
    },
  }
}

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 15))
}

async function waitFor(predicate, timeoutMs = 5000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

function mountClientBundle(handler, sessionId) {
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  const store = new Map()
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:3000' },
    innerWidth: 1280,
    innerHeight: 800,
    sessionStorage: storage,
    localStorage: storage,
  }
  globalThis.document = {
    body: {},
    head: { appendChild() {} },
    querySelector() { return null },
    createElement() { return { dataset: {}, textContent: '' } },
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.fetch = async (_url, init) => {
    const payload = JSON.parse(init.body)
    const res = await callApi(handler, payload)
    return { ok: res.status >= 200 && res.status < 300, status: res.status, statusText: 'OK', text: async () => res.text }
  }
  const harness = createReactHarness()
  let loadedEntry = null
  globalThis.window.__ModuleLoader__ = { load(e) { loadedEntry = e } }
  new Function('window', clientCode)(globalThis.window)
  const exports = loadedEntry.factory((id) => {
    if (id === 'react') return harness.reactStub
    if (id === 'react-dom') return { createPortal: (el) => el }
    throw new Error(`Unexpected require: ${id}`)
  })
  const bySlot = new Map()
  exports.apply({
    sessions: {
      list: {
        subscribe: () => () => {},
        getSnapshot: () => ({ byId: sessionId ? { [sessionId]: { projectionValues: { agentPreset: 'antigravity' } } } : {} }),
      },
    },
    layout: { selectPanel: () => {} },
    uiWorkspace: { startSession: () => {} },
    slots: {
      register(spec, comp) { return { spec, comp } },
      inject(slotName, factory) {
        const res = factory()
        if (!bySlot.has(slotName)) bySlot.set(slotName, [])
        if (res && typeof res[Symbol.iterator] === 'function') { for (const x of res) bySlot.get(slotName).push(x) }
        else bySlot.get(slotName).push(res)
      },
    },
  })
  const selectorEntry = bySlot.get('conversation.input.right')[0]
  const dashEntry = bySlot.get('main').find((e) => e.spec.key === 'antigravity')
  const tasksEntry = bySlot.get('main').find((e) => e.spec.key === 'antigravity-tasks')
  const toolViews = bySlot.get('tool.call.toolview')
  const runCardComp = toolViews.find((e) => e.spec.key === 'antigravity_run').comp
  return { harness, selectorEntry, dashEntry, tasksEntry, runCardComp }
}

test('continuation turns deduplicate cumulative upstream usage, label unsplit cumulative, and support per-turn providers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-usage-cont-'))
  const origUnique = process.env.FAKE_AGY_UNIQUE_CONV
  const origWindow = globalThis.window
  const origDoc = globalThis.document
  const origFetch = globalThis.fetch
  let service = null
  let reloadedRunner = null
  let harness = null

  try {
    process.env.FAKE_AGY_UNIQUE_CONV = '1'
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made
    const sessionId = 'sess-cont'

    // Turn 1: initial conversation
    const t1Spec = {
      step_usages: [{ input_tokens: 17000, output_tokens: 200, thinking_tokens: 90, cache_read_tokens: 0, total_tokens: 17200 }],
      result_usage: { input_tokens: 17000, output_tokens: 200, thinking_tokens: 90, cache_read_tokens: 0, total_tokens: 17200 },
      num_turns: 1,
    }
    const r1 = await service.runner.startTask({
      prompt: `USAGE_JSON:${JSON.stringify(t1Spec)}`,
      workspace,
      dshSessionId: sessionId,
      newConversation: true,
      waitSeconds: 10,
    })
    assert.equal(r1.status, 'completed')
    assert.equal(r1.usage.scope, 'single_turn')
    assert.equal(r1.usage.input_tokens, 17000)
    assert.equal(r1.usage.output_tokens, 200)
    assert.equal(r1.usage.total_tokens, 17200)
    assert.equal(r1.usage.thinking_tokens, 90)
    assert.equal(r1.usage.cache_read_tokens, 0)

    // Turn 2: continuation where upstream result.usage is conversation-cumulative
    const t2Spec = {
      step_usages: [{ input_tokens: 2300, output_tokens: 100, thinking_tokens: 25, cache_read_tokens: 15000, total_tokens: 2400 }],
      result_usage: { input_tokens: 19300, output_tokens: 300, thinking_tokens: 115, cache_read_tokens: 15000, total_tokens: 19600 },
      num_turns: 2,
    }
    const r2 = await service.runner.startTask({
      prompt: `USAGE_JSON:${JSON.stringify(t2Spec)}`,
      workspace,
      dshSessionId: sessionId,
      conversationId: r1.conversation_id,
      parentTaskId: r1.task_id,
      waitSeconds: 10,
    })
    assert.equal(r2.status, 'completed')
    assert.equal(r2.usage.scope, 'turn_delta')
    assert.equal(r2.usage.input_tokens, 2300)
    assert.equal(r2.usage.output_tokens, 100)
    assert.equal(r2.usage.total_tokens, 2400)
    assert.equal(r2.usage.thinking_tokens, 25)
    assert.equal(r2.usage.cache_read_tokens, 15000)
    assert.equal(r2.usage.upstream_cumulative.total_tokens, 19600)

    // Turn 3: another continuation -> cumulative grows again, delta recorded accurately
    const t3Spec = {
      step_usages: [{ input_tokens: 1500, output_tokens: 80, thinking_tokens: 10, cache_read_tokens: 16500, total_tokens: 1580 }],
      result_usage: { input_tokens: 20800, output_tokens: 380, thinking_tokens: 125, cache_read_tokens: 31500, total_tokens: 21180 },
      num_turns: 3,
    }
    const r3 = await service.runner.startTask({
      prompt: `USAGE_JSON:${JSON.stringify(t3Spec)}`,
      workspace,
      dshSessionId: sessionId,
      conversationId: r1.conversation_id,
      parentTaskId: r2.task_id,
      waitSeconds: 10,
    })
    assert.equal(r3.usage.scope, 'turn_delta')
    assert.equal(r3.usage.input_tokens, 1500)
    assert.equal(r3.usage.output_tokens, 80)
    assert.equal(r3.usage.total_tokens, 1580)
    assert.equal(r3.usage.thinking_tokens, 10)
    assert.equal(r3.usage.cache_read_tokens, 16500)

    // Session & Global totals equal Turn 3 upstream cumulative (ZERO double counting!)
    const sStats = service.runner.getUsageStats(sessionId)
    assert.equal(sStats.tokens.input, 20800)
    assert.equal(sStats.tokens.output, 380)
    assert.equal(sStats.tokens.total, 21180)
    assert.equal(sStats.tokens.thinking, 125)
    assert.equal(sStats.tokens.cacheRead, 31500)
    assert.equal(sStats.usageCoverage.deltaTasks, 2)

    // Orphan continuation WITHOUT prior baseline AND WITHOUT step usages -> unsplit_cumulative + UI disclosure
    const unsplitSpec = {
      step_usages: [],
      result_usage: { input_tokens: 9000, output_tokens: 500, thinking_tokens: 40, cache_read_tokens: 8000, total_tokens: 9500 },
      num_turns: 3,
    }
    const rUnsplit = await service.runner.startTask({
      prompt: `USAGE_JSON:${JSON.stringify(unsplitSpec)}`,
      workspace,
      dshSessionId: 'sess-unsplit',
      conversationId: 'conv-orphan-999',
      waitSeconds: 10,
    })
    assert.equal(rUnsplit.usage.scope, 'unsplit_cumulative')
    assert.equal(rUnsplit.usage.total_tokens, 9500)

    // Orphan continuation WITHOUT prior baseline WITH step usage -> extracts exact turn_delta from step sum
    const stepSplitSpec = {
      step_usages: [{ input_tokens: 1200, output_tokens: 50, thinking_tokens: 5, cache_read_tokens: 4000, total_tokens: 1250 }],
      result_usage: { input_tokens: 15200, output_tokens: 350, thinking_tokens: 45, cache_read_tokens: 14000, total_tokens: 15550 },
      num_turns: 2,
    }
    const rStepSplit = await service.runner.startTask({
      prompt: `USAGE_JSON:${JSON.stringify(stepSplitSpec)}`,
      workspace,
      dshSessionId: 'sess-step-split',
      conversationId: 'conv-orphan-with-steps',
      waitSeconds: 10,
    })
    assert.equal(rStepSplit.usage.scope, 'turn_delta')
    assert.equal(rStepSplit.usage.total_tokens, 1250)
    assert.equal(rStepSplit.usage.upstream_cumulative.total_tokens, 15550)

    // Continuation where upstream returns per-turn decreasing counters -> turn_direct
    const directTurn1 = await service.runner.startTask({
      prompt: `USAGE_JSON:${JSON.stringify({ result_usage: { input_tokens: 5000, output_tokens: 300, total_tokens: 5300 }, num_turns: 1 })}`,
      workspace,
      dshSessionId: 'sess-direct',
      newConversation: true,
      waitSeconds: 10,
    })
    const directTurn2 = await service.runner.startTask({
      prompt: `USAGE_JSON:${JSON.stringify({ result_usage: { input_tokens: 1100, output_tokens: 90, total_tokens: 1190 }, num_turns: 2 })}`,
      workspace,
      dshSessionId: 'sess-direct',
      conversationId: directTurn1.conversation_id,
      parentTaskId: directTurn1.task_id,
      waitSeconds: 10,
    })
    assert.equal(directTurn2.usage.scope, 'turn_direct')
    assert.equal(directTurn2.usage.total_tokens, 1190)
    assert.equal(service.runner.getUsageStats('sess-direct').tokens.total, 5300 + 1190)

    // Legacy raw tasks.json without `scope` field reloads cleanly without double-counting
    const legacyDir = mkdtempSync(join(tmpdir(), 'dsh-legacy-tasks-'))
    try {
      mkdirSync(legacyDir, { recursive: true })
      writeFileSync(join(legacyDir, 'tasks.json'), JSON.stringify([
        {
          task_id: 'leg-1',
          dsh_session_id: 's-leg',
          conversation_id: 'conv-leg',
          status: 'completed',
          num_turns: 1,
          created_at: '2026-11-28T10:00:00.000Z',
          updated_at: '2026-11-28T10:00:01.000Z',
          usage: { input_tokens: 1000, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 0, total_tokens: 1200 },
        },
        {
          task_id: 'leg-2',
          dsh_session_id: 's-leg',
          conversation_id: 'conv-leg',
          parent_task_id: 'leg-1',
          status: 'completed',
          num_turns: 2,
          created_at: '2026-11-28T10:05:00.000Z',
          updated_at: '2026-11-28T10:05:01.000Z',
          usage: { input_tokens: 1400, output_tokens: 280, thinking_tokens: 70, cache_read_tokens: 900, total_tokens: 1680 },
        },
      ]), 'utf8')
      reloadedRunner = new AntigravityRunner(new ConfigStore(legacyDir), { stateDir: legacyDir })
      const legStats = reloadedRunner.getUsageStats('s-leg')
      assert.equal(legStats.tokens.input, 1400)
      assert.equal(legStats.tokens.output, 280)
      assert.equal(legStats.tokens.total, 1680)
      assert.equal(legStats.tokens.thinking, 70)
      assert.equal(legStats.tokens.cacheRead, 900)
      const listed = reloadedRunner.listTasks({ sessionId: 's-leg' })
      const leg2Snap = listed.find((t) => t.task_id === 'leg-2')
      assert.equal(leg2Snap.usage.scope, 'turn_delta')
      assert.equal(leg2Snap.usage.total_tokens, 480)
    } finally {
      await reloadedRunner?.dispose?.()
      rmSync(legacyDir, { recursive: true, force: true })
    }

    // Verify UI explicitly marks unsplit_cumulative tasks
    const handler = mountApiHandler(service)
    const mounted = mountClientBundle(handler, 'sess-unsplit')
    harness = mounted.harness
    harness.mount('tasks', mounted.tasksEntry.comp, mounted.tasksEntry.spec.inject())
    await flush()
    const row = findNode(harness.getTree('tasks'), (n) => n.props['data-task-list-row'] === rUnsplit.task_id)
    assert.match(collectText(row).join(' '), /会话累计/)
    row.props.onClick()
    await flush()
    const detailBlock = findNode(harness.getTree('tasks'), (n) => n.props['data-task-usage-detail'] === 'true')
    assert.equal(detailBlock.props['data-usage-scope-kind'], 'unsplit_cumulative')
    assert.match(collectText(detailBlock).join(' '), /口径：会话累计（缺前序基线）/)
  } finally {
    if (origUnique === undefined) delete process.env.FAKE_AGY_UNIQUE_CONV
    else process.env.FAKE_AGY_UNIQUE_CONV = origUnique
    globalThis.window = origWindow
    globalThis.document = origDoc
    globalThis.fetch = origFetch
    harness?.unmountAll?.()
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('session stats and global stats are strictly isolated in backend, Dashboard, and Selector UI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-usage-iso-'))
  const origUnique = process.env.FAKE_AGY_UNIQUE_CONV
  const origWindow = globalThis.window
  const origDoc = globalThis.document
  const origFetch = globalThis.fetch
  let service = null
  let harness = null

  try {
    process.env.FAKE_AGY_UNIQUE_CONV = '1'
    const made = makeService(dir)
    service = made.service
    const { workspace } = made

    await service.runner.startTask({
      prompt: `USAGE_JSON:${JSON.stringify({ result_usage: { input_tokens: 1000, output_tokens: 200, thinking_tokens: 30, cache_read_tokens: 500, total_tokens: 1200 } })}`,
      workspace,
      dshSessionId: 'sess-A',
      newConversation: true,
      waitSeconds: 10,
    })
    // Child slice owned by sess-A via originSessionId
    await service.runner.startTask({
      prompt: `USAGE_JSON:${JSON.stringify({ result_usage: { input_tokens: 500, output_tokens: 100, thinking_tokens: 10, cache_read_tokens: 200, total_tokens: 600 } })}`,
      workspace,
      dshSessionId: 'orch:run-1:s1',
      originSessionId: 'sess-A',
      newConversation: true,
      waitSeconds: 10,
    })
    // Completely separate session B
    await service.runner.startTask({
      prompt: `USAGE_JSON:${JSON.stringify({ result_usage: { input_tokens: 4000, output_tokens: 500, thinking_tokens: 100, cache_read_tokens: 3000, total_tokens: 4500 } })}`,
      workspace,
      dshSessionId: 'sess-B',
      newConversation: true,
      waitSeconds: 10,
    })

    const stateA = await service.getState('sess-A', { lightweight: true })
    const stateB = await service.getState('sess-B', { lightweight: true })
    const stateEmpty = await service.getState('', { lightweight: true })

    assert.equal(stateA.sessionStats.scope, 'session')
    assert.equal(stateA.sessionStats.tokens.total, 1800)
    assert.equal(stateA.globalStats.scope, 'global')
    assert.equal(stateA.globalStats.tokens.total, 6300)

    assert.equal(stateB.sessionStats.tokens.total, 4500)
    assert.equal(stateB.globalStats.tokens.total, 6300)
    assert.equal(stateEmpty.sessionStats, null)
    assert.equal(stateEmpty.globalStats.tokens.total, 6300)

    // Mount Dashboard + Selector for sess-A
    const handler = mountApiHandler(service)
    const mounted = mountClientBundle(handler, 'sess-A')
    harness = mounted.harness
    harness.mount('dash', mounted.dashEntry.comp, mounted.dashEntry.spec.inject())
    harness.mount('sel', mounted.selectorEntry.comp, mounted.selectorEntry.spec.inject('sess-A'))
    await flush()

    const dashTree = harness.getTree('dash')
    const sessScope = findNode(dashTree, (n) => n.props['data-usage-scope'] === 'session')
    const globScope = findNode(dashTree, (n) => n.props['data-usage-scope'] === 'global')
    const legend = findNode(dashTree, (n) => n.props['data-usage-methodology'] === 'true')
    assert.ok(sessScope && globScope && legend)

    const sessTotal = findNode(sessScope, (n) => n.props['data-usage-metric'] === 'total')
    const globTotal = findNode(globScope, (n) => n.props['data-usage-metric'] === 'total')
    const sessExtra = findNode(sessScope, (n) => n.props['data-usage-metric'] === 'extra')
    const globExtra = findNode(globScope, (n) => n.props['data-usage-metric'] === 'extra')
    assert.equal(collectText(sessTotal).join(' '), '1.8k')
    assert.equal(collectText(globTotal).join(' '), '6.3k')
    assert.equal(collectText(sessExtra).join(' '), '700 / 40')
    assert.equal(collectText(globExtra).join(' '), '3.7k / 140')
    assert.match(collectText(legend).join(' '), /实际输入 \+ 输出/)
    assert.match(collectText(legend).join(' '), /不含缓存命中/)

    // Selector popover shows ONLY sess-A total (1.8k), never 6.3k
    const trigger = findNode(harness.getTree('sel'), (n) => n.props.className === 'dsh-agy-trigger')
    trigger.props.onClick()
    await flush()
    const selTok = findNode(harness.getTree('sel'), (n) => n.props['data-selector-session-tokens'] === 'true')
    assert.match(collectText(selTok).join(' '), /本会话 1\.8k tok/)

    // Mount Dashboard with no active session -> session block shows '-' instead of falling back to global 6.3k!
    harness.unmountAll()
    const mountedNoSess = mountClientBundle(handler, '')
    harness = mountedNoSess.harness
    harness.mount('dashEmpty', mountedNoSess.dashEntry.comp, mountedNoSess.dashEntry.spec.inject())
    await waitFor(() => {
      const glob = findNode(harness.getTree('dashEmpty'), (n) => n.props['data-usage-scope'] === 'global')
      const tot = glob && findNode(glob, (n) => n.props['data-usage-metric'] === 'total')
      return tot && collectText(tot).join(' ') === '6.3k'
    }, 5000)
    const emptySessScope = findNode(harness.getTree('dashEmpty'), (n) => n.props['data-usage-scope'] === 'session')
    const emptyGlobScope = findNode(harness.getTree('dashEmpty'), (n) => n.props['data-usage-scope'] === 'global')
    assert.equal(collectText(findNode(emptySessScope, (n) => n.props['data-usage-metric'] === 'total')).join(' '), '-')
    assert.equal(collectText(findNode(emptyGlobScope, (n) => n.props['data-usage-metric'] === 'total')).join(' '), '6.3k')
  } finally {
    if (origUnique === undefined) delete process.env.FAKE_AGY_UNIQUE_CONV
    else process.env.FAKE_AGY_UNIQUE_CONV = origUnique
    globalThis.window = origWindow
    globalThis.document = origDoc
    globalThis.fetch = origFetch
    harness?.unmountAll?.()
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('missing usage displays "-" instead of 0, and canceled/timeout/failed tasks retain partial usage with mask_persistence privacy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-usage-partial-'))
  const origUnique = process.env.FAKE_AGY_UNIQUE_CONV
  const origWindow = globalThis.window
  const origDoc = globalThis.document
  const origFetch = globalThis.fetch
  let service = null
  let reloaded = null
  let harness = null

  try {
    process.env.FAKE_AGY_UNIQUE_CONV = '1'
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made

    // 1. Missing usage (completed without usage)
    const missingTask = await service.runner.startTask({
      prompt: 'NO_USAGE: plain completion',
      workspace,
      dshSessionId: 'sess-missing-only',
      newConversation: true,
      waitSeconds: 10,
    })
    assert.equal(missingTask.status, 'completed')
    assert.equal(missingTask.usage, undefined)
    const missingMd = readFileSync(missingTask.full_output_path, 'utf8')
    assert.match(missingMd, /\| Token 用量 \| - \|/)

    // 2. Zero-turn failed task -> treated as missing ('-'), not 0
    const zeroFailTask = await service.runner.startTask({
      prompt: 'AUTH_ERR check',
      workspace,
      dshSessionId: 'sess-missing-only',
      newConversation: true,
      waitSeconds: 10,
    })
    assert.equal(zeroFailTask.status, 'failed')
    assert.equal(zeroFailTask.usage, undefined)

    // 3. Canceled mid-run AFTER emitting step usage -> retains partial usage
    const cancelUsage = { input_tokens: 800, output_tokens: 120, thinking_tokens: 40, cache_read_tokens: 300, total_tokens: 920 }
    const toCancel = await service.runner.startTask({
      prompt: `PARTIAL_CANCEL:4000:${JSON.stringify(cancelUsage)}`,
      workspace,
      dshSessionId: 'sess-partial',
      newConversation: true,
      waitSeconds: 0,
    })
    await waitFor(() => (service.runner.getTaskSnapshot({ taskId: toCancel.task_id })?.usage?.total_tokens || 0) === 920, 5000)
    const canceledSnap = await service.runner.cancelTask({ taskId: toCancel.task_id })
    assert.equal(canceledSnap.status, 'canceled')
    assert.equal(canceledSnap.usage.total_tokens, 920)
    assert.equal(canceledSnap.usage.partial, true)
    assert.equal(canceledSnap.usage.partial_reason, 'canceled')
    const canceledMd = readFileSync(canceledSnap.full_output_path, 'utf8')
    assert.match(canceledMd, /部分数据·已中止/)

    // 4. Timeout failure with partial step usage -> partial_reason: 'timeout'
    const timeoutSpec = {
      usage: { input_tokens: 600, output_tokens: 50, thinking_tokens: 10, cache_read_tokens: 100, total_tokens: 650 },
      stderr: 'request timed out after 30s',
      exit_code: 1,
    }
    const timeoutTask = await service.runner.startTask({
      prompt: `PARTIAL_FAIL:40:${JSON.stringify(timeoutSpec)}`,
      workspace,
      dshSessionId: 'sess-partial',
      newConversation: true,
      waitSeconds: 10,
    })
    assert.equal(timeoutTask.status, 'failed')
    assert.equal(timeoutTask.usage.total_tokens, 650)
    assert.equal(timeoutTask.usage.partial, true)
    assert.equal(timeoutTask.usage.partial_reason, 'timeout')

    // 5. Generic failure with mask_persistence: true -> retains partial usage WITHOUT leaking error/prompt plaintext
    const maskedFailSpec = {
      usage: { input_tokens: 300, output_tokens: 40, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 340 },
      stderr: 'SECRET_TOKEN_SHOULD_NOT_PERSIST boom',
      exit_code: 1,
    }
    const maskedFail = await service.runner.startTask({
      prompt: `PARTIAL_FAIL:40:${JSON.stringify(maskedFailSpec)} SECRET_PROMPT_999`,
      workspace,
      dshSessionId: 'sess-partial',
      maskPersistence: true,
      newConversation: true,
      waitSeconds: 10,
    })
    assert.equal(maskedFail.status, 'failed')
    assert.equal(maskedFail.usage.total_tokens, 340)
    assert.equal(maskedFail.usage.partial, true)
    const tasksDisk = readFileSync(join(stateDir, 'tasks.json'), 'utf8')
    const maskedMd = readFileSync(maskedFail.full_output_path, 'utf8')
    assert.equal(tasksDisk.includes('SECRET_PROMPT_999'), false)
    assert.equal(tasksDisk.includes('SECRET_TOKEN_SHOULD_NOT_PERSIST'), false)
    assert.equal(maskedMd.includes('SECRET_PROMPT_999'), false)
    assert.equal(maskedMd.includes('SECRET_TOKEN_SHOULD_NOT_PERSIST'), false)

    // 6. Synthetic interrupted running task persists partial usage across unclean restart
    await service.dispose()
    service = null
    const tasksJsonPath = join(stateDir, 'tasks.json')
    const persistedTasks = JSON.parse(readFileSync(tasksJsonPath, 'utf8'))
    persistedTasks.push({
      task_id: 'task-orphan-run',
      dsh_session_id: 'sess-partial',
      workspace,
      prompt_preview: 'interrupted run',
      permission_mode: 'yolo',
      status: 'running',
      usage: { input_tokens: 200, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 220, scope: 'step_sum' },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    writeFileSync(tasksJsonPath, JSON.stringify(persistedTasks, null, 2), 'utf8')

    reloaded = createAntigravityService({ stateDir })
    const intSnap = reloaded.runner.getTaskSnapshot({ taskId: 'task-orphan-run' })
    assert.equal(intSnap.status, 'interrupted')
    assert.equal(intSnap.usage.total_tokens, 220)
    assert.equal(intSnap.usage.partial, true)
    assert.equal(intSnap.usage.partial_reason, 'interrupted')

    // 7. Verify UI rendering for missing-only session ('-') and partial task detail/list/tool-card
    const handler = mountApiHandler(reloaded)
    const mountedMissing = mountClientBundle(handler, 'sess-missing-only')
    harness = mountedMissing.harness
    harness.mount('dashMiss', mountedMissing.dashEntry.comp, mountedMissing.dashEntry.spec.inject())
    harness.mount('selMiss', mountedMissing.selectorEntry.comp, mountedMissing.selectorEntry.spec.inject('sess-missing-only'))
    harness.mount('tasksPage', mountedMissing.tasksEntry.comp, mountedMissing.tasksEntry.spec.inject())
    harness.mount('cardMiss', mountedMissing.runCardComp, {
      toolName: 'antigravity_run',
      phase: 'result',
      sessionId: 'sess-missing-only',
      block: { kind: 'result', call: { args: { prompt: 'x' } }, content: [{ type: 'text', text: JSON.stringify(missingTask) }] },
    })
    await flush()

    // Dashboard session block for missing-only session must show '-' (NOT '0')
    const missSessScope = findNode(harness.getTree('dashMiss'), (n) => n.props['data-usage-scope'] === 'session')
    assert.equal(collectText(findNode(missSessScope, (n) => n.props['data-usage-metric'] === 'total')).join(' '), '-')
    assert.equal(collectText(findNode(missSessScope, (n) => n.props['data-usage-metric'] === 'io')).join(' '), '-')
    assert.equal(collectText(findNode(missSessScope, (n) => n.props['data-usage-metric'] === 'extra')).join(' '), '-')

    // Selector shows '本会话 Token -'
    findNode(harness.getTree('selMiss'), (n) => n.props.className === 'dsh-agy-trigger').props.onClick()
    await flush()
    const selMissTok = findNode(harness.getTree('selMiss'), (n) => n.props['data-selector-session-tokens'] === 'true')
    assert.equal(collectText(selMissTok).join(' '), '本会话 Token -')

    // Tool card shows 'Token -'
    const cardTok = findNode(harness.getTree('cardMiss'), (n) => n.props['data-tool-card-tokens'] === 'true')
    assert.equal(collectText(cardTok).join(' '), 'Token -')

    // Tasks list shows 'Token -' for missingTask and '(部分)' for canceled task
    const missRowTok = findNode(harness.getTree('tasksPage'), (n) => n.props['data-task-row-tokens'] === missingTask.task_id)
    assert.equal(collectText(missRowTok).join(' '), 'Token -')
    const cancelRowTok = findNode(harness.getTree('tasksPage'), (n) => n.props['data-task-row-tokens'] === toCancel.task_id)
    assert.match(collectText(cancelRowTok).join(' '), /920 tok \(部分\)/)

    // Open canceled task detail -> shows partial badge and breakdown
    findNode(harness.getTree('tasksPage'), (n) => n.props['data-task-list-row'] === toCancel.task_id).props.onClick()
    await flush()
    const detailUsage = findNode(harness.getTree('tasksPage'), (n) => n.props['data-task-usage-detail'] === 'true')
    assert.equal(detailUsage.props['data-usage-partial'], 'true')
    assert.match(collectText(detailUsage).join(' '), /部分 · 已中止/)
    assert.match(collectText(detailUsage).join(' '), /输入 800 \+ 输出 120 = 总计 920/)
  } finally {
    if (origUnique === undefined) delete process.env.FAKE_AGY_UNIQUE_CONV
    else process.env.FAKE_AGY_UNIQUE_CONV = origUnique
    globalThis.window = origWindow
    globalThis.document = origDoc
    globalThis.fetch = origFetch
    harness?.unmountAll?.()
    await service?.dispose?.()
    await reloaded?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('reconciles itemized input+output with total strictly excluding cacheRead and thinking tokens', () => {
  const tasks = [
    // Polluted upstream total_tokens (470 = 100 + 50 + 20 + 300) -> must reconcile to 100 + 50 = 150
    {
      task_id: 'rec-1',
      dsh_session_id: 's-rec',
      conversation_id: 'c-rec-1',
      status: 'completed',
      num_turns: 1,
      created_at: '2026-11-28T11:00:00.000Z',
      usage: { input_tokens: 100, output_tokens: 50, thinking_tokens: 20, cache_read_tokens: 300, total_tokens: 470 },
    },
    // Continuation turn on c-rec-1 (cumulative: in=250, out=90, think=35, cache=800, total=1175) -> delta: in=150, out=40, total=190, think=15, cache=500
    {
      task_id: 'rec-2',
      dsh_session_id: 's-rec',
      conversation_id: 'c-rec-1',
      parent_task_id: 'rec-1',
      status: 'completed',
      num_turns: 2,
      created_at: '2026-11-28T11:02:00.000Z',
      usage: { input_tokens: 250, output_tokens: 90, thinking_tokens: 35, cache_read_tokens: 800, total_tokens: 1175 },
    },
    // Partial canceled task on same DSH session
    {
      task_id: 'rec-3',
      dsh_session_id: 's-rec',
      conversation_id: 'c-rec-2',
      status: 'canceled',
      created_at: '2026-11-28T11:03:00.000Z',
      usage: { input_tokens: 70, output_tokens: 30, thinking_tokens: 12, cache_read_tokens: 40, total_tokens: 100 },
    },
    // Missing usage task
    {
      task_id: 'rec-4',
      dsh_session_id: 's-rec',
      status: 'completed',
      created_at: '2026-11-28T11:04:00.000Z',
      usage: null,
    },
    // Other session task (total-only legacy format)
    {
      task_id: 'rec-other',
      dsh_session_id: 's-other',
      status: 'completed',
      created_at: '2026-11-28T11:05:00.000Z',
      usage: { total_tokens: 500, thinking_tokens: 8, cache_read_tokens: 60 },
    },
  ]

  const sessStats = computeUsageStats(tasks, 's-rec')
  assert.equal(sessStats.tokens.input, 100 + 150 + 70) // 320
  assert.equal(sessStats.tokens.output, 50 + 40 + 30)  // 120
  assert.equal(sessStats.tokens.total, sessStats.tokens.input + sessStats.tokens.output) // 440
  assert.equal(sessStats.tokens.thinking, 20 + 15 + 12) // 47
  assert.equal(sessStats.tokens.cacheRead, 300 + 500 + 40) // 840
  assert.equal(sessStats.usageCoverage.tasksWithUsage, 3)
  assert.equal(sessStats.usageCoverage.tasksWithoutUsage, 1)
  assert.equal(sessStats.usageCoverage.partialTasks, 1)

  const globStats = computeUsageStats(tasks)
  assert.equal(globStats.tokens.input, 320)
  assert.equal(globStats.tokens.output, 120)
  assert.equal(globStats.tokens.unclassified, 500)
  assert.equal(globStats.tokens.total, globStats.tokens.input + globStats.tokens.output + globStats.tokens.unclassified) // 940
  assert.equal(globStats.tokens.thinking, 55)
  assert.equal(globStats.tokens.cacheRead, 900)
  assert.equal(globStats.usageCoverage.totalOnlyTasks, 1)
})
