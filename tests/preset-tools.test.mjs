import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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

test('preset-tools registers 5 tools, enforces strictDelegation guard, and injects dynamic context', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-tools-'))
  let service = null
  try {
    const fakeBin = makeFakeBinary(dir)
    const stateDir = join(dir, 'state')
    const workspace = join(dir, 'ws')
    mkdirSync(workspace, { recursive: true })

    service = createAntigravityService({ stateDir })
    service.configStore.updateConfig({
      scope: 'global',
      patch: { cliPath: fakeBin, autoClashProxy: false, defaultWaitSeconds: 10 },
    })

    const registeredTools = new Map()
    const guards = []
    const contexts = []
    const mockCtx = {
      tools: {
        register(tool) { registeredTools.set(tool.name, tool) },
        guard(fn) { guards.push(fn); return () => {} },
      },
      systemPrompt: {
        context(entry) { contexts.push(entry); return () => {} },
      },
      get(key) {
        if (key === 'antigravityMode') return service
        if (key === 'systemPrompt') return this.systemPrompt
        return undefined
      },
    }

    applyPresetTools(mockCtx, { defineTool: (d) => d })

    assert.deepEqual(
      [...registeredTools.keys()].sort(),
      [
        'antigravity_cancel',
        'antigravity_continue',
        'antigravity_delegate',
        'antigravity_delegate_status',
        'antigravity_models',
        'antigravity_run',
        'antigravity_status',
        'antigravity_vault',
      ],
    )
    assert.equal(guards.length, 1)
    assert.equal(contexts.length, 1)

    const exec = {
      agent: { session: { id: 'root-sess-1', header: { cwd: workspace } } },
    }

    // Strict delegation OFF -> write allowed
    assert.equal(guards[0]({ ...exec, name: 'write' }), undefined)

    // Populate model catalog cache as host startup does
    await service.runner.getModels()

    // Strict delegation ON -> write/edit/apply_patch blocked, read/antigravity_run allowed
    service.configStore.updateConfig({
      scope: 'session',
      sessionId: 'root-sess-1',
      patch: { strictDelegation: true, modelFamily: 'gemini-4-neon', effort: 'high' },
    })
    assert.match(guards[0]({ ...exec, name: 'write' }), /严格委派模式已开启/)
    assert.match(guards[0]({ ...exec, name: 'edit' }), /严格委派模式已开启/)
    assert.equal(guards[0]({ ...exec, name: 'read' }), undefined)
    assert.equal(guards[0]({ ...exec, name: 'antigravity_run' }), undefined)

    // Dynamic context reflects live UI config
    const ctxText = contexts[0].text({ scope: exec.agent })
    assert.match(ctxText, /gemini-4-neon-high/)
    assert.match(ctxText, /严格委派/)

    // Tool execution auto-binds conversation_id, passes attachments, writes full_output_path, and continues smoothly
    const imgFile = join(dir, 'shot.png')
    writeFileSync(imgFile, 'FAKEPNG', 'utf8')
    const execWithAtt = {
      agent: {
        session: {
          id: 'root-sess-1',
          header: { cwd: workspace },
          ownEvents: () => [
            {
              type: 'user/message',
              data: {
                id: 'u1',
                message: {
                  content: [
                    { type: 'image', attachment: { id: 'a1', name: 'shot.png', mediaType: 'image/png' } },
                  ],
                },
              },
            },
          ],
        },
      },
    }
    mockCtx.get = (key) => {
      if (key === 'antigravityMode') return service
      if (key === 'systemPrompt') return mockCtx.systemPrompt
      if (key === 'attachments') return { imageHostPath: () => imgFile }
      return undefined
    }

    const runOut = JSON.parse(await registeredTools.get('antigravity_run').execute({ prompt: 'Do work' }, execWithAtt))
    assert.equal(runOut.status, 'completed')
    assert.equal(runOut.conversation_id, 'conv-dsh-001')
    assert.ok(runOut.full_output_path)
    assert.equal(runOut.attached_files.length, 1)
    const runPayload = JSON.parse(runOut.response)
    assert.ok(runPayload.args.includes('--add-dir'))
    assert.match(runPayload.echo, /shot\.png/)

    const contOut = JSON.parse(await registeredTools.get('antigravity_continue').execute({ prompt: 'Fix edge case' }, exec))
    assert.equal(contOut.status, 'completed')
    const contPayload = JSON.parse(contOut.response)
    assert.ok(contPayload.args.includes('--conversation'))
    assert.ok(contPayload.args.includes('conv-dsh-001'))

    const modelsOut = JSON.parse(await registeredTools.get('antigravity_models').execute({ refresh: true }, exec))
    assert.equal(modelsOut.ok, true)
    assert.equal(modelsOut.quota.ok, true)
    assert.equal(modelsOut.quota.credits, 420)
    assert.equal(modelsOut.session_usage.totalTasks, 2)
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
