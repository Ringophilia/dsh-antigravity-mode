import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeUnifiedDiff } from '../lib/diff-engine.js'
import { TaskActivityTracker } from '../lib/activity-tracker.js'
import { createStreamState, parseNdjsonLine } from '../lib/stream-parser.js'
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
    updateProps(id, nextProps) {
      const inst = components.get(id)
      inst.props = nextProps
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

function setupLiveDemoFiles(workspace) {
  writeFileSync(
    join(workspace, 'src', 'app.js'),
    [
      'const header = "start"',
      'const keep1 = 1',
      'const keep2 = 2',
      'const keep3 = 3',
      'const keep4 = 4',
      'const keep5 = 5',
      'const oldVal = 2',
      'const keep6 = 6',
      'const keep7 = 7',
      'const keep8 = 8',
      'const keep9 = 9',
      'const footer = "end"',
      '',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(join(workspace, 'src', 'obsolete.js'), 'export const oldA = 1\nexport const oldB = 2\n', 'utf8')
}

test('computeUnifiedDiff generates line-level hunks with context, whole-new green, whole-deleted red, and cumulative edits', { timeout: 15000 }, () => {
  const before = ['l1', 'l2', 'l3', 'l4', 'oldA', 'l6', 'l7', 'l8', 'l9'].join('\n') + '\n'
  const after = ['l1', 'l2', 'l3', 'l4', 'newA', 'newB', 'l6', 'l7', 'l8', 'l9'].join('\n') + '\n'
  const modDiff = computeUnifiedDiff(before, after, { context: 2 })
  assert.equal(modDiff.added, 2)
  assert.equal(modDiff.removed, 1)
  assert.equal(modDiff.hunks.length, 1)
  assert.equal(modDiff.hunks[0].lines.some((l) => l.type === 'del' && l.oldLine === 5 && l.text === 'oldA'), true)
  assert.equal(modDiff.hunks[0].lines.some((l) => l.type === 'add' && l.newLine === 5 && l.text === 'newA'), true)
  assert.equal(modDiff.hunks[0].lines.some((l) => l.type === 'ctx' && l.text === 'l3'), true)
  assert.equal(modDiff.hunks[0].lines.some((l) => l.type === 'ctx' && l.text === 'l1'), false)

  const newDiff = computeUnifiedDiff(null, 'a\nb\n')
  assert.equal(newDiff.isNew, true)
  assert.equal(newDiff.hunks[0].lines.every((l) => l.type === 'add' && l.oldLine === null), true)
  assert.equal(newDiff.hunks[0].lines.length, 2)

  const delDiff = computeUnifiedDiff('x\ny\nz\n', null)
  assert.equal(delDiff.isDeleted, true)
  assert.equal(delDiff.hunks[0].lines.every((l) => l.type === 'del' && l.newLine === null), true)
  assert.equal(delDiff.hunks[0].lines.length, 3)

  // Cumulative multi-edit tracking retains initial baseline across multiple steps
  const ws = mkdtempSync(join(tmpdir(), 'dsh-diff-cum-'))
  try {
    const file = join(ws, 'm.js')
    writeFileSync(file, 'line1\nline2\nline3\n', 'utf8')
    const state = createStreamState('c1')
    const tracker = new TaskActivityTracker(ws)
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: file } } },
    }), state, 100, tracker)
    writeFileSync(file, 'line1\nline2_v1\nline3\n', 'utf8')
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: file } } },
    }), state, 100, tracker)
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: file } } },
    }), state, 100, tracker)
    writeFileSync(file, 'line1\nline2_v2\nline3\nline4\n', 'utf8')
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: file } } },
    }), state, 100, tracker)
    const cum = tracker.getFileDiff('m.js')
    assert.ok(cum)
    assert.equal(cum.added, 2)
    assert.equal(cum.removed, 1)
    assert.equal(cum.hunks[0].lines.some((l) => l.type === 'del' && l.text === 'line2'), true)
    assert.equal(cum.hunks[0].lines.some((l) => l.type === 'add' && l.text === 'line2_v2'), true)
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('live progress streams incrementally before task completion, default status is instant, and diff viewer works live and after reload', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-live-ui-'))
  const origWindow = globalThis.window
  const origFetch = globalThis.fetch
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  let service = null
  let reloadedService = null

  try {
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made
    setupLiveDemoFiles(workspace)
    const handler = mountApiHandler(service)

    const registeredTools = new Map()
    applyPresetTools({
      tools: { register(t) { registeredTools.set(t.name, t) }, guard() { return () => {} } },
      systemPrompt: { context() { return () => {} } },
      get(k) { return k === 'antigravityMode' ? service : undefined },
    }, { defineTool: (d) => d })

    const exec = { agent: { session: { id: 'sess-live', header: { cwd: workspace } } } }
    await service.runner.getModels()

    // 1) Start task with wait_seconds: 0 -> returns immediately with status=running
    const started = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'LIVE_DEMO: update files',
      wait_seconds: 0,
    }, exec))
    assert.equal(started.status, 'running')

    // 2) Observe intermediate step counts increasing while task is STILL running,
    //    and verify default antigravity_status returns immediately without blocking
    const t0 = Date.now()
    const instantSnap = JSON.parse(await registeredTools.get('antigravity_status').execute({
      task_id: started.task_id,
    }, exec))
    const instantElapsed = Date.now() - t0
    assert.ok(instantElapsed < 500, `Expected instant status (<500ms), got ${instantElapsed}ms`)
    assert.equal(instantSnap.task_id, started.task_id)

    const observedCounts = []
    for (let i = 0; i < 35; i += 1) {
      const stateRes = await callApi(handler, { op: 'state', sessionId: 'sess-live', lightweight: true })
      const active = stateRes.json.activeTask
      if (active && active.status === 'running') {
        observedCounts.push(active.total_steps || 0)
        if ((active.total_steps || 0) >= 2) break
      } else if (observedCounts.length > 0 || stateRes.json.lastTask?.status === 'completed') {
        break
      }
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.ok(observedCounts.some((n) => n >= 1 && n < 7), `Expected intermediate running steps before finish, saw ${JSON.stringify(observedCounts)}`)

    // 4) Mount UI bundle while running & observe Dock, ToolCard, and Dashboard live card
    globalThis.window = {
      location: { origin: 'http://127.0.0.1:3000' },
      innerWidth: 1280,
      innerHeight: 800,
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
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { 'sess-live': { projectionValues: { agentPreset: 'antigravity' } } } }) } },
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
    const dashEntry = bySlot.get('main')[0]
    const runToolEntry = bySlot.get('tool.call.toolview').find((e) => e.spec.key === 'antigravity_run')
    const statusToolEntry = bySlot.get('tool.call.toolview').find((e) => e.spec.key === 'antigravity_status')

    harness.mount('dock', dockEntry.comp, dockEntry.spec.inject('sess-live'))
    harness.mount('dashboard', dashEntry.comp, dashEntry.spec.inject())
    harness.mount('run-card', runToolEntry.comp, {
      toolName: 'antigravity_run',
      phase: 'preparing',
      block: { args: { prompt: 'LIVE_DEMO: update files' } },
      ...runToolEntry.spec.inject('sess-live'),
    })
    harness.mount('status-card', statusToolEntry.comp, {
      toolName: 'antigravity_status',
      phase: 'result',
      block: { kind: 'result', call: { args: { task_id: started.task_id } }, content: [{ type: 'text', text: JSON.stringify(instantSnap) }] },
      ...statusToolEntry.spec.inject('sess-live'),
    })

    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 20))
    const liveCardInDash = findNode(harness.getTree('dashboard'), (n) => n.props['data-task-id'] === started.task_id)
    assert.ok(liveCardInDash || collectText(harness.getTree('dock')).join(' ').includes('Analyzed') || collectText(harness.getTree('run-card')).join(' ').includes('Analyzed'))

    // 5) Explicit wait_seconds > 0 blocks until completion while state polling stays responsive
    const blockingWaitPromise = registeredTools.get('antigravity_status').execute({
      task_id: started.task_id,
      wait_seconds: 8,
    }, exec)
    const stateDuringWait = await callApi(handler, { op: 'state', sessionId: 'sess-live', lightweight: true })
    assert.equal(stateDuringWait.status, 200)
    const completed = JSON.parse(await blockingWaitPromise)
    assert.equal(completed.status, 'completed')
    assert.ok(completed.total_steps >= 6)

    // Update tool card with completed result & inspect red/green diff viewer
    harness.updateProps('run-card', {
      toolName: 'antigravity_run',
      phase: 'result',
      block: { kind: 'result', call: { args: { prompt: 'LIVE_DEMO: update files' } }, content: [{ type: 'text', text: JSON.stringify(completed) }] },
      ...runToolEntry.spec.inject('sess-live'),
    })
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 15))

    const chips = findAllNodes(harness.getTree('run-card'), (n) => typeof n.props['data-diff-chip'] === 'string')
    assert.equal(chips.length, 3, 'Expected modified, created, and deleted file chips')

    // Click modified file -> renders line-level add/del/ctx diff lines, NOT whole raw file
    const appChip = chips.find((c) => c.props['data-diff-chip'].includes('app.js'))
    await appChip.props.onClick({ stopPropagation() {} })
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 15))
    const diffViewer = findNode(harness.getTree('run-card'), (n) => n.props['data-diff-viewer'] === 'true')
    assert.ok(diffViewer)
    const diffLines = findAllNodes(diffViewer, (n) => typeof n.props['data-diff-line'] === 'string')
    assert.ok(diffLines.some((l) => l.props['data-diff-line'] === 'del'))
    assert.ok(diffLines.some((l) => l.props['data-diff-line'] === 'add'))
    assert.ok(diffLines.some((l) => l.props['data-diff-line'] === 'ctx'))
    assert.equal(collectText(diffViewer).join('\n').includes('const header = "start"'), false, 'Should show hunks with limited context rather than full file')

    // Click created file -> whole file green (all lines add)
    const createdChip = chips.find((c) => c.props['data-diff-chip'].includes('created.js'))
    await createdChip.props.onClick({ stopPropagation() {} })
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 15))
    const createdViewer = findNode(harness.getTree('run-card'), (n) => n.props['data-diff-viewer'] === 'true')
    const createdLines = findAllNodes(createdViewer, (n) => typeof n.props['data-diff-line'] === 'string')
    assert.equal(createdLines.length, 2)
    assert.equal(createdLines.every((l) => l.props['data-diff-line'] === 'add'), true)

    // Click deleted file -> whole file red (all lines del)
    const deletedChip = chips.find((c) => c.props['data-diff-chip'].includes('obsolete.js'))
    await deletedChip.props.onClick({ stopPropagation() {} })
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 15))
    const deletedViewer = findNode(harness.getTree('run-card'), (n) => n.props['data-diff-viewer'] === 'true')
    const deletedLines = findAllNodes(deletedViewer, (n) => typeof n.props['data-diff-line'] === 'string')
    assert.equal(deletedLines.length, 2)
    assert.equal(deletedLines.every((l) => l.props['data-diff-line'] === 'del'), true)

    harness.unmountAll()

    // 6) Diff & historical steps persist across service restart
    reloadedService = createAntigravityService({ stateDir })
    const reloadedHandler = mountApiHandler(reloadedService)
    const persistedDiff = await callApi(reloadedHandler, { op: 'readDiff', taskId: completed.task_id, filePath: 'src/app.js' })
    assert.equal(persistedDiff.status, 200)
    assert.equal(persistedDiff.json.ok, true)
    assert.equal(persistedDiff.json.file.added, 2)
    assert.equal(persistedDiff.json.file.removed, 1)

    const reloadedState = await callApi(reloadedHandler, { op: 'state', sessionId: 'sess-live', lightweight: true })
    assert.ok(reloadedState.json.lastTask)
    assert.ok(reloadedState.json.lastTask.recent_steps.length >= 6)
  } finally {
    globalThis.window = origWindow
    globalThis.fetch = origFetch
    await service?.dispose?.()
    await reloadedService?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('unredacted mask_persistence tasks never write diffs or plaintext to disk', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-diff-privacy-'))
  let service = null
  try {
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made
    setupLiveDemoFiles(workspace)
    service.configStore.updateConfig({
      scope: 'session',
      sessionId: 'sess-mask',
      patch: { purge: { enabled: false } },
    })

    const secret = 'SUPER_SECRET_TOKEN_XYZ_999'
    const res = await service.purge.delegate({
      goal: `LIVE_DEMO: inspect ${secret}`,
      workspace,
      dshSessionId: 'sess-mask',
      scout: false,
      waitSeconds: 10,
    })
    assert.equal(res.status, 'completed')
    const taskId = res.results[0].task_id

    // No diffs/<task_id>.json on disk for masked task
    const diffsDir = join(stateDir, 'diffs')
    const diffFiles = existsSync(diffsDir) ? readdirSync(diffsDir) : []
    assert.equal(diffFiles.includes(`${taskId}.json`), false)

    // In-memory readDiff still works during current process
    const memDiff = service.readDiff(taskId, 'src/app.js')
    assert.equal(memDiff.ok, true)

    // No plaintext secret in tasks.json, outputs, or purge run logs
    const checkNoSecret = (p) => {
      if (existsSync(p)) assert.equal(readFileSync(p, 'utf8').includes(secret), false, `Secret leaked to ${p}`)
    }
    checkNoSecret(join(stateDir, 'tasks.json'))
    checkNoSecret(join(stateDir, 'outputs', `${taskId}.md`))
    checkNoSecret(join(stateDir, 'purge', 'runs', res.run_id, 'run.json'))
    checkNoSecret(join(stateDir, 'purge', 'runs', res.run_id, 'events.ndjson'))
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
