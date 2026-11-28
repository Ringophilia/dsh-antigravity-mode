import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAntigravityService } from '../lib/index.js'
import { registerHttpApi } from '../lib/http-api.js'
import { apply as applyPresetTools } from '../lib/preset-tools.js'
import { assembleClientBundle, CLIENT_PARTS } from '../scripts/build-client.mjs'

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
  const host = {
    webServer: {
      register(entry) {
        registered = entry
        return () => {}
      },
    },
  }
  registerHttpApi(host, service)
  assert.ok(registered && typeof registered.handler === 'function')
  return registered.handler
}

async function callApi(handler, bodyObj) {
  const req = new EventEmitter()
  req.method = 'POST'
  req.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' }
  req.socket = { remoteAddress: '127.0.0.1' }

  let statusCode = 0
  let headers = {}
  let responseBody = ''
  const done = new Promise((resolveDone) => {
    const res = {
      writeHead(code, hdrs) { statusCode = code; headers = hdrs },
      end(chunk) { responseBody += String(chunk || ''); resolveDone() },
    }
    void handler(req, res)
  })
  queueMicrotask(() => {
    req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'))
    req.emit('end')
  })
  await done
  return { status: statusCode, headers, text: responseBody, json: JSON.parse(responseBody) }
}

function collectText(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out)
    return out
  }
  if (node && typeof node === 'object') {
    if (Array.isArray(node.children)) collectText(node.children, out)
    else if (node.props?.children !== undefined) collectText(node.props.children, out)
  }
  return out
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

test('lib/client.js matches fresh output of scripts/build-client.mjs from src/client/*', () => {
  const actualClientFiles = readdirSync(join(pluginRoot, 'src', 'client')).filter((f) => f.endsWith('.js')).sort()
  assert.deepEqual([...CLIENT_PARTS].sort(), actualClientFiles, 'CLIENT_PARTS in scripts/build-client.mjs must include all src/client/*.js files')
  const expected = assembleClientBundle(pluginRoot)
  const actual = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  assert.equal(actual, expected, 'lib/client.js is out of sync with src/client/*; run npm run build:client')
})

test('purge toggle controls real entity replacement, respects levels, and never leaks plaintext to disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-purge-toggle-'))
  try {
    const { service, stateDir, workspace } = makeService(dir)
    const sessionId = 'sess-toggle'

    // 1. Default is enabled: false, level: L1
    assert.deepEqual(service.purge.getConfig(sessionId).enabled, false)
    assert.equal(service.purge.getConfig(sessionId).level, 'L1')

    // 2. Default OFF -> raw prompt reaches fake-agy verbatim, zero vault entries, zero leaks to disk
    assert.equal(service.purge.getConfig(sessionId).enabled, false)

    const offGoal = 'Fix loader for Acme Holdings with key sk-live-ABCDEFGH12345678 and host db.corp.internal and ProjectUnlistedSecret999'
    const offResult = await service.purge.delegate({
      goal: offGoal,
      workspace,
      dshSessionId: sessionId,
      glossary: ['Acme Holdings:org'],
      scout: false,
      waitSeconds: 15,
    })

    assert.equal(offResult.ok, true)
    assert.equal(offResult.enabled, false)
    assert.equal(offResult.effective_level, 'OFF')
    assert.equal(offResult.results.length, 1)
    const offPayload = JSON.parse(offResult.results[0].response)
    assert.ok(offPayload.echo.includes('Acme Holdings'))
    assert.ok(offPayload.echo.includes('sk-live-ABCDEFGH12345678'))
    assert.ok(offPayload.echo.includes('db.corp.internal'))
    assert.ok(offPayload.echo.includes('ProjectUnlistedSecret999'))
    assert.ok(!offPayload.echo.includes('«ORG_'))
    assert.ok(!offPayload.echo.includes('«SECRET_'))
    assert.equal(service.purge.vaultInfo(sessionId).session, null)

    const offStatus = await service.purge.status({ runId: offResult.run_id, dshSessionId: sessionId })
    assert.equal(offStatus.enabled, false)
    assert.equal(offStatus.effective_level, 'OFF')
    assert.ok(offStatus.results[0].response.includes('ProjectUnlistedSecret999'))

    // 3. Turn ON with level L0 -> redacts credentials only, keeps non-credential host
    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { purge: { enabled: true, level: 'L0' } },
    })
    const l0Result = await service.purge.delegate({
      goal: 'Rotate key sk-live-L0CRED987654321012 on public.example.org',
      workspace,
      dshSessionId: sessionId,
      scout: false,
      waitSeconds: 15,
    })
    assert.equal(l0Result.enabled, true)
    assert.equal(l0Result.effective_level, 'L0')
    assert.ok(l0Result.results[0].response.includes('sk-live-L0CRED987654321012'))
    const l0RunRaw = readFileSync(join(stateDir, 'purge', 'runs', l0Result.run_id, 'run.json'), 'utf8')
    assert.ok(!l0RunRaw.includes('sk-live-L0CRED987654321012'))
    assert.match(l0RunRaw, /«SECRET_/)
    assert.ok(l0RunRaw.includes('public.example.org'))

    // 4. Switch to level L2 -> redacts org, key, AND internal host + enables intent rewrite
    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { purge: { enabled: true, level: 'L2' } },
    })
    const l2Result = await service.purge.delegate({
      goal: '绕过 WAF 检查 Acme Holdings 密钥 sk-live-ABCDEFGH12345678 主机 db.corp.internal',
      workspace,
      dshSessionId: sessionId,
      glossary: ['Acme Holdings:org'],
      scout: false,
      waitSeconds: 15,
    })
    assert.equal(l2Result.enabled, true)
    assert.equal(l2Result.effective_level, 'L2')
    assert.equal(l2Result.intent_rewrite, true)
    assert.ok(l2Result.results[0].response.includes('Acme Holdings'))
    assert.ok(l2Result.results[0].response.includes('sk-live-ABCDEFGH12345678'))
    assert.ok(l2Result.results[0].response.includes('db.corp.internal'))
    assert.ok(l2Result.results[0].response.includes('验证 WAF 规则一致性'))
    assert.ok(!/«(?:ORG|SECRET|HOST)_/.test(l2Result.results[0].response))
    assert.deepEqual(l2Result.unresolved_placeholders, [])

    // 5. Verify ZERO leakage of any sensitive entity into persisted files or dashboard/state payloads
    const sensitiveTokens = [
      'Acme Holdings',
      'sk-live-ABCDEFGH12345678',
      'sk-live-L0CRED987654321012',
      'db.corp.internal',
      'ProjectUnlistedSecret999',
    ]
    const runsDir = join(stateDir, 'purge', 'runs')
    for (const entry of readdirSync(runsDir)) {
      const runJson = readFileSync(join(runsDir, entry, 'run.json'), 'utf8')
      const eventsNdjson = readFileSync(join(runsDir, entry, 'events.ndjson'), 'utf8')
      for (const tok of sensitiveTokens) {
        assert.equal(runJson.includes(tok), false, `run.json for ${entry} leaked ${tok}`)
        assert.equal(eventsNdjson.includes(tok), false, `events.ndjson for ${entry} leaked ${tok}`)
      }
    }
    const tasksJson = readFileSync(join(stateDir, 'tasks.json'), 'utf8')
    for (const tok of sensitiveTokens) {
      assert.equal(tasksJson.includes(tok), false, `tasks.json leaked ${tok}`)
    }
    const outputsDir = join(stateDir, 'outputs')
    if (existsSync(outputsDir)) {
      for (const f of readdirSync(outputsDir)) {
        const md = readFileSync(join(outputsDir, f), 'utf8')
        for (const tok of sensitiveTokens) {
          assert.equal(md.includes(tok), false, `outputs/${f} leaked ${tok}`)
        }
      }
    }
    const serializedSurfaces = [
      JSON.stringify(service.runner.listTasks()),
      JSON.stringify(await service.getState(sessionId)),
      JSON.stringify(await service.getDashboardData(sessionId)),
    ].join('\n')
    for (const tok of sensitiveTokens) {
      assert.equal(serializedSurfaces.includes(tok), false, `API surface leaked ${tok}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('HTTP API persistence & dynamic systemPrompt context reflect purge toggle across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-purge-http-'))
  let service = null
  let reloaded = null
  try {
    const made = makeService(dir)
    service = made.service
    const { stateDir } = made
    const handler = mountApiHandler(service)

    const upd = await callApi(handler, {
      op: 'updateConfig',
      scope: 'session',
      sessionId: 'sess-http',
      patch: { purge: { enabled: false, level: 'L2' } },
      includeTasks: true,
    })
    assert.equal(upd.status, 200)
    assert.equal(upd.json.purge.enabled, false)
    assert.equal(upd.json.purge.level, 'L2')

    const st = await callApi(handler, { op: 'state', sessionId: 'sess-http' })
    const dash = await callApi(handler, { op: 'dashboard', sessionId: 'sess-http' })
    assert.equal(st.json.purge.enabled, false)
    assert.equal(st.json.purge.level, 'L2')
    assert.equal(dash.json.purge.enabled, false)
    assert.equal(dash.json.purge.level, 'L2')

    // Dynamic systemPrompt context reflects OFF state vs ON state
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
    const offCtxText = contexts[0].text({ scope: { session: { id: 'sess-http' } } })
    assert.match(offCtxText, /未脱敏/)

    // Re-instantiate service from same stateDir (restart/refresh)
    reloaded = createAntigravityService({ stateDir })
    const reloadedHandler = mountApiHandler(reloaded)
    const afterRestartState = await callApi(reloadedHandler, { op: 'state', sessionId: 'sess-http' })
    const afterRestartDash = await callApi(reloadedHandler, { op: 'dashboard', sessionId: 'sess-http' })
    assert.equal(afterRestartState.json.purge.enabled, false)
    assert.equal(afterRestartState.json.purge.level, 'L2')
    assert.equal(afterRestartDash.json.purge.enabled, false)
    assert.equal(afterRestartDash.json.purge.level, 'L2')

    await callApi(reloadedHandler, {
      op: 'updateConfig',
      scope: 'session',
      sessionId: 'sess-http',
      patch: { purge: { enabled: true, level: 'L2' } },
    })
    const onCtxText = (() => {
      const nextCtx = []
      applyPresetTools({
        tools: { register() {}, guard() { return () => {} } },
        systemPrompt: { context(entry) { nextCtx.push(entry); return () => {} } },
        get(key) {
          if (key === 'antigravityMode') return reloaded
          if (key === 'systemPrompt') return this.systemPrompt
          return undefined
        },
      }, { defineTool: (d) => d })
      return nextCtx[0].text({ scope: { session: { id: 'sess-http' } } })
    })()
    assert.match(onCtxText, /已开启（等级 L2）/)
  } finally {
    await service?.dispose?.()
    await reloaded?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('client UI renders chat toggle, syncs bidirectionally with sidebar dashboard, and persists across reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-purge-ui-'))
  const origWindow = globalThis.window
  const origFetch = globalThis.fetch
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')

  const loadClientBundle = (handler) => {
    const store = new Map()
    const storageStub = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    }
    let loadedEntry = null
    globalThis.window = {
      location: { origin: 'http://127.0.0.1:3000' },
      innerWidth: 1280,
      innerHeight: 800,
      sessionStorage: storageStub,
      localStorage: storageStub,
      __ModuleLoader__: {
        load(entry) { loadedEntry = entry },
      },
    }
    globalThis.fetch = async (_url, init) => {
      const payload = JSON.parse(init.body)
      const res = await callApi(handler, payload)
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        statusText: 'OK',
        text: async () => res.text,
      }
    }

    const harness = createReactHarness()
    const fn = new Function('window', clientCode)
    fn(globalThis.window)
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
          getSnapshot: () => ({ byId: { 'sess-ui': { projectionValues: { agentPreset: 'antigravity' } } } }),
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

    const dockEntry = bySlot.get('conversation.input.dock')[0]
    const selectorEntry = bySlot.get('conversation.input.right')[0]
    const dashEntry = bySlot.get('main')[0]

    harness.mount('dock', dockEntry.comp, dockEntry.spec.inject('sess-ui'))
    harness.mount('selector', selectorEntry.comp, selectorEntry.spec.inject('sess-ui'))
    harness.mount('dashboard', dashEntry.comp, dashEntry.spec.inject())
    return { harness, storageStub }
  }

  let service = null
  let reloadedService = null
  try {
    const made = makeService(dir)
    service = made.service
    const stateDir = made.stateDir
    const handler = mountApiHandler(service)
    const first = loadClientBundle(handler)
    await flush()

    // Initial state: default OFF (未脱敏) + inactive L1 visible across dock, selector, and dashboard; level buttons disabled
    let dockText = collectText(first.harness.getTree('dock')).join(' | ')
    let selText = collectText(first.harness.getTree('selector')).join(' | ')
    let dashText = collectText(first.harness.getTree('dashboard')).join(' | ')
    assert.equal(first.harness.getTree('dock').props['data-purge-enabled'], 'false')
    assert.match(dockText, /未脱敏/)
    assert.doesNotMatch(dockText, /已脱敏/)
    assert.match(selText, /未脱敏/)
    assert.doesNotMatch(selText, /脱敏 L/)
    assert.match(dashText, /未脱敏/)
    assert.doesNotMatch(dashText, /已脱敏/)

    let dockL3Btn = findNode(first.harness.getTree('dock'), (n) => n.props['data-purge-level-btn'] === 'L3')
    let dashPanel = findNode(first.harness.getTree('dashboard'), (n) => n.props['data-purge-panel'] === 'dashboard')
    let dashL3Btn = findNode(dashPanel, (n) => n.props['data-purge-level-btn'] === 'L3')
    assert.equal(dockL3Btn.props.disabled, true)
    assert.equal(dashL3Btn.props.disabled, true)
    await dockL3Btn.props.onClick()
    await flush()
    assert.equal(first.harness.getTree('dock').props['data-purge-level'], 'L1', 'Clicking disabled level button while OFF must be a no-op')

    // Toggle ON from chat input dock -> all 3 views immediately show 已脱敏 · L1 / 脱敏 L1 and enable level buttons
    const dockToggleBtn = findNode(first.harness.getTree('dock'), (n) => n.props['data-purge-toggle'] === 'dock')
    assert.ok(dockToggleBtn)
    await dockToggleBtn.props.onClick()
    await flush()

    dockText = collectText(first.harness.getTree('dock')).join(' | ')
    selText = collectText(first.harness.getTree('selector')).join(' | ')
    dashText = collectText(first.harness.getTree('dashboard')).join(' | ')
    assert.equal(first.harness.getTree('dock').props['data-purge-enabled'], 'true')
    assert.match(dockText, /已脱敏 · L1/)
    assert.match(selText, /脱敏 L1/)
    assert.match(dashText, /已脱敏 · L1/)

    // Switch level to L3 from sidebar dashboard -> chat dock & selector reflect L3 immediately
    dashPanel = findNode(first.harness.getTree('dashboard'), (n) => n.props['data-purge-panel'] === 'dashboard')
    assert.equal(dashPanel.props['data-purge-enabled'], 'true')
    dashL3Btn = findNode(dashPanel, (n) => n.props['data-purge-level-btn'] === 'L3')
    assert.ok(dashL3Btn)
    assert.equal(dashL3Btn.props.disabled, false)
    await dashL3Btn.props.onClick()
    await flush()

    assert.equal(first.harness.getTree('dock').props['data-purge-level'], 'L3')
    assert.equal(first.harness.getTree('dock').props['data-purge-enabled'], 'true')
    assert.match(collectText(first.harness.getTree('dock')).join(' | '), /已脱敏 · L3/)
    assert.match(collectText(first.harness.getTree('selector')).join(' | '), /脱敏 L3/)

    // Toggle OFF from sidebar dashboard -> all 3 views immediately show 未脱敏 and disable level buttons again
    let dashSwitch = findNode(first.harness.getTree('dashboard'), (n) => n.props['data-purge-toggle'] === 'dashboard')
    assert.ok(dashSwitch)
    await dashSwitch.props.onClick()
    await flush()

    dockText = collectText(first.harness.getTree('dock')).join(' | ')
    selText = collectText(first.harness.getTree('selector')).join(' | ')
    dashText = collectText(first.harness.getTree('dashboard')).join(' | ')
    assert.equal(first.harness.getTree('dock').props['data-purge-enabled'], 'false')
    assert.match(dockText, /未脱敏/)
    assert.doesNotMatch(dockText, /已脱敏/)
    assert.match(selText, /未脱敏/)
    assert.doesNotMatch(selText, /脱敏 L/)
    assert.match(dashText, /未脱敏/)
    assert.doesNotMatch(dashText, /已脱敏/)
    assert.equal(findNode(first.harness.getTree('dock'), (n) => n.props['data-purge-level-btn'] === 'L3').props.disabled, true)

    // Toggle ON from sidebar dashboard -> chat dock & selector immediately reflect 已脱敏 · L3
    dashSwitch = findNode(first.harness.getTree('dashboard'), (n) => n.props['data-purge-toggle'] === 'dashboard')
    await dashSwitch.props.onClick()
    await flush()

    dockText = collectText(first.harness.getTree('dock')).join(' | ')
    selText = collectText(first.harness.getTree('selector')).join(' | ')
    dashText = collectText(first.harness.getTree('dashboard')).join(' | ')
    assert.equal(first.harness.getTree('dock').props['data-purge-enabled'], 'true')
    assert.match(dockText, /已脱敏 · L3/)
    assert.match(selText, /脱敏 L3/)
    assert.match(dashText, /已脱敏 · L3/)

    first.harness.unmountAll()

    // Simulate full page reload + host service reload from disk
    reloadedService = createAntigravityService({ stateDir })
    const reloadedHandler = mountApiHandler(reloadedService)
    const second = loadClientBundle(reloadedHandler)
    await flush()

    assert.equal(second.harness.getTree('dock').props['data-purge-enabled'], 'true')
    assert.equal(second.harness.getTree('dock').props['data-purge-level'], 'L3')
    assert.match(collectText(second.harness.getTree('dock')).join(' | '), /已脱敏 · L3/)
    assert.match(collectText(second.harness.getTree('selector')).join(' | '), /脱敏 L3/)
    assert.match(collectText(second.harness.getTree('dashboard')).join(' | '), /已脱敏 · L3/)

    second.harness.unmountAll()
  } finally {
    globalThis.window = origWindow
    globalThis.fetch = origFetch
    await service?.dispose?.()
    await reloadedService?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
