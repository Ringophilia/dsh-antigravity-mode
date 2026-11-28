import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyToolActivity, computeLineDiffStats, TaskActivityTracker } from '../lib/activity-tracker.js'
import { createStreamState, orderedSteps, parseNdjsonLine } from '../lib/stream-parser.js'

test('computeLineDiffStats computes exact line additions, deletions, new/deleted files, and large-file fallback', () => {
  assert.deepEqual(computeLineDiffStats(null, 'a\nb\n'), { added: 2, removed: 0, isNew: true, isDeleted: false })
  assert.deepEqual(computeLineDiffStats('a\nb\nc\n', null), { added: 0, removed: 3, isNew: false, isDeleted: true })
  assert.deepEqual(computeLineDiffStats('a\nb\nc\n', 'a\nb\nc\n'), { added: 0, removed: 0, isNew: false, isDeleted: false })
  assert.deepEqual(
    computeLineDiffStats('const a = 1\nconst b = 2\nconst c = 3\n', 'const a = 1\nconst x = 10\nconst y = 20\nconst c = 3\n'),
    { added: 2, removed: 1, isNew: false, isDeleted: false },
  )

  const bigA = Array.from({ length: 600 }, (_, i) => `line-${i}`).join('\n')
  const bigB = `${bigA}\nextra-1\nextra-2\n`
  const bigDiff = computeLineDiffStats(bigA, bigB)
  assert.equal(bigDiff.added, 2)
  assert.equal(bigDiff.removed, 0)
})

test('classifyToolActivity maps read, edit, create, grep, command, web, and subagent tools', () => {
  const ws = 'C:\\repo'
  const a = classifyToolActivity('read_file', { parameters: { Path: 'C:\\repo\\src\\app.js' }, output: '12 lines' }, null, ws)
  assert.equal(a.kind, 'analyze')
  assert.equal(a.verb, 'Analyzed')
  assert.equal(a.targetLabel, 'src/app.js')
  assert.equal(a.detail, '12 lines')

  const e = classifyToolActivity('edit_file', { parameters: { Path: 'C:\\repo\\src\\app.js' } }, null, ws)
  assert.equal(e.kind, 'edit')
  assert.equal(e.verb, 'Edited')
  assert.equal(e.isMutation, true)

  const g = classifyToolActivity('grep_search', { parameters: { Query: 'TaskActivity', SearchDirectory: 'C:\\repo\\lib' } }, null, ws)
  assert.equal(g.kind, 'search')
  assert.equal(g.verb, 'Searched')
  assert.equal(g.targetLabel, 'TaskActivity')
  assert.equal(g.detail, 'in lib')

  const r = classifyToolActivity('run_command', { parameters: { CommandLine: 'npm test' } }, null, ws)
  assert.equal(r.kind, 'command')
  assert.equal(r.verb, 'Ran')
  assert.equal(r.targetLabel, 'npm test')
})

test('TaskActivityTracker tracks sequential edits, handles race before ACTIVE, and creates files with diffs', () => {
  const ws = mkdtempSync(join(tmpdir(), 'dsh-agy-track-'))
  try {
    mkdirSync(join(ws, 'src'), { recursive: true })
    const demoFile = join(ws, 'src', 'demo.js')
    const newFile = join(ws, 'src', 'newfile.js')
    writeFileSync(demoFile, 'const a = 1\nconst b = 2\nconst c = 3\nconsole.log(a + b + c)\n', 'utf8')

    const state = createStreamState('conv-1')
    const tracker = new TaskActivityTracker(ws)

    // 1) read_file DONE -> Analyzed + caches baseline
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: { name: 'read_file', parameters: { Path: demoFile }, output: '4 lines, 64 bytes' },
      },
    }), state, 100, tracker)

    // Simulate race: disk write happens BEFORE ACTIVE event arrives!
    writeFileSync(demoFile, 'const a = 1\nconst x = 10\nconst y = 20\nconst c = 3\nconsole.log(a + x + y + c)\n', 'utf8')
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'edit_file',
        tool_info: { name: 'edit_file', parameters: { Path: demoFile } },
      },
    }), state, 100, tracker)
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'edit_file',
        duration_seconds: 0.05,
        tool_info: { name: 'edit_file', parameters: { Path: demoFile } },
      },
    }), state, 100, tracker)

    // 3) Second consecutive edit to same file adds 1 incremental line
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'edit_file',
        tool_info: { name: 'edit_file', parameters: { Path: demoFile } },
      },
    }), state, 100, tracker)
    writeFileSync(demoFile, 'const a = 1\nconst x = 10\nconst y = 20\nconst c = 3\nconsole.log(a + x + y + c)\nexport { a }\n', 'utf8')
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'edit_file',
        tool_info: { name: 'edit_file', parameters: { Path: demoFile } },
      },
    }), state, 100, tracker)

    // 4) write_file creates brand new file
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 4,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'write_file',
        tool_info: { name: 'write_file', parameters: { Path: newFile } },
      },
    }), state, 100, tracker)
    writeFileSync(newFile, 'export const ok = true\nexport const v = 1\n', 'utf8')
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 4,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'write_file',
        tool_info: { name: 'write_file', parameters: { Path: newFile } },
      },
    }), state, 100, tracker)

    // 5) grep_search + run_command
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 5,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'grep_search',
        tool_info: { name: 'grep_search', parameters: { Query: 'demo' } },
      },
    }), state, 100, tracker)
    parseNdjsonLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 6,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'node --test' } },
      },
    }), state, 100, tracker)

    const steps = orderedSteps(state)
    assert.equal(steps[0].action_label, 'Analyzed')
    assert.equal(steps[0].target_label, 'src/demo.js')

    assert.equal(steps[1].action_label, 'Edited')
    assert.deepEqual(steps[1].diff, { added: 3, removed: 2, isNew: false, isDeleted: false })

    assert.equal(steps[2].action_label, 'Edited')
    assert.deepEqual(steps[2].diff, { added: 1, removed: 0, isNew: false, isDeleted: false })

    assert.equal(steps[3].action_label, 'Created')
    assert.deepEqual(steps[3].diff, { added: 2, removed: 0, isNew: true, isDeleted: false })

    assert.equal(steps[4].action_label, 'Searched')
    assert.equal(steps[5].action_label, 'Ran')

    const changes = tracker.getFileChanges()
    assert.equal(changes.length, 2)
    assert.equal(changes[0].rel_path, 'src/demo.js')
    assert.equal(changes[0].added, 4)
    assert.equal(changes[0].removed, 2)
    assert.equal(changes[0].edits, 2)
    assert.equal(changes[1].rel_path, 'src/newfile.js')
    assert.equal(changes[1].kind, 'create')
    assert.equal(changes[1].added, 2)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
