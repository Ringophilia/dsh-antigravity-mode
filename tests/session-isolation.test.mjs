import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAntigravityService } from '../lib/index.js'
import { apply as applyPresetTools } from '../lib/preset-tools.js'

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

test('same session allows concurrent independent tasks, queues above limit, isolates cancel, and blocks same active conversation', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sess-lock-'))
  const origUnique = process.env.FAKE_AGY_UNIQUE_CONV
  let service = null
  try {
    process.env.FAKE_AGY_UNIQUE_CONV = '1'
    const made = makeService(dir)
    service = made.service
    const { workspace } = made

    service.configStore.updateConfig({
      scope: 'session',
      sessionId: 'sess-single',
      patch: { maxConcurrentTasks: 2 },
    })

    const registeredTools = new Map()
    applyPresetTools({
      tools: { register(t) { registeredTools.set(t.name, t) }, guard() { return () => {} } },
      systemPrompt: { context() { return () => {} } },
      get(k) { return k === 'antigravityMode' ? service : undefined },
    }, { defineTool: (d) => d })

    const exec = { agent: { session: { id: 'sess-single', header: { cwd: workspace } } } }

    // 1) Two concurrent antigravity_run calls in the same DSH session both run immediately with independent threads
    const [r1, r2] = await Promise.all([
      registeredTools.get('antigravity_run').execute({ prompt: 'SLEEP:0.35 first', wait_seconds: 0.05 }, exec),
      registeredTools.get('antigravity_run').execute({ prompt: 'SLEEP:0.35 second', wait_seconds: 0.05 }, exec),
    ])
    const t1 = JSON.parse(r1)
    const t2 = JSON.parse(r2)
    assert.equal(t1.status, 'running')
    assert.equal(t2.status, 'running')
    assert.notEqual(t1.task_id, t2.task_id)

    // 2) Third task above maxConcurrentTasks=2 queues instead of throwing
    const t3 = JSON.parse(await registeredTools.get('antigravity_run').execute({
      prompt: 'SLEEP:0.15 third-queued',
      wait_seconds: 0,
    }, exec))
    assert.equal(t3.status, 'queued')
    assert.equal(t3.queue_position, 1)
    assert.equal(t3.queued_reason, 'concurrency_limit')

    // 3) Wait for t1 and t2 to finish -> t3 promotes automatically and finishes; t1 and t2 have distinct conversations
    const [done1, done2, done3] = await Promise.all([
      service.runner.getTask({ taskId: t1.task_id, waitSeconds: 5 }),
      service.runner.getTask({ taskId: t2.task_id, waitSeconds: 5 }),
      service.runner.getTask({ taskId: t3.task_id, waitSeconds: 5 }),
    ])
    assert.equal(done1.status, 'completed')
    assert.equal(done2.status, 'completed')
    assert.equal(done3.status, 'completed')
    assert.ok(done1.conversation_id && done2.conversation_id && done3.conversation_id)
    assert.equal(new Set([done1.conversation_id, done2.conversation_id, done3.conversation_id]).size, 3)

    // 4) Explicit concurrent reuse of the exact same active conversation_id is still rejected with CONVERSATION_TASK_ACTIVE
    const activeConvTask = await service.runner.startTask({
      prompt: 'SLEEP:5 hold-conv',
      workspace,
      dshSessionId: 'sess-single',
      conversationId: done1.conversation_id,
      waitSeconds: 0.05,
    })
    assert.equal(activeConvTask.status, 'running')

    await assert.rejects(
      () => service.runner.startTask({
        prompt: 'conv collision',
        workspace,
        dshSessionId: 'sess-other',
        conversationId: done1.conversation_id,
        waitSeconds: 0,
      }),
      (err) => err.code === 'CONVERSATION_TASK_ACTIVE',
    )

    // 5) Cancel activeConvTask -> conversation unlocks cleanly for next task
    const canceled = await service.runner.cancelTask({ taskId: activeConvTask.task_id })
    assert.equal(canceled.status, 'canceled')

    const afterCancel = await service.runner.startTask({
      prompt: 'after cancel',
      workspace,
      dshSessionId: 'sess-single',
      conversationId: done1.conversation_id,
      waitSeconds: 5,
    })
    assert.equal(afterCancel.status, 'completed')
  } finally {
    if (origUnique === undefined) delete process.env.FAKE_AGY_UNIQUE_CONV
    else process.env.FAKE_AGY_UNIQUE_CONV = origUnique
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('purge multi-slice delegation isolates every slice session and conversation without overwriting', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-slice-iso-'))
  const origUnique = process.env.FAKE_AGY_UNIQUE_CONV
  let service = null
  try {
    process.env.FAKE_AGY_UNIQUE_CONV = '1'
    const made = makeService(dir)
    service = made.service
    const { stateDir, workspace } = made

    service.configStore.bindConversation('sess-user', 'user-bound-conv-999', 'prior-task')
    service.configStore.updateConfig({
      scope: 'session',
      sessionId: 'sess-user',
      patch: { purge: { enabled: true } },
    })

    const goal = [
      '1. 检查 SQL 注入输入校验边界（Acme Holdings）',
      '2. 验证越权访问控制边界（Acme Holdings）',
      '3. 核对 WAF 规则拦截差异（Acme Holdings）',
    ].join('\n')

    const res = await service.purge.delegate({
      goal,
      workspace,
      dshSessionId: 'sess-user',
      level: 'L1',
      glossary: ['Acme Holdings:org'],
      scout: true,
      maxSlices: 3,
      concurrency: 2,
      waitSeconds: 10,
    })

    assert.equal(res.status, 'completed')
    assert.equal(res.results.length, 3)

    // User's bound conversation in settings.json was NOT overwritten by any slice
    assert.equal(service.configStore.getBoundConversation('sess-user'), 'user-bound-conv-999')

    const convIds = new Set()
    for (const item of res.results) {
      assert.ok(item.conversation_id)
      convIds.add(item.conversation_id)
      const parsed = JSON.parse(item.response)
      assert.equal(parsed.args.includes('--conversation'), false, `Slice ${item.slice_id} must not reuse --conversation`)
      const taskRec = service.runner.tasks.get(item.task_id)
      assert.equal(taskRec.dsh_session_id, `orch:${res.run_id}:${item.slice_id}`)
      assert.equal(taskRec.origin_session_id, 'sess-user')
    }
    assert.equal(convIds.size, 3, 'Each build slice must receive a distinct conversation_id')

    // All persisted JSON files are valid & uncorrupted
    const settings = JSON.parse(readFileSync(join(stateDir, 'settings.json'), 'utf8'))
    assert.equal(settings.sessions['sess-user'].conversationId, 'user-bound-conv-999')
    const tasks = JSON.parse(readFileSync(join(stateDir, 'tasks.json'), 'utf8'))
    assert.ok(Array.isArray(tasks) && tasks.length >= 4)
    const runJson = JSON.parse(readFileSync(join(stateDir, 'purge', 'runs', res.run_id, 'run.json'), 'utf8'))
    assert.equal(runJson.units.length, 4)
  } finally {
    if (origUnique === undefined) delete process.env.FAKE_AGY_UNIQUE_CONV
    else process.env.FAKE_AGY_UNIQUE_CONV = origUnique
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
