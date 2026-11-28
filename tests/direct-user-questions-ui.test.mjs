/**
 * Unit, persona/prompt, config/HTTP API, and built client UI tests for direct
 * Antigravity-to-user question pass-through.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildAntigravitySystemContext } from '../lib/delegation-policy.js'
import { registerHttpApi } from '../lib/http-api.js'
import { createAntigravityService } from '../lib/index.js'
import { encodeAcpElicitationAnswer, parseAcpElicitationSchema } from '../lib/question-bridge.js'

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

function walkVNode(node, visitor) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walkVNode(item, visitor)
    return
  }
  visitor(node)
  if (node.props && node.props.children !== undefined) {
    walkVNode(node.props.children, visitor)
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkVNode(child, visitor)
  }
}

function collectText(node) {
  const parts = []
  const visit = (n) => {
    if (n === null || n === undefined || typeof n === 'boolean') return
    if (typeof n === 'string' || typeof n === 'number') {
      parts.push(String(n))
      return
    }
    if (Array.isArray(n)) {
      for (const item of n) visit(item)
      return
    }
    if (typeof n === 'object') {
      if (n.props && n.props.children !== undefined) visit(n.props.children)
      if (Array.isArray(n.children)) visit(n.children)
    }
  }
  visit(node)
  return parts.join(' ')
}

function findNode(root, predicate) {
  let found = null
  walkVNode(root, (n) => {
    if (!found && predicate(n)) found = n
  })
  return found
}

function findNodes(root, predicate) {
  const list = []
  walkVNode(root, (n) => {
    if (predicate(n)) list.push(n)
  })
  return list
}

function createStatefulHarness() {
  let active = null
  let activeEffectQueue = null
  let activeStates = null

  const createHookState = (path) => ({
    path,
    hooks: [],
    effects: [],
    cleanups: [],
    pendingEffects: [],
    hookIdx: 0,
    childCounter: 0,
  })

  const createReactStub = () => ({
    createElement: (type, props, ...children) => {
      if (typeof type === 'function' && active && activeStates) {
        const parent = active
        const cIdx = parent.childCounter++
        const path = `${parent.path}.${cIdx}`
        let childState = activeStates.get(path)
        if (!childState) {
          childState = createHookState(path)
          activeStates.set(path, childState)
        }
        childState.hookIdx = 0
        childState.childCounter = 0
        childState.pendingEffects = []
        active = childState
        try {
          return type({ ...(props || {}), ...(children.length ? { children } : {}) })
        } finally {
          if (activeEffectQueue) {
            for (const eff of childState.pendingEffects) {
              activeEffectQueue.push({ state: childState, eff })
            }
          }
          active = parent
        }
      }
      return { type, props: props || {}, children }
    },
    useSyncExternalStore: (_sub, snap) => snap(),
    useState: (init) => {
      const ctx = active
      const i = ctx.hookIdx++
      if (!(i in ctx.hooks)) {
        ctx.hooks[i] = typeof init === 'function' ? init() : init
      }
      const setVal = (next) => {
        ctx.hooks[i] = typeof next === 'function' ? next(ctx.hooks[i]) : next
      }
      return [ctx.hooks[i], setVal]
    },
    useRef: (init) => {
      const ctx = active
      const i = ctx.hookIdx++
      if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }
      return ctx.hooks[i]
    },
    useCallback: (fn) => fn,
    useEffect: (fn, deps) => {
      const ctx = active
      const i = ctx.hookIdx++
      const prev = ctx.effects[i]
      const changed = !prev || !Array.isArray(deps) || deps.length !== prev.deps?.length
        || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))
      if (changed) {
        ctx.pendingEffects.push({ i, fn, deps })
      }
    },
  })

  const mount = (comp, initialProps) => {
    const rootState = createHookState('0')
    const states = new Map([['0', rootState]])
    let pendingBatches = []
    let latestProps = initialProps
    const render = (propsOverride = latestProps) => {
      latestProps = propsOverride
      rootState.hookIdx = 0
      rootState.childCounter = 0
      rootState.pendingEffects = []
      pendingBatches = []
      active = rootState
      activeStates = states
      activeEffectQueue = pendingBatches
      try {
        return comp(latestProps)
      } finally {
        for (const eff of rootState.pendingEffects) {
          pendingBatches.push({ state: rootState, eff })
        }
        active = null
        activeStates = null
        activeEffectQueue = null
      }
    }
    const flushEffects = async () => {
      const list = pendingBatches.splice(0)
      for (const { state: st, eff } of list) {
        if (typeof st.cleanups[eff.i] === 'function') {
          try { st.cleanups[eff.i]() } catch { /* ignore */ }
        }
        st.effects[eff.i] = { deps: eff.deps }
        st.cleanups[eff.i] = eff.fn()
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    const unmount = () => {
      for (const st of states.values()) {
        for (const cleanup of st.cleanups) {
          if (typeof cleanup === 'function') {
            try { cleanup() } catch { /* ignore */ }
          }
        }
      }
    }
    return { render, flushEffects, unmount, state: rootState }
  }

  return { createReactStub, mount }
}

test('parseAcpElicitationSchema and encodeAcpElicitationAnswer handle all question types and Purge codecs', () => {
  const schemaParams = {
    message: 'Check for SecretCorp (recommended)',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: {
          type: 'string',
          title: 'Deploy target for [[ORG_1]]?',
          oneOf: [
            { const: 'staging', title: '[[ORG_1]] Staging (Recommended)' },
            { const: 'prod', title: 'Production' },
          ],
        },
        q1_other: { type: 'string', title: 'Custom target' },
        q2: {
          type: 'array',
          title: 'Select modules',
          items: {
            anyOf: [
              { const: 'web', title: 'Web' },
              { const: 'api', title: 'API' },
            ],
          },
        },
        q2_other: { type: 'string', title: 'Other module' },
        q3: {
          type: 'string',
          title: 'Custom tag name',
        },
      },
    },
  }

  const rehydrateText = (s) => String(s).replaceAll('[[ORG_1]]', 'SecretCorp')
  const redactText = (s) => String(s).replaceAll('SecretCorp', '[[ORG_1]]')

  const parsedSingleTask = parseAcpElicitationSchema(schemaParams, null, {
    rehydrateText,
    header: 'Antigravity 提问',
  })
  assert.equal(parsedSingleTask.uiQuestions.length, 3)
  assert.equal(parsedSingleTask.uiQuestions[0].header, 'Antigravity 提问')
  assert.equal(parsedSingleTask.uiQuestions[0].question, 'Deploy target for SecretCorp?')
  assert.equal(parsedSingleTask.uiQuestions[0].options[0].label, 'SecretCorp Staging (Recommended)')
  assert.equal(parsedSingleTask.uiQuestions[0].multiSelect, false)
  assert.equal(parsedSingleTask.uiQuestions[0].allowCustom, true)

  assert.equal(parsedSingleTask.uiQuestions[1].multiSelect, true)
  assert.equal(parsedSingleTask.uiQuestions[1].allowCustom, true)

  assert.equal(parsedSingleTask.uiQuestions[2].options, undefined)
  assert.equal(parsedSingleTask.uiQuestions[2].allowCustom, true)

  const parsedMultiTask = parseAcpElicitationSchema(schemaParams, null, {
    rehydrateText,
    header: 'Antigravity 提问 · #abcd12',
  })
  assert.equal(parsedMultiTask.uiQuestions[0].header, 'Antigravity 提问 · #abcd12')

  // Answer with option + custom redacted text + optionless + multi-select
  const encoded = encodeAcpElicitationAnswer(parsedSingleTask, {
    answers: [
      { id: 'q1', selected: ['SecretCorp Staging (Recommended)'], custom: 'Canary for SecretCorp' },
      { id: 'q2', selected: ['Web', 'API'], custom: '' },
      { id: 'q3', selected: [], custom: 'v1.3-SecretCorp' },
    ],
  }, { redactText })
  assert.equal(encoded.outcome, 'answered')
  assert.equal(encoded.acpResult.action, 'accept')
  assert.equal(encoded.acpResult.content.q1, undefined)
  assert.equal(encoded.acpResult.content.q1_other, 'Canary for [[ORG_1]]')
  assert.deepEqual(encoded.acpResult.content.q2, ['web', 'api'])
  assert.equal(encoded.acpResult.content.q3, 'v1.3-[[ORG_1]]')

  // Partial skip still submits accepted fields
  const partial = encodeAcpElicitationAnswer(parsedSingleTask, {
    answers: [
      { id: 'q1', selected: ['Production'] },
    ],
  })
  assert.equal(partial.outcome, 'answered')
  assert.equal(partial.acpResult.action, 'accept')
  assert.equal(partial.acpResult.content.q1, 'prod')
  assert.ok(partial.summaryItems.some((s) => s.answer === '(跳过)'))

  // Full skip declines cleanly
  const skipped = encodeAcpElicitationAnswer(parsedSingleTask, { answers: [] })
  assert.equal(skipped.outcome, 'skipped')
  assert.deepEqual(skipped.acpResult, { action: 'decline' })
})

test('cordis.patch.yml and delegation-policy forbid DeepSeek from paraphrasing or answering questions', async () => {
  const rawPatch = readFileSync(join(pluginRoot, 'cordis.patch.yml'), 'utf8')
  assert.match(rawPatch, /将原问题原样交给用户本人回答/)
  assert.match(rawPatch, /严禁.*(?:改写|转述|代答)/)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-q-policy-'))
  let svc = null
  try {
    svc = createAntigravityService({ stateDir: dir })
    const fakeCtx = { get: (k) => (k === 'antigravityMode' ? svc : undefined) }
    const promptCtx = buildAntigravitySystemContext(fakeCtx, { scope: {} }, () => 'sess-policy')
    assert.match(promptCtx, /提问直达用户：已开启/)
    assert.match(promptCtx, /不经 DeepSeek 转述或代答/)
    assert.match(promptCtx, /必须原样转给用户本人，严禁改写或代答/)
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('HTTP API persists interactiveQuestions config and handles answerQuestion/skipQuestion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-q-http-'))
  let svc = null
  try {
    svc = createAntigravityService({ stateDir: dir })
    svc.configStore.updateConfig({
      scope: 'global',
      patch: { cliPath: makeFakeBinary(dir), autoClashProxy: false },
    })
    let handler = null
    registerHttpApi({
      webServer: {
        register: (spec) => {
          handler = spec.handler
          return () => {}
        },
      },
    }, svc)
    assert.equal(typeof handler, 'function')

    const callApi = async (bodyObj) => {
      const req = new EventEmitter()
      req.method = 'POST'
      req.socket = { remoteAddress: '127.0.0.1' }
      req.headers = { host: '127.0.0.1' }
      let status = 0
      let rawOut = ''
      const res = {
        writeHead: (code) => { status = code },
        end: (txt) => { rawOut = String(txt || '') },
      }
      const p = handler(req, res)
      req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'))
      req.emit('end')
      await p
      return { status, body: JSON.parse(rawOut) }
    }

    const s0 = await callApi({ op: 'state', sessionId: 'sess-http-1' })
    assert.equal(s0.status, 200)
    assert.equal(s0.body.effective.interactiveQuestions, true)
    assert.equal(svc.questionBridge.hasRecentHttpClient(), true)

    const updSession = await callApi({
      op: 'updateConfig',
      scope: 'session',
      sessionId: 'sess-http-1',
      patch: { interactiveQuestions: false },
    })
    assert.equal(updSession.body.effective.interactiveQuestions, false)
    assert.equal(svc.configStore.getSessionConfig('sess-http-1').interactiveQuestions, false)
    assert.equal(svc.configStore.getSessionConfig('sess-http-other').interactiveQuestions, true)

    const updGlobal = await callApi({
      op: 'updateConfig',
      scope: 'global',
      sessionId: 'sess-http-2',
      patch: { interactiveQuestions: false },
    })
    assert.equal(updGlobal.body.defaults.interactiveQuestions, false)
    assert.equal(updGlobal.body.effective.interactiveQuestions, false)

    // Re-open with a fresh ConfigStore via new service on same dir to verify persistence
    await svc.dispose()
    svc = createAntigravityService({ stateDir: dir })
    assert.equal(svc.configStore.getDefaults().interactiveQuestions, false)
    assert.equal(svc.configStore.getSessionConfig('sess-http-1').interactiveQuestions, false)
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('built lib/client.js renders QuestionCard, ModeDock hint/card, TasksDetail card, Selector & Dashboard toggles without jargon', async () => {
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  const harness = createStatefulHarness()
  const reactStub = harness.createReactStub()

  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevFetch = globalThis.fetch
  const apiCalls = []

  const pendingQTemplate = {
    question_id: 'q-ui-1',
    task_id: 'task-ui-1',
    session_id: 'sess-ui-1',
    status: 'waiting',
    channel: 'http',
    count: 1,
    created_at: '2026-11-29T00:00:00Z',
    questions: [
      {
        id: 'q1',
        header: 'Antigravity 提问',
        question: 'Select release target?',
        multiSelect: false,
        allowCustom: true,
        options: [
          { label: 'Staging (Recommended)', description: 'Safe canary' },
          { label: 'Production' },
        ],
      },
    ],
  }

  let currentChannel = 'http'
  const buildStatePayload = () => {
    const pq = { ...pendingQTemplate, channel: currentChannel }
    const task = {
      task_id: 'task-ui-1',
      dsh_session_id: 'sess-ui-1',
      status: 'running',
      model: 'gemini-4-neon-high',
      prompt_preview: 'Run deployment check',
      created_at: '2026-11-29T00:00:00Z',
      pending_question: pq,
      recent_steps: [],
      file_changes: [],
      lifecycle_events: [],
    }
    return {
      ok: true,
      defaults: {
        interactiveQuestions: true,
        eventNotifications: true,
        strictDelegation: false,
        delegateResearch: true,
        permissionMode: 'yolo',
        maxConcurrentTasks: 3,
        defaultWaitSeconds: 180,
        proxyMode: 'auto',
        autoClashProxy: true,
        purge: { enabled: false, level: 'L1' },
      },
      effective: {
        interactiveQuestions: true,
        eventNotifications: true,
        strictDelegation: false,
        delegateResearch: true,
        permissionMode: 'yolo',
        purge: { enabled: false, level: 'L1' },
      },
      purge: { enabled: false, level: 'L1' },
      model: { family: 'gemini-4-neon', slug: 'gemini-4-neon-high', effort: 'high' },
      models: { catalog: [] },
      quota: { groups: [] },
      usage: { session: {}, global: {} },
      activeTask: task,
      activeTasks: [task],
      recentTasks: [task],
      task,
      tasks: [task],
    }
  }

  const headNodes = []
  globalThis.document = {
    head: { appendChild: (el) => headNodes.push(el) },
    body: {},
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => ({ id: '', dataset: {}, textContent: '' }),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const winObj = {
    location: { origin: 'http://127.0.0.1:3000' },
    innerWidth: 1280,
    innerHeight: 800,
    __ModuleLoader__: null,
  }
  let loadedEntry = null
  winObj.__ModuleLoader__ = { load: (entry) => { loadedEntry = entry } }
  globalThis.window = winObj
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'))
    apiCalls.push(body)
    const payload = buildStatePayload()
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify(payload),
    }
  }

  try {
    const fn = new Function('window', 'document', 'fetch', clientCode)
    fn(globalThis.window, globalThis.document, globalThis.fetch)
    assert.ok(loadedEntry)

    const exports = loadedEntry.factory((id) => {
      if (id === 'react') return reactStub
      if (id === 'react-dom') return { createPortal: (el) => el }
      throw new Error(`Unexpected require: ${id}`)
    })

    const injections = []
    exports.apply({
      sessions: {
        list: {
          subscribe: () => () => {},
          getSnapshot: () => ({
            byId: {
              'sess-ui-1': { projectionValues: { agentPreset: 'antigravity' } },
              'sess-ui-2': { projectionValues: { agentPreset: 'antigravity' } },
            },
          }),
        },
      },
      layout: { selectPanel: () => {} },
      uiWorkspace: { startSession: () => {} },
      slots: {
        register: (spec, comp) => ({ spec, comp }),
        inject: (slotName, factory) => {
          const res = typeof factory === 'function' ? factory() : factory
          if (res && typeof res[Symbol.iterator] === 'function') {
            for (const entry of res) injections.push({ slotName, entry })
          } else {
            injections.push({ slotName, entry: res })
          }
        },
      },
    })

    const dockEntry = injections.find((x) => x.slotName === 'conversation.input.dock').entry
    const selectorEntry = injections.find((x) => x.slotName === 'conversation.input.right').entry
    const mainEntries = injections.filter((x) => x.slotName === 'main').map((x) => x.entry)
    const dashEntry = mainEntries.find((e) => e.spec.key === 'antigravity')
    const tasksEntry = mainEntries.find((e) => e.spec.key === 'antigravity-tasks')

    // 1. ModeDock with channel === 'http' renders interactive AntigravityQuestionCard
    currentChannel = 'http'
    const dockInst = harness.mount(dockEntry.comp, dockEntry.spec.inject('sess-ui-1'))
    dockInst.render()
    await dockInst.flushEffects()
    const dockHttpTree = dockInst.render()
    const card = findNode(dockHttpTree, (n) => n.props?.['data-agy-question-card'] === 'q-ui-1')
    assert.ok(card, 'Expected AntigravityQuestionCard inside ModeDock for http fallback channel')
    const cardText = collectText(card)
    assert.match(cardText, /Select release target\?/)
    assert.match(cardText, /Staging/)
    assert.match(cardText, /推荐/)
    assert.doesNotMatch(cardText, /\b(ACP|elicitation|JSON-RPC)\b/i)

    // Select option and click submit button
    const optBtn = findNode(card, (n) => n.type === 'button' && collectText(n).includes('Production'))
    assert.ok(optBtn)
    optBtn.props.onClick()
    const afterSelectTree = dockInst.render()
    const submitBtn = findNode(afterSelectTree, (n) => n.props?.['data-agy-question-submit'] === 'q-ui-1')
    assert.ok(submitBtn)
    assert.equal(submitBtn.props.disabled, false)
    await submitBtn.props.onClick()
    assert.ok(apiCalls.some((c) => c.op === 'answerQuestion' && c.answers?.[0]?.selected?.[0] === 'Production'))
    dockInst.unmount()

    // 2. ModeDock with channel === 'native' renders calm 1-line hint & NO duplicate card
    currentChannel = 'native'
    const dockNativeMount = harness.mount(dockEntry.comp, dockEntry.spec.inject('sess-ui-2'))
    dockNativeMount.render()
    await dockNativeMount.flushEffects()
    const dockNativeTree = dockNativeMount.render()
    const nativeHint = findNode(dockNativeTree, (n) => n.props?.['data-agy-question-hint'] === 'native')
    assert.ok(nativeHint)
    assert.match(collectText(nativeHint), /等待你的直接回答/)
    assert.equal(findNode(dockNativeTree, (n) => n.props?.['data-agy-question-card']), null)

    // 3. Selector popover contains "Antigravity 提问直达用户" switch
    const selMount = harness.mount(selectorEntry.comp, selectorEntry.spec.inject('sess-ui-1'))
    const selClosed = selMount.render()
    await selMount.flushEffects()
    const trigger = findNode(selClosed, (n) => n.type === 'button' && n.props?.['data-agy-selector-trigger'] !== undefined)
      || findNode(selClosed, (n) => n.type === 'button')
    assert.ok(trigger)
    trigger.props.onClick()
    const selOpen = selMount.render()
    const selText = collectText(selOpen)
    assert.match(selText, /提问直达用户/)
    assert.doesNotMatch(selText, /\b(ACP|elicitation|JSON-RPC)\b/i)

    // 4. Dashboard policy tab contains "默认开启提问直达用户" switch
    const dashMount = harness.mount(dashEntry.comp, dashEntry.spec.inject())
    dashMount.render()
    await dashMount.flushEffects()
    const dashTree = dashMount.render()
    const dashText = collectText(dashTree)
    assert.match(dashText, /默认开启提问直达用户/)
    assert.doesNotMatch(dashText, /\b(ACP|elicitation|JSON-RPC)\b/i)

    // 5. TasksPage list -> select row -> detail view renders AntigravityQuestionCard
    const tasksMount = harness.mount(tasksEntry.comp, tasksEntry.spec.inject())
    tasksMount.render()
    await tasksMount.flushEffects()
    const listTree = tasksMount.render()
    const row = findNode(listTree, (n) => n.props?.['data-task-list-row'] === 'task-ui-1')
    assert.ok(row, 'Expected task row in TasksPage list')
    row.props.onClick()
    tasksMount.render()
    await tasksMount.flushEffects()
    const detailTree = tasksMount.render()
    const detailCard = findNode(detailTree, (n) => n.props?.['data-agy-question-card'])
    assert.ok(detailCard, 'Expected question card in TasksPage detail view')
    const badges = findNodes(detailTree, (n) => String(n.props?.className || '').includes('waiting'))
    assert.ok(badges.some((b) => collectText(b).includes('等待回答')))

    dockInst.unmount()
    dockNativeMount.unmount()
    selMount.unmount()
    dashMount.unmount()
    tasksMount.unmount()
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    globalThis.fetch = prevFetch
  }
})
