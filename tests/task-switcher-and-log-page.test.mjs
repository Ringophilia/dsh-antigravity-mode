import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAntigravityService } from '../lib/index.js'
import { registerHttpApi } from '../lib/http-api.js'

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

async function waitFor(predicate, timeoutMs = 5000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

function mountClientBundle(handler, sessionId, { openFileSpy } = {}) {
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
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
  const selectedPanels = []
  const bySlot = new Map()
  exports.apply({
    sessions: {
      list: {
        subscribe: () => () => {},
        getSnapshot: () => ({ byId: { [sessionId]: { projectionValues: { agentPreset: 'antigravity' } } } }),
      },
    },
    layout: { selectPanel: (id) => selectedPanels.push(id) },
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
  const tasksEntry = bySlot.get('main').find((e) => e.spec.key === 'antigravity-tasks')
  const tasksSidebarEntry = bySlot.get('sidebar.panellist').find((e) => e.spec.id === 'antigravity-tasks')
  harness.mount('dock', dockEntry.comp, dockEntry.spec.inject(sessionId))
  harness.mount('tasks', tasksEntry.comp, { ...tasksEntry.spec.inject(), ...(openFileSpy ? { openFile: openFileSpy } : {}) })
  return { harness, bySlot, selectedPanels, tasksSidebarEntry }
}

test('AntigravityModeDock concurrent task switcher defaults to latest started, pins selection, follows steps/files/cancel, supports follow-latest & collapse', { timeout: 25000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-switcher-'))
  const origUnique = process.env.FAKE_AGY_UNIQUE_CONV
  const origWindow = globalThis.window
  const origFetch = globalThis.fetch
  let service = null
  let harness = null

  try {
    process.env.FAKE_AGY_UNIQUE_CONV = '1'
    const made = makeService(dir)
    service = made.service
    const { workspace } = made
    const sessionId = 'sess-sw'
    writeFileSync(join(workspace, 'src', 'first.js'), 'export const a = 1\n', 'utf8')
    writeFileSync(join(workspace, 'src', 'second.js'), 'export const b = 1\n', 'utf8')
    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { maxConcurrentTasks: 2 },
    })

    const t1 = await service.runner.startTask({ prompt: 'EDIT_FILE:src/first.js:8000:ONE', workspace, dshSessionId: sessionId, newConversation: true, waitSeconds: 0 })
    await waitFor(() => (service.runner.getTaskSnapshot({ taskId: t1.task_id })?.total_steps || 0) >= 1, 5000)
    const t2 = await service.runner.startTask({ prompt: 'EDIT_FILE:src/second.js:8000:TWO', workspace, dshSessionId: sessionId, newConversation: true, waitSeconds: 0 })
    const t3 = await service.runner.startTask({ prompt: 'SLEEP:8 queued three', workspace, dshSessionId: sessionId, newConversation: true, waitSeconds: 0 })
    // Wait until t2 emits step 1 (read_file)
    await waitFor(() => (service.runner.getTaskSnapshot({ taskId: t2.task_id })?.total_steps || 0) >= 1, 5000)

    const handler = mountApiHandler(service)
    const mounted = mountClientBundle(handler, sessionId)
    harness = mounted.harness
    await flush()

    // Switcher visible with 3 tabs; each item shows status, model, elapsed, step count, short id
    const switcher = findNode(harness.getTree('dock'), (n) => n.props['data-agy-task-switcher'] === 'true')
    assert.ok(switcher)
    const tabs = findAllNodes(switcher, (n) => typeof n.props['data-task-switch'] === 'string')
    assert.equal(tabs.length, 3)
    const t1Tab = tabs.find((n) => n.props['data-task-switch'] === t1.task_id)
    const t3Tab = tabs.find((n) => n.props['data-task-switch'] === t3.task_id)
    assert.match(collectText(t1Tab).join(' '), /运行/)
    assert.match(collectText(t1Tab).join(' '), /步/)
    assert.match(collectText(t1Tab).join(' '), new RegExp(t1.task_id.slice(0, 8)))
    assert.match(collectText(t3Tab).join(' '), /排队#1/)

    // Default selects latest started task (t2)
    let dockEl = findNode(harness.getTree('dock'), (n) => n.props.className === 'dsh-agy-mode-dock')
    assert.equal(dockEl.props['data-selected-task'], t2.task_id)
    assert.equal(dockEl.props['data-pinned-task'], '')

    // Manually select t1 -> pins t1; steps & cancel button follow t1
    t1Tab.props.onClick()
    await flush()
    dockEl = findNode(harness.getTree('dock'), (n) => n.props.className === 'dsh-agy-mode-dock')
    assert.equal(dockEl.props['data-selected-task'], t1.task_id)
    assert.equal(dockEl.props['data-pinned-task'], t1.task_id)
    assert.match(collectText(findNode(dockEl, (n) => n.props.className === 'dsh-agy-dock-steps')).join(' '), /src\/first\.js/)
    const cancelBtn = findNode(dockEl, (n) => typeof n.props['data-cancel-task'] === 'string')
    assert.equal(cancelBtn.props['data-cancel-task'], t1.task_id)

    // Raise concurrency limit and start a 4th & 5th task -> pinned t1 stays selected (NOT auto-switched away!)
    service.configStore.updateConfig({ scope: 'session', sessionId, patch: { maxConcurrentTasks: 4 } })
    const t4 = await service.runner.startTask({ prompt: 'SLEEP:8 fourth', workspace, dshSessionId: sessionId, newConversation: true, waitSeconds: 0 })
    const t5 = await service.runner.startTask({ prompt: 'SLEEP:8 fifth', workspace, dshSessionId: sessionId, newConversation: true, waitSeconds: 0 })
    await mounted.harness.getTree('dock')
    // Trigger dock refresh via bus load
    const stateRes = await callApi(handler, { op: 'state', sessionId, lightweight: true })
    assert.ok(stateRes.json.activeTasks.length >= 4)
    // Click refresh/re-poll by toggling collapse then verifying pinned t1 wasn't replaced when state refreshed
    const followBtnBefore = findNode(harness.getTree('dock'), (n) => n.props['data-agy-follow-latest'] === 'true')
    assert.ok(followBtnBefore)

    // Wait for the dock's poll cycle to pick up t4 & t5
    await waitFor(async () => {
      await flush()
      return findAllNodes(harness.getTree('dock'), (n) => typeof n.props['data-task-switch'] === 'string').length >= 5
    }, 5000, 60)
    dockEl = findNode(harness.getTree('dock'), (n) => n.props.className === 'dsh-agy-mode-dock')
    assert.equal(dockEl.props['data-selected-task'], t1.task_id, 'Pinned task must not be auto-switched when newer tasks start')
    assert.equal(dockEl.props['data-pinned-task'], t1.task_id)

    // Collapse switcher when >= 4 tasks
    const collapseBtn = findNode(dockEl, (n) => n.props['data-agy-switcher-collapse'] === 'true')
    assert.ok(collapseBtn)
    collapseBtn.props.onClick()
    await flush()
    assert.ok(findNode(harness.getTree('dock'), (n) => n.props.className === 'dsh-agy-dock-switcher-summary'))
    findNode(harness.getTree('dock'), (n) => n.props['data-agy-switcher-collapse'] === 'true').props.onClick()
    await flush()

    // Click "跟随最新" -> switches to latest started task (t5)
    findNode(harness.getTree('dock'), (n) => n.props['data-agy-follow-latest'] === 'true').props.onClick()
    await flush()
    dockEl = findNode(harness.getTree('dock'), (n) => n.props.className === 'dsh-agy-mode-dock')
    assert.equal(dockEl.props['data-pinned-task'], '')
    assert.equal(dockEl.props['data-selected-task'], t5.task_id)

    // Pin t1 again, then cancel t1 from dock -> auto-unpins cleanly!
    const t1TabAgain = findAllNodes(harness.getTree('dock'), (n) => n.props['data-task-switch'] === t1.task_id)[0]
    t1TabAgain.props.onClick()
    await flush()
    const cancelT1Btn = findNode(harness.getTree('dock'), (n) => n.props['data-cancel-task'] === t1.task_id)
    assert.ok(cancelT1Btn)
    await cancelT1Btn.props.onClick()
    await flush()
    dockEl = findNode(harness.getTree('dock'), (n) => n.props.className === 'dsh-agy-mode-dock')
    assert.equal(dockEl.props['data-pinned-task'], '', 'Auto-unpins when pinned task ends')
    assert.notEqual(dockEl.props['data-selected-task'], t1.task_id)

    // Clean up remaining active tasks
    await Promise.all([t2, t3, t4, t5].map((t) => service.runner.cancelTask({ taskId: t.task_id })))
  } finally {
    if (origUnique === undefined) delete process.env.FAKE_AGY_UNIQUE_CONV
    else process.env.FAKE_AGY_UNIQUE_CONV = origUnique
    globalThis.window = origWindow
    globalThis.fetch = origFetch
    harness?.unmountAll?.()
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('AntigravityTasksPage lists active & historical tasks, filters by status/time/search, opens detail timeline, live refreshes, shows queue pos, opens output file, and cancels', { timeout: 25000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tasks-page-'))
  const origUnique = process.env.FAKE_AGY_UNIQUE_CONV
  const origWindow = globalThis.window
  const origFetch = globalThis.fetch
  let service = null
  let harness = null

  try {
    process.env.FAKE_AGY_UNIQUE_CONV = '1'
    const made = makeService(dir)
    service = made.service
    const { workspace } = made
    const sessionId = 'sess-tp'
    service.configStore.updateConfig({ scope: 'session', sessionId, patch: { maxConcurrentTasks: 1 } })
    writeFileSync(
      join(workspace, 'src', 'multi.js'),
      'const a = 1\nconst b = 2\nconst c1 = 3\nconst c2 = 4\nconst c3 = 5\nconst c4 = 6\nconst c5 = 7\nconst c6 = 8\nconst c7 = 9\nconst d = 4\nconst e = 5\n',
      'utf8',
    )

    // Historical completed task
    const doneTask = await service.runner.startTask({ prompt: 'MULTI_EDIT_DEMO: historical alpha', workspace, dshSessionId: sessionId, newConversation: true, waitSeconds: 10 })
    assert.equal(doneTask.status, 'completed')

    // Synthetic older historical failed task (3 days ago) to verify time filters
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600_000).toISOString()
    service.runner.tasks.set('task-old-fail', {
      task_id: 'task-old-fail',
      dsh_session_id: sessionId,
      workspace,
      prompt_preview: 'Legacy beta failure 3d ago',
      permission_mode: 'yolo',
      model: 'gemini-4-neon-high',
      status: 'failed',
      error: 'boom',
      file_changes: [{ rel_path: 'src/old.js', added: 2, removed: 1 }],
      steps: [{ step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'read_file', action_label: 'Analyzed', target_label: 'src/old.js' }],
      created_at: threeDaysAgo,
      updated_at: threeDaysAgo,
      completed_at: threeDaysAgo,
      duration_seconds: 4.5,
    })

    // Running + Queued live tasks
    const liveRun = await service.runner.startTask({ prompt: 'EDIT_FILE:src/multi.js:10000:LIVE', workspace, dshSessionId: sessionId, newConversation: true, waitSeconds: 0 })
    const liveQueued = await service.runner.startTask({ prompt: 'SLEEP:10 queued gamma', workspace, dshSessionId: sessionId, newConversation: true, waitSeconds: 0 })
    assert.equal(liveRun.status, 'running')
    assert.equal(liveQueued.status, 'queued')
    await waitFor(() => (service.runner.getTaskSnapshot({ taskId: liveRun.task_id })?.total_steps || 0) >= 1, 5000)

    const openedFiles = []
    const handler = mountApiHandler(service)
    const mounted = mountClientBundle(handler, sessionId, { openFileSpy: (p) => openedFiles.push(p) })
    harness = mounted.harness
    await flush()

    assert.equal(mounted.tasksSidebarEntry.spec.id, 'antigravity-tasks')
    assert.equal(mounted.tasksSidebarEntry.spec.label(), 'Antigravity 任务')

    // List renders all 4 tasks with status, model, duration, steps, file summary
    const rows = findAllNodes(harness.getTree('tasks'), (n) => typeof n.props['data-task-list-row'] === 'string')
    assert.equal(rows.length, 4)
    const doneRowText = collectText(rows.find((r) => r.props['data-task-list-row'] === doneTask.task_id)).join(' ')
    assert.match(doneRowText, /已完成/)
    assert.match(doneRowText, /步/)
    assert.match(doneRowText, /文件/)

    // Filter by status: completed -> 1 row
    findNode(harness.getTree('tasks'), (n) => n.props['data-status-filter'] === 'completed').props.onClick()
    await flush()
    assert.equal(findAllNodes(harness.getTree('tasks'), (n) => typeof n.props['data-task-list-row'] === 'string').length, 1)

    // Filter by status: all + time: 24h -> excludes task-old-fail (3 rows)
    findNode(harness.getTree('tasks'), (n) => n.props['data-status-filter'] === 'all').props.onClick()
    findNode(harness.getTree('tasks'), (n) => n.props['data-time-filter'] === '24h').props.onClick()
    await flush()
    const rows24h = findAllNodes(harness.getTree('tasks'), (n) => typeof n.props['data-task-list-row'] === 'string')
    assert.equal(rows24h.some((r) => r.props['data-task-list-row'] === 'task-old-fail'), false)
    assert.equal(rows24h.length, 3)

    // Filter by time: 7d -> includes task-old-fail (4 rows)
    findNode(harness.getTree('tasks'), (n) => n.props['data-time-filter'] === '7d').props.onClick()
    await flush()
    assert.equal(findAllNodes(harness.getTree('tasks'), (n) => typeof n.props['data-task-list-row'] === 'string').length, 4)

    // Search by summary and by task id
    const searchInput = findNode(harness.getTree('tasks'), (n) => n.props['data-tasks-search'] === 'true')
    searchInput.props.onChange({ target: { value: 'gamma' } })
    await flush()
    let searchRows = findAllNodes(harness.getTree('tasks'), (n) => typeof n.props['data-task-list-row'] === 'string')
    assert.equal(searchRows.length, 1)
    assert.equal(searchRows[0].props['data-task-list-row'], liveQueued.task_id)

    searchInput.props.onChange({ target: { value: doneTask.task_id.slice(0, 8) } })
    await flush()
    searchRows = findAllNodes(harness.getTree('tasks'), (n) => typeof n.props['data-task-list-row'] === 'string')
    assert.equal(searchRows.length, 1)
    assert.equal(searchRows[0].props['data-task-list-row'], doneTask.task_id)

    // Reset search & open completed task detail -> full timeline, open full output file, expand step diff
    searchInput.props.onChange({ target: { value: '' } })
    await flush()
    findNode(harness.getTree('tasks'), (n) => n.props['data-task-list-row'] === doneTask.task_id).props.onClick()
    await flush()

    assert.ok(findNode(harness.getTree('tasks'), (n) => n.props['data-task-detail'] === doneTask.task_id))
    assert.ok(findNode(harness.getTree('tasks'), (n) => n.props['data-task-timeline'] === 'true'))
    await findNode(harness.getTree('tasks'), (n) => n.props['data-open-output-file'] === 'true').props.onClick()
    await flush()
    const outViewer = findNode(harness.getTree('tasks'), (n) => n.props['data-output-file-viewer'] === 'true')
    assert.ok(outViewer)
    assert.match(collectText(outViewer).join(' '), /Antigravity Task/)
    assert.ok(openedFiles.some((p) => p.includes(doneTask.task_id)))

    // Verify no standalone diff button in task detail timeline
    const timelineFeed = findNode(harness.getTree('tasks'), (n) => n.props.className === 'dsh-agy-feed')
    assert.ok(timelineFeed)
    assert.equal(findAllNodes(timelineFeed, (n) => n.props['data-step-diff-toggle'] !== undefined).length, 0)
    assert.equal(findAllNodes(timelineFeed, (n) => String(n.props.className || '').includes('dsh-agy-step-toggle')).length, 0)

    // Expand step 2 & step 3 directly by clicking the rows themselves inside detail timeline
    await findNode(harness.getTree('tasks'), (n) => n.props['data-step-row'] === '2').props.onClick({ stopPropagation() {} })
    await findNode(harness.getTree('tasks'), (n) => n.props['data-step-row'] === '3').props.onClick({ stopPropagation() {} })
    await flush()
    const stepPanel2 = findNode(harness.getTree('tasks'), (n) => n.props['data-step-diff-panel'] === '2')
    const stepPanel3 = findNode(harness.getTree('tasks'), (n) => n.props['data-step-diff-panel'] === '3')
    assert.ok(stepPanel2 && stepPanel3)
    assert.equal(stepPanel2.props['data-diff-renderer'], 'dsh-filediff')
    assert.equal(findAllNodes(stepPanel2, (n) => n.type === 'table').length, 0)
    assert.match(collectText(stepPanel2).join(' '), /const b = 200/)
    assert.equal(collectText(stepPanel2).join(' ').includes('const d = 400'), false)
    assert.match(collectText(stepPanel3).join(' '), /const d = 400/)
    assert.equal(collectText(stepPanel3).join(' ').includes('const b = 200'), false)

    // Click step 2 row again -> collapses step 2
    await findNode(harness.getTree('tasks'), (n) => n.props['data-step-row'] === '2').props.onClick({ stopPropagation() {} })
    await flush()
    assert.equal(findNode(harness.getTree('tasks'), (n) => n.props['data-step-diff-panel'] === '2'), null)

    // Back to list & open queued task -> displays queue position, then cancel
    findNode(harness.getTree('tasks'), (n) => n.props['data-task-detail-back'] === 'true').props.onClick()
    await flush()
    findNode(harness.getTree('tasks'), (n) => n.props['data-task-list-row'] === liveQueued.task_id).props.onClick()
    await flush()
    const qBanner = findNode(harness.getTree('tasks'), (n) => n.props['data-task-queue-info'] === 'true')
    assert.ok(qBanner)
    assert.match(collectText(qBanner).join(' '), /第 1 位/)
    await findNode(harness.getTree('tasks'), (n) => n.props['data-task-detail-cancel'] === 'true').props.onClick()
    await flush()
    assert.match(collectText(harness.getTree('tasks')).join(' '), /已中止/)

    // Open running task -> verify live refresh and cancel from detail view
    findNode(harness.getTree('tasks'), (n) => n.props['data-task-detail-back'] === 'true').props.onClick()
    await flush()
    findNode(harness.getTree('tasks'), (n) => n.props['data-task-list-row'] === liveRun.task_id).props.onClick()
    await flush()
    assert.match(collectText(harness.getTree('tasks')).join(' '), /实时刷新中/)
    await findNode(harness.getTree('tasks'), (n) => n.props['data-task-detail-cancel'] === 'true').props.onClick()
    await flush()
    assert.match(collectText(harness.getTree('tasks')).join(' '), /已中止/)
  } finally {
    if (origUnique === undefined) delete process.env.FAKE_AGY_UNIQUE_CONV
    else process.env.FAKE_AGY_UNIQUE_CONV = origUnique
    globalThis.window = origWindow
    globalThis.fetch = origFetch
    harness?.unmountAll?.()
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
