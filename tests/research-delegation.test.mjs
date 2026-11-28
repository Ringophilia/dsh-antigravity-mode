import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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
    patch: { cliPath: makeFakeBinary(dir), autoClashProxy: false, defaultWaitSeconds: 10 },
  })
  return { service, stateDir, workspace }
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

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findNode(item, predicate)
      if (hit) return hit
    }
    return null
  }
  if (node.props && predicate(node)) return node
  if (Array.isArray(node.children)) return findNode(node.children, predicate)
  if (node.props?.children !== undefined) return findNode(node.props.children, predicate)
  return null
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
    try {
      inst.tree = inst.comp(inst.props)
    } finally {
      activeInstance = null
    }
    runEffects(inst)
    return inst.tree
  }

  const reactStub = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      const inst = activeInstance
      const idx = inst.hookIdx++
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = typeof initial === 'function' ? initial() : initial
      }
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
      if (changed) {
        inst.effects[idx] = { fn, deps, pending: true, cleanup: prev ? prev.cleanup : null }
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const inst = activeInstance
      const idx = inst.hookIdx++
      const snap = getSnapshot()
      if (!inst.storeSubs[idx]) {
        inst.storeSubs[idx] = subscribe(() => renderInstance(inst))
      }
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
    getTree(id) {
      return components.get(id)?.tree || null
    },
    unmountAll() {
      unmounted = true
      for (const inst of components.values()) {
        for (const eff of inst.effects) {
          if (typeof eff?.cleanup === 'function') {
            try { eff.cleanup() } catch { /* ignore */ }
          }
        }
        for (const unsub of inst.storeSubs) {
          if (typeof unsub === 'function') {
            try { unsub() } catch { /* ignore */ }
          }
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

test('research delegation is ON by default, intercepts local web retrieval with delegation guidance, and updates prompt & preset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-on-'))
  let service = null
  try {
    const { service: svc, workspace } = makeService(dir)
    service = svc
    const sessionId = 'sess-research-default'

    assert.equal(service.configStore.getDefaults().delegateResearch, true)
    assert.equal(service.configStore.getSessionConfig(sessionId).delegateResearch, true)

    const { guards, contexts } = mountPresetTools(service)
    assert.equal(guards.length, 1)
    assert.equal(contexts.length, 1)

    const exec = { agent: { session: { id: sessionId, header: { cwd: workspace } } } }

    for (const toolName of ['web_search', 'web_fetch', 'tool:web_search', 'tool:web_fetch', 'search_web', 'fetch_url']) {
      const msg = guards[0]({ ...exec, name: toolName })
      assert.equal(typeof msg, 'string', `Expected ${toolName} to be intercepted`)
      assert.match(msg, /研究委派模式已开启/)
      assert.match(msg, /antigravity_run/)
      assert.match(msg, /antigravity_delegate/)
      assert.match(msg, /研究委派/)
    }

    for (const allowedTool of ['read', 'glob', 'grep', 'read_image', 'antigravity_run', 'antigravity_delegate', 'write']) {
      assert.equal(guards[0]({ ...exec, name: allowedTool }), undefined, `Expected ${allowedTool} to be allowed`)
    }

    const ctxText = contexts[0].text({ scope: exec.agent })
    assert.match(ctxText, /研究委派开/)
    assert.match(ctxText, /是否需要外部资料|不涉及外部资料或多步检索/)
    assert.match(ctxText, /简单一两句话常识问答直接作答/)

    const patchYml = readFileSync(join(pluginRoot, 'cordis.patch.yml'), 'utf8')
    assert.match(patchYml, /研究委派开/)
    assert.match(patchYml, /研究委派关/)
    assert.match(patchYml, /是否需要外部资料或多步检索/)
    assert.match(patchYml, /简单一两句话常识问答/)
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('turning research delegation OFF unblocks local web retrieval, updates system prompt to 研究委派关, isolates sessions, and persists cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-off-'))
  let service = null
  let reloaded = null
  try {
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made
    const handler = mountApiHandler(service)
    const { guards, contexts } = mountPresetTools(service)

    const res = await callApi(handler, {
      op: 'updateConfig',
      scope: 'session',
      sessionId: 'sess-r-off',
      patch: { delegateResearch: false },
    })
    assert.equal(res.status, 200)
    assert.equal(res.json.effective.delegateResearch, false)

    const offExec = { agent: { session: { id: 'sess-r-off', header: { cwd: workspace } } } }
    const otherExec = { agent: { session: { id: 'sess-r-other', header: { cwd: workspace } } } }

    for (const toolName of ['web_search', 'web_fetch', 'tool:web_search', 'tool:web_fetch']) {
      assert.equal(guards[0]({ ...offExec, name: toolName }), undefined, `Expected ${toolName} to pass when delegateResearch=false`)
      assert.match(guards[0]({ ...otherExec, name: toolName }), /研究委派模式已开启/)
    }

    assert.match(contexts[0].text({ scope: offExec.agent }), /研究委派关/)
    assert.match(contexts[0].text({ scope: otherExec.agent }), /研究委派开/)

    reloaded = createAntigravityService({ stateDir })
    const { guards: reloadedGuards, contexts: reloadedContexts } = mountPresetTools(reloaded)
    assert.equal(reloaded.configStore.getSessionConfig('sess-r-off').delegateResearch, false)
    assert.equal(reloadedGuards[0]({ ...offExec, name: 'web_search' }), undefined)
    assert.equal(reloadedGuards[0]({ ...offExec, name: 'web_fetch' }), undefined)
    assert.match(reloadedContexts[0].text({ scope: offExec.agent }), /研究委派关/)

    const settingsRaw = readFileSync(join(stateDir, 'settings.json'), 'utf8')
    const settingsObj = JSON.parse(settingsRaw)
    assert.equal(settingsObj.defaults.delegateResearch, true)
    assert.equal(settingsObj.sessions['sess-r-off'].delegateResearch, false)
    assert.equal(settingsRaw.includes('研究委派模式已开启'), false)
  } finally {
    await service?.dispose?.()
    await reloaded?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('research delegation coexists cleanly with strictDelegation inside a single guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-strict-'))
  let service = null
  try {
    const { service: svc, workspace } = makeService(dir)
    service = svc
    const sessionId = 'sess-both'
    const { guards } = mountPresetTools(service)
    assert.equal(guards.length, 1)

    const exec = { agent: { session: { id: sessionId, header: { cwd: workspace } } } }
    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { strictDelegation: true, delegateResearch: true },
    })
    assert.match(guards[0]({ ...exec, name: 'write' }), /严格委派模式已开启/)
    assert.match(guards[0]({ ...exec, name: 'edit' }), /严格委派模式已开启/)
    assert.match(guards[0]({ ...exec, name: 'web_search' }), /研究委派模式已开启/)
    assert.match(guards[0]({ ...exec, name: 'web_fetch' }), /研究委派模式已开启/)
    assert.equal(guards[0]({ ...exec, name: 'read' }), undefined)
    assert.equal(guards[0]({ ...exec, name: 'glob' }), undefined)
    assert.equal(guards[0]({ ...exec, name: 'grep' }), undefined)
    assert.equal(guards[0]({ ...exec, name: 'antigravity_run' }), undefined)

    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { delegateResearch: false },
    })
    assert.match(guards[0]({ ...exec, name: 'write' }), /严格委派模式已开启/)
    assert.equal(guards[0]({ ...exec, name: 'web_search' }), undefined)
    assert.equal(guards[0]({ ...exec, name: 'web_fetch' }), undefined)
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('client UI selector and dashboard expose research delegation toggle and persist across reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-ui-'))
  const origWindow = globalThis.window
  const origDocument = globalThis.document
  const origFetch = globalThis.fetch
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')

  const mountClient = (handler) => {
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
        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          statusText: 'OK',
          text: async () => res.text,
        }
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
          getSnapshot: () => ({ byId: { 'sess-ui-r': { projectionValues: { agentPreset: 'antigravity' } } } }),
        },
      },
      layout: { selectPanel: () => {} },
      uiWorkspace: { startSession: () => {} },
      slots: {
        register(spec, comp) { return { spec, comp } },
        inject(slotName, factory) {
          const res = factory()
          if (!bySlot.has(slotName)) bySlot.set(slotName, [])
          if (res && typeof res[Symbol.iterator] === 'function') {
            for (const entry of res) bySlot.get(slotName).push(entry)
          } else {
            bySlot.get(slotName).push(res)
          }
        },
      },
    })

    const selectorEntry = bySlot.get('conversation.input.right')[0]
    const dashEntry = bySlot.get('main')[0]
    harness.mount('selector', selectorEntry.comp, selectorEntry.spec.inject('sess-ui-r'))
    harness.mount('dashboard', dashEntry.comp, dashEntry.spec.inject())
    return { harness, settle: () => Promise.allSettled([...pendingApis]) }
  }

  let service = null
  let reloadedService = null
  try {
    const made = makeService(dir)
    service = made.service
    const { stateDir } = made
    const handler = mountApiHandler(service)
    const first = mountClient(handler)
    await flush()

    // Open selector popover so its toggle switch renders
    const triggerBtn = findNode(first.harness.getTree('selector'), (n) => n.props.className === 'dsh-agy-trigger')
    assert.ok(triggerBtn)
    triggerBtn.props.onClick()
    await flush()

    let selToggle = findNode(first.harness.getTree('selector'), (n) => n.props['data-research-delegation-toggle'] === 'selector')
    let dashToggle = findNode(first.harness.getTree('dashboard'), (n) => n.props['data-research-delegation-toggle'] === 'dashboard')
    assert.ok(selToggle, 'Expected selector research delegation toggle')
    assert.ok(dashToggle, 'Expected dashboard research delegation toggle')
    assert.equal(selToggle.props['aria-checked'], 'true')
    assert.equal(dashToggle.props['aria-checked'], 'true')

    // Toggle OFF for current session via selector
    await selToggle.props.onClick()
    await flush()
    selToggle = findNode(first.harness.getTree('selector'), (n) => n.props['data-research-delegation-toggle'] === 'selector')
    assert.equal(selToggle.props['aria-checked'], 'false')
    assert.equal(service.configStore.getSessionConfig('sess-ui-r').delegateResearch, false)

    // Toggle global default OFF via dashboard
    await dashToggle.props.onClick()
    await flush()
    dashToggle = findNode(first.harness.getTree('dashboard'), (n) => n.props['data-research-delegation-toggle'] === 'dashboard')
    assert.equal(dashToggle.props['aria-checked'], 'false')
    assert.equal(service.configStore.getDefaults().delegateResearch, false)

    await first.settle()
    first.harness.unmountAll()

    // Reload from disk and verify persistence
    reloadedService = createAntigravityService({ stateDir })
    const second = mountClient(mountApiHandler(reloadedService))
    await second.settle()
    await flush()
    const trigger2 = findNode(second.harness.getTree('selector'), (n) => n.props.className === 'dsh-agy-trigger')
    trigger2.props.onClick()
    await second.settle()
    await flush()

    const selToggle2 = findNode(second.harness.getTree('selector'), (n) => n.props['data-research-delegation-toggle'] === 'selector')
    const dashToggle2 = findNode(second.harness.getTree('dashboard'), (n) => n.props['data-research-delegation-toggle'] === 'dashboard')
    assert.equal(selToggle2.props['aria-checked'], 'false')
    assert.equal(dashToggle2.props['aria-checked'], 'false')
    await second.settle()
    second.harness.unmountAll()
  } finally {
    await service?.dispose?.()
    await reloadedService?.dispose?.()
    globalThis.window = origWindow
    globalThis.document = origDocument
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
