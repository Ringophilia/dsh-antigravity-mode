import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAntigravityService } from '../lib/index.js'
import { createProcessTreeWatcher } from '../lib/process-tree.js'
import { apply as applyPresetTools } from '../lib/preset-tools.js'

const fakeScript = resolve(fileURLToPath(new URL('./fake-agy.mjs', import.meta.url)))
const dshPkgPath = join(
  process.env.LOCALAPPDATA || '',
  'Programs',
  'DeepSeek Harness',
  'resources',
  'app',
  'dsh',
  'package.json',
)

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

function makeService(dir, extraPatch = {}) {
  const stateDir = join(dir, 'state')
  const workspace = join(dir, 'ws')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(join(workspace, 'src', 'app.js'), 'export const demo = 1\n', 'utf8')
  const service = createAntigravityService({ stateDir })
  service.configStore.updateConfig({
    scope: 'global',
    patch: {
      cliPath: makeFakeBinary(dir),
      autoClashProxy: false,
      defaultWaitSeconds: 15,
      permissionMode: 'yolo',
      ...extraPatch,
    },
  })
  return { service, stateDir, workspace }
}

/**
 * In-memory simulator of DSH's `ctx.jobs` + `@deepseek-ai/dsh-tool-jobs`
 * notice wrapper, owner wakeup/inject routing, 2048-byte limit, and `awaited` suppression.
 */
function createMockHostJobs({ inlineLimitBytes = 2048, startErrorCode = '' } = {}) {
  let seq = 0
  const jobs = new Map()
  const owners = new Map()
  const notifications = []
  const startCalls = []

  const getOrCreateOwner = (ownerId) => {
    let entry = owners.get(ownerId)
    if (!entry) {
      entry = { id: ownerId, status: 'idle', followups: [], injections: [] }
      owners.set(ownerId, entry)
    }
    return entry
  }

  const settleJob = (rec, outcome) => {
    if (rec.settled) return
    rec.settled = true
    rec.status = outcome.status
    rec.detail = outcome.detail
    rec.result = outcome.result
    rec.finishedAt = Date.now()
    const waiters = [...rec.waiters]
    rec.waiters.clear()
    for (const resolveWait of waiters) resolveWait(rec)
    const awaited = waiters.length > 0
    if (awaited) return

    const detailStr = rec.detail ? `[status: ${rec.status}, ${rec.detail}]` : `[status: ${rec.status}]`
    const head = `background job ${rec.id} (${rec.kind}: ${rec.label}) finished ${detailStr}`
    const fullText = rec.result ? `${head}. Output:\n${rec.result}` : `${head}. No new output.`
    const totalBytes = Buffer.byteLength(fullText, 'utf8')
    const maxBytes = Math.min(inlineLimitBytes, rec.outputLimitBytes ?? Infinity)
    const text = totalBytes <= maxBytes
      ? fullText
      : `${head}. Read its output with job_output.`

    const owner = getOrCreateOwner(rec.owner)
    const delivery = owner.status === 'idle' ? 'followup' : 'inject'
    const packet = {
      jobId: rec.id,
      owner: rec.owner,
      kind: rec.kind,
      label: rec.label,
      status: rec.status,
      delivery,
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      truncatedToJobOutput: totalBytes > maxBytes,
    }
    if (delivery === 'followup') owner.followups.push(packet)
    else owner.injections.push(packet)
    notifications.push(packet)
  }

  const registry = {
    start(spec) {
      startCalls.push(spec)
      if (startErrorCode) {
        const err = new Error(`mock jobs failure: ${startErrorCode}`)
        err.code = startErrorCode
        throw err
      }
      seq += 1
      const id = `${spec.kind}-mock-${seq}`
      const rec = {
        id,
        kind: spec.kind,
        label: spec.label,
        owner: spec.owner,
        outputLimitBytes: spec.outputLimitBytes,
        status: 'running',
        progress: undefined,
        progressHistory: [],
        detail: undefined,
        result: undefined,
        startedAt: Date.now(),
        finishedAt: undefined,
        settled: false,
        waiters: new Set(),
        cancelFn: null,
      }
      const handle = {
        id,
        append() {},
        updateProgress(line) {
          if (rec.settled) return
          rec.progress = line
          rec.progressHistory.push(line)
        },
      }
      const hooks = spec.run(handle)
      rec.cancelFn = hooks.cancel
      jobs.set(id, rec)
      void hooks.done.then(
        (outcome) => settleJob(rec, outcome),
        (err) => settleJob(rec, { status: 'failed', detail: String(err) }),
      )
      return id
    },
    wait(id, timeoutMs, caller, signal) {
      const rec = jobs.get(id)
      if (!rec) throw new Error(`Unknown job ${id}`)
      if (rec.owner && rec.owner !== caller) throw new Error(`Foreign job ${id}`)
      if (rec.settled) return Promise.resolve({ ...rec })
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          const e = new Error('wait aborted')
          e.name = 'AbortError'
          reject(e)
          return
        }
        let timer = null
        const doneWait = () => {
          rec.waiters.delete(doneWait)
          if (timer) clearTimeout(timer)
          if (signal) signal.removeEventListener('abort', onAbort)
          resolve({ ...rec })
        }
        const onAbort = () => {
          rec.waiters.delete(doneWait)
          if (timer) clearTimeout(timer)
          const e = new Error('wait aborted')
          e.name = 'AbortError'
          reject(e)
        }
        rec.waiters.add(doneWait)
        timer = setTimeout(doneWait, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
    kill(id, caller, reason) {
      const rec = jobs.get(id)
      if (!rec) throw new Error(`Unknown job ${id}`)
      if (rec.owner && rec.owner !== caller) throw new Error(`Foreign job ${id}`)
      if (rec.settled) return 'already-finished'
      rec.status = 'stopping'
      rec.cancelFn?.(reason)
      return 'requested'
    },
    get(id) {
      return jobs.get(id)
    },
  }

  return { registry, jobs, owners, notifications, startCalls, getOrCreateOwner }
}

function mountTools(service, jobsRegistry = undefined) {
  const registeredTools = new Map()
  const contexts = []
  applyPresetTools({
    tools: { register(t) { registeredTools.set(t.name, t) }, guard() { return () => {} } },
    systemPrompt: { context(entry) { contexts.push(entry); return () => {} } },
    get(k) {
      if (k === 'antigravityMode') return service
      if (k === 'jobs') return jobsRegistry
      if (k === 'systemPrompt') return this.systemPrompt
      return undefined
    },
  }, { defineTool: (d) => d })
  return { registeredTools, contexts }
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

test('run, continue, and delegate return immediately with job_id and task_id, and deliver bounded structured notices on completion', { timeout: 25000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ev-basic-'))
  let service = null
  try {
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made
    await service.runner.getModels()
    const host = createMockHostJobs()
    const { registeredTools, contexts } = mountTools(service, host.registry)

    const sessionId = 'sess-ev-1'
    const owner = host.getOrCreateOwner(sessionId)
    owner.status = 'idle'
    const exec = { agent: { id: sessionId, session: { id: sessionId, header: { cwd: workspace } } } }

    // System prompt reports active event notifications
    const sysCtx = contexts[0].text({ scope: { session: { id: sessionId } } })
    assert.match(sysCtx, /事件驱动等待与通知：已开启/)

    // 1) antigravity_run returns immediately without waiting for task exit, with task_id + job_id
    const t0 = Date.now()
    const runStart = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'SLEEP:0.50 first-async',
    }, exec))
    assert.ok(Date.now() - t0 < 1200, 'antigravity_run must return immediately without blocking')
    assert.equal(runStart.status, 'running')
    assert.equal(runStart.notification_mode, 'event')
    assert.ok(runStart.task_id)
    assert.ok(runStart.job_id)
    assert.equal(host.notifications.some((n) => n.jobId === runStart.job_id), false, 'must return before completion notice fires')

    const n1 = await waitFor(
      () => host.notifications.find((n) => n.jobId === runStart.job_id),
      { timeoutMs: 12000, label: 'run completion notification' },
    )
    assert.equal(n1.jobId, runStart.job_id)
    assert.equal(n1.delivery, 'followup')
    assert.equal(n1.truncatedToJobOutput, false)
    assert.ok(n1.bytes <= 2048)
    for (const heading of ['状态:', '耗时:', '文件变更与 diff:', '未还原占位符:', '拒答或失败原因:', '下一步建议:']) {
      assert.ok(n1.text.includes(heading), `Notice missing heading ${heading}`)
    }

    // 2) antigravity_continue with busy owner -> injects into next step
    owner.status = 'running'
    const c0 = Date.now()
    const contStart = JSON.parse(await registeredTools.get('antigravity_continue').execute({
      task_id: runStart.task_id,
      prompt: 'SLEEP:0.50 follow-up',
    }, exec))
    assert.ok(Date.now() - c0 < 1200, 'antigravity_continue must return immediately')
    assert.equal(contStart.status, 'running')
    assert.equal(contStart.notification_mode, 'event')
    assert.ok(contStart.job_id && contStart.job_id !== runStart.job_id)
    assert.equal(host.notifications.some((n) => n.jobId === contStart.job_id), false, 'continue must return before completion')

    const n2 = await waitFor(
      () => host.notifications.find((n) => n.jobId === contStart.job_id),
      { timeoutMs: 12000, label: 'continue completion notification' },
    )
    assert.equal(n2.jobId, contStart.job_id)
    assert.equal(n2.delivery, 'inject')
    assert.equal(n2.truncatedToJobOutput, false)

    // 3) MANY_FILES:28 fits cleanly under 2048 UTF-8 bytes without falling back to job_output
    owner.status = 'idle'
    const manyStart = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'MANY_FILES:28',
    }, exec))
    assert.equal(manyStart.notification_mode, 'event')
    const nMany = await waitFor(
      () => host.notifications.find((n) => n.jobId === manyStart.job_id),
      { timeoutMs: 12000, label: 'many-files notice' },
    )
    assert.equal(nMany.truncatedToJobOutput, false, 'Notice must trim file list to stay inline <= 2048 bytes')
    assert.ok(nMany.bytes <= 2048)
    assert.match(nMany.text, /文件变更与 diff:/)
    assert.match(nMany.text, /可用/)

    // 4) antigravity_delegate (redacted + unredacted): returns immediately, reports unresolved placeholder, never leaks plaintext
    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { purge: { enabled: true } },
    })
    const secretOrg = 'AcmeHoldingsSecretCorp'
    const secretKey = 'sk-live-SUPERSECRET98765432'
    const d0 = Date.now()
    const delStart = JSON.parse(await registeredTools.get('antigravity_delegate').execute({
      prompt: `SLEEP:0.50 RESIDUAL_PLACEHOLDER update for ${secretOrg} using ${secretKey}`,
      glossary: `${secretOrg}:org`,
    }, exec))
    assert.ok(Date.now() - d0 < 1200, 'antigravity_delegate must return immediately')
    assert.equal(delStart.notification_mode, 'event')
    assert.ok(delStart.run_id && delStart.task_id && delStart.job_id)
    assert.equal(host.notifications.some((n) => n.jobId === delStart.job_id), false, 'delegate must return before completion')

    const nDel = await waitFor(
      () => host.notifications.find((n) => n.jobId === delStart.job_id),
      { timeoutMs: 12000, label: 'delegate completion notification' },
    )
    assert.equal(nDel.jobId, delStart.job_id)
    assert.equal(nDel.truncatedToJobOutput, false)
    assert.ok(nDel.bytes <= 2048)
    assert.match(nDel.text, /«ORG_unresolved99»/)
    assert.equal(nDel.text.includes(secretOrg), false, 'Notice must never expose redacted org plaintext')
    assert.equal(nDel.text.includes(secretKey), false, 'Notice must never expose redacted key plaintext')

    // Unredacted delegate (purge.enabled = false) must never write plaintext to job label/progress/notice/disk
    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { purge: { enabled: false } },
    })
    const unredactedSecret = 'UnredactedRawSecretToken777'
    const unredStart = JSON.parse(await registeredTools.get('antigravity_delegate').execute({
      prompt: `SLEEP:0.20 inspect ${unredactedSecret}`,
    }, exec))
    const nUnred = await waitFor(
      () => host.notifications.find((n) => n.jobId === unredStart.job_id),
      { timeoutMs: 12000, label: 'unredacted delegate notice' },
    )
    const unredJob = host.jobs.get(unredStart.job_id)
    assert.equal(unredJob.label.includes(unredactedSecret), false)
    assert.equal(unredJob.progressHistory.join('\n').includes(unredactedSecret), false)
    assert.equal(nUnred.text.includes(unredactedSecret), false)

    const diskArtifacts = [
      readFileSync(join(stateDir, 'tasks.json'), 'utf8'),
      readFileSync(join(stateDir, 'purge', 'runs', delStart.run_id, 'run.json'), 'utf8'),
      readFileSync(join(stateDir, 'purge', 'runs', delStart.run_id, 'events.ndjson'), 'utf8'),
      readFileSync(join(stateDir, 'purge', 'runs', unredStart.run_id, 'run.json'), 'utf8'),
      readFileSync(join(stateDir, 'purge', 'runs', unredStart.run_id, 'events.ndjson'), 'utf8'),
    ]
    const outputsDir = join(stateDir, 'outputs')
    if (existsSync(outputsDir)) {
      for (const f of readdirSync(outputsDir)) {
        diskArtifacts.push(readFileSync(join(outputsDir, f), 'utf8'))
      }
    }
    const allDisk = diskArtifacts.join('\n')
    for (const s of [secretOrg, secretKey, unredactedSecret]) {
      assert.equal(allDisk.includes(s), false, `Disk artifact leaked plaintext ${s}`)
    }
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('whole process tree exit gates settlement while live steps and subagent activity stream immediately', { timeout: 20000 }, async () => {
  // Deterministic check: pre-existing orphan inheriting recycled root PID and recycled child PIDs are ignored
  let recycleTick = 0
  const watcher = createProcessTreeWatcher(100, {
    spawnTimeMs: 5000,
    pollMs: 10,
    discoverMs: 10,
    snapshotFn: () => {
      recycleTick += 1
      if (recycleTick === 1) {
        return [
          { pid: 100, parentPid: 1 },
          { pid: 200, parentPid: 100 }, // pre-existing orphan (created before root 5000ms) -> ignore
          { pid: 300, parentPid: 100 }, // legitimate child created after root -> track
        ]
      }
      return [
        { pid: 200, parentPid: 100 },
        { pid: 300, parentPid: 999 }, // child 300 exited & PID was recycled with new creationTime -> prune
      ]
    },
    getProcessInfoFn: (pid) => {
      if (pid === 100) return { creationTime: 5000, alive: recycleTick === 1 }
      if (pid === 200) return { creationTime: 1000, alive: true }
      if (pid === 300) return recycleTick === 1 ? { creationTime: 5050, alive: true } : { creationTime: 9000, alive: true }
      return null
    },
  })
  await watcher.waitForTreeExit()
  assert.deepEqual(watcher.getActiveDescendants(), [])

  const dir = mkdtempSync(join(tmpdir(), 'dsh-ev-tree-'))
  let service = null
  try {
    const made = makeService(dir)
    service = made.service
    const { workspace } = made
    const host = createMockHostJobs()
    const { registeredTools } = mountTools(service, host.registry)

    const sessionId = 'sess-tree-1'
    const exec = { agent: { id: sessionId, session: { id: sessionId, header: { cwd: workspace } } } }
    const markerFile = join(dir, 'subagent-done.txt')

    const started = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: `SUBAGENT_TREE:800:${markerFile}`,
    }, exec))
    assert.equal(started.status, 'running')

    // 1) Intermediate steps (including subagent activity) stream while running
    const sawSteps = await waitFor(async () => {
      const snap = JSON.parse(await registeredTools.get('antigravity_status').execute({
        task_id: started.task_id,
      }, exec))
      return snap.total_steps >= 2 ? snap : null
    }, { timeoutMs: 6000, intervalMs: 20, label: 'live subagent steps' })
    assert.ok(sawSteps.recent_steps.some((s) => s.activity_kind === 'subagent' || s.step_type === 'subagent'))

    // 2) Main process exits first -> enters waiting_for_tree while child subagent still runs
    const midSnap = await waitFor(async () => {
      const snap = JSON.parse(await registeredTools.get('antigravity_status').execute({
        task_id: started.task_id,
      }, exec))
      return snap.waiting_for_tree ? snap : null
    }, { timeoutMs: 6000, intervalMs: 20, label: 'waiting_for_tree after root exit' })
    assert.equal(existsSync(markerFile), false, 'Child subagent process should still be running')
    assert.equal(midSnap.status, 'running', 'Task must NOT settle before child subagent exits')
    assert.equal(host.notifications.length, 0, 'Must NOT notify before child subagent exits')

    // 3) Once child writes marker & exits, task settles and emits notification
    await waitFor(() => existsSync(markerFile), { timeoutMs: 10000, label: 'child marker file' })
    await waitFor(() => host.notifications.length >= 1, { timeoutMs: 10000, label: 'tree exit notification' })

    const finalSnap = JSON.parse(await registeredTools.get('antigravity_status').execute({
      task_id: started.task_id,
    }, exec))
    assert.equal(finalSnap.status, 'completed')
    assert.equal(host.notifications.length, 1)
    assert.equal(host.notifications[0].jobId, started.job_id)
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('concurrent tasks emit independent notifications without swallowing, and queued tasks expose start and finish transitions', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ev-conc-'))
  let service = null
  try {
    const made = makeService(dir)
    service = made.service
    const { workspace } = made
    const host = createMockHostJobs()
    const { registeredTools } = mountTools(service, host.registry)

    const sessionId = 'sess-conc-ev'
    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { maxConcurrentTasks: 2 },
    })
    const exec = { agent: { id: sessionId, session: { id: sessionId, header: { cwd: workspace } } } }

    const t1 = JSON.parse(await registeredTools.get('antigravity_run').execute({ prompt: 'SLEEP:0.28 task1' }, exec))
    const t2 = JSON.parse(await registeredTools.get('antigravity_run').execute({ prompt: 'SLEEP:0.28 task2' }, exec))
    const t3 = JSON.parse(await registeredTools.get('antigravity_run').execute({ prompt: 'SLEEP:0.15 task3' }, exec))

    assert.equal(t1.status, 'running')
    assert.equal(t2.status, 'running')
    assert.equal(t3.status, 'queued')
    assert.equal(t3.queue_position, 1)
    assert.equal(new Set([t1.job_id, t2.job_id, t3.job_id]).size, 3)

    const queuedJob = host.jobs.get(t3.job_id)
    assert.ok(queuedJob.progressHistory.some((p) => /排队中/.test(p)))

    await waitFor(() => host.notifications.length === 3, { timeoutMs: 8000, label: 'all 3 notifications' })
    const notifiedJobIds = new Set(host.notifications.map((n) => n.jobId))
    assert.deepEqual(notifiedJobIds, new Set([t1.job_id, t2.job_id, t3.job_id]))

    assert.ok(queuedJob.progressHistory.some((p) => /已开始执行|执行中/.test(p)))
    const t3Snap = JSON.parse(await registeredTools.get('antigravity_status').execute({ task_id: t3.task_id }, exec))
    const lifecycleTypes = (t3Snap.lifecycle_events || []).map((e) => e.type)
    assert.ok(lifecycleTypes.includes('queued'))
    assert.ok(lifecycleTypes.includes('started'))
    assert.ok(lifecycleTypes.includes('finished'))
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('missing or failing host jobs service degrades explicitly, and notify switches disable event delivery', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ev-fallback-'))
  let service = null
  try {
    const made = makeService(dir)
    service = made.service
    const { workspace } = made
    const sessionId = 'sess-fb'
    const exec = { agent: { id: sessionId, session: { id: sessionId, header: { cwd: workspace } } } }

    // 1) Missing ctx.jobs -> degrades to blocking/polling for run, continue, delegate with explicit fallback reason
    const noJobs = mountTools(service, undefined)
    const runFb = JSON.parse(await noJobs.registeredTools.get('antigravity_run').execute({ prompt: 'fallback run' }, exec))
    assert.equal(runFb.status, 'completed')
    assert.equal(runFb.job_id, null)
    assert.equal(runFb.notification_mode, 'fallback_blocking')
    assert.equal(runFb.fallback_reason, 'jobs_service_unavailable')
    assert.match(runFb.fallback_message, /降级/)

    const contFb = JSON.parse(await noJobs.registeredTools.get('antigravity_continue').execute({
      task_id: runFb.task_id,
      prompt: 'fallback continue',
    }, exec))
    assert.equal(contFb.status, 'completed')
    assert.equal(contFb.job_id, null)
    assert.equal(contFb.notification_mode, 'fallback_blocking')
    assert.equal(contFb.fallback_reason, 'jobs_service_unavailable')

    const delFb = JSON.parse(await noJobs.registeredTools.get('antigravity_delegate').execute({
      prompt: 'fallback delegate',
      scout: false,
    }, exec))
    assert.equal(delFb.status, 'completed')
    assert.equal(delFb.job_id, null)
    assert.equal(delFb.notification_mode, 'fallback_blocking')
    assert.equal(delFb.fallback_reason, 'jobs_service_unavailable')

    // 2) Host jobs.start throws JOB_CONTROLLER_UNAVAILABLE -> explicit degradation
    const failingHost = createMockHostJobs({ startErrorCode: 'JOB_CONTROLLER_UNAVAILABLE' })
    const withFailingJobs = mountTools(service, failingHost.registry)
    const ctrlFb = JSON.parse(await withFailingJobs.registeredTools.get('antigravity_run').execute({ prompt: 'controller err' }, exec))
    assert.equal(ctrlFb.status, 'completed')
    assert.equal(ctrlFb.job_id, null)
    assert.equal(ctrlFb.notification_mode, 'fallback_blocking')
    assert.equal(ctrlFb.fallback_reason, 'job_controller_unavailable')

    const ctrlDelFb = JSON.parse(await withFailingJobs.registeredTools.get('antigravity_delegate').execute({
      prompt: 'controller err delegate',
      scout: false,
    }, exec))
    assert.equal(ctrlDelFb.status, 'completed')
    assert.equal(ctrlDelFb.job_id, null)
    assert.equal(ctrlDelFb.notification_mode, 'fallback_blocking')
    assert.equal(ctrlDelFb.fallback_reason, 'job_controller_unavailable')

    // 3) Per-call notify: false and session config eventNotifications: false disable event notifications
    const workingHost = createMockHostJobs()
    const withJobs = mountTools(service, workingHost.registry)
    const callDisabled = JSON.parse(await withJobs.registeredTools.get('antigravity_run').execute({
      prompt: 'notify false call',
      notify: false,
    }, exec))
    assert.equal(callDisabled.status, 'completed')
    assert.equal(callDisabled.job_id, null)
    assert.equal(callDisabled.notification_mode, 'disabled')
    assert.equal(workingHost.startCalls.length, 0)

    service.configStore.updateConfig({
      scope: 'session',
      sessionId,
      patch: { eventNotifications: false },
    })
    const cfgDisabled = JSON.parse(await withJobs.registeredTools.get('antigravity_run').execute({
      prompt: 'config disabled call',
    }, exec))
    assert.equal(cfgDisabled.status, 'completed')
    assert.equal(cfgDisabled.job_id, null)
    assert.equal(cfgDisabled.notification_mode, 'disabled')
    assert.equal(workingHost.startCalls.length, 0)
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('no duplicate notifications for inline waits, status waits, cancel, timed-out waits, or repeated finalization', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ev-dedupe-'))
  let service = null
  try {
    const made = makeService(dir)
    service = made.service
    const { workspace } = made
    const host = createMockHostJobs()
    const { registeredTools } = mountTools(service, host.registry)

    const sessionId = 'sess-dedupe'
    const exec = { agent: { id: sessionId, session: { id: sessionId, header: { cwd: workspace } } } }

    // 1) Explicit wait: true on run -> inline result, ZERO notifications
    const inlineRun = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'inline wait run',
      wait: true,
    }, exec))
    assert.equal(inlineRun.status, 'completed')
    assert.equal(inlineRun.notification_mode, 'inline')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(host.notifications.length, 0)

    // 2) Explicit wait: true on delegate -> inline result, ZERO notifications
    const inlineDel = JSON.parse(await registeredTools.get('antigravity_delegate').execute({
      prompt: 'inline wait delegate',
      scout: false,
      wait: true,
    }, exec))
    assert.equal(inlineDel.status, 'completed')
    assert.equal(inlineDel.notification_mode, 'inline')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(host.notifications.length, 0)

    // 3) Immediate dispatch followed by antigravity_status(wait_seconds: 10) -> ZERO notifications
    const stStart = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'SLEEP:0.25 status wait',
    }, exec))
    const stWaited = JSON.parse(await registeredTools.get('antigravity_status').execute({
      task_id: stStart.task_id,
      wait_seconds: 10,
    }, exec))
    assert.equal(stWaited.status, 'completed')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(host.notifications.length, 0)

    // 4) Immediate dispatch followed by antigravity_cancel -> ZERO notifications
    const cStart = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'SLEEP:5 cancel me',
    }, exec))
    const cDone = JSON.parse(await registeredTools.get('antigravity_cancel').execute({
      task_id: cStart.task_id,
    }, exec))
    assert.equal(cDone.status, 'canceled')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(host.notifications.length, 0)

    // 5) Explicit wait_seconds: 0.05 times out while running -> returns running, then settles with EXACTLY 1 notification
    const toStart = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'SLEEP:0.45 timeout then notify',
      wait_seconds: 0.05,
    }, exec))
    assert.equal(toStart.status, 'running')
    assert.equal(toStart.wait_timed_out, true)
    await waitFor(() => host.notifications.length >= 1, { timeoutMs: 8000, label: 'post-timeout notice' })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(host.notifications.length, 1)

    // 6) Repeated finalizeTask on same task emits no extra notice
    const rec = service.runner.tasks.get(toStart.task_id)
    assert.equal(service.runner.finalizeTask(rec, 'completed'), false)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(host.notifications.length, 1)
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('integrates cleanly with real DSH LocalJobRegistry and dsh-tool-jobs', { timeout: 20000 }, async (t) => {
  if (!existsSync(dshPkgPath)) {
    t.skip('DeepSeek Harness Desktop is not installed at standard path')
    return
  }

  const req = createRequire(dshPkgPath)
  const { Context } = req('@deepseek-ai/cordis')
  const { LocalJobRegistry } = req('@deepseek-ai/dsh-jobs-local')
  const toolJobs = req('@deepseek-ai/dsh-tool-jobs')
  const { defineTool } = req('@deepseek-ai/dsh-tools')

  const dir = mkdtempSync(join(tmpdir(), 'dsh-ev-realhost-'))
  let rootCtx = null
  let service = null
  try {
    const made = makeService(dir)
    service = made.service
    const { workspace } = made
    rootCtx = new Context()
    rootCtx.logger = { warn() {}, info() {}, debug() {}, error() {} }

    const registeredTools = new Map()
    rootCtx.provide('tools', {
      register(def) { registeredTools.set(def.name, def); return () => registeredTools.delete(def.name) },
      guard() { return () => {} },
      get() { return undefined },
    })
    rootCtx.provide('systemPrompt', {
      section() { return () => {} },
      context() { return () => {} },
      getSectionOrder() { return 500 },
    })

    const sessionId = 'real-sess-1'
    const wakeups = []
    const injections = []
    const agentObj = {
      id: sessionId,
      ctx: rootCtx.extend(),
      status: 'idle',
      session: {
        id: sessionId,
        header: { cwd: workspace },
        append() {},
        ownEvents() { return [] },
      },
      inbox: {
        nextStep: [],
        nextTurn: [],
        remove() { return false },
      },
      followup(msg) { wakeups.push(msg) },
      inject(msg) { injections.push(msg) },
    }
    rootCtx.provide('agents', {
      get(id) { return id === sessionId ? agentObj : undefined },
    })
    rootCtx.provide('antigravityMode', service)
    await rootCtx.plugin(LocalJobRegistry, {})
    await rootCtx.plugin(toolJobs, {})

    applyPresetTools(rootCtx, { defineTool })

    const exec = { agent: agentObj, callId: 'call-1', rootCallId: 'call-1', signal: new AbortController().signal }

    // 1) Idle owner receives wakeup (followup) with inline 6-field notice <= 2048 bytes
    const start1 = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'SLEEP:0.25 real host idle',
    }, exec))
    assert.equal(start1.status, 'running')
    assert.equal(start1.notification_mode, 'event')
    assert.ok(start1.job_id.startsWith('antigravity-'))

    await waitFor(() => wakeups.length === 1, { timeoutMs: 8000, label: 'real dsh-tool-jobs followup' })
    const msgText1 = wakeups[0].content[0].text
    assert.match(msgText1, /状态:/)
    assert.match(msgText1, /下一步建议:/)
    assert.equal(msgText1.includes('Read its output with job_output'), false, 'Must fit inlineOutputBytes (2048)')
    assert.ok(Buffer.byteLength(msgText1, 'utf8') <= 2048)

    // 2) Busy owner receives next-step injection
    agentObj.status = 'running'
    const start2 = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'SLEEP:0.25 real host busy',
    }, exec))
    assert.equal(start2.status, 'running')
    await waitFor(() => injections.length === 1, { timeoutMs: 8000, label: 'real dsh-tool-jobs inject' })
    assert.match(injections[0].content[0].text, new RegExp(start2.task_id))

    // 3) Explicit wait: true settles inline without duplicate notification
    agentObj.status = 'idle'
    const inline3 = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'real host inline wait',
      wait: true,
    }, exec))
    assert.equal(inline3.status, 'completed')
    assert.equal(inline3.notification_mode, 'inline')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(wakeups.length, 1)
    assert.equal(injections.length, 1)
  } finally {
    if (rootCtx) {
      try { await rootCtx.fiber.dispose() } catch { /* ignore */ }
    }
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
