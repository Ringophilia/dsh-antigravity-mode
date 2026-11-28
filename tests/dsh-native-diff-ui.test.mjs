import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAntigravityService } from '../lib/index.js'
import { registerHttpApi } from '../lib/http-api.js'
import { apply as applyPresetTools } from '../lib/preset-tools.js'

const pluginRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const fakeScript = resolve(fileURLToPath(new URL('./fake-agy.mjs', import.meta.url)))

function findChromiumBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
  ].filter(Boolean)
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return ''
}

function killBrowserTree(proc) {
  if (!proc || !proc.pid) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      return
    } catch { /* fallback */ }
  }
  try {
    if (!proc.killed) proc.kill('SIGKILL')
  } catch { /* ignore */ }
}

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
  mkdirSync(join(workspace, 'src'), { recursive: true })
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

function mountClientWithHandler(handler, sessionId, { primitives = null } = {}) {
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  globalThis.window = { location: { origin: 'http://127.0.0.1:3000' }, innerWidth: 1280, innerHeight: 800 }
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
    if (id === '@deepseek-ai/dsh-client-ui-primitives' && primitives) return primitives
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
  return { harness, bySlot }
}

test('DSH primitives useCodeHighlighter + languageForPath highlight step diffs and fall back cleanly when absent', { timeout: 20000 }, async () => {
  const origWindow = globalThis.window
  const origFetch = globalThis.fetch
  let harness = null
  try {
    const fakeHandler = async () => ({
      status: 200,
      text: JSON.stringify({
        ok: true,
        found: true,
        task_id: 't-hl',
        step_index: 2,
        step: {
          step_index: 2,
          path: 'C:/repo/src/app.js',
          rel_path: 'src/app.js',
          name: 'app.js',
          kind: 'edit',
          added: 1,
          removed: 1,
          isNew: false,
          isDeleted: false,
          hunks: [{
            oldStart: 1,
            oldCount: 2,
            newStart: 1,
            newCount: 2,
            header: '@@ -1,2 +1,2 @@',
            lines: [
              { type: 'del', oldLine: 1, newLine: null, text: 'const x = 1' },
              { type: 'add', oldLine: null, newLine: 1, text: 'const x = 2' },
              { type: 'ctx', oldLine: 2, newLine: 2, text: 'export default x' },
            ],
          }],
        },
      }),
    })
    const seenLanguages = []
    const primitivesStub = {
      languageForPath(p) { return p.endsWith('.js') ? 'javascript' : undefined },
      useCodeHighlighter(lang) {
        seenLanguages.push(lang)
        return (code) => code.split('\n').map((line) => [{ text: line, style: { color: 'var(--shiki-token-keyword)' } }])
      },
    }
    const mounted = mountClientWithHandler((req, res) => {
      void fakeHandler().then((r) => { res.writeHead(r.status); res.end(r.text) })
    }, 'sess-hl', { primitives: primitivesStub })
    harness = mounted.harness
    const runCardEntry = mounted.bySlot.get('tool.call.toolview').find((e) => e.spec.key === 'antigravity_run')
    harness.mount('card', runCardEntry.comp, {
      toolName: 'antigravity_run',
      phase: 'result',
      block: {
        kind: 'result',
        call: { args: { prompt: 'hl' } },
        content: [{
          type: 'text',
          text: JSON.stringify({
            task_id: 't-hl',
            status: 'completed',
            recent_steps: [
              { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', activity_kind: 'edit', action_label: 'Edited', target_label: 'src/app.js', diff: { added: 1, removed: 1 } },
            ],
          }),
        }],
      },
      ...runCardEntry.spec.inject('sess-hl'),
    })
    await flush()

    const row2 = findNode(harness.getTree('card'), (n) => n.props['data-step-row'] === '2')
    assert.ok(row2)
    await row2.props.onClick({ stopPropagation() {} })
    await flush()

    const panel2 = findNode(harness.getTree('card'), (n) => n.props['data-step-diff-panel'] === '2')
    assert.ok(panel2)
    const codeSpans = findAllNodes(panel2, (n) => n.props['data-diff-code'] !== undefined)
    assert.equal(codeSpans.length, 3)
    assert.ok(seenLanguages.includes('javascript'))
  } finally {
    globalThis.window = origWindow
    globalThis.fetch = origFetch
    harness?.unmountAll?.()
  }
})

test('ToolCard & Sidebar TasksPage share identical row-click diff behavior and remain reviewable after async completion & restart', { timeout: 25000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-diff-parity-'))
  const origWindow = globalThis.window
  const origFetch = globalThis.fetch
  let service = null
  let reloadedService = null
  let harness = null

  try {
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made
    writeFileSync(
      join(workspace, 'src', 'multi.js'),
      'const a = 1\nconst b = 2\nconst c1 = 3\nconst c2 = 4\nconst c3 = 5\nconst c4 = 6\nconst c5 = 7\nconst c6 = 8\nconst c7 = 9\nconst d = 4\nconst e = 5\n',
      'utf8',
    )
    writeFileSync(join(workspace, 'src', 'to-delete.js'), 'export const gone1 = 1\nexport const gone2 = 2\n', 'utf8')

    const registeredTools = new Map()
    applyPresetTools({
      tools: { register(t) { registeredTools.set(t.name, t) }, guard() { return () => {} } },
      systemPrompt: { context() { return () => {} } },
      get(k) { return k === 'antigravityMode' ? service : undefined },
    }, { defineTool: (d) => d })

    const exec = { agent: { session: { id: 'sess-parity', header: { cwd: workspace } } } }
    // Async dispatch (parsed.status === "running" inside historical tool block)
    const asyncStarted = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'MULTI_EDIT_DEMO: async card review',
      wait_seconds: 0,
    }, exec))
    assert.equal(asyncStarted.status, 'running')

    // Wait until backend task settles
    await registeredTools.get('antigravity_status').execute({ task_id: asyncStarted.task_id, wait_seconds: 10 }, exec)

    // Restart service from disk to verify persisted review
    await service.dispose()
    service = null
    reloadedService = createAntigravityService({ stateDir })
    const handler = mountApiHandler(reloadedService)

    const mounted = mountClientWithHandler(handler, 'sess-parity')
    harness = mounted.harness
    const runCardEntry = mounted.bySlot.get('tool.call.toolview').find((e) => e.spec.key === 'antigravity_run')
    const tasksEntry = mounted.bySlot.get('main').find((e) => e.spec.key === 'antigravity-tasks')

    // Mount ToolCard with original async "running" payload -> hydrates settled steps via getTask after restart
    harness.mount('card', runCardEntry.comp, {
      toolName: 'antigravity_run',
      phase: 'result',
      block: { kind: 'result', call: { args: { prompt: 'MULTI_EDIT_DEMO: async card review' } }, content: [{ type: 'text', text: JSON.stringify(asyncStarted) }] },
      ...runCardEntry.spec.inject('sess-parity'),
    })
    harness.mount('tasks', tasksEntry.comp, tasksEntry.spec.inject())
    await flush()

    // Open same task in Sidebar TasksPage
    findNode(harness.getTree('tasks'), (n) => n.props['data-task-list-row'] === asyncStarted.task_id).props.onClick()
    await flush()

    for (const viewId of ['card', 'tasks']) {
      const tree = harness.getTree(viewId)
      const feed = findNode(tree, (n) => n.props.className === 'dsh-agy-feed')
      assert.ok(feed, `${viewId}: expected feed`)
      assert.equal(findAllNodes(feed, (n) => n.props['data-step-diff-toggle'] !== undefined).length, 0)
      assert.equal(findAllNodes(feed, (n) => String(n.props.className || '').includes('dsh-agy-step-toggle')).length, 0)

      // Expand step 2 & step 3 separately by clicking rows
      await findNode(harness.getTree(viewId), (n) => n.props['data-step-row'] === '2').props.onClick({ stopPropagation() {} })
      await findNode(harness.getTree(viewId), (n) => n.props['data-step-row'] === '3').props.onClick({ stopPropagation() {} })
      await findNode(harness.getTree(viewId), (n) => n.props['data-step-row'] === '4').props.onClick({ stopPropagation() {} })
      await findNode(harness.getTree(viewId), (n) => n.props['data-step-row'] === '5').props.onClick({ stopPropagation() {} })
      await findNode(harness.getTree(viewId), (n) => n.props['data-step-row'] === '6').props.onClick({ stopPropagation() {} })
      await flush()

      const p2 = findNode(harness.getTree(viewId), (n) => n.props['data-step-diff-panel'] === '2')
      const p3 = findNode(harness.getTree(viewId), (n) => n.props['data-step-diff-panel'] === '3')
      const p4 = findNode(harness.getTree(viewId), (n) => n.props['data-step-diff-panel'] === '4')
      const p5 = findNode(harness.getTree(viewId), (n) => n.props['data-step-diff-panel'] === '5')
      const p6 = findNode(harness.getTree(viewId), (n) => n.props['data-step-diff-panel'] === '6')
      assert.ok(p2 && p3 && p4 && p5 && p6, `${viewId}: all step diff panels should open`)
      assert.equal(findAllNodes(p2, (n) => n.type === 'table').length, 0)
      assert.match(collectText(p2).join(' '), /const b = 200/)
      assert.equal(collectText(p2).join(' ').includes('const d = 400'), false)
      assert.match(collectText(p3).join(' '), /const d = 400/)
      assert.equal(collectText(p3).join(' ').includes('const b = 200'), false)
      assert.equal(findAllNodes(p4, (n) => typeof n.props['data-diff-line'] === 'string').every((l) => l.props['data-diff-line'] === 'add'), true)
      assert.equal(findAllNodes(p5, (n) => typeof n.props['data-diff-line'] === 'string').every((l) => l.props['data-diff-line'] === 'del'), true)
      assert.match(collectText(p6).join(' '), /该步骤无 diff 记录/)

      // Click step 2 again to collapse
      await findNode(harness.getTree(viewId), (n) => n.props['data-step-row'] === '2').props.onClick({ stopPropagation() {} })
      await flush()
      assert.equal(findNode(harness.getTree(viewId), (n) => n.props['data-step-diff-panel'] === '2'), null)
    }
  } finally {
    globalThis.window = origWindow
    globalThis.fetch = origFetch
    harness?.unmountAll?.()
    await service?.dispose?.()
    await reloadedService?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('Headless Chrome computed-style parity matches real DSH FileDiff across light/dark and wide/narrow viewports', { timeout: 30000 }, async (t) => {
  const browser = findChromiumBrowser()
  const dshThemeDir = join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'src', 'styles')
  const fileDiffCssPath = join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-client-ui-deliverables', 'src', 'client', 'FileDiff.module.css')
  if (!browser || !existsSync(join(dshThemeDir, 'design-platform.css')) || !existsSync(fileDiffCssPath)) {
    t.skip('Chromium/Edge or real DSH theme packages unavailable')
    return
  }

  const baseCss = readFileSync(join(dshThemeDir, 'base.css'), 'utf8')
  const gradCss = readFileSync(join(dshThemeDir, 'gradient-shadow-text.css'), 'utf8')
  const themeCss = readFileSync(join(dshThemeDir, 'design-platform.css'), 'utf8')
  const rawFileDiffCss = readFileSync(fileDiffCssPath, 'utf8')
  const scopedRefCss = rawFileDiffCss.replace(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g, '.dsh-ref-$1')
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')

  const scenarios = [
    { id: 'light-wide', width: 1280, height: 900, dark: false },
    { id: 'dark-wide', width: 1280, height: 900, dark: true },
    { id: 'light-narrow', width: 420, height: 900, dark: false },
    { id: 'dark-narrow', width: 420, height: 900, dark: true },
  ]

  const buildFrameHtml = (sc) => `<!doctype html><html><head><meta charset="utf-8"><style>
${baseCss}
${gradCss}
${themeCss}
#dsh-native-ref { border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-markdown-code-block); overflow: hidden; margin-bottom: 12px; }
${scopedRefCss}
html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); }
#wrap { padding: 12px; box-sizing: border-box; width: 100%; }
</style></head><body ${sc.dark ? 'data-ds-dark-theme=""' : ''}><div id="wrap">
<div id="dsh-native-ref">
  <div class="dsh-ref-body" data-review-view="unified">
    <section class="dsh-ref-hunk">
      <div class="dsh-ref-hunkHeader" data-diff-hunk-header="">@@ -4,3 +4,4 @@</div>
      <div class="dsh-ref-line dsh-ref-context" data-diff-line="context"><span class="dsh-ref-number">4</span><span class="dsh-ref-number">4</span><span class="dsh-ref-sign"> </span><span class="dsh-ref-text">export function demo() {</span></div>
      <div class="dsh-ref-line dsh-ref-del" data-diff-line="del"><span class="dsh-ref-number">5</span><span class="dsh-ref-number"></span><span class="dsh-ref-sign">-</span><span class="dsh-ref-text">  return "old"</span></div>
      <div class="dsh-ref-line dsh-ref-add" data-diff-line="add"><span class="dsh-ref-number"></span><span class="dsh-ref-number">5</span><span class="dsh-ref-sign">+</span><span class="dsh-ref-text">  return "new"</span></div>
    </section>
  </div>
</div>
<div id="plugin-card"></div>
</div>
<script>
const STEP_DIFF = { ok: true, found: true, task_id: 't-parity', step_index: 2, step: {
  step_index: 2, path: 'C:/repo/src/app.js', rel_path: 'src/app.js', name: 'app.js', kind: 'edit', added: 1, removed: 1, isNew: false, isDeleted: false,
  hunks: [{ oldStart: 4, oldCount: 3, newStart: 4, newCount: 3, header: '@@ -4,3 +4,3 @@', lines: [
    { type: 'ctx', oldLine: 4, newLine: 4, text: 'export function demo() {' },
    { type: 'del', oldLine: 5, newLine: null, text: '  return "old"' },
    { type: 'add', oldLine: null, newLine: 5, text: '  return "new"' },
  ]}]
}};
window.fetch = async () => ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(STEP_DIFF) });
window.setInterval = () => 1; window.clearInterval = () => {};
function appendDom(p, c) {
  if (c === null || c === undefined || typeof c === 'boolean') return;
  if (Array.isArray(c)) { for (const x of c) appendDom(p, x); return; }
  if (typeof c === 'string' || typeof c === 'number') { p.appendChild(document.createTextNode(String(c))); return; }
  p.appendChild(renderV(c));
}
function renderV(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return document.createComment('x');
  if (typeof v === 'string' || typeof v === 'number') return document.createTextNode(String(v));
  if (Array.isArray(v)) { const f = document.createDocumentFragment(); for (const x of v) appendDom(f, x); return f; }
  if (typeof v.type === 'function') return renderV(v.type(Object.assign({}, v.props, { children: v.children })));
  const svgTags = new Set(['svg', 'path', 'ellipse', 'circle', 'g', 'defs', 'linearGradient', 'stop', 'rect']);
  const el = svgTags.has(v.type) ? document.createElementNS('http://www.w3.org/2000/svg', v.type) : document.createElement(v.type);
  for (const [k, val] of Object.entries(v.props || {})) {
    if (k === 'children' || k === 'key' || k === 'ref' || val === undefined || val === null || val === false) continue;
    if (k === 'className') el.setAttribute('class', String(val));
    else if (k === 'style' && typeof val === 'object') Object.assign(el.style, val);
    else if (k.startsWith('on') && typeof val === 'function') el.addEventListener(k.slice(2).toLowerCase(), val);
    else el.setAttribute(k === 'stopColor' ? 'stop-color' : k === 'strokeWidth' ? 'stroke-width' : k === 'strokeOpacity' ? 'stroke-opacity' : k === 'strokeLinejoin' ? 'stroke-linejoin' : k === 'strokeLinecap' ? 'stroke-linecap' : k, val === true ? '' : String(val));
  }
  for (const c of (v.children || [])) appendDom(el, c);
  return el;
}
const st = { hooks: [], effects: [], subs: [], idx: 0, comp: null, props: null, el: null };
function rerender() {
  st.idx = 0; const tree = st.comp(st.props); st.el.innerHTML = ''; st.el.appendChild(renderV(tree));
  for (const e of st.effects) if (e && e.pending) { e.pending = false; e.fn(); }
}
const reactShim = {
  createElement: (t, p, ...c) => ({ type: t, props: p || {}, children: c }),
  useState(init) { const i = st.idx++; if (!(i in st.hooks)) st.hooks[i] = typeof init === 'function' ? init() : init; return [st.hooks[i], (v) => { st.hooks[i] = typeof v === 'function' ? v(st.hooks[i]) : v; queueMicrotask(rerender); }]; },
  useRef(init) { const i = st.idx++; if (!(i in st.hooks)) st.hooks[i] = { current: init }; return st.hooks[i]; },
  useCallback(fn) { return fn; },
  useEffect(fn, deps) { const i = st.idx++; if (!st.effects[i]) st.effects[i] = { fn, deps, pending: true }; },
  useSyncExternalStore(s, g) { return g(); },
};
let loaded = null; window.__ModuleLoader__ = { load(e) { loaded = e; } };
</script><script src="/client.js"></script><script type="module">
const ex = loaded.factory((id) => id === 'react' ? reactShim : { createPortal: (x) => x });
let cardEntry = null;
ex.apply({
  sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { s1: { projectionValues: { agentPreset: 'antigravity' } } } }) } },
  layout: { selectPanel: () => {} }, uiWorkspace: { startSession: () => {} },
  slots: { register: (s, c) => ({ spec: s, comp: c }), inject: (n, f) => { const r = f(); if (n === 'tool.call.toolview') cardEntry = [...r][0]; } },
});
st.comp = cardEntry.comp;
st.props = { toolName: 'antigravity_run', phase: 'result', sessionId: 's1', block: { kind: 'result', call: { args: { prompt: 'demo' } }, content: [{ type: 'text', text: JSON.stringify({
  task_id: 't-parity', status: 'completed', model: 'gemini-4-neon-xhigh', duration_seconds: 1.5, total_steps: 2,
  recent_steps: [
    { step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', activity_kind: 'analyze', action_label: 'Analyzed', target_label: 'src/app.js' },
    { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', activity_kind: 'edit', action_label: 'Edited', target_label: 'src/app.js', diff: { added: 1, removed: 1 } },
  ]
}) }] } };
st.el = document.getElementById('plugin-card');
rerender();
await new Promise((r) => setTimeout(r, 40));
document.querySelector('#plugin-card [data-step-row="2"]').click();
for (let i = 0; i < 4; i++) { await new Promise((r) => setTimeout(r, 30)); rerender(); }
const pick = (sel) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  const cs = getComputedStyle(el);
  return { bg: cs.backgroundColor, color: cs.color, boxShadow: cs.boxShadow };
};
const panel = document.querySelector('#plugin-card [data-step-diff-panel="2"]');
window.parent.postMessage({ type: 'parity', data: {
  id: ${JSON.stringify(sc.id)},
  overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  panelOverflow: panel ? panel.scrollWidth > panel.clientWidth + 1 : true,
  refAdd: pick('#dsh-native-ref .dsh-ref-add'),
  refAddNum: pick('#dsh-native-ref .dsh-ref-add .dsh-ref-number:first-child'),
  refAddSign: pick('#dsh-native-ref .dsh-ref-add .dsh-ref-sign'),
  refDel: pick('#dsh-native-ref .dsh-ref-del'),
  refDelNum: pick('#dsh-native-ref .dsh-ref-del .dsh-ref-number:first-child'),
  refDelSign: pick('#dsh-native-ref .dsh-ref-del .dsh-ref-sign'),
  refCtxText: pick('#dsh-native-ref .dsh-ref-context .dsh-ref-text'),
  plgAdd: pick('#plugin-card .dsh-agy-filediff-add'),
  plgAddNum: pick('#plugin-card .dsh-agy-filediff-add .dsh-agy-filediff-number:first-child'),
  plgAddSign: pick('#plugin-card .dsh-agy-filediff-add .dsh-agy-filediff-sign'),
  plgDel: pick('#plugin-card .dsh-agy-filediff-del'),
  plgDelNum: pick('#plugin-card .dsh-agy-filediff-del .dsh-agy-filediff-number:first-child'),
  plgDelSign: pick('#plugin-card .dsh-agy-filediff-del .dsh-agy-filediff-sign'),
  plgCtxText: pick('#plugin-card .dsh-agy-filediff-context .dsh-agy-filediff-text'),
}}, '*');
</script></body></html>`

  let resolveReport
  let rejectReport
  const reportPromise = new Promise((res, rej) => { resolveReport = res; rejectReport = rej })
  const server = http.createServer((req, res) => {
    const urlPath = String(req.url || '/')
    if (urlPath === '/client.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(clientCode); return }
    if (urlPath === '/report' && req.method === 'POST') {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => { res.writeHead(200); res.end('ok'); try { resolveReport(JSON.parse(body)) } catch (e) { rejectReport(e) } })
      return
    }
    const m = urlPath.match(/^\/frame\/([a-z-]+)$/)
    if (m) {
      const sc = scenarios.find((s) => s.id === m[1])
      if (!sc) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(buildFrameHtml(sc)); return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><body><script>
const ids = ${JSON.stringify(scenarios.map((s) => s.id))}; const map = new Map(); let sent = false;
window.addEventListener('message', (ev) => {
  if (ev.data?.type === 'parity') { map.set(ev.data.data.id, ev.data.data); if (!sent && map.size >= ids.length) { sent = true; fetch('/report', { method: 'POST', body: JSON.stringify(ids.map((id) => map.get(id))) }); } }
});</script>${scenarios.map((s) => `<iframe src="/frame/${s.id}" style="width:${s.width}px;height:${s.height}px;border:0"></iframe>`).join('')}</body></html>`)
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-parity-chrome-'))
  let proc = null
  let timer = null
  try {
    const { port } = server.address()
    const exitP = new Promise((r) => {
      proc = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${userDataDir}`, '--window-size=1400,960', `http://127.0.0.1:${port}/`], { stdio: 'ignore' })
      proc.on('close', r)
    })
    timer = setTimeout(() => rejectReport(new Error('Parity browser timed out')), 20000)
    const results = await reportPromise
    clearTimeout(timer); timer = null
    killBrowserTree(proc); await exitP

    for (const r of results) {
      assert.equal(r.overflow, false, `${r.id}: horizontal overflow detected`)
      assert.equal(r.panelOverflow, false, `${r.id}: panel horizontal overflow detected`)
      assert.deepEqual(r.plgAdd, r.refAdd, `${r.id}: add row style must match native DSH FileDiff`)
      assert.deepEqual(r.plgAddNum, r.refAddNum, `${r.id}: add gutter style must match native DSH FileDiff`)
      assert.deepEqual(r.plgAddSign, r.refAddSign, `${r.id}: add sign style must match native DSH FileDiff`)
      assert.deepEqual(r.plgDel, r.refDel, `${r.id}: del row style must match native DSH FileDiff`)
      assert.deepEqual(r.plgDelNum, r.refDelNum, `${r.id}: del gutter style must match native DSH FileDiff`)
      assert.deepEqual(r.plgDelSign, r.refDelSign, `${r.id}: del sign style must match native DSH FileDiff`)
      assert.equal(r.plgCtxText.color, r.refCtxText.color, `${r.id}: context text color must match native DSH FileDiff`)
    }
  } finally {
    if (timer) clearTimeout(timer)
    killBrowserTree(proc)
    server.close()
    try { rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }) } catch { /* ignore */ }
  }
})
