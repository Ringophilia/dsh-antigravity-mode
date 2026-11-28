import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAntigravityService } from '../lib/index.js'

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
    patch: { cliPath: makeFakeBinary(dir), autoClashProxy: false, defaultWaitSeconds: 15, permissionMode: 'yolo', purge: { enabled: true } },
  })
  return { service, stateDir, workspace }
}

test('delegate redacts before dispatch, restores on return, and never persists plaintext', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-purge-delegate-'))
  try {
    const { service, stateDir, workspace } = makeService(dir)
    const goal = 'Rename the owner field in the loader for Acme Holdings and rotate key sk-live-ABCDEFGH12345678.'

    const result = await service.purge.delegate({
      goal,
      workspace,
      dshSessionId: 'sess-a',
      level: 'L1',
      glossary: ['Acme Holdings:org'],
      scout: false,
      waitSeconds: 15,
    })

    assert.equal(result.ok, true)
    assert.equal(result.status, 'completed')
    assert.equal(result.results.length, 1)
    const body = result.results[0]

    // What reached the model contained no real entity.
    const persisted = readFileSync(join(stateDir, 'purge', 'runs', result.run_id, 'run.json'), 'utf8')
    const runRecord = JSON.parse(persisted)
    const sentPrompt = runRecord.units[0].prompt
    assert.ok(!sentPrompt.includes('Acme Holdings'))
    assert.ok(!sentPrompt.includes('sk-live-'))
    assert.match(sentPrompt, /«ORG_/)

    // tasks.json (prompt_preview + response) stays redacted too.
    const tasksJson = readFileSync(join(stateDir, 'tasks.json'), 'utf8')
    assert.ok(!tasksJson.includes('Acme Holdings'))
    assert.ok(!tasksJson.includes('sk-live-'))

    // The value returned to DSH is restored.
    assert.ok(body.response.includes('Acme Holdings'))
    assert.ok(!body.response.includes('«ORG_'))
    assert.equal(result.level, 'L1')
    assert.deepEqual(result.unresolved_placeholders, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mirror mode redacts file bodies, patches in the mirror, then writes back restored content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-purge-mirror-'))
  try {
    const { service, workspace } = makeService(dir)
    const configPath = join(workspace, 'config.js')
    writeFileSync(configPath, "export const OWNER = 'Acme Holdings'\nexport const KEY = 'sk-live-ABCDEFGH12345678'\n", 'utf8')

    const result = await service.purge.delegate({
      goal: 'Update config.js for Acme Holdings: PATCH_ECHO:config.js',
      workspace,
      dshSessionId: 'sess-b',
      level: 'L1',
      glossary: ['Acme Holdings:org'],
      mirror: true,
      scout: false,
      waitSeconds: 15,
    })

    assert.equal(result.status, 'completed')
    assert.ok(result.mirror, 'mirror info should be present')
    assert.ok(result.mirror.files >= 1)
    assert.ok(result.mirror.redacted >= 1, 'mirror file body should be redacted')
    assert.ok(result.writeback.written >= 1, 'write-back should have applied the patch')

    // The mirror itself only ever held placeholders.
    const mirrored = readFileSync(join(result.mirror.root, 'config.js'), 'utf8')
    assert.ok(!mirrored.includes('Acme Holdings') || mirrored.includes('patched by fake agy'))

    // The real file got the restored content, not the markers.
    const real = readFileSync(configPath, 'utf8')
    assert.match(real, /patched by fake agy/)
    assert.ok(real.includes('Acme Holdings'))
    assert.ok(!real.includes('«'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refusal ladder retries once in a fresh conversation and then succeeds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-purge-retry-'))
  const stateFile = join(dir, 'refuse-count.txt')
  try {
    const { service, workspace } = makeService(dir)
    process.env.FAKE_AGY_REFUSE_STATE = stateFile

    const result = await service.purge.delegate({
      goal: 'REFUSE_ME adjust the parser module',
      workspace,
      dshSessionId: 'sess-c',
      level: 'L1',
      scout: false,
      waitSeconds: 15,
    })

    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].attempts, 2)
    assert.equal(result.results[0].status, 'completed')
    assert.ok(existsSync(stateFile))
    assert.equal(readFileSync(stateFile, 'utf8').trim(), '2')
  } finally {
    delete process.env.FAKE_AGY_REFUSE_STATE
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dry run plans and redacts without dispatching anything', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-purge-dry-'))
  try {
    const { service, stateDir, workspace } = makeService(dir)
    const result = await service.purge.delegate({
      goal: 'Refactor the billing service used by Acme Holdings',
      workspace,
      dshSessionId: 'sess-d',
      level: 'L1',
      glossary: ['Acme Holdings:org'],
      dryRun: true,
    })

    assert.equal(result.dry_run, true)
    assert.equal(result.plan.length, 1) // single redacted unit for ordinary non-sensitive goal
    assert.ok(result.plan.every((unit) => !JSON.stringify(unit).includes('Acme Holdings') || unit.hits > 0))
    assert.equal(existsSync(join(stateDir, 'tasks.json')), false, 'dry run must not spawn any task')

    const withScout = await service.purge.delegate({
      goal: 'Refactor the billing service used by Acme Holdings',
      workspace,
      dshSessionId: 'sess-d',
      level: 'L1',
      glossary: ['Acme Holdings:org'],
      scout: true,
      dryRun: true,
    })
    assert.equal(withScout.dry_run, true)
    assert.equal(withScout.plan.length, 2) // scout + build
    assert.ok(withScout.plan.every((unit) => !JSON.stringify(unit).includes('Acme Holdings') || unit.hits > 0))
    assert.equal(existsSync(join(stateDir, 'tasks.json')), false, 'dry run with scout must not spawn any task')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
