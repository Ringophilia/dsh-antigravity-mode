import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG_SCHEMA_VERSION, ConfigStore } from '../lib/config-store.js'
import { createAntigravityService } from '../lib/index.js'
import { registerHttpApi } from '../lib/http-api.js'
import { apply as applyPresetTools } from '../lib/preset-tools.js'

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
      register(entry) {
        registered = entry
        return () => {}
      },
    },
  }, service)
  assert.ok(registered && typeof registered.handler === 'function')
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
  return { status: statusCode, text: responseBody, json: JSON.parse(responseBody) }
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
  let unmounted = false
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
    if (unmounted) return inst.tree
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
        if (unmounted) return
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
      unmounted = true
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
  for (let i = 0; i < 10; i += 1) {
    await new Promise((r) => setTimeout(r, 5))
  }
}

function mountPresetTools(service) {
  const registeredTools = new Map()
  const guards = []
  const contexts = []
  const mockCtx = {
    tools: {
      register(tool) { registeredTools.set(tool.name, tool) },
      guard(fn) { guards.push(fn); return () => {} },
    },
    systemPrompt: {
      context(entry) { contexts.push(entry); return () => {} },
    },
    get(key) {
      if (key === 'antigravityMode') return service
      if (key === 'systemPrompt') return this.systemPrompt
      return undefined
    },
  }
  applyPresetTools(mockCtx, { defineTool: (d) => d })
  return { registeredTools, guards, contexts }
}

test('fresh install defaults purge OFF, disables levels until enabled, and persists session/global across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-fresh-off-'))
  const origWindow = globalThis.window
  const origDocument = globalThis.document
  const origFetch = globalThis.fetch
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  let service = null
  let reloaded = null

  const mountClient = (handler, sessionId = 'sess-fresh') => {
    const store = new Map()
    const storageStub = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    }
    let loadedEntry = null
    globalThis.document = {
      body: {},
      head: { appendChild() {} },
      querySelector() { return null },
      createElement() { return { dataset: {}, textContent: '' } },
      addEventListener() {},
      removeEventListener() {},
    }
    globalThis.window = {
      location: { origin: 'http://127.0.0.1:3000' },
      innerWidth: 1280,
      innerHeight: 800,
      sessionStorage: storageStub,
      localStorage: storageStub,
      __ModuleLoader__: { load(entry) { loadedEntry = entry } },
    }
    const pendingApis = new Set()
    globalThis.fetch = async (_url, init) => {
      const payload = JSON.parse(init.body)
      const p = callApi(handler, payload)
      pendingApis.add(p)
      try {
        const res = await p
        return { ok: res.status >= 200 && res.status < 300, status: res.status, statusText: 'OK', text: async () => res.text }
      } finally {
        pendingApis.delete(p)
      }
    }
    const harness = createReactHarness()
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
          getSnapshot: () => ({ byId: { [sessionId]: { projectionValues: { agentPreset: 'antigravity' } } } }),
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
    const dockEntry = bySlot.get('conversation.input.dock')[0]
    const selectorEntry = bySlot.get('conversation.input.right')[0]
    const dashEntry = bySlot.get('main')[0]
    harness.mount('dock', dockEntry.comp, dockEntry.spec.inject(sessionId))
    harness.mount('selector', selectorEntry.comp, selectorEntry.spec.inject(sessionId))
    harness.mount('dashboard', dashEntry.comp, dashEntry.spec.inject())
    return { harness, settle: () => Promise.allSettled([...pendingApis]) }
  }

  try {
    const stateDir = join(dir, 'fresh-state')
    service = createAntigravityService({ stateDir })

    // Fresh install: OFF by default everywhere
    assert.equal(service.configStore.getDefaults().purge.enabled, false)
    assert.equal(service.configStore.getSessionConfig('sess-fresh').purge.enabled, false)
    assert.equal(service.purge.getConfig('sess-fresh').enabled, false)
    assert.equal(service.purge.getConfig('sess-fresh').scout, false)

    const handler = mountApiHandler(service)
    const first = mountClient(handler, 'sess-fresh')
    await first.settle()
    await flush()

    // Open selector popover to inspect level buttons in popover as well
    const triggerBtn = findNode(first.harness.getTree('selector'), (n) => n.props.className === 'dsh-agy-trigger')
    triggerBtn.props.onClick()
    await flush()

    // Dock, selector, and dashboard all show 未脱敏 and disable all level buttons
    assert.match(collectText(first.harness.getTree('dock')).join(' '), /未脱敏/)
    assert.match(collectText(first.harness.getTree('selector')).join(' '), /未脱敏/)
    assert.match(collectText(first.harness.getTree('dashboard')).join(' '), /未脱敏/)
    for (const viewId of ['dock', 'selector', 'dashboard']) {
      const btns = findAllNodes(first.harness.getTree(viewId), (n) => typeof n.props['data-purge-level-btn'] === 'string')
      assert.equal(btns.length, 4, `${viewId} must render 4 level buttons`)
      assert.equal(btns.every((b) => b.props.disabled === true), true, `${viewId} level buttons must be disabled when OFF`)
      const l2Btn = btns.find((b) => b.props['data-purge-level-btn'] === 'L2')
      await l2Btn.props.onClick()
    }
    await first.settle()
    await flush()
    assert.equal(service.purge.getConfig('sess-fresh').level, 'L1', 'Disabled level clicks must not mutate config')

    // Enable in session via selector popover + select L2
    const selToggle = findNode(first.harness.getTree('selector'), (n) => n.props['data-purge-toggle'] === 'selector')
    await selToggle.props.onClick()
    await first.settle()
    await flush()
    const selL2 = findNode(first.harness.getTree('selector'), (n) => n.props['data-purge-level-btn'] === 'L2')
    assert.equal(selL2.props.disabled, false)
    await selL2.props.onClick()
    await first.settle()
    await flush()

    assert.equal(service.purge.getConfig('sess-fresh').enabled, true)
    assert.equal(service.purge.getConfig('sess-fresh').level, 'L2')
    assert.equal(service.purge.getConfig('sess-other').enabled, false, 'Session change must not affect other sessions')

    // Promote to global default via dashboard "设为全局默认"
    const saveGlobalBtn = findNode(first.harness.getTree('dashboard'), (n) => n.props['data-purge-save-global'] === 'dashboard')
    assert.ok(saveGlobalBtn)
    await saveGlobalBtn.props.onClick()
    await first.settle()
    await flush()
    first.harness.unmountAll()

    // Restart service -> session & global default persist across restart
    reloaded = createAntigravityService({ stateDir })
    assert.equal(reloaded.configStore.getDefaults().purge.enabled, true)
    assert.equal(reloaded.configStore.getDefaults().purge.level, 'L2')
    assert.equal(reloaded.purge.getConfig('sess-brand-new').enabled, true)
    assert.equal(reloaded.purge.getConfig('sess-brand-new').level, 'L2')
  } finally {
    await service?.dispose?.()
    await reloaded?.dispose?.()
    globalThis.window = origWindow
    globalThis.document = origDocument
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('legacy v1 config migrates defaults.purge.enabled to false while preserving explicit opt-ins and v2 choices', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-purge-migrate-'))
  try {
    // 1) Legacy unversioned v1 settings.json (auto-written with purge.enabled: true) -> migrates to false
    const v1Dir = join(dir, 'v1')
    mkdirSync(v1Dir, { recursive: true })
    writeFileSync(join(v1Dir, 'settings.json'), JSON.stringify({
      defaults: {
        modelFamily: 'gemini-4-neon',
        purge: { enabled: true, level: 'L1', scout: true },
      },
      sessions: {
        's-plain': { lastTaskId: 't1', updatedAt: '2026-11-28T10:00:00Z' },
        's-lvl-only': { purge: { level: 'L3' }, updatedAt: '2026-11-28T10:01:00Z' },
        's-explicit-on': { purge: { enabled: true, level: 'L2' }, updatedAt: '2026-11-28T10:02:00Z' },
      },
    }, null, 2), 'utf8')

    const migrated = new ConfigStore(v1Dir)
    assert.equal(migrated.getDefaults().purge.enabled, false)
    assert.equal(migrated.getSessionConfig('s-plain').purge.enabled, false)
    assert.equal(migrated.getSessionConfig('s-lvl-only').purge.enabled, false)
    assert.equal(migrated.getSessionConfig('s-lvl-only').purge.level, 'L3')
    assert.equal(migrated.getSessionConfig('s-explicit-on').purge.enabled, true)
    assert.equal(migrated.getSessionConfig('s-explicit-on').purge.level, 'L2')

    const persisted = JSON.parse(readFileSync(join(v1Dir, 'settings.json'), 'utf8'))
    assert.equal(persisted.schemaVersion, CONFIG_SCHEMA_VERSION)
    assert.equal(persisted.defaults.purge.enabled, false)
    assert.equal(persisted.meta.purgeDefaultExplicit, false)

    // Subsequent v2 reload respects user's global opt-in and never re-migrates back to false
    migrated.updateConfig({ scope: 'global', patch: { purge: { enabled: true, level: 'L2' } } })
    const afterOptIn = new ConfigStore(v1Dir)
    assert.equal(afterOptIn.getDefaults().purge.enabled, true)
    assert.equal(afterOptIn.getDefaults().purge.level, 'L2')

    // 2) Legacy v1 with explicit global opt-in marker stays true
    const explicitDir = join(dir, 'v1-explicit')
    mkdirSync(explicitDir, { recursive: true })
    writeFileSync(join(explicitDir, 'settings.json'), JSON.stringify({
      defaults: { purge: { enabled: true, enabledExplicit: true, level: 'L2' } },
      sessions: {},
    }, null, 2), 'utf8')
    const kept = new ConfigStore(explicitDir)
    assert.equal(kept.getDefaults().purge.enabled, true)
    assert.equal(kept.getDefaults().purge.level, 'L2')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('when purge is OFF, antigravity_delegate degenerates to direct single-task dispatch matching antigravity_run without splitting, redaction, or plaintext persistence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-off-direct-'))
  const recordFile = join(dir, 'prompts.ndjson')
  const origRec = process.env.FAKE_AGY_RECORD_PROMPTS
  let service = null
  try {
    process.env.FAKE_AGY_RECORD_PROMPTS = recordFile
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made
    await service.runner.getModels({ forceRefresh: true })

    const sessionId = 'sess-off-direct'
    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { modelFamily: 'gemini-4-neon', effort: 'high' },
    })

    const { registeredTools } = mountPresetTools(service)
    const exec = { agent: { session: { id: sessionId, header: { cwd: workspace } } } }

    const comparePrompt = [
      '1. 检查登录接口异常边界',
      '2. 补充对应集成测试',
    ].join('\n')

    const runRes = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: comparePrompt,
      wait: true,
    }, exec))
    const delCompareRes = JSON.parse(await registeredTools.get('antigravity_delegate').execute({
      prompt: comparePrompt,
      mirror: true,
      level: 'L3',
      wait: true,
    }, exec))

    const rawSecretPrompt = [
      '1. 修复 Acme Holdings 登录异常（密钥 sk-live-DIRECTSECRET999999）',
      '2. 验证内网网关 db.corp.internal 响应',
    ].join('\n')
    const delRes = JSON.parse(await registeredTools.get('antigravity_delegate').execute({
      prompt: rawSecretPrompt,
      glossary: 'Acme Holdings:org',
      mirror: true,
      level: 'L3',
      wait: true,
    }, exec))

    const records = readFileSync(recordFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(records.length, 3, 'Each call (run, OFF delegate compare, OFF delegate secret) must dispatch exactly 1 agy task')
    assert.equal(records[1].prompt, records[0].prompt, 'OFF delegate must pass prompt verbatim like antigravity_run')
    assert.equal(records[1].model, records[0].model, 'OFF delegate must use session-configured model like antigravity_run')
    assert.equal(records[2].prompt, rawSecretPrompt, 'OFF delegate must pass sensitive prompt verbatim without redaction or template')
    assert.equal(delCompareRes.dispatch_mode, 'direct')
    assert.equal(delRes.enabled, false)
    assert.equal(delRes.effective_level, 'OFF')
    assert.equal(delRes.dispatch_mode, 'direct')
    assert.equal(delRes.mirror, null)
    assert.equal(delRes.results.length, 1)
    assert.equal(delRes.split_audit.was_split, false)
    assert.equal(delRes.split_audit.reason, 'purge_disabled_direct')
    assert.equal(service.purge.vaultInfo(sessionId).session, null)
    assert.equal(runRes.status, 'completed')
    assert.equal(delRes.status, 'completed')

    // Zero plaintext persisted anywhere on disk or API surfaces
    const leakFiles = [
      join(stateDir, 'tasks.json'),
      join(stateDir, 'purge', 'runs', delRes.run_id, 'run.json'),
      join(stateDir, 'purge', 'runs', delRes.run_id, 'events.ndjson'),
    ]
    const outputsDir = join(stateDir, 'outputs')
    if (existsSync(outputsDir)) {
      for (const f of readdirSync(outputsDir)) leakFiles.push(join(outputsDir, f))
    }
    const combinedDisk = leakFiles.map((p) => readFileSync(p, 'utf8')).join('\n')
    const apiSurfaces = [
      JSON.stringify(service.runner.listTasks()),
      JSON.stringify(await service.getState(sessionId)),
      JSON.stringify(await service.getDashboardData(sessionId)),
    ].join('\n')
    for (const secret of ['Acme Holdings', 'sk-live-DIRECTSECRET999999', 'db.corp.internal']) {
      assert.equal(combinedDisk.includes(secret), false, `Disk leaked unredacted token: ${secret}`)
      assert.equal(apiSurfaces.includes(secret), false, `API surface leaked unredacted token: ${secret}`)
    }
  } finally {
    if (origRec === undefined) delete process.env.FAKE_AGY_RECORD_PROMPTS
    else process.env.FAKE_AGY_RECORD_PROMPTS = origRec
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('coordinator role prompts and documentation enforce intent-relay positioning and updated defaults', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-role-doc-'))
  let service = null
  try {
    service = makeService(dir).service
    const { registeredTools, contexts } = mountPresetTools(service)

    const patchYml = readFileSync(join(pluginRoot, 'cordis.patch.yml'), 'utf8')
    const readme = readFileSync(join(pluginRoot, 'README.md'), 'utf8')
    const doc = readFileSync(join(pluginRoot, 'docs', 'PURGE-PIPELINE.md'), 'utf8')

    // Coordinator positioning without implementation-directive role wording
    assert.match(patchYml, /协调者/)
    assert.match(patchYml, /意图转达者/)
    assert.match(patchYml, /不是实现者/)
    assert.match(patchYml, /只转达用户意图/)
    assert.match(patchYml, /不要自行制定验收框架/)
    assert.match(patchYml, /不要向 Antigravity 堆叠/)
    assert.match(patchYml, /验收.*发布.*命名.*技术判断/)
    assert.match(patchYml, /不要在任务里塞实现步骤、文件级方案或技术选型/)
    assert.match(patchYml, /编码、研究、检索、勘察/)
    assert.match(patchYml, /构建、测试、验证/)
    assert.match(patchYml, /只读核验与结果归纳/)
    assert.equal(/架构师|规划、沟通与验收|结果验收官/.test(patchYml), false, 'Old architect/planner/acceptor role phrasing must be removed')

    const offCtx = contexts[0].text({ scope: { session: { id: 'sess-role-off' } } })
    assert.match(offCtx, /协调者与意图转达者，不是实现者/)
    assert.match(offCtx, /不要在任务里塞实现步骤、文件级方案或技术选型/)
    assert.match(offCtx, /默认关闭/)
    assert.match(offCtx, /退化为单任务直转/)

    service.configStore.updateConfig({ scope: 'session', sessionId: 'sess-role-on', patch: { purge: { enabled: true } } })
    const onCtx = contexts[0].text({ scope: { session: { id: 'sess-role-on' } } })
    assert.match(onCtx, /已开启（等级 L1）/)
    assert.match(onCtx, /普通任务即使脱敏开启也保持单任务直转/)

    const runDesc = registeredTools.get('antigravity_run').description
    const delDesc = registeredTools.get('antigravity_delegate').description
    assert.match(runDesc, /do NOT embed implementation steps, file-level designs, or technology choices/)
    assert.match(delDesc, /Redaction is OFF by default/)
    assert.match(delDesc, /ONLY genuinely sensitive intents/)
    assert.equal(/L1 \(default:/.test(registeredTools.get('antigravity_delegate').parameters.level.description), false)

    // Docs accurately reflect default OFF, how to enable, direct pass-through, sensitive-only split, and drop stale L1 default claims
    for (const text of [readme, doc]) {
      assert.match(text, /默认关闭/)
      assert.match(text, /单任务直转/)
      assert.match(text, /脱敏开启且意图确实敏感|脱敏开启并判定意图确实敏感/)
      assert.equal(/L1（默认）/.test(text), false, 'Stale L1（默认） must be removed from docs')
    }
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('when purge is ON, ordinary tasks stay single-task direct while sensitive tasks split into auditable slices', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-on-sensitive-'))
  const recordFile = join(dir, 'on-prompts.ndjson')
  const origRec = process.env.FAKE_AGY_RECORD_PROMPTS
  let service = null
  try {
    process.env.FAKE_AGY_RECORD_PROMPTS = recordFile
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made

    const sessionId = 'sess-on-split'
    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { purge: { enabled: true, level: 'L1' } },
    })

    // 1) Ordinary numbered task with business entity -> NO split, single redacted dispatch
    const ordinary = await service.purge.delegate({
      goal: '1. 为 Acme Holdings 补充订单导出字段\n2. 运行单元测试确认无回归',
      workspace,
      dshSessionId: sessionId,
      glossary: ['Acme Holdings:org'],
      acceptance: ['npm test 通过'],
      waitSeconds: 15,
    })
    assert.equal(ordinary.status, 'completed')
    assert.equal(ordinary.dispatch_mode, 'redacted_direct')
    assert.equal(ordinary.results.length, 1)
    assert.equal(ordinary.split_audit.was_split, false)
    assert.equal(ordinary.split_audit.reason, 'non_sensitive_direct')
    assert.equal(ordinary.intent_rewrite, false)

    // 2) Multi-surface sensitive task with entity -> splits into auditable slices & neutralizes framing
    const sensitiveGoal = '对 Acme Holdings 网关检查 SQL 注入与越权访问边界并输出评估报告'
    const sensitive = await service.purge.delegate({
      goal: sensitiveGoal,
      workspace,
      dshSessionId: sessionId,
      glossary: ['Acme Holdings:org'],
      acceptance: ['每条结论均给出可复核路径'],
      forbidden: ['禁止修改生产配置'],
      waitSeconds: 15,
    })
    assert.equal(sensitive.status, 'completed')
    assert.equal(sensitive.dispatch_mode, 'redacted_split')
    assert.equal(sensitive.intent_rewrite, true)
    assert.ok(sensitive.results.length >= 2, `Expected >=2 sensitive slices, got ${sensitive.results.length}`)
    assert.equal(sensitive.split_audit.was_split, true)
    assert.equal(sensitive.split_audit.reason, 'sensitive_split')
    assert.ok(sensitive.split_audit.original_goal_hash)
    assert.ok(sensitive.split_audit.original_goal_preview.includes('Acme Holdings'))
    for (const s of sensitive.split_audit.slices) {
      assert.ok(s.slice_id && s.title && s.goal)
      assert.ok(s.acceptance.some((a) => a.includes('每条结论均给出可复核路径')))
      assert.ok(s.forbidden.some((f) => f.includes('禁止修改生产配置')))
    }

    // Status API also returns restored split_audit while run.json on disk remains 100% redacted
    const st = await service.purge.status({ runId: sensitive.run_id, dshSessionId: sessionId })
    assert.equal(st.dispatch_mode, 'redacted_split')
    assert.equal(st.split_audit.was_split, true)
    assert.ok(st.split_audit.original_goal_preview.includes('Acme Holdings'))

    const diskRun = readFileSync(join(stateDir, 'purge', 'runs', sensitive.run_id, 'run.json'), 'utf8')
    assert.equal(diskRun.includes('Acme Holdings'), false, 'Persisted split_audit on disk must remain redacted')

    // 3) Numbered non-pentest sensitive framing -> also splits audibly with framing neutralization
    const numberedSensitive = await service.purge.delegate({
      goal: '1. 绕过反爬采集 Acme Holdings 数据接口\n2. 破解验证码校验流程并整理边界',
      workspace,
      dshSessionId: sessionId,
      glossary: ['Acme Holdings:org'],
      waitSeconds: 15,
    })
    assert.equal(numberedSensitive.dispatch_mode, 'redacted_split')
    assert.equal(numberedSensitive.split_audit.was_split, true)
    assert.equal(numberedSensitive.results.length, 2)
  } finally {
    if (origRec === undefined) delete process.env.FAKE_AGY_RECORD_PROMPTS
    else process.env.FAKE_AGY_RECORD_PROMPTS = origRec
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
