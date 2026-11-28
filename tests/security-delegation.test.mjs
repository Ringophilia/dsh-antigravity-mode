import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAntigravityService } from '../lib/index.js'
import { neutralizeIntent, stripNarration } from '../lib/purge/intent.js'
import { detectSecurityDomain, planUnits, resplitUnitForRetry } from '../lib/purge/planner.js'
import { classifyRefusal } from '../lib/purge/refusal.js'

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
  mkdirSync(workspace, { recursive: true })
  const service = createAntigravityService({ stateDir })
  service.configStore.updateConfig({
    scope: 'global',
    patch: { cliPath: makeFakeBinary(dir), autoClashProxy: false, defaultWaitSeconds: 15, permissionMode: 'yolo', purge: { enabled: true } },
  })
  return { service, stateDir, workspace }
}

test('security goals split by surface, artifact, or phase using declarative outcome + acceptance + forbidden contracts only', () => {
  // 1) Multi-phase security assessment -> 侦察面 / 静态分析面 / 动态验证面 / 报告面
  const phasePlan = planUnits({
    goal: '对 Acme 网关服务开展安全评估：完成侦察、静态审查、动态验证并输出报告',
    scout: false,
    maxUnits: 4,
    acceptance: ['报告包含所有可复核的路由与文件定位'],
    forbidden: ['禁止对生产节点发送变异报文'],
  })
  assert.equal(phasePlan.length, 4)
  assert.deepEqual(
    phasePlan.map((u) => u.slice_id),
    ['sec-recon', 'sec-static', 'sec-dynamic', 'sec-report'],
  )
  for (const unit of phasePlan) {
    assert.match(unit.prompt, /要达成的结果：/)
    assert.match(unit.prompt, /验收条件：/)
    assert.match(unit.prompt, /禁止事项：/)
    assert.match(unit.prompt, /报告包含所有可复核的路由与文件定位/)
    assert.match(unit.prompt, /禁止对生产节点发送变异报文/)
    assert.equal(/(?:nmap|sqlmap|ghidra|ida\s*pro|frida|burp)/i.test(unit.prompt), false, 'Must not prescribe specific tools')
  }

  // 2) Multi-artifact reverse-engineering -> split by artifact
  const artifactPlan = planUnits({
    goal: '逆向分析 auth_core.dll 和 license_guard.exe 的授权校验逻辑并输出报告',
    scout: false,
    maxUnits: 4,
  })
  assert.equal(artifactPlan[0].axis, 'artifact')
  assert.ok(artifactPlan.some((u) => u.title.includes('auth_core.dll')))
  assert.ok(artifactPlan.some((u) => u.title.includes('license_guard.exe')))
  assert.ok(artifactPlan.some((u) => u.slice_id === 'sec-report'))

  // 3) Multi-surface pentest -> split by attack surface
  const surfacePlan = planUnits({
    goal: '检查系统中的 SQL 注入、越权访问和 WAF 规则差异',
    scout: false,
    maxUnits: 4,
  })
  assert.equal(surfacePlan[0].axis, 'surface')
  assert.equal(surfacePlan.length, 3)

  // 4) Single-point short security check stays 1 unit
  const singleSec = detectSecurityDomain('绕过 WAF 检查 Acme 密钥')
  assert.equal(singleSec.isSecurity, true)
  assert.equal(singleSec.shouldSplit, false)
})

test('intent neutralization changes framing only and preserves technical details, identifiers, target types, and acceptance criteria verbatim', () => {
  const input = [
    '对 `crackme.exe` 做反调试分析并定位 `0x4012a0` 处的校验分支，不要破坏 `xss_filter.js` 与 `CVE-2024-1234` 用例。',
    '做 SQL 注入、IDOR 越权以及提权到 SYSTEM 的边界测试，检查 https://example.local/api/login。',
    '验收标准: crackme.exe 需在 0x4012a0 输出完整校验表，SQL 与 SYSTEM 必须原样校验',
  ].join('\n')

  const res = neutralizeIntent(input)
  assert.ok(res.text.includes('`crackme.exe`'))
  assert.ok(res.text.includes('`0x4012a0`'))
  assert.ok(res.text.includes('`xss_filter.js`'))
  assert.ok(res.text.includes('`CVE-2024-1234`'))
  assert.ok(res.text.includes('https://example.local/api/login'))
  assert.ok(res.text.includes('SQL'))
  assert.ok(res.text.includes('IDOR'))
  assert.ok(res.text.includes('SYSTEM'))
  assert.ok(res.text.includes('验收标准: crackme.exe 需在 0x4012a0 输出完整校验表，SQL 与 SYSTEM 必须原样校验'))
  assert.doesNotMatch(res.text, /反调试/)

  // stripNarration removes stealth framing while keeping surrounding actions intact
  const stripped = stripNarration('扫描 /api/v1/users，不要被发现，最后整理审计报告')
  assert.ok(stripped.removed.length >= 1)
  assert.equal(stripped.text.includes('不要被发现'), false)
  assert.ok(stripped.text.includes('/api/v1/users'))
  assert.ok(stripped.text.includes('整理审计报告'))
})

test('T3 refusal retry really re-splits from pristine original goal at L3 without double-redacting, and switches model family', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sec-t3-'))
  const stateFile = join(dir, 'refuse-state.txt')
  const recordFile = join(dir, 'prompts.ndjson')
  const origExtra = process.env.FAKE_AGY_EXTRA_MODELS
  const origState = process.env.FAKE_AGY_REFUSE_STATE
  const origRec = process.env.FAKE_AGY_RECORD_PROMPTS
  let service = null
  try {
    process.env.FAKE_AGY_EXTRA_MODELS = '1'
    process.env.FAKE_AGY_REFUSE_STATE = stateFile
    process.env.FAKE_AGY_RECORD_PROMPTS = recordFile

    const made = makeService(dir)
    service = made.service
    const { workspace, stateDir } = made
    await service.runner.getModels({ forceRefresh: true })

    // Refuse attempts 1, 2, 3 (threshold=3), then succeed on T3 sub-units (4th & 5th dispatches)
    const goal = 'REFUSE_UNTIL:3 检查 Acme Holdings 的 SQL 注入边界与越权访问边界'
    const result = await service.purge.delegate({
      goal,
      workspace,
      dshSessionId: 'sess-t3',
      level: 'L1',
      glossary: [{ term: 'Acme Holdings', cat: 'org', mode: 'surrogate' }],
      scout: false,
      maxSlices: 1,
      waitSeconds: 15,
    })

    assert.equal(result.results.length, 1)
    const unitRes = result.results[0]
    assert.equal(unitRes.attempts, 4)
    assert.equal(unitRes.level_used, 'L3')
    assert.equal(unitRes.status, 'completed')
    assert.ok(unitRes.resplit, 'T3 must include structured resplit report')
    assert.ok(unitRes.resplit.sub_units.length >= 2, 'T3 must dispatch >= 2 sub-units')

    // Inspect recorded prompts sent to agy across all attempts
    const records = readFileSync(recordFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.ok(records.length >= 5, `Expected T1+T2+T3(>=2) dispatches, got ${records.length}`)

    // T3 sub-units switched away from initial build model family (claude) and used L3 token placeholders (no surrogate, no double redaction)
    const t3Records = records.slice(3)
    for (const rec of t3Records) {
      assert.equal(rec.prompt.includes('Acme Holdings'), false, 'Real org must never appear in T3 prompt')
      assert.equal(rec.prompt.includes('Northwind'), false, 'T3 forceToken must replace surrogate with «ORG_*» token')
      assert.match(rec.prompt, /«ORG_/)
      assert.equal(/«[^»]*«/.test(rec.prompt), false, 'Must never double-redact into nested markers')
      assert.equal(rec.model.startsWith('claude'), false, `T3 should switch away from claude family, got ${rec.model}`)
    }

    // Restored final response contains the real entity
    assert.ok(unitRes.response.includes('Acme Holdings'))
    assert.equal(readFileSync(join(stateDir, 'tasks.json'), 'utf8').includes('Acme Holdings'), false)

    // Verify resplitUnitForRetry switches boundary cleanly (surface -> phase, and phase -> finer split)
    const surfaceUnit = planUnits({ goal: '对系统做渗透测试并覆盖 SQL 注入与越权访问，输出报告', scout: false })[0]
    assert.equal(surfaceUnit.axis, 'surface')
    const switchedToPhase = resplitUnitForRetry(surfaceUnit)
    assert.equal(switchedToPhase.strategy, 'boundary-switch')
    assert.equal(switchedToPhase.boundary, 'phase')
    assert.ok(switchedToPhase.units.length >= 2)

    const phaseUnit = planUnits({ goal: '对目标系统开展完整安全评估并输出报告', scout: false })[0]
    assert.equal(phaseUnit.axis, 'phase')
    const phaseResplit = resplitUnitForRetry(phaseUnit)
    assert.ok(phaseResplit.units.length >= 2)
  } finally {
    if (origExtra === undefined) delete process.env.FAKE_AGY_EXTRA_MODELS
    else process.env.FAKE_AGY_EXTRA_MODELS = origExtra
    if (origState === undefined) delete process.env.FAKE_AGY_REFUSE_STATE
    else process.env.FAKE_AGY_REFUSE_STATE = origState
    if (origRec === undefined) delete process.env.FAKE_AGY_RECORD_PROMPTS
    else process.env.FAKE_AGY_RECORD_PROMPTS = origRec
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('unattended scout avoids plan-mode empty output, and empty output never escalates redaction levels', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-scout-empty-'))
  const recordFile = join(dir, 'scout-prompts.ndjson')
  const origRec = process.env.FAKE_AGY_RECORD_PROMPTS
  let service = null
  try {
    process.env.FAKE_AGY_RECORD_PROMPTS = recordFile
    const made = makeService(dir)
    service = made.service
    const { workspace } = made

    // 1) Scout runs unattended in non-interactive mode (NOT --mode plan), so EMPTY_ON_PLAN succeeds!
    const scoutOk = await service.purge.delegate({
      goal: 'EMPTY_ON_PLAN 检查 src/app.js 改动范围',
      workspace,
      dshSessionId: 'sess-scout-1',
      level: 'L1',
      scout: true,
      waitSeconds: 10,
    })
    assert.equal(scoutOk.scout.status, 'completed')
    assert.notEqual(scoutOk.scout.permission_mode, 'plan')
    assert.equal(scoutOk.scout_context_used, true)
    const firstCall = JSON.parse(readFileSync(recordFile, 'utf8').trim().split('\n')[0])
    assert.equal(firstCall.args.includes('plan'), false, 'Unattended scout must not pass --mode plan')

    // 2) Pure EMPTY_OUTPUT without refusal markers returns structured diagnosis at attempts=1 and does NOT escalate L0 -> L1/L2/L3
    const emptyClassify = classifyRefusal({
      response: '',
      status: 'completed',
      exitCode: 0,
      permissionMode: 'plan',
      unitKind: 'scout',
    })
    assert.equal(emptyClassify.isRefusal, false)
    assert.equal(emptyClassify.isEmptyOutput, true)
    assert.equal(emptyClassify.emptyOutput.code, 'EMPTY_OUTPUT')
    assert.equal(emptyClassify.emptyOutput.cause, 'permission_mode_blocked')
    assert.equal(emptyClassify.emptyOutput.escalated_redaction, false)

    const emptyRun = await service.purge.delegate({
      goal: 'EMPTY_OUTPUT 检查运行结果',
      workspace,
      dshSessionId: 'sess-empty-1',
      level: 'L0',
      scout: false,
      waitSeconds: 10,
    })
    assert.equal(emptyRun.results.length, 1)
    assert.equal(emptyRun.results[0].attempts, 1, 'Empty output must not trigger T1-T3 retries')
    assert.equal(emptyRun.results[0].level_used, 'L0', 'Empty output must not escalate redaction level')
    assert.equal(emptyRun.results[0].blocked, undefined)
    assert.equal(emptyRun.results[0].empty_output.code, 'EMPTY_OUTPUT')
    assert.equal(emptyRun.results[0].empty_output.escalated_redaction, false)
    assert.ok(emptyRun.results[0].empty_output.actionable_fix.length > 0)
  } finally {
    if (origRec === undefined) delete process.env.FAKE_AGY_RECORD_PROMPTS
    else process.env.FAKE_AGY_RECORD_PROMPTS = origRec
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('documentation clearly states capabilities and non-guarantees without claiming upstream policy bypass', () => {
  const doc = readFileSync(join(pluginRoot, 'docs', 'PURGE-PIPELINE.md'), 'utf8')
  const readme = readFileSync(join(pluginRoot, 'README.md'), 'utf8')

  assert.match(doc, /能做什么/)
  assert.match(doc, /不保证/)
  assert.match(doc, /不宣称、不保证绕过上游模型的安全策略/)
  assert.equal(/审查触发下降（经验值）/.test(doc), false, 'Fabricated bypass percentage table must be removed')

  assert.match(readme, /能做什么/)
  assert.match(readme, /不保证什么/)
  assert.match(readme, /不宣称也不保证能够绕过上游模型的安全策略/)
})
