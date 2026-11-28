import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigStore } from '../lib/config-store.js'
import { parseCreditsOutput, parseUsageJson, QuotaService } from '../lib/quota-service.js'
import { computeUsageStats, OutputStore } from '../lib/output-store.js'
import { collectTurnAttachments } from '../lib/attachment-bridge.js'

test('parseUsageJson and parseCreditsOutput parse JSON, TSV fallback, and credits', () => {
  const jsonOut = parseUsageJson(JSON.stringify({
    command: {
      name: 'usage',
      data: {
        description: 'Pro tier',
        groups: [
          {
            name: 'Claude / GPT',
            description: 'Shared pool',
            buckets: [
              { id: 'b1', name: '5h', window: '5h', remaining_fraction: 0.754, reset_time: '2026-11-28T10:00:00Z' },
              { id: 'b2', name: 'Weekly', window: 'weekly', remaining_fraction: 1.5, reset_time: '' },
            ],
          },
        ],
      },
    },
  }))
  assert.equal(jsonOut.description, 'Pro tier')
  assert.equal(jsonOut.groups.length, 1)
  assert.equal(jsonOut.groups[0].buckets[0].remainingPercent, 75)
  assert.equal(jsonOut.groups[0].buckets[1].remainingFraction, 1)

  const tsvOut = parseUsageTsvSample()
  assert.equal(tsvOut.groups.length, 1)
  assert.equal(tsvOut.groups[0].buckets[0].remainingPercent, 40)
  assert.equal(tsvOut.groups[0].buckets[0].window, 'weekly')

  const credits = parseCreditsOutput('Remaining credits\t125.5\nUpgrade\thttps://antigravity.google/g1-upgrade\n')
  assert.equal(credits.credits, 125.5)
  assert.equal(credits.upgradeUrl, 'https://antigravity.google/g1-upgrade')
})

function parseUsageTsvSample() {
  return parseUsageJson('Gemini\tWeekly Limit\t40%\t2026-12-01\n')
}

test('QuotaService caches results within TTL and preserves error hint on CLI failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-quota-'))
  try {
    const store = new ConfigStore(dir)
    let calls = 0
    let failMode = false
    const fakeBin = join(dir, 'agy.exe')
    writeFileSync(fakeBin, 'stub', 'utf8')
    store.updateConfig({ scope: 'global', patch: { cliPath: fakeBin, autoClashProxy: false } })

    const svc = new QuotaService(store, {
      ttlMs: 60_000,
      execFn: async (_bin, args) => {
        calls += 1
        if (failMode) return { exitCode: 1, stdout: '', stderr: 'authentication required' }
        if (args.includes('/usage')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              command: {
                name: 'usage',
                data: {
                  description: 'Test',
                  groups: [{ name: 'Gemini', buckets: [{ id: 'g1', name: '5h', window: '5h', remaining_fraction: 0.9, reset_time: '' }] }],
                },
              },
            }),
          }
        }
        return { exitCode: 0, stderr: '', stdout: 'Remaining credits\t50\n' }
      },
    })

    const first = await svc.getQuota()
    assert.equal(first.ok, true)
    assert.equal(first.credits, 50)
    assert.equal(first.groups[0].buckets[0].remainingPercent, 90)
    assert.equal(calls, 2)

    const cached = await svc.getQuota()
    assert.equal(cached.ok, true)
    assert.equal(calls, 2)

    failMode = true
    const refreshed = await svc.getQuota({ forceRefresh: true })
    assert.equal(refreshed.ok, false)
    assert.match(refreshed.error, /authentication/i)
    assert.ok(refreshed.hint)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('QuotaService serializes /usage -> /credits, retries timeout once, and supersedes stuck inflight', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-qserial-'))
  try {
    const store = new ConfigStore(dir)
    const fakeBin = join(dir, 'agy.exe')
    writeFileSync(fakeBin, 'stub', 'utf8')
    store.updateConfig({ scope: 'global', patch: { cliPath: fakeBin, autoClashProxy: false } })

    const activeCmds = new Set()
    let usageAttempts = 0
    const svc = new QuotaService(store, {
      ttlMs: 60_000,
      retryDelayMs: 5,
      staleInflightMs: 15,
      execFn: async (_bin, args) => {
        const tag = args.includes('/usage') ? 'usage' : 'credits'
        assert.equal(activeCmds.size, 0, `Concurrent agy calls detected during ${tag}`)
        activeCmds.add(tag)
        await new Promise((r) => setTimeout(r, 10))
        activeCmds.delete(tag)
        if (tag === 'usage') {
          usageAttempts += 1
          if (usageAttempts === 1) throw new Error('`agy -p /usage` timed out after 38000ms')
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [{ id: 'g', name: '5h', window: '5h', remaining_fraction: 0.7 }] }] } },
            }),
          }
        }
        return { exitCode: 0, stderr: '', stdout: 'Remaining credits\t88\n' }
      },
    })

    const res = await svc.getQuota({ forceRefresh: true })
    assert.equal(usageAttempts, 2)
    assert.equal(res.ok, true)
    assert.equal(res.credits, 88)

    // Supersede stuck inflight when forceRefresh is called past staleInflightMs
    let releaseStuck
    const stuckSvc = new QuotaService(store, {
      ttlMs: 60_000,
      retryDelayMs: 1,
      staleInflightMs: 10,
      execFn: async (_bin, args) => {
        if (stuckSvc.generation === 1 && args.includes('/usage')) {
          await new Promise((r) => { releaseStuck = r })
          return { exitCode: 0, stderr: '', stdout: JSON.stringify({ command: { name: 'usage', data: { groups: [] } } }) }
        }
        if (args.includes('/usage')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [{ id: 'g', name: '5h', window: '5h', remaining_fraction: 0.99 }] }] } },
            }),
          }
        }
        return { exitCode: 0, stderr: '', stdout: 'Remaining credits\t10\n' }
      },
    })
    const p1 = stuckSvc.getQuota({ forceRefresh: true })
    await new Promise((r) => setTimeout(r, 25))
    const p2 = await stuckSvc.getQuota({ forceRefresh: true })
    assert.equal(p2.ok, true)
    assert.equal(p2.groups[0].buckets[0].remainingPercent, 99)
    if (releaseStuck) releaseStuck()
    await p1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OutputStore writes/reads Markdown transcripts, rejects unsafe ids, prunes >100 files, and aggregates usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-out-'))
  try {
    const store = new OutputStore(dir)
    const bad = store.readTaskOutput('../secret')
    assert.equal(bad.ok, false)

    for (let i = 1; i <= 102; i += 1) {
      const id = `task-${String(i).padStart(3, '0')}`
      const p = store.writeTaskOutput({
        task_id: id,
        status: 'completed',
        cli_status: 'SUCCESS',
        model: 'gemini-4-neon-high',
        effort: 'high',
        permission_mode: 'auto',
        workspace: dir,
        conversation_id: 'conv-1',
        duration_seconds: 1.5,
        created_at: new Date(1700000000000 + i * 1000).toISOString(),
        completed_at: new Date(1700000001000 + i * 1000).toISOString(),
        prompt_preview: `Prompt ${i}`,
        response: `Result body ${i}`,
        usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 3, total_tokens: 20 },
      })
      assert.ok(p && existsSync(p))
      const ts = new Date(1700000000000 + i * 10000)
      utimesSync(p, ts, ts)
    }

    assert.equal(existsSync(join(store.outputsDir, 'task-001.md')), false)
    assert.equal(existsSync(join(store.outputsDir, 'task-002.md')), false)
    assert.equal(existsSync(join(store.outputsDir, 'task-102.md')), true)

    const readBack = store.readTaskOutput('task-102', 5000)
    assert.equal(readBack.ok, true)
    assert.match(readBack.content, /Result body 102/)
    assert.match(readBack.content, /gemini-4-neon-high/)

    const stats = computeUsageStats([
      { task_id: 'a', dsh_session_id: 's1', status: 'completed', duration_seconds: 2.5, usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } },
      { task_id: 'b', dsh_session_id: 's2', status: 'failed', duration_seconds: 1.0, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
    ], 's1')
    assert.equal(stats.totalTasks, 1)
    assert.equal(stats.completed, 1)
    assert.equal(stats.tokens.total, 150)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('collectTurnAttachments materializes current-turn image and file attachments from session events', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-att-'))
  try {
    const srcDir = join(dir, 'src')
    const stateDir = join(dir, 'state')
    mkdirSync(srcDir, { recursive: true })
    const imgSrc = join(srcDir, 'ui.png')
    const docSrc = join(srcDir, 'spec.txt')
    writeFileSync(imgSrc, 'PNGDATA', 'utf8')
    writeFileSync(docSrc, 'SPEC_CONTENT', 'utf8')

    const mockCtx = {
      get(key) {
        if (key === 'attachments') {
          return {
            imageHostPath: (ref) => (ref.id === 'img-1' ? imgSrc : null),
            fileHostPath: (ref) => (ref.id === 'file-1' ? docSrc : null),
          }
        }
        return undefined
      },
    }
    const exec = {
      agent: {
        session: {
          id: 'sess-att-1',
          ownEvents: () => [
            {
              type: 'user/message',
              data: {
                id: 'msg-1',
                message: {
                  content: [
                    { type: 'text', text: 'check screenshot' },
                    { type: 'image', attachment: { id: 'img-1', name: 'screenshot.png', mediaType: 'image/png' } },
                    { type: 'file', attachment: { id: 'file-1', name: 'notes', mediaType: 'text/plain' } },
                  ],
                },
              },
            },
          ],
        },
      },
    }

    const res = collectTurnAttachments({ ctx: mockCtx, exec, stateDir, rootSessionId: 'sess-att-1' })
    assert.equal(res.files.length, 2)
    assert.ok(res.attachmentsDir && existsSync(res.attachmentsDir))
    assert.equal(readFileSync(res.files[0].path, 'utf8'), 'PNGDATA')
    assert.equal(res.files[1].name, 'notes.txt')
    assert.match(res.promptBlock, /view_file/)
    assert.match(res.promptBlock, /screenshot\.png/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
