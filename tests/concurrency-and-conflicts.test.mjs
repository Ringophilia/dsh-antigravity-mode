import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

test('same session defaults to 3 concurrent tasks, queues excess without error, and drains FIFO on completion or cancel', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-conc-limit-'))
  const origUnique = process.env.FAKE_AGY_UNIQUE_CONV
  let service = null
  try {
    process.env.FAKE_AGY_UNIQUE_CONV = '1'
    const made = makeService(dir)
    service = made.service
    const { workspace, stateDir } = made

    assert.equal(service.configStore.getDefaults().maxConcurrentTasks, 3)

    // Launch 4 tasks concurrently with default limit=3 -> 3 run simultaneously, 4th queues cleanly
    const t1 = await service.runner.startTask({ prompt: 'SLEEP:0.35 t1', workspace, dshSessionId: 'sess-c1', newConversation: true, waitSeconds: 0 })
    const t2 = await service.runner.startTask({ prompt: 'SLEEP:0.35 t2', workspace, dshSessionId: 'sess-c1', newConversation: true, waitSeconds: 0 })
    const t3 = await service.runner.startTask({ prompt: 'SLEEP:0.35 t3', workspace, dshSessionId: 'sess-c1', newConversation: true, waitSeconds: 0 })
    const t4 = await service.runner.startTask({ prompt: 'SLEEP:0.15 t4', workspace, dshSessionId: 'sess-c1', newConversation: true, waitSeconds: 0 })

    assert.equal(t1.status, 'running')
    assert.equal(t2.status, 'running')
    assert.equal(t3.status, 'running')
    assert.equal(t4.status, 'queued')
    assert.equal(t4.queue_position, 1)
    assert.equal(t4.queued_reason, 'concurrency_limit')

    const state = await service.getState('sess-c1', { lightweight: true })
    assert.equal(state.concurrency.running, 3)
    assert.equal(state.concurrency.queued, 1)
    assert.equal(state.activeTasks.length, 4)

    const registeredTools = new Map()
    applyPresetTools({
      tools: { register(t) { registeredTools.set(t.name, t) }, guard() { return () => {} } },
      systemPrompt: { context() { return () => {} } },
      get(k) { return k === 'antigravityMode' ? service : undefined },
    }, { defineTool: (d) => d })
    const allStatus = JSON.parse(await registeredTools.get('antigravity_status').execute(
      { all: true },
      { agent: { session: { id: 'sess-c1', header: { cwd: workspace } } } },
    ))
    assert.equal(allStatus.ok, true)
    assert.equal(allStatus.concurrency.running, 3)
    assert.equal(allStatus.concurrency.queued, 1)
    assert.equal(allStatus.active_tasks.length, 4)

    // Cancel t2 -> t4 promotes to running without disturbing t1 or t3!
    const canceledT2 = await service.runner.cancelTask({ taskId: t2.task_id })
    assert.equal(canceledT2.status, 'canceled')

    const [done1, done3, done4] = await Promise.all([
      service.runner.getTask({ taskId: t1.task_id, waitSeconds: 8 }),
      service.runner.getTask({ taskId: t3.task_id, waitSeconds: 8 }),
      service.runner.getTask({ taskId: t4.task_id, waitSeconds: 8 }),
    ])
    assert.equal(done1.status, 'completed')
    assert.equal(done3.status, 'completed')
    assert.equal(done4.status, 'completed')
    assert.equal(new Set([done1.conversation_id, done3.conversation_id, done4.conversation_id]).size, 3)

    // Queued task can also be canceled directly before promotion
    service.configStore.updateConfig({ scope: 'session', sessionId: 'sess-c2', patch: { maxConcurrentTasks: 1 } })
    const hold = await service.runner.startTask({ prompt: 'SLEEP:0.4 hold', workspace, dshSessionId: 'sess-c2', newConversation: true, waitSeconds: 0 })
    const qCancel = await service.runner.startTask({ prompt: 'SLEEP:0.1 qcancel', workspace, dshSessionId: 'sess-c2', newConversation: true, waitSeconds: 0 })
    assert.equal(hold.status, 'running')
    assert.equal(qCancel.status, 'queued')
    const canceledQ = await service.runner.cancelTask({ taskId: qCancel.task_id })
    assert.equal(canceledQ.status, 'canceled')
    const holdDone = await service.runner.getTask({ taskId: hold.task_id, waitSeconds: 5 })
    assert.equal(holdDone.status, 'completed')

    const saved = JSON.parse(readFileSync(join(stateDir, 'tasks.json'), 'utf8'))
    assert.ok(saved.some((t) => t.task_id === done4.task_id && t.status === 'completed'))
  } finally {
    if (origUnique === undefined) delete process.env.FAKE_AGY_UNIQUE_CONV
    else process.env.FAKE_AGY_UNIQUE_CONV = origUnique
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('concurrent tasks editing different files or different workspaces run in parallel with isolated diffs, steps, and outputs', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-conc-diff-'))
  const origUnique = process.env.FAKE_AGY_UNIQUE_CONV
  let service = null
  try {
    process.env.FAKE_AGY_UNIQUE_CONV = '1'
    const made = makeService(dir)
    service = made.service
    const wsA = made.workspace
    const wsB = join(dir, 'wsB')
    mkdirSync(join(wsB, 'src'), { recursive: true })

    writeFileSync(join(wsA, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
    writeFileSync(join(wsA, 'src', 'b.js'), 'export const b = 1\n', 'utf8')
    writeFileSync(join(wsB, 'src', 'a.js'), 'export const wsB_a = 1\n', 'utf8')

    const handler = mountApiHandler(service)
    const registeredTools = new Map()
    applyPresetTools({
      tools: { register(t) { registeredTools.set(t.name, t) }, guard() { return () => {} } },
      systemPrompt: { context() { return () => {} } },
      get(k) { return k === 'antigravityMode' ? service : undefined },
    }, { defineTool: (d) => d })
    const exec = { agent: { session: { id: 'sess-diff', header: { cwd: wsA } } } }

    const [ra, rb, rc] = await Promise.all([
      registeredTools.get('antigravity_run').execute({ prompt: 'EDIT_FILE:src/a.js:180:MARK_A', target_files: 'src/a.js', wait_seconds: 10 }, exec),
      registeredTools.get('antigravity_run').execute({ prompt: 'EDIT_FILE:src/b.js:180:MARK_B', target_files: 'src/b.js', wait_seconds: 10 }, exec),
      registeredTools.get('antigravity_run').execute({ prompt: 'EDIT_FILE:src/a.js:180:MARK_WSB', workspace: wsB, target_files: 'src/a.js', wait_seconds: 10 }, exec),
    ])
    const ta = JSON.parse(ra)
    const tb = JSON.parse(rb)
    const tc = JSON.parse(rc)

    assert.equal(ta.status, 'completed')
    assert.equal(tb.status, 'completed')
    assert.equal(tc.status, 'completed')
    assert.equal(new Set([ta.conversation_id, tb.conversation_id, tc.conversation_id]).size, 3)

    // Each task's diff contains ONLY its own file and marker
    const diffA = await callApi(handler, { op: 'readDiff', taskId: ta.task_id })
    const diffB = await callApi(handler, { op: 'readDiff', taskId: tb.task_id })
    const diffC = await callApi(handler, { op: 'readDiff', taskId: tc.task_id })
    assert.equal(diffA.json.files.length, 1)
    assert.equal(diffA.json.files[0].rel_path, 'src/a.js')
    assert.equal(diffB.json.files.length, 1)
    assert.equal(diffB.json.files[0].rel_path, 'src/b.js')
    assert.equal(diffC.json.files.length, 1)
    assert.equal(diffC.json.files[0].rel_path, 'src/a.js')

    // Per-task outputs on disk did not clobber each other
    assert.match(readFileSync(ta.full_output_path, 'utf8'), /MARK_A/)
    assert.doesNotMatch(readFileSync(ta.full_output_path, 'utf8'), /MARK_B/)
    assert.match(readFileSync(tb.full_output_path, 'utf8'), /MARK_B/)
    assert.match(readFileSync(tc.full_output_path, 'utf8'), /MARK_WSB/)

    assert.match(readFileSync(join(wsA, 'src', 'a.js'), 'utf8'), /MARK_A/)
    assert.match(readFileSync(join(wsA, 'src', 'b.js'), 'utf8'), /MARK_B/)
    assert.match(readFileSync(join(wsB, 'src', 'a.js'), 'utf8'), /MARK_WSB/)
  } finally {
    if (origUnique === undefined) delete process.env.FAKE_AGY_UNIQUE_CONV
    else process.env.FAKE_AGY_UNIQUE_CONV = origUnique
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('same-workspace same-file protection queues or rejects conflicts without blocking unrelated files, and aborts undeclared runtime collision', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-file-conflict-'))
  const origUnique = process.env.FAKE_AGY_UNIQUE_CONV
  let service = null
  try {
    process.env.FAKE_AGY_UNIQUE_CONV = '1'
    const made = makeService(dir)
    service = made.service
    const { workspace } = made
    writeFileSync(join(workspace, 'src', 'shared.js'), 'export const v = 0\n', 'utf8')
    writeFileSync(join(workspace, 'src', 'other.js'), 'export const o = 0\n', 'utf8')

    // 1) Pre-declared queue policy + non-head-of-line blocking for unrelated file
    const first = await service.runner.startTask({
      prompt: 'EDIT_FILE:src/shared.js:350:FIRST',
      workspace,
      dshSessionId: 'sess-fc',
      targetFiles: ['src/shared.js'],
      newConversation: true,
      waitSeconds: 0,
    })
    const secondQueued = await service.runner.startTask({
      prompt: 'EDIT_FILE:src/shared.js:80:SECOND',
      workspace,
      dshSessionId: 'sess-fc',
      targetFiles: ['src/shared.js'],
      newConversation: true,
      waitSeconds: 0,
    })
    const unrelatedThird = await service.runner.startTask({
      prompt: 'EDIT_FILE:src/other.js:80:OTHER',
      workspace,
      dshSessionId: 'sess-fc',
      targetFiles: ['src/other.js'],
      newConversation: true,
      waitSeconds: 0,
    })

    assert.equal(first.status, 'running')
    assert.equal(secondQueued.status, 'queued')
    assert.equal(secondQueued.queued_reason, 'file_conflict')
    assert.deepEqual(secondQueued.conflicting_files, ['src/shared.js'])
    assert.equal(unrelatedThird.status, 'running')

    // 2) Error policy rejects immediately with FILE_CONFLICT & valid UTF-8 Chinese message
    await assert.rejects(
      () => service.runner.startTask({
        prompt: 'EDIT_FILE:src/shared.js:50:ERR',
        workspace,
        dshSessionId: 'sess-fc',
        targetFiles: ['src/shared.js'],
        onFileConflict: 'error',
        newConversation: true,
        waitSeconds: 0,
      }),
      (err) => err.code === 'FILE_CONFLICT' && /工作区文件写冲突/.test(err.message) && !err.message.includes('\uFFFD'),
    )

    const [d1, d2, d3] = await Promise.all([
      service.runner.getTask({ taskId: first.task_id, waitSeconds: 8 }),
      service.runner.getTask({ taskId: secondQueued.task_id, waitSeconds: 8 }),
      service.runner.getTask({ taskId: unrelatedThird.task_id, waitSeconds: 8 }),
    ])
    assert.equal(d1.status, 'completed')
    assert.equal(d2.status, 'completed')
    assert.equal(d3.status, 'completed')

    const sharedContent = readFileSync(join(workspace, 'src', 'shared.js'), 'utf8')
    assert.match(sharedContent, /FIRST/)
    assert.match(sharedContent, /SECOND/)

    // 3) Undeclared runtime file collision: holder succeeds, newcomer fails with FILE_CONFLICT
    const holder = await service.runner.startTask({
      prompt: 'EDIT_FILE:src/shared.js:350:HOLDER',
      workspace,
      dshSessionId: 'sess-rt',
      newConversation: true,
      waitSeconds: 0.08,
    })
    // Wait briefly until holder enters edit_file ACTIVE and claims src/shared.js
    for (let i = 0; i < 30; i += 1) {
      const snap = service.runner.getTaskSnapshot({ taskId: holder.task_id })
      if ((snap?.steps?.length || snap?.recent_steps?.length || 0) >= 2) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const collider = await service.runner.startTask({
      prompt: 'EDIT_FILE:src/shared.js:1200:COLLIDER',
      workspace,
      dshSessionId: 'sess-rt',
      newConversation: true,
      waitSeconds: 8,
    })
    const holderDone = await service.runner.getTask({ taskId: holder.task_id, waitSeconds: 8 })
    assert.equal(holderDone.status, 'completed')
    assert.equal(collider.status, 'failed')
    assert.equal(collider.error_code, 'FILE_CONFLICT')
    assert.match(collider.error, /检测到并发文件写冲突/)
    assert.doesNotMatch(readFileSync(join(workspace, 'src', 'shared.js'), 'utf8'), /COLLIDER/)
  } finally {
    if (origUnique === undefined) delete process.env.FAKE_AGY_UNIQUE_CONV
    else process.env.FAKE_AGY_UNIQUE_CONV = origUnique
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('all source, UI, lock, and doc files are valid UTF-8 without BOM or mojibake', () => {
  const dec = new TextDecoder('utf-8', { fatal: true })
  const checkFile = (relPath) => {
    const abs = join(pluginRoot, relPath)
    const buf = readFileSync(abs)
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
    assert.equal(hasBom, false, `${relPath} must not have UTF-8 BOM`)
    const text = dec.decode(buf)
    assert.equal(text.includes('\uFFFD'), false, `${relPath} contains replacement character U+FFFD`)
    assert.equal(/[\u951f\u65a4\u62f7]/.test(text), false, `${relPath} contains mojibake characters`)
  }

  const walk = (dirRel) => {
    for (const name of readdirSync(join(pluginRoot, dirRel))) {
      const rel = dirRel ? `${dirRel}/${name}` : name
      if (name === 'node_modules' || name === '.git') continue
      const st = statSync(join(pluginRoot, rel))
      if (st.isDirectory()) walk(rel)
      else if (/\.(?:js|mjs|json|yml|md)$/i.test(name)) checkFile(rel)
    }
  }
  walk('')
})
