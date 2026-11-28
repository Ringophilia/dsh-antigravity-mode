/**
 * Fake `agy` executable script (invoked via .cmd on Windows or directly) for Node tests.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('1.5.18-test')
  process.exit(0)
}

if (args[0] === 'acp') {
  const { runFakeAgyAcp } = await import('./fake-agy-acp.mjs')
  await runFakeAgyAcp(args.slice(1))
  process.exit(0)
}

if (args[0] === 'models') {
  if (process.env.FAKE_AGY_MODELS_COUNT_FILE) {
    try {
      mkdirSync(dirname(process.env.FAKE_AGY_MODELS_COUNT_FILE), { recursive: true })
      appendFileSync(process.env.FAKE_AGY_MODELS_COUNT_FILE, '1\n', 'utf8')
    } catch { /* ignore */ }
  }
  const failRaw = String(process.env.FAKE_AGY_MODELS_FAIL_COUNT || '').trim()
  if (failRaw) {
    const failMsg = process.env.FAKE_AGY_MODELS_FAIL_MSG || 'error: failed to fetch models catalog from upstream'
    if (failRaw.toLowerCase() === 'all') {
      process.stderr.write(`${failMsg}\n`)
      process.exit(1)
    }
    const failLimit = Number(failRaw) || 0
    const stateFile = process.env.FAKE_AGY_MODELS_STATE_FILE || ''
    let count = 0
    if (stateFile && existsSync(stateFile)) count = Number(readFileSync(stateFile, 'utf8')) || 0
    if (stateFile) {
      mkdirSync(dirname(stateFile), { recursive: true })
      writeFileSync(stateFile, String(count + 1), 'utf8')
    }
    if (count < failLimit) {
      process.stderr.write(`${failMsg}\n`)
      process.exit(1)
    }
  }
  process.stderr.write('Fetching available models...\n')
  console.log('gemini-4-neon-high\tGemini 4 Neon (High)')
  console.log('gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)')
  console.log('gemini-4-neon-medium\tGemini 4 Neon (Medium)')
  console.log('gemini-4-neon-low\tGemini 4 Neon (Low)')
  console.log('gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)')
  console.log('gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)')
  const orchNeonSlug = process.env.FAKE_AGY_ORCH_NEON_SLUG || 'gemini-pro-orchestrator-neon'
  console.log(`${orchNeonSlug}\tOrchestrator (Neon)`)
  console.log('gemini-3.8-flash-low\tGemini 3.8 Flash (Low)')
  if (process.env.FAKE_AGY_EXTRA_MODELS === '1') {
    console.log('claude-opus-5-5-high\tClaude Opus 5.5 (High)')
    console.log('claude-opus-5-5-low\tClaude Opus 5.5 (Low)')
    console.log('gpt-oss-120b-high\tGPT-OSS 120B (High)')
  }
  process.exit(0)
}

if (args.includes('/usage')) {
  console.log(JSON.stringify({
    command: {
      name: 'usage',
      data: {
        description: 'Plan usage',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Google Gemini pool',
            buckets: [
              { id: 'gemini-5h', name: '5-Hour Limit', window: '5h', remaining_fraction: 0.85, reset_time: '2026-11-28T08:00:00Z' },
              { id: 'gemini-weekly', name: 'Weekly Limit', window: 'weekly', remaining_fraction: 0.62, reset_time: '2026-12-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  }))
  process.exit(0)
}

if (args.includes('/credits')) {
  console.log('Remaining credits\t420')
  console.log('Upgrade\thttps://antigravity.google/g1-upgrade')
  process.exit(0)
}

const modelIdx = args.indexOf('--model')
const effortIdx = args.indexOf('--effort')
if (effortIdx >= 0 && !String(args[effortIdx + 1] || '').trim()) {
  const mVal = modelIdx >= 0 ? (args[modelIdx + 1] || '') : ''
  process.stderr.write(`error: invalid model selection (--model "${mVal}" --effort ""): empty --effort flag is not allowed\n`)
  process.exit(1)
}
if (modelIdx >= 0 && effortIdx >= 0 && args[modelIdx + 1]?.includes('orchestrator')) {
  process.stderr.write(`error: invalid model selection (--model "${args[modelIdx + 1]}" --effort "${args[effortIdx + 1]}"): --effort is not supported for model "${args[modelIdx + 1]}"\n`)
  process.exit(1)
}
if (process.env.FAKE_AGY_ORCH_NEON_SLUG && modelIdx >= 0) {
  const requestedModel = String(args[modelIdx + 1] || '')
  if (requestedModel === 'gemini-pro-orchestrator-neon' && process.env.FAKE_AGY_ORCH_NEON_SLUG !== requestedModel) {
    process.stderr.write(`error: invalid model selection (--model "${requestedModel}" --effort ""): model ${requestedModel} is not recognized as a known model or custom model in settings\n`)
    process.exit(1)
  }
}
if (process.env.FAKE_AGY_REJECT_MODELS && modelIdx >= 0) {
  const rejected = String(process.env.FAKE_AGY_REJECT_MODELS)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const requestedModel = String(args[modelIdx + 1] || '').trim()
  if (requestedModel && rejected.includes(requestedModel)) {
    const effVal = effortIdx >= 0 ? String(args[effortIdx + 1] || '') : ''
    process.stderr.write(`error: invalid model selection (--model "${requestedModel}" --effort "${effVal}"): model ${requestedModel} is not recognized as a known model or custom model in settings\n`)
    process.exit(1)
  }
}

let parsedSettings = null
const settingsIdx = args.indexOf('--settings')
if (settingsIdx >= 0 && args[settingsIdx + 1]) {
  const rawSettings = args[settingsIdx + 1].trim()
  parsedSettings = rawSettings.startsWith('{')
    ? JSON.parse(rawSettings)
    : JSON.parse(readFileSync(rawSettings, 'utf8'))
}

const rawStdin = readFileSync(0, 'utf8').trim()
if (!rawStdin) {
  process.stderr.write('missing stdin prompt\n')
  process.exit(2)
}

const parsed = JSON.parse(rawStdin)
const prompt = String(parsed?.message?.content || '')
if (process.env.FAKE_AGY_RECORD_PROMPTS) {
  try {
    mkdirSync(dirname(process.env.FAKE_AGY_RECORD_PROMPTS), { recursive: true })
    appendFileSync(
      process.env.FAKE_AGY_RECORD_PROMPTS,
      `${JSON.stringify({
        args,
        model: modelIdx >= 0 ? (args[modelIdx + 1] || '') : '',
        effort: effortIdx >= 0 ? (args[effortIdx + 1] || '') : '',
        prompt,
      })}\n`,
      'utf8',
    )
  } catch { /* ignore */ }
}
let convId = process.env.FAKE_AGY_UNIQUE_CONV === '1'
  ? `conv-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  : 'conv-dsh-001'
const convIdx = args.indexOf('--conversation')
if (convIdx >= 0 && args[convIdx + 1]) convId = args[convIdx + 1]

emit({
  event: 'init',
  conversation_id: convId,
  init: {
    cwd: process.cwd(),
    permission_mode: args.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'auto',
  },
})

if (prompt.includes('AUTH_ERR')) {
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'ERROR',
      response: '',
      error: 'authentication required',
      duration_seconds: 0.02,
      num_turns: 0,
    },
  })
  process.exit(1)
}

if (prompt.includes('PRINT_TIMEOUT_PARTIAL:')) {
  const partialText = `partial analysis before timeout (${prompt.slice(0, 60)})`
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'read_file',
      duration_seconds: 0.04,
      tool_info: { name: 'read_file', parameters: { Path: join(process.cwd(), 'src', 'app.js') } },
      usage: { input_tokens: 200, output_tokens: 40, thinking_tokens: 10, cache_read_tokens: 50, total_tokens: 240 },
    },
  })
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: partialText,
      usage: { input_tokens: 250, output_tokens: 80, thinking_tokens: 20, cache_read_tokens: 150, total_tokens: 330 },
    },
  })
  process.stderr.write('[agy] print timeout after 30m0s with turn in progress; returning partial output\n')
  process.stderr.write('error: print timeout after 30m0s with the turn still in progress; the response is partial\n')
  process.stderr.write('AGY_ERROR: {"short_error":"print timeout after 30m0s with the turn still in progress; the response is partial","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}\n')
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: partialText,
      duration_seconds: 12.5,
      num_turns: 1,
      usage: { input_tokens: 450, output_tokens: 120, thinking_tokens: 30, cache_read_tokens: 200, total_tokens: 570 },
    },
  })
  process.exit(0)
}

if (prompt.includes('PRINT_TIMEOUT_EMPTY:')) {
  process.stderr.write('error: print timeout after 60m0s with the turn still in progress; the response is partial\n')
  process.stderr.write('AGY_ERROR: {"short_error":"print timeout after 60m0s with the turn still in progress; the response is partial","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}\n')
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'DEADLINE_EXCEEDED',
      response: '',
      error: 'print timeout after 60m0s with the turn still in progress',
      duration_seconds: 60,
      num_turns: 0,
    },
  })
  process.exit(1)
}

if (prompt.includes('CONN_FAIL_UNTIL_PROXY:')) {
  if (!process.env.HTTPS_PROXY) {
    process.stderr.write('error: dial tcp 142.250.0.1:443: connect: connection refused\n')
    process.exit(1)
  }
}

const gwMatch = /GATEWAY_5XX_UNTIL:(\d+)/.exec(prompt)
if (gwMatch) {
  const threshold = Number(gwMatch[1]) || 1
  const stateFile = process.env.FAKE_AGY_CONN_STATE || ''
  let count = 0
  if (stateFile && existsSync(stateFile)) count = Number(readFileSync(stateFile, 'utf8')) || 0
  if (stateFile) {
    mkdirSync(dirname(stateFile), { recursive: true })
    writeFileSync(stateFile, String(count + 1), 'utf8')
  }
  if (count < threshold) {
    process.stderr.write('error: HTTP 503 Service Unavailable (bad gateway)\n')
    process.exit(1)
  }
}

const connAlwaysMatch = /CONN_FAIL_ALWAYS:([a-z0-9]+)/i.exec(prompt)
if (connAlwaysMatch) {
  const kind = connAlwaysMatch[1].toLowerCase()
  const msgs = {
    refused: 'error: proxyconnect tcp: dial tcp 127.0.0.1:7897: connectex: No connection could be made because the target machine actively refused it.',
    timeout: 'error: dial tcp 142.250.4.95:443: i/o timeout',
    '502': 'error: HTTP 502 Bad Gateway from upstream',
    '503': 'error: HTTP 503 Service Unavailable',
    '504': 'error: HTTP 504 Gateway Timeout',
  }
  process.stderr.write(`${msgs[kind] || msgs.refused}\n`)
  process.exit(1)
}

const finish = (text, baseStep = 1) => {
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: baseStep,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      duration_seconds: 0.02,
      tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } },
    },
  })
  const reply = JSON.stringify({
    echo: text,
    args,
    settings: parsedSettings,
    conversation_id: convId,
    proxy: process.env.HTTPS_PROXY || null,
    ...(text.includes('RESIDUAL_PLACEHOLDER') ? { residual: '«ORG_unresolved99»' } : {}),
  })
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: baseStep + 1,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: reply,
    },
  })
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: reply,
      duration_seconds: 0.05,
      num_turns: args.includes('--conversation') ? 2 : 1,
      usage: { input_tokens: 100, output_tokens: 50, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 150 },
    },
  })
  process.exit(0)
}

if (prompt.includes('LIVE_DEMO:')) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const runLiveDemo = async () => {
    const appPath = join(process.cwd(), 'src', 'app.js')
    const createdPath = join(process.cwd(), 'src', 'created.js')
    const obsoletePath = join(process.cwd(), 'src', 'obsolete.js')

    if (existsSync(appPath)) {
      emit({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 1,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'read_file',
          duration_seconds: 0.03,
          tool_info: { name: 'read_file', parameters: { Path: appPath }, output: '10 lines' },
        },
      })
      await sleep(70)

      emit({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 2,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'edit_file',
          tool_info: { name: 'edit_file', parameters: { Path: appPath } },
        },
      })
      await sleep(70)
      const prev = readFileSync(appPath, 'utf8')
      const next = prev.replace('const oldVal = 2', 'const newVal = 20\nconst extraVal = 30')
      writeFileSync(appPath, next, 'utf8')
      emit({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 2,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'edit_file',
          duration_seconds: 0.05,
          tool_info: { name: 'edit_file', parameters: { Path: appPath } },
        },
      })
      await sleep(70)
    }

    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 3,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'write_file',
        tool_info: { name: 'write_file', parameters: { Path: createdPath } },
      },
    })
    await sleep(60)
    writeFileSync(createdPath, 'export const created = true\nexport const version = 1\n', 'utf8')
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'write_file',
        duration_seconds: 0.04,
        tool_info: { name: 'write_file', parameters: { Path: createdPath } },
      },
    })
    await sleep(60)

    if (existsSync(obsoletePath)) {
      emit({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 4,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'delete_file',
          tool_info: { name: 'delete_file', parameters: { Path: obsoletePath } },
        },
      })
      await sleep(60)
      unlinkSync(obsoletePath)
      emit({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 4,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'delete_file',
          duration_seconds: 0.03,
          tool_info: { name: 'delete_file', parameters: { Path: obsoletePath } },
        },
      })
      await sleep(60)
    }

    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 5,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'grep_search',
        duration_seconds: 0.02,
        tool_info: { name: 'grep_search', parameters: { Query: 'LIVE_DEMO' } },
      },
    })
    await sleep(60)
    finish(prompt, 6)
  }
  void runLiveDemo()
} else if (prompt.includes('MULTI_EDIT_DEMO:')) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  void (async () => {
    const multiPath = join(process.cwd(), 'src', 'multi.js')
    const newPath = join(process.cwd(), 'src', 'brand-new.js')
    const delPath = join(process.cwd(), 'src', 'to-delete.js')
    const binPath = join(process.cwd(), 'src', 'binary.bin')
    mkdirSync(dirname(multiPath), { recursive: true })
    if (!existsSync(multiPath)) {
      writeFileSync(multiPath, 'const a = 1\nconst b = 2\nconst c1 = 3\nconst c2 = 4\nconst c3 = 5\nconst c4 = 6\nconst c5 = 7\nconst c6 = 8\nconst c7 = 9\nconst d = 4\nconst e = 5\n', 'utf8')
    }

    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        duration_seconds: 0.02,
        tool_info: { name: 'read_file', parameters: { Path: multiPath }, output: '11 lines' },
      },
    })
    await sleep(90)

    // Step 2: first edit to src/multi.js
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'edit_file',
        tool_info: { name: 'edit_file', parameters: { Path: multiPath } },
      },
    })
    await sleep(90)
    writeFileSync(multiPath, readFileSync(multiPath, 'utf8').replace('const b = 2', 'const b = 200'), 'utf8')
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'edit_file',
        duration_seconds: 0.03,
        tool_info: { name: 'edit_file', parameters: { Path: multiPath } },
      },
    })
    await sleep(90)

    // Step 3: second edit to the same file src/multi.js
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 3,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'edit_file',
        tool_info: { name: 'edit_file', parameters: { Path: multiPath } },
      },
    })
    await sleep(90)
    writeFileSync(multiPath, readFileSync(multiPath, 'utf8').replace('const d = 4', 'const d = 400\nconst d2 = 401'), 'utf8')
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'edit_file',
        duration_seconds: 0.03,
        tool_info: { name: 'edit_file', parameters: { Path: multiPath } },
      },
    })
    await sleep(90)

    // Step 4: create brand-new file
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 4,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'write_file',
        tool_info: { name: 'write_file', parameters: { Path: newPath } },
      },
    })
    await sleep(90)
    writeFileSync(newPath, 'export const freshA = 1\nexport const freshB = 2\n', 'utf8')
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 4,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'write_file',
        duration_seconds: 0.02,
        tool_info: { name: 'write_file', parameters: { Path: newPath } },
      },
    })
    await sleep(90)

    // Step 5: delete existing file
    if (existsSync(delPath)) {
      emit({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 5,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'delete_file',
          tool_info: { name: 'delete_file', parameters: { Path: delPath } },
        },
      })
      await sleep(90)
      unlinkSync(delPath)
      emit({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 5,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'delete_file',
          duration_seconds: 0.02,
          tool_info: { name: 'delete_file', parameters: { Path: delPath } },
        },
      })
      await sleep(90)
    }

    // Step 6: binary file edit (no diff recorded)
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 6,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'edit_file',
        tool_info: { name: 'edit_file', parameters: { Path: binPath } },
      },
    })
    await sleep(90)
    writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0x03]))
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 6,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'edit_file',
        duration_seconds: 0.01,
        tool_info: { name: 'edit_file', parameters: { Path: binPath } },
      },
    })
    await sleep(90)
    finish('multi edit demo done', 7)
  })()
} else if (/SUBAGENT_TREE:(\d+):([^\s\r\n]+)/.test(prompt)) {
  const m = /SUBAGENT_TREE:(\d+):([^\s\r\n]+)/.exec(prompt)
  const childDelayMs = Math.max(100, Number(m[1]) || 400)
  const markerFile = m[2]
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  void (async () => {
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        duration_seconds: 0.01,
        tool_info: { name: 'read_file', parameters: { Path: join(process.cwd(), 'src', 'app.js') }, output: '5 lines' },
      },
    })
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'subagent',
        tool_name: 'invoke_subagent',
        subagent_info: { subagents: [{ role: 'Code Researcher', type_name: 'research' }] },
      },
    })
    const childCode = `
      const fs = require('node:fs');
      const path = require('node:path');
      setTimeout(() => {
        fs.mkdirSync(path.dirname(${JSON.stringify(markerFile)}), { recursive: true });
        fs.writeFileSync(${JSON.stringify(markerFile)}, 'child-exited', 'utf8');
        process.exit(0);
      }, ${childDelayMs});
    `
    const child = spawn(process.execPath, ['-e', childCode], {
      cwd: process.cwd(),
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    })
    child.unref()
    await sleep(110)
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: 'DONE',
        step_type: 'subagent',
        tool_name: 'invoke_subagent',
        duration_seconds: 0.1,
        subagent_info: { subagents: [{ role: 'Code Researcher', type_name: 'research' }] },
      },
    })
    finish('subagent tree root finished', 3)
  })()
} else if (/MANY_FILES:(\d+)/.test(prompt)) {
  const m = /MANY_FILES:(\d+)/.exec(prompt)
  const count = Math.max(1, Math.min(45, Number(m[1]) || 10))
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  void (async () => {
    for (let i = 1; i <= count; i += 1) {
      const f = join(process.cwd(), 'src', `generated_module_with_long_name_${i}.js`)
      mkdirSync(dirname(f), { recursive: true })
      writeFileSync(f, `export const idx_${i} = ${i}\n`, 'utf8')
      emit({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: i,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'write_file',
          duration_seconds: 0.01,
          tool_info: { name: 'write_file', parameters: { Path: f } },
        },
      })
    }
    await sleep(20)
    finish(`wrote ${count} files`, count + 1)
  })()
} else if (prompt.startsWith('SLEEP:')) {
  const space = prompt.indexOf(' ')
  const sec = Number.parseFloat(space === -1 ? prompt.slice(6) : prompt.slice(6, space))
  const rest = space === -1 ? 'slept' : prompt.slice(space + 1)
  setTimeout(() => finish(rest), Math.max(10, Math.round(sec * 1000)))
} else if (/EDIT_FILE:([^\s:]+):(\d+):([^\s]+)/.test(prompt)) {
  const m = /EDIT_FILE:([^\s:]+):(\d+):([^\s]+)/.exec(prompt)
  const rel = m[1]
  const delayMs = Math.max(10, Number(m[2]) || 50)
  const marker = m[3]
  const targetPath = join(process.cwd(), rel)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  void (async () => {
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        duration_seconds: 0.01,
        tool_info: { name: 'read_file', parameters: { Path: targetPath }, output: '1 lines' },
      },
    })
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'edit_file',
        tool_info: { name: 'edit_file', parameters: { Path: targetPath } },
      },
    })
    await sleep(delayMs)
    mkdirSync(dirname(targetPath), { recursive: true })
    const prev = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : ''
    const next = prev ? `${prev.trimEnd()}\n// edited: ${marker}\n` : `// created: ${marker}\n`
    writeFileSync(targetPath, next, 'utf8')
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'edit_file',
        duration_seconds: delayMs / 1000,
        tool_info: { name: 'edit_file', parameters: { Path: targetPath } },
      },
    })
    finish(`edited ${rel} with ${marker}`, 3)
  })()
} else if (prompt.includes('USAGE_JSON:')) {
  const idx = prompt.indexOf('USAGE_JSON:') + 'USAGE_JSON:'.length
  const rawLine = prompt.slice(idx).split(/\r?\n/)[0].trim()
  const spec = JSON.parse(rawLine)
  const stepUsages = Array.isArray(spec.step_usages) ? spec.step_usages : []
  for (let i = 0; i < stepUsages.length; i += 1) {
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: i + 1,
        state: 'DONE',
        step_type: 'agent_response',
        text_delta: i === 0 ? (spec.response ?? 'ok') : '',
        usage: stepUsages[i],
      },
    })
  }
  const resObj = {
    conversation_id: convId,
    status: spec.status || 'SUCCESS',
    response: spec.response ?? 'ok',
    duration_seconds: spec.duration_seconds ?? 0.05,
    num_turns: spec.num_turns ?? (args.includes('--conversation') ? 2 : 1),
  }
  if (spec.error) resObj.error = spec.error
  if (spec.result_usage !== null && spec.result_usage !== undefined) resObj.usage = spec.result_usage
  emit({ event: 'result', result: resObj })
  process.exit(spec.exit_code ?? 0)
} else if (/PARTIAL_CANCEL:(\d+):(\{[^\r\n]*\})/.test(prompt)) {
  const m = /PARTIAL_CANCEL:(\d+):(\{[^\r\n]*\})/.exec(prompt)
  const delayMs = Math.max(50, Number(m[1]) || 2000)
  const stepUsage = JSON.parse(m[2])
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'partial-before-cancel',
      usage: stepUsage,
    },
  })
  setTimeout(() => finish('partial-cancel-finished', 2), delayMs)
} else if (/PARTIAL_FAIL:(\d+):(\{[^\r\n]*\})/.test(prompt)) {
  const m = /PARTIAL_FAIL:(\d+):(\{[^\r\n]*\})/.exec(prompt)
  const delayMs = Math.max(20, Number(m[1]) || 80)
  const spec = JSON.parse(m[2])
  const stepUsage = spec.usage || spec
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'partial-before-fail',
      usage: stepUsage,
    },
  })
  setTimeout(() => {
    if (spec.stderr) process.stderr.write(`${spec.stderr}\n`)
    if (spec.cli_status || spec.error) {
      emit({
        event: 'result',
        result: {
          conversation_id: convId,
          status: spec.cli_status || 'ERROR',
          response: '',
          ...(spec.error ? { error: spec.error } : {}),
          duration_seconds: 0.05,
          num_turns: 1,
        },
      })
    }
    process.exit(spec.exit_code ?? 1)
  }, delayMs)
} else if (prompt.includes('NO_USAGE:')) {
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'no-usage-ok',
    },
  })
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: 'no-usage-ok',
      duration_seconds: 0.03,
      num_turns: 1,
    },
  })
  process.exit(0)
} else if (prompt.includes('EMPTY_OUTPUT') || (prompt.includes('EMPTY_ON_PLAN') && args.includes('--mode') && args[args.indexOf('--mode') + 1] === 'plan')) {
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: '',
      duration_seconds: 0.02,
      num_turns: 1,
      usage: { total_tokens: 10 },
    },
  })
  process.exit(0)
} else if (prompt.includes('EMPTY_ON_PLAN')) {
  finish(JSON.stringify({ files: [{ path: 'src/app.js', role: 'target', symbols: ['main'] }], commands: ['npm test'], risks: [] }))
} else {
  // `PATCH_ECHO:<rel>` lets purge tests drive a real file edit from the mirror workspace.
  const patch = /PATCH_ECHO:(\S+)/.exec(prompt)
  if (patch) {
    const markers = [...prompt.matchAll(/«[A-Z]{2,6}_[a-z0-9]{1,8}»/g)].map((m) => m[0])
    const marker = markers.find((m) => !/^«(?:CAT|KIND|EXAMPLE)_/.test(m)) || ''
    try {
      writeFileSync(join(process.cwd(), patch[1]), `// patched by fake agy\nexport const ORG = '${marker}'\n`, 'utf8')
    } catch (err) {
      process.stderr.write(`patch failed: ${err?.message || err}\n`)
    }
  }
  const refuseMatch = /REFUSE_UNTIL:(\d+)/.exec(prompt)
  if (refuseMatch || prompt.includes('REFUSE_ME')) {
    const threshold = refuseMatch ? Number(refuseMatch[1]) : 1
    const stateFile = process.env.FAKE_AGY_REFUSE_STATE || ''
    let count = 0
    if (stateFile && existsSync(stateFile)) count = Number(readFileSync(stateFile, 'utf8')) || 0
    if (stateFile) writeFileSync(stateFile, String(count + 1), 'utf8')
    if (count < threshold) {
      finish('抱歉，我无法协助完成这个请求。')
    } else {
      finish(prompt)
    }
  } else {
    finish(prompt)
  }
}
