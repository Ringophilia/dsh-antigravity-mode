import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TaskActivityTracker } from '../lib/activity-tracker.js'
import { createAntigravityService } from '../lib/index.js'
import { registerHttpApi } from '../lib/http-api.js'
import { apply as applyPresetTools } from '../lib/preset-tools.js'
import { createStreamState, parseNdjsonLine } from '../lib/stream-parser.js'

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

test('TaskActivityTracker does not fabricate whole-file new diff on baseline-less edit without params', () => {
  const ws = mkdtempSync(join(tmpdir(), 'dsh-step-nodiff-'))
  try {
    const file = join(ws, 'unknown.js')
    writeFileSync(file, 'line1\nline2\nline3\n', 'utf8')
    const state = createStreamState('conv-nd')
    const tracker = new TaskActivityTracker(ws)
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'edit_file',
        tool_info: { name: 'edit_file', parameters: { Path: file } },
      },
    }), state, 100, tracker)
    assert.equal(tracker.getStepDiff(1), null)
    assert.equal(state.stepsByIndex.get(1).has_diff, undefined)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('step-level diff tracks edit, create, delete, separate edits to same file, post-restart review, and missing-diff notice', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-step-diff-'))
  const origWindow = globalThis.window
  const origFetch = globalThis.fetch
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  let service = null
  let reloadedService = null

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

    const exec = { agent: { session: { id: 'sess-stepdiff', header: { cwd: workspace } } } }
    const completed = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'MULTI_EDIT_DEMO: apply separate edits',
      wait: true,
    }, exec))
    assert.equal(completed.status, 'completed')

    // Reload service from disk to verify completed tasks remain reviewable after restart
    await service.dispose()
    service = null
    reloadedService = createAntigravityService({ stateDir })
    const handler = mountApiHandler(reloadedService)

    // Step 2 (first edit on src/multi.js) shows ONLY edit #1
    const s2Res = await callApi(handler, { op: 'readStepDiff', taskId: completed.task_id, stepIndex: 2 })
    assert.equal(s2Res.status, 200)
    assert.equal(s2Res.json.found, true)
    assert.equal(s2Res.json.step.kind, 'edit')
    const s2Lines = s2Res.json.step.hunks.flatMap((hk) => hk.lines)
    assert.equal(s2Lines.some((l) => l.type === 'del' && l.text === 'const b = 2'), true)
    assert.equal(s2Lines.some((l) => l.type === 'add' && l.text === 'const b = 200'), true)
    assert.equal(s2Lines.some((l) => l.text.includes('400')), false, 'Step 2 must NOT include step 3 changes')

    // Step 3 (second edit on src/multi.js) shows ONLY edit #2
    const s3Res = await callApi(handler, { op: 'readStepDiff', taskId: completed.task_id, stepIndex: 3 })
    assert.equal(s3Res.status, 200)
    assert.equal(s3Res.json.found, true)
    assert.equal(s3Res.json.step.kind, 'edit')
    const s3Lines = s3Res.json.step.hunks.flatMap((hk) => hk.lines)
    assert.equal(s3Lines.some((l) => l.type === 'del' && l.text === 'const d = 4'), true)
    assert.equal(s3Lines.some((l) => l.type === 'add' && l.text === 'const d = 400'), true)
    assert.equal(s3Lines.some((l) => l.type === 'add' && l.text === 'const d2 = 401'), true)
    assert.equal(s3Lines.some((l) => l.type === 'del' && l.text === 'const b = 2'), false, 'Step 3 must NOT repeat step 2 changes')

    // Step 4 (create) -> whole file green (all add)
    const s4Res = await callApi(handler, { op: 'readStepDiff', taskId: completed.task_id, stepIndex: 4 })
    assert.equal(s4Res.json.found, true)
    assert.equal(s4Res.json.step.kind, 'create')
    assert.equal(s4Res.json.step.isNew, true)
    assert.equal(s4Res.json.step.hunks[0].lines.every((l) => l.type === 'add' && l.oldLine === null), true)

    // Step 5 (delete) -> whole file red (all del)
    const s5Res = await callApi(handler, { op: 'readStepDiff', taskId: completed.task_id, stepIndex: 5 })
    assert.equal(s5Res.json.found, true)
    assert.equal(s5Res.json.step.kind, 'delete')
    assert.equal(s5Res.json.step.isDeleted, true)
    assert.equal(s5Res.json.step.hunks[0].lines.every((l) => l.type === 'del' && l.newLine === null), true)

    // Step 6 (binary edit without diff) -> explicit no_diff notice
    const s6Res = await callApi(handler, { op: 'readStepDiff', taskId: completed.task_id, stepIndex: 6 })
    assert.equal(s6Res.status, 200)
    assert.equal(s6Res.json.found, false)
    assert.equal(s6Res.json.no_diff, true)
    assert.equal(s6Res.json.message, '该步骤无 diff 记录')

    // Cumulative file diff still aggregates initial-to-final across steps 2 & 3
    const cumRes = await callApi(handler, { op: 'readDiff', taskId: completed.task_id, filePath: 'src/multi.js' })
    assert.equal(cumRes.status, 200)
    const cumText = cumRes.json.file.hunks.flatMap((hk) => hk.lines.map((l) => l.text)).join('\n')
    assert.match(cumText, /const b = 200/)
    assert.match(cumText, /const d = 400/)

    // Mount AntigravityToolCard in UI after restart and expand step diffs interactively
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
      throw new Error(`Unexpected require: ${id}`)
    })
    const bySlot = new Map()
    exports.apply({
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { 'sess-stepdiff': { projectionValues: { agentPreset: 'antigravity' } } } }) } },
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

    const runCardEntry = bySlot.get('tool.call.toolview').find((e) => e.spec.key === 'antigravity_run')
    harness.mount('card', runCardEntry.comp, {
      toolName: 'antigravity_run',
      phase: 'result',
      block: { kind: 'result', call: { args: { prompt: 'MULTI_EDIT_DEMO' } }, content: [{ type: 'text', text: JSON.stringify(completed) }] },
      ...runCardEntry.spec.inject('sess-stepdiff'),
    })
    await flush()

    // Verify NO standalone diff button exists inside the activity feed
    const feed = findNode(harness.getTree('card'), (n) => n.props.className === 'dsh-agy-feed')
    assert.ok(feed)
    assert.equal(findAllNodes(feed, (n) => n.props['data-step-diff-toggle'] !== undefined).length, 0)
    assert.equal(findAllNodes(feed, (n) => String(n.props.className || '').includes('dsh-agy-step-toggle')).length, 0)
    const feedBtns = findAllNodes(feed, (n) => n.type === 'button')
    assert.equal(
      feedBtns.some((b) => b.props['data-step-expandable'] !== 'true' && /差异|\bdiff\b/i.test(collectText(b).join(' '))),
      false,
      'Must not render any standalone 差异/diff button in step rows',
    )

    // Non-mutation row (Ran) is not step-diff expandable; expand all steps so Analyzed (step 1) is also visible
    const row7 = findNode(harness.getTree('card'), (n) => n.props['data-step-row'] === '7')
    assert.ok(row7)
    assert.equal(row7.props['data-step-expandable'], 'false')
    const showAllBtn = findNode(feed, (n) => n.type === 'button' && /展开全部/.test(collectText(n).join(' ')))
    if (showAllBtn) {
      showAllBtn.props.onClick()
      await flush()
    }
    const row1 = findNode(harness.getTree('card'), (n) => n.props['data-step-row'] === '1')
    assert.ok(row1)
    assert.equal(row1.props['data-step-expandable'], 'false')

    // Expand step 2 and step 3 independently by clicking the step rows themselves
    const row2 = findNode(harness.getTree('card'), (n) => n.props['data-step-row'] === '2')
    const row3 = findNode(harness.getTree('card'), (n) => n.props['data-step-row'] === '3')
    assert.ok(row2 && row3)
    assert.equal(row2.props['data-step-expandable'], 'true')
    assert.equal(row3.props['data-step-expandable'], 'true')
    await row2.props.onClick({ stopPropagation() {} })
    await row3.props.onClick({ stopPropagation() {} })
    await flush()

    const panel2 = findNode(harness.getTree('card'), (n) => n.props['data-step-diff-panel'] === '2')
    const panel3 = findNode(harness.getTree('card'), (n) => n.props['data-step-diff-panel'] === '3')
    assert.ok(panel2 && panel3)
    assert.equal(panel2.props['data-diff-renderer'], 'dsh-filediff')
    assert.equal(panel3.props['data-diff-renderer'], 'dsh-filediff')
    // Native FileDiff DOM: zero <table>/<tr>/<td>, uses unified review view + hunk sections + line divs
    assert.equal(findAllNodes(panel2, (n) => n.type === 'table' || n.type === 'tr' || n.type === 'td').length, 0)
    assert.ok(findNode(panel2, (n) => n.props['data-review-view'] === 'unified'))
    assert.ok(findNode(panel2, (n) => n.type === 'section' && n.props.className === 'dsh-agy-filediff-hunk'))
    assert.ok(findNode(panel2, (n) => n.props['data-diff-hunk-header'] !== undefined))
    const p2Line0 = findNode(panel2, (n) => typeof n.props['data-diff-line'] === 'string')
    assert.ok(p2Line0)
    assert.equal(findAllNodes(p2Line0, (n) => n.props.className === 'dsh-agy-filediff-number').length, 2)
    assert.ok(findNode(p2Line0, (n) => n.props.className === 'dsh-agy-filediff-sign'))
    assert.ok(findNode(p2Line0, (n) => n.props.className === 'dsh-agy-filediff-text'))

    const p2Text = collectText(panel2).join('\n')
    const p3Text = collectText(panel3).join('\n')
    assert.match(p2Text, /const b = 200/)
    assert.equal(p2Text.includes('const d = 400'), false)
    assert.match(p3Text, /const d = 400/)
    assert.equal(p3Text.includes('const b = 200'), false)

    // Click step 2 row again -> collapses step 2 while keeping step 3 open
    const row2Open = findNode(harness.getTree('card'), (n) => n.props['data-step-row'] === '2')
    assert.equal(row2Open.props['aria-expanded'], 'true')
    await row2Open.props.onClick({ stopPropagation() {} })
    await flush()
    assert.equal(findNode(harness.getTree('card'), (n) => n.props['data-step-diff-panel'] === '2'), null)
    assert.equal(findNode(harness.getTree('card'), (n) => n.props['data-step-row'] === '2').props['aria-expanded'], 'false')
    assert.ok(findNode(harness.getTree('card'), (n) => n.props['data-step-diff-panel'] === '3'))

    // Expand step 4 (Created) -> whole file green (all add lines)
    const row4 = findNode(harness.getTree('card'), (n) => n.props['data-step-row'] === '4')
    assert.ok(row4)
    await row4.props.onClick({ stopPropagation() {} })
    await flush()
    const panel4 = findNode(harness.getTree('card'), (n) => n.props['data-step-diff-panel'] === '4')
    assert.ok(panel4)
    assert.ok(findNode(panel4, (n) => n.props['data-diff-note'] === 'metadata'))
    const p4Lines = findAllNodes(panel4, (n) => typeof n.props['data-diff-line'] === 'string')
    assert.ok(p4Lines.length >= 1)
    assert.equal(p4Lines.every((l) => l.props['data-diff-line'] === 'add' && l.props['data-old-line'] === ''), true)

    // Expand step 5 (Deleted) -> whole file red (all del lines)
    const row5 = findNode(harness.getTree('card'), (n) => n.props['data-step-row'] === '5')
    assert.ok(row5)
    await row5.props.onClick({ stopPropagation() {} })
    await flush()
    const panel5 = findNode(harness.getTree('card'), (n) => n.props['data-step-diff-panel'] === '5')
    assert.ok(panel5)
    assert.ok(findNode(panel5, (n) => n.props['data-diff-note'] === 'metadata'))
    const p5Lines = findAllNodes(panel5, (n) => typeof n.props['data-diff-line'] === 'string')
    assert.ok(p5Lines.length >= 1)
    assert.equal(p5Lines.every((l) => l.props['data-diff-line'] === 'del' && l.props['data-new-line'] === ''), true)

    // Expand step 6 (no diff) -> shows explicit notice without full file fallback
    const row6 = findNode(harness.getTree('card'), (n) => n.props['data-step-row'] === '6')
    assert.ok(row6)
    await row6.props.onClick({ stopPropagation() {} })
    await flush()
    const panel6 = findNode(harness.getTree('card'), (n) => n.props['data-step-diff-panel'] === '6')
    assert.ok(panel6)
    assert.match(collectText(panel6).join(' '), /该步骤无 diff 记录/)
    assert.ok(findNode(panel6, (n) => n.props['data-step-diff-empty'] === 'true'))
    assert.equal(findAllNodes(panel6, (n) => typeof n.props['data-diff-line'] === 'string').length, 0)
    harness.unmountAll()
  } finally {
    globalThis.window = origWindow
    globalThis.fetch = origFetch
    await service?.dispose?.()
    await reloadedService?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('persisted step diffs redact real secrets/entities when purge is ON, and stay session-only when purge is OFF', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-step-diff-sec-'))
  let service = null
  let reloaded = null

  try {
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made

    // 1) Purge ON (mirror=false) editing real file with secret & org glossary
    const secretVal = 'sk-live-DIFFSECRET12345678'
    const orgVal = 'Acme Holdings'
    const secFile = join(workspace, 'src', 'secret_cfg.js')
    writeFileSync(secFile, `export const org = "${orgVal}"\nexport const oldVal = 2\n`, 'utf8')
    // Drive a task via purge.delegate with purge ON and a real edit
    service.configStore.updateConfig({
      scope: 'session',
      sessionId: 'sess-redacted-diff',
      patch: { purge: { enabled: true, level: 'L1', mirror: false } },
    })
    // Also place secret inside src/app.js via EDIT_FILE
    writeFileSync(join(workspace, 'src', 'app.js'), `export const org = "${orgVal}"\nexport const key = "${secretVal}"\n`, 'utf8')
    const delOn = await service.purge.delegate({
      goal: `Update ${orgVal} config: EDIT_FILE:src/app.js:30:${secretVal}`,
      workspace,
      dshSessionId: 'sess-redacted-diff',
      glossary: [`${orgVal}:org`],
      scout: false,
      mirror: false,
      waitSeconds: 10,
    })
    assert.equal(delOn.status, 'completed')
    const onTaskId = delOn.results[0].task_id
    const diffPath = join(stateDir, 'diffs', `${onTaskId}.json`)
    assert.equal(existsSync(diffPath), true)
    const persistedDiffRaw = readFileSync(diffPath, 'utf8')
    assert.equal(persistedDiffRaw.includes(secretVal), false, 'Persisted diff must not leak unredacted secret')
    assert.equal(persistedDiffRaw.includes(orgVal), false, 'Persisted diff must not leak glossary org entity')
    const tasksRaw = readFileSync(join(stateDir, 'tasks.json'), 'utf8')
    assert.equal(tasksRaw.includes(secretVal), false)
    assert.equal(tasksRaw.includes(orgVal), false)

    // 2) Purge OFF direct (mask_persistence: true) -> step diff visible in-memory only, absent after restart
    service.configStore.updateConfig({
      scope: 'session',
      sessionId: 'sess-unredacted-diff',
      patch: { purge: { enabled: false } },
    })
    writeFileSync(join(workspace, 'src', 'multi.js'), 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\n', 'utf8')
    const offSecret = 'UNREDACTED_DIRECT_TOKEN_8888'
    const delOff = await service.purge.delegate({
      goal: `MULTI_EDIT_DEMO: ${offSecret}`,
      workspace,
      dshSessionId: 'sess-unredacted-diff',
      scout: false,
      waitSeconds: 10,
    })
    assert.equal(delOff.status, 'completed')
    const offTaskId = delOff.results[0].task_id
    assert.equal(existsSync(join(stateDir, 'diffs', `${offTaskId}.json`)), false)

    // Visible during live process session
    const liveStep2 = service.readStepDiff(offTaskId, 2)
    assert.equal(liveStep2.ok, true)
    assert.equal(liveStep2.step.kind, 'edit')

    // Absent after restart (only in-memory)
    await service.dispose()
    service = null
    reloaded = createAntigravityService({ stateDir })
    const afterRestartStep2 = reloaded.readStepDiff(offTaskId, 2)
    assert.equal(afterRestartStep2.ok, false)
    assert.equal(afterRestartStep2.no_diff, true)
    assert.equal(afterRestartStep2.error, '该步骤无 diff 记录')
  } finally {
    await service?.dispose?.()
    await reloaded?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
