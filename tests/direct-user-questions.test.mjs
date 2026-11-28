/**
 * End-to-end tests for direct Antigravity-to-user questions over ACP:
 * native `ctx.userQuestions`, FIFO concurrency queueing, dual-channel HTTP + native
 * settlement, pausable turn timeouts, permissions, Purge privacy & `mask_persistence`,
 * `session/resume` + per-turn usage, transport gating, and live real `agy` ACP round-trip.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveAgyBinary } from '../lib/agy-env.js'
import { AntigravityRunner } from '../lib/agy-runner.js'
import { ConfigStore } from '../lib/config-store.js'
import { createAntigravityService } from '../lib/index.js'
import { buildTaskCompletionNotice } from '../lib/job-notice.js'
import { AntigravityQuestionBridge } from '../lib/question-bridge.js'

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

function makeAcpFixture(dir, extraPatch = {}, { allowHttpOnlyFallback = false } = {}) {
  const stateDir = join(dir, 'state')
  const acpStateDir = join(dir, 'acp-state')
  const workspace = join(dir, 'ws')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(acpStateDir, { recursive: true })

  const svc = createAntigravityService({ stateDir })
  svc.questionBridge.allowHttpOnlyFallback = allowHttpOnlyFallback
  svc.configStore.updateConfig({
    scope: 'global',
    patch: {
      cliPath: makeFakeBinary(dir),
      autoClashProxy: false,
      defaultWaitSeconds: 20,
      permissionMode: 'yolo',
      interactiveQuestions: true,
      ...extraPatch,
    },
  })
  return { svc, stateDir, acpStateDir, workspace }
}

function attachMockHost(svc, sessionIds, askFn) {
  const agents = new Map()
  for (const sid of sessionIds) {
    const liveAgent = { id: sid, session: { id: sid, header: { origin: 'user' } } }
    agents.set(sid, liveAgent)
    svc.questionBridge.registerSessionAgent(sid, liveAgent)
  }
  svc.questionBridge.attachHostContext({
    get: (name) => {
      if (name === 'userQuestions') return { ask: askFn }
      if (name === 'agents') return { get: (sid) => agents.get(String(sid)) }
      return undefined
    },
  })
}

async function withFakeAcpEnv(acpStateDir, fn) {
  const prevAcp = process.env.FAKE_AGY_ACP
  const prevState = process.env.FAKE_AGY_ACP_STATE_DIR
  process.env.FAKE_AGY_ACP = '1'
  process.env.FAKE_AGY_ACP_STATE_DIR = acpStateDir
  try {
    return await fn()
  } finally {
    if (prevAcp === undefined) delete process.env.FAKE_AGY_ACP
    else process.env.FAKE_AGY_ACP = prevAcp
    if (prevState === undefined) delete process.env.FAKE_AGY_ACP_STATE_DIR
    else process.env.FAKE_AGY_ACP_STATE_DIR = prevState
  }
}

function parseEchoedJson(responseText, prefix) {
  const idx = String(responseText || '').indexOf(prefix)
  assert.ok(idx >= 0, `Expected prefix "${prefix}" in response: ${responseText}`)
  const line = String(responseText).slice(idx + prefix.length).split(/\r?\n/)[0].trim()
  return JSON.parse(line)
}

test('single-select, multi-select, custom Other, and optionless answers deliver verbatim straight to Antigravity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-q-types-'))
  let svc = null
  try {
    const fix = makeAcpFixture(dir)
    svc = fix.svc
    await withFakeAcpEnv(fix.acpStateDir, async () => {
      const seenBatches = []
      attachMockHost(svc, ['s-types'], async ({ questions }) => {
        seenBatches.push(questions)
        if (questions.length === 2) {
          return {
            answers: [
              { id: questions[0].id, selected: [], custom: 'TurboCustom' },
              { id: questions[1].id, selected: ['Web', 'API'], custom: 'EdgeWorker' },
            ],
          }
        }
        if (!questions[0].options?.length) {
          return { answers: [{ id: questions[0].id, selected: [], custom: 'feat/direct-q' }] }
        }
        return { answers: [{ id: questions[0].id, selected: ['Production'], custom: '' }] }
      })

      const r1 = await svc.runner.startTask({
        prompt: 'ASK_SINGLE',
        workspace: fix.workspace,
        dshSessionId: 's-types',
        waitSeconds: 15,
      })
      assert.equal(r1.status, 'completed')
      assert.equal(r1.transport, 'acp')
      assert.deepEqual(parseEchoedJson(r1.response, 'RECEIVED_ELICITATION:'), {
        action: 'accept',
        content: { q1: 'Production' },
      })

      const r2 = await svc.runner.startTask({
        prompt: 'ASK_MULTI',
        workspace: fix.workspace,
        dshSessionId: 's-types',
        waitSeconds: 15,
      })
      assert.equal(r2.status, 'completed')
      assert.deepEqual(parseEchoedJson(r2.response, 'RECEIVED_ELICITATION:'), {
        action: 'accept',
        content: {
          q1_other: 'TurboCustom',
          q2: ['Web', 'API'],
          q2_other: 'EdgeWorker',
        },
      })

      const r3 = await svc.runner.startTask({
        prompt: 'ASK_OPTIONLESS',
        workspace: fix.workspace,
        dshSessionId: 's-types',
        waitSeconds: 15,
      })
      assert.equal(r3.status, 'completed')
      assert.deepEqual(parseEchoedJson(r3.response, 'RECEIVED_ELICITATION:'), {
        action: 'accept',
        content: { q1: 'feat/direct-q' },
      })
      assert.equal(seenBatches.length, 3)
    })
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('ASK_CANCELLED, empty Skip, and NO_PROVIDER degrade cleanly to decline with notice hint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-q-fallback-'))
  let svc = null
  try {
    const fix = makeAcpFixture(dir)
    svc = fix.svc
    await withFakeAcpEnv(fix.acpStateDir, async () => {
      let mode = 'cancel'
      attachMockHost(svc, ['s-fb'], async () => {
        if (mode === 'cancel') {
          const err = new Error('User dismissed')
          err.code = 'ASK_CANCELLED'
          throw err
        }
        if (mode === 'skip') return { answers: [] }
        const err = new Error('No provider')
        err.code = 'NO_PROVIDER'
        throw err
      })

      const rCancel = await svc.runner.startTask({
        prompt: 'ASK_SINGLE',
        workspace: fix.workspace,
        dshSessionId: 's-fb',
        waitSeconds: 15,
      })
      assert.equal(rCancel.status, 'completed')
      assert.deepEqual(parseEchoedJson(rCancel.response, 'RECEIVED_ELICITATION:'), { action: 'decline' })

      mode = 'skip'
      const rSkip = await svc.runner.startTask({
        prompt: 'ASK_SINGLE',
        workspace: fix.workspace,
        dshSessionId: 's-fb',
        waitSeconds: 15,
      })
      assert.equal(rSkip.status, 'completed')
      assert.deepEqual(parseEchoedJson(rSkip.response, 'RECEIVED_ELICITATION:'), { action: 'decline' })

      mode = 'no_provider'
      const rNoProv = await svc.runner.startTask({
        prompt: 'ASK_SINGLE',
        workspace: fix.workspace,
        dshSessionId: 's-fb',
        waitSeconds: 15,
      })
      assert.equal(rNoProv.status, 'completed')
      assert.deepEqual(parseEchoedJson(rNoProv.response, 'RECEIVED_ELICITATION:'), { action: 'decline' })
      const snap = svc.runner.getTaskSnapshot({ taskId: rNoProv.task_id })
      assert.ok(snap.question_history?.some((q) => q.outcome === 'unanswered'))
      const notice = buildTaskCompletionNotice({ snapshot: snap, jobId: 'j1', label: 't1' })
      assert.match(notice, /因未连接交互界面而跳过的提问/)

      // Also test early return when neither native agent nor HTTP client exists
      const rNoHost = await svc.runner.startTask({
        prompt: 'ASK_SINGLE',
        workspace: fix.workspace,
        dshSessionId: 's-unattached',
        waitSeconds: 15,
      })
      assert.equal(rNoHost.status, 'completed')
      const snapUn = svc.runner.getTaskSnapshot({ taskId: rNoHost.task_id })
      assert.ok(snapUn.question_history?.some((q) => q.outcome === 'unanswered'))
      assert.match(buildTaskCompletionNotice({ snapshot: snapUn, jobId: 'j2', label: 't2' }), /因未连接交互界面而跳过的提问/)
    })
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('concurrent tasks serialize questions in per-session FIFO queue with task tag headers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-q-fifo-'))
  let svc = null
  try {
    const fix = makeAcpFixture(dir, { maxConcurrentTasks: 3 })
    svc = fix.svc
    await withFakeAcpEnv(fix.acpStateDir, async () => {
      let inFlight = 0
      let maxInFlight = 0
      const headersSeen = []

      attachMockHost(svc, ['s-fifo'], async ({ questions }) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        headersSeen.push(questions[0]?.header || '')
        await new Promise((r) => setTimeout(r, 120))
        inFlight -= 1
        return { answers: [{ id: questions[0].id, selected: ['Production'] }] }
      })

      const [a, b] = await Promise.all([
        svc.runner.startTask({ prompt: 'ASK_SINGLE', workspace: fix.workspace, dshSessionId: 's-fifo', waitSeconds: 20 }),
        svc.runner.startTask({ prompt: 'ASK_SINGLE', workspace: fix.workspace, dshSessionId: 's-fifo', waitSeconds: 20 }),
      ])
      assert.equal(a.status, 'completed')
      assert.equal(b.status, 'completed')
      assert.equal(maxInFlight, 1, 'Expected strictly serialized FIFO question delivery')
      assert.equal(headersSeen.length, 2)
      assert.ok(headersSeen.every((h) => /#[a-z0-9-]+/i.test(h)), `Expected task tag in headers: ${JSON.stringify(headersSeen)}`)
    })
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('HTTP submitHttpAnswer settles ACP race-free and aborts native UI card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-q-dual-'))
  let svc = null
  try {
    const fix = makeAcpFixture(dir)
    svc = fix.svc
    await withFakeAcpEnv(fix.acpStateDir, async () => {
      let nativeSignal = null
      let askAppearedResolve
      const askAppeared = new Promise((r) => { askAppearedResolve = r })

      attachMockHost(svc, ['s-dual'], ({ signal }) => {
        nativeSignal = signal
        askAppearedResolve()
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const e = new Error('Aborted')
            e.code = 'ASK_ABORTED'
            reject(e)
          }, { once: true })
        })
      })

      const taskPromise = svc.runner.startTask({
        prompt: 'ASK_SINGLE',
        workspace: fix.workspace,
        dshSessionId: 's-dual',
        waitSeconds: 20,
      })

      await askAppeared
      await new Promise((r) => setTimeout(r, 30))
      const state = await svc.getState('s-dual', { lightweight: true })
      const pq = state.activeTask?.pending_question
      assert.ok(pq?.question_id)

      const accepted = svc.questionBridge.submitHttpAnswer({
        taskId: pq.task_id,
        questionId: pq.question_id,
        answers: [{ id: pq.questions[0].id, selected: [], custom: 'via-http-channel' }],
      })
      assert.equal(accepted, true)
      assert.equal(nativeSignal.aborted, true, 'Native ask signal must abort immediately after HTTP answer')

      const res = await taskPromise
      assert.equal(res.status, 'completed')
      assert.deepEqual(parseEchoedJson(res.response, 'RECEIVED_ELICITATION:'), {
        action: 'accept',
        content: { q1_other: 'via-http-channel' },
      })
    })
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('canceling task during pending question aborts native card and clears pending_question', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-q-cancel-'))
  let svc = null
  try {
    const fix = makeAcpFixture(dir)
    svc = fix.svc
    await withFakeAcpEnv(fix.acpStateDir, async () => {
      let nativeSignal = null
      let askedResolve
      const asked = new Promise((r) => { askedResolve = r })
      attachMockHost(svc, ['s-cancel'], ({ signal }) => {
        nativeSignal = signal
        askedResolve()
        return new Promise((_res, rej) => {
          signal.addEventListener('abort', () => rej(new Error('ASK_ABORTED')), { once: true })
        })
      })

      const taskPromise = svc.runner.startTask({
        prompt: 'ASK_SLOW_WAIT',
        workspace: fix.workspace,
        dshSessionId: 's-cancel',
        waitSeconds: 20,
      })
      await asked
      const running = svc.runner.getActiveTasksForSession('s-cancel')[0]
      assert.ok(running?.pending_question)

      const ok = await svc.runner.cancelTask({ taskId: running.task_id, dshSessionId: 's-cancel' })
      assert.equal(ok?.status, 'canceled')
      assert.equal(nativeSignal.aborted, true)

      const res = await taskPromise
      assert.equal(res.status, 'canceled')
      const snap = svc.runner.getTaskSnapshot({ taskId: res.task_id })
      assert.equal(snap.pending_question, undefined)
    })
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('turn timeout pauses while waiting for user answer and resumes cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-q-pause-'))
  let svc = null
  try {
    const fix = makeAcpFixture(dir, { defaultTimeoutSeconds: 1 })
    svc = fix.svc
    await withFakeAcpEnv(fix.acpStateDir, async () => {
      attachMockHost(svc, ['s-pause'], async ({ questions }) => {
        await new Promise((r) => setTimeout(r, 1500))
        return { answers: [{ id: questions[0].id, selected: ['Proceed (Recommended)'] }] }
      })

      const res = await svc.runner.startTask({
        prompt: 'ASK_SLOW_WAIT',
        workspace: fix.workspace,
        dshSessionId: 's-pause',
        timeoutSeconds: 1,
        waitSeconds: 20,
      })
      assert.equal(res.status, 'completed')
      assert.notEqual(res.truncated_by_timeout, true)
      assert.deepEqual(parseEchoedJson(res.response, 'RECEIVED_ELICITATION:'), {
        action: 'accept',
        content: { q1: 'Proceed (Recommended)' },
      })
    })
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('permission requests prompt user in default mode and auto-allow in yolo mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-q-perm-'))
  let svc = null
  try {
    const fix = makeAcpFixture(dir, { permissionMode: 'default' })
    svc = fix.svc
    await withFakeAcpEnv(fix.acpStateDir, async () => {
      let promptCount = 0
      attachMockHost(svc, ['s-perm'], async ({ questions }) => {
        promptCount += 1
        return { answers: [{ id: questions[0].id, selected: [questions[0].options[0].label] }] }
      })

      const rDefault = await svc.runner.startTask({
        prompt: 'ASK_PERMISSION',
        workspace: fix.workspace,
        dshSessionId: 's-perm',
        permissionMode: 'default',
        waitSeconds: 15,
      })
      assert.equal(rDefault.status, 'completed')
      assert.equal(promptCount, 1)
      assert.deepEqual(parseEchoedJson(rDefault.response, 'PERM_OUTCOME:'), {
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })

      const rYolo = await svc.runner.startTask({
        prompt: 'ASK_PERMISSION',
        workspace: fix.workspace,
        dshSessionId: 's-perm',
        permissionMode: 'yolo',
        waitSeconds: 15,
      })
      assert.equal(rYolo.status, 'completed')
      assert.equal(promptCount, 1, 'yolo permissionMode should not prompt user')
      assert.deepEqual(parseEchoedJson(rYolo.response, 'PERM_OUTCOME:'), {
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })
    })
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('Purge ON rehydrates questions for user & redacts answers before Antigravity; Purge OFF leaves no plaintext on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-q-purge-'))
  let svc = null
  try {
    const fix = makeAcpFixture(dir)
    svc = fix.svc
    await withFakeAcpEnv(fix.acpStateDir, async () => {
      // Case A: Purge ON
      svc.configStore.updateConfig({
        scope: 'session',
        sessionId: 's-purge-on',
        patch: { purge: { enabled: true, level: 'L1' } },
      })
      let userSawQuestion = ''
      let userSawOption = ''
      let customSecret = ''
      attachMockHost(svc, ['s-purge-on', 's-purge-off'], async ({ questions, agent }) => {
        if (agent?.id === 's-purge-on') {
          userSawQuestion = questions[0].question
          userSawOption = questions[0].options?.[0]?.label || ''
          return { answers: [{ id: questions[0].id, selected: [], custom: 'Deploy SecretCorp now' }] }
        }
        customSecret = 'TOP_SECRET_REPLY_991'
        return { answers: [{ id: questions[0].id, selected: [], custom: customSecret }] }
      })

      const delRes = await svc.purge.delegate({
        goal: 'ASK_PURGE SecretCorp',
        workspace: fix.workspace,
        dshSessionId: 's-purge-on',
        enabled: true,
        level: 'L1',
        glossary: [{ term: 'SecretCorp', cat: 'org' }],
        waitSeconds: 20,
      })
      assert.equal(delRes.status, 'completed')
      assert.match(userSawQuestion, /SecretCorp/, 'User must see rehydrated real entity name')
      assert.match(userSawOption, /SecretCorp/)

      const acpTask = [...svc.runner.tasks.values()].find(
        (t) => (t.origin_session_id === 's-purge-on' || t.dsh_session_id === 's-purge-on') && String(t.response || '').includes('PURGE_ANSWER_RECEIVED:'),
      ) || svc.runner.tasks.get(delRes.results?.[0]?.task_id || delRes.task_id)
      assert.ok(acpTask)
      const echoed = parseEchoedJson(acpTask.response, 'PURGE_ANSWER_RECEIVED:')
      assert.equal(echoed.action, 'accept')
      assert.doesNotMatch(String(echoed.content.q1_other || ''), /SecretCorp/)
      assert.match(String(echoed.content.q1_other || ''), /«org_1»|«ORG_1»|\[\[/)
      assert.match(String(delRes.results?.[0]?.response || delRes.response || ''), /Deploy SecretCorp now/)

      const tasksJson = readFileSync(join(fix.stateDir, 'tasks.json'), 'utf8')
      assert.doesNotMatch(tasksJson, /SecretCorp/)
      if (acpTask.full_output_path && existsSync(acpTask.full_output_path)) {
        assert.doesNotMatch(readFileSync(acpTask.full_output_path, 'utf8'), /SecretCorp/)
      }

      // Case B: Purge OFF (mask_persistence: true)
      const rOff = await svc.runner.startTask({
        prompt: 'ASK_SINGLE',
        workspace: fix.workspace,
        dshSessionId: 's-purge-off',
        maskPersistence: true,
        promptPreview: '[未脱敏直通 · 提示词未落盘]',
        waitSeconds: 20,
      })
      assert.equal(rOff.status, 'completed')
      assert.equal(rOff.mask_persistence, true)
      const tasksJsonAfter = readFileSync(join(fix.stateDir, 'tasks.json'), 'utf8')
      assert.doesNotMatch(tasksJsonAfter, /TOP_SECRET_REPLY_991/)
      assert.doesNotMatch(tasksJsonAfter, /Choose target environment/)
      const snapOff = svc.runner.getTaskSnapshot({ taskId: rOff.task_id })
      if (snapOff.full_output_path && existsSync(snapOff.full_output_path)) {
        const md = readFileSync(snapOff.full_output_path, 'utf8')
        assert.doesNotMatch(md, /TOP_SECRET_REPLY_991/)
        assert.doesNotMatch(md, /Choose target environment/)
      }
      const notice = buildTaskCompletionNotice({ snapshot: snapOff, jobId: 'j-off', label: 't-off' })
      assert.doesNotMatch(notice, /TOP_SECRET_REPLY_991/)
      assert.doesNotMatch(notice, /Choose target environment/)
    })
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('ACP session/resume, turn_direct usage, file diff tracking, and transport gating behave as designed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-q-resume-'))
  let svc = null
  try {
    const fix = makeAcpFixture(dir)
    svc = fix.svc
    await withFakeAcpEnv(fix.acpStateDir, async () => {
      attachMockHost(svc, ['s-res'], async ({ questions }) => ({
        answers: [{ id: questions[0].id, selected: ['Production'] }],
      }))

      // Turn 1 -> Turn 2 resume + turn_direct usage
      const t1 = await svc.runner.startTask({
        prompt: 'REMEMBER:cobalt42',
        workspace: fix.workspace,
        dshSessionId: 's-res',
        waitSeconds: 15,
      })
      assert.equal(t1.status, 'completed')
      assert.equal(t1.transport, 'acp')
      assert.match(t1.response, /REMEMBERED:cobalt42/)
      assert.ok(t1.conversation_id)

      const t2 = await svc.runner.startTask({
        prompt: 'RECALL',
        workspace: fix.workspace,
        dshSessionId: 's-res',
        conversationId: t1.conversation_id,
        waitSeconds: 15,
      })
      assert.equal(t2.status, 'completed')
      assert.equal(t2.transport, 'acp')
      assert.match(t2.response, /RECALLED:cobalt42/)
      assert.equal(t2.usage?.total_tokens, 55)
      assert.equal(t2.usage?.scope, 'turn_direct')

      // File diff tracking on ASK_EDIT_AND_USAGE
      const tEdit = await svc.runner.startTask({
        prompt: 'ASK_EDIT_AND_USAGE',
        workspace: fix.workspace,
        dshSessionId: 's-res',
        waitSeconds: 15,
      })
      assert.equal(tEdit.status, 'completed')
      assert.equal(existsSync(join(fix.workspace, 'acp-created.txt')), true)
      const editSnap = svc.runner.getTaskSnapshot({ taskId: tEdit.task_id })
      assert.ok(editSnap.file_changes?.some((fc) => fc.rel_path === 'acp-created.txt' || String(fc.path || '').endsWith('acp-created.txt')))

      // Transport gating: interactiveQuestions: false -> stream-json
      const tOff = await svc.runner.startTask({
        prompt: 'HELLO_PLAIN',
        workspace: fix.workspace,
        dshSessionId: 's-res',
        interactiveQuestions: false,
        waitSeconds: 15,
      })
      assert.equal(tOff.status, 'completed')
      assert.equal(tOff.transport, 'stream-json')

      // Default Orchestrator (<tier>-high + gemini-4-hydrogen-high) -> acp
      const tOrchDefault = await svc.runner.startTask({
        prompt: 'HELLO_ORCH_DEFAULT',
        workspace: fix.workspace,
        dshSessionId: 's-res',
        model: 'gemini-pro-orchestrator-neon',
        orchestratorPlanner: 'gemini-4-neon-high',
        orchestratorExecutor: 'gemini-4-hydrogen-high',
        waitSeconds: 15,
      })
      assert.equal(tOrchDefault.status, 'completed')
      assert.equal(tOrchDefault.transport, 'acp')

      // Custom non-default Orchestrator planner override -> stream-json (--settings)
      const tOrchCustom = await svc.runner.startTask({
        prompt: 'HELLO_ORCH_CUSTOM',
        workspace: fix.workspace,
        dshSessionId: 's-res',
        model: 'gemini-pro-orchestrator-neon',
        orchestratorPlanner: 'gemini-4-neon-xhigh',
        orchestratorExecutor: 'gemini-4-hydrogen-high',
        waitSeconds: 15,
      })
      assert.equal(tOrchCustom.status, 'completed')
      assert.equal(tOrchCustom.transport, 'stream-json')
    })
  } finally {
    await svc?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('live real agy CLI ACP ask_question round-trip delivers user choice verbatim', { timeout: 90000 }, async (t) => {
  if (process.env.SKIP_REAL_AGY_TEST === '1') {
    t.skip('Skipped via SKIP_REAL_AGY_TEST=1')
    return
  }
  const realBin = resolveAgyBinary('')
  if (!realBin) {
    t.skip('Real agy binary not installed on this machine')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-real-acp-q-'))
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  let runner = null
  try {
    const store = new ConfigStore(dir)
    store.updateConfig({
      scope: 'global',
      patch: {
        modelFamily: 'gemini-3.8-flash-low',
        modelSlug: 'gemini-3.8-flash-low',
        permissionMode: 'yolo',
        autoClashProxy: true,
        interactiveQuestions: true,
        defaultWaitSeconds: 75,
      },
    })
    const qBridge = new AntigravityQuestionBridge()
    let askedCount = 0
    qBridge.setCustomAskHandler(async ({ questions }) => {
      askedCount += 1
      const q = questions[0]
      const beta = q?.options?.find((o) => String(o.label).includes('BETA_42'))
      return {
        answers: [
          beta
            ? { id: q.id, selected: [beta.label] }
            : { id: q.id, selected: [], custom: 'BETA_42' },
        ],
      }
    })
    runner = new AntigravityRunner(store, { stateDir: dir, questionBridge: qBridge })
    const res = await runner.startTask({
      prompt: 'Before responding, call the ask_question tool exactly once asking the user to pick between option "ALPHA_91" and option "BETA_42". Do not call any other tools. After receiving the answer, reply with only the exact chosen option string.',
      workspace: ws,
      dshSessionId: 'real-acp-q',
      waitSeconds: 75,
    })
    assert.equal(res.status, 'completed', `Real agy ACP ask_question failed: ${res.error || JSON.stringify(res.stderr_tail)}`)
    assert.equal(res.transport, 'acp')
    assert.ok(askedCount >= 1, 'Expected real agy CLI to invoke ask_question elicitation')
    assert.match(String(res.response || ''), /BETA_42/)
  } finally {
    await runner?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
