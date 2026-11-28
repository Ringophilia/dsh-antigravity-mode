/**
 * Subprocess helpers, CLI argument builder, and process-tree termination for `agy`.
 */
import { spawn } from 'node:child_process'
import { extname } from 'node:path'
import { isEffortUnsupportedModel, normalizeEffortValue } from './model-catalog.js'
import { buildDiagnosticHintFromText } from './reliability.js'

export function prepareExec(binary, args) {
  if (process.platform === 'win32' && ['.cmd', '.bat'].includes(extname(binary).toLowerCase())) {
    return {
      command: process.env.COMSPEC || 'cmd.exe',
      argv: ['/c', binary, ...args],
    }
  }
  return { command: binary, argv: args }
}

export function buildAgyArgs({
  permissionMode = 'yolo',
  model = '',
  effort = '',
  settings = null,
  agent = '',
  addDirs = [],
  conversationId = '',
  timeoutSeconds = 3600,
  disableSlashCommands = false,
} = {}) {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json']
  if (permissionMode === 'yolo') {
    args.push('--dangerously-skip-permissions')
  } else if (permissionMode === 'auto' || permissionMode === 'accept-edits' || permissionMode === 'plan') {
    args.push('--mode', permissionMode)
  }
  const cleanModel = String(model || '').trim()
  const cleanEffort = normalizeEffortValue(effort)
  if (cleanModel) args.push('--model', cleanModel)
  if (cleanEffort && !isEffortUnsupportedModel(cleanModel)) args.push('--effort', cleanEffort)
  if (typeof settings === 'string' && settings.trim()) {
    args.push('--settings', settings.trim())
  } else if (settings && typeof settings === 'object' && Object.keys(settings).length > 0) {
    args.push('--settings', JSON.stringify(settings))
  }
  const cleanAgent = String(agent || '').trim()
  if (cleanAgent) args.push('--agent', cleanAgent)
  if (Array.isArray(addDirs)) {
    for (const dir of addDirs) {
      const cleaned = String(dir || '').trim()
      if (cleaned) args.push('--add-dir', cleaned)
    }
  }
  const cleanConvId = String(conversationId || '').trim()
  if (cleanConvId) args.push('--conversation', cleanConvId)
  if (timeoutSeconds > 0) args.push('--print-timeout', `${Math.round(timeoutSeconds)}s`)
  if (disableSlashCommands) args.push('--disable-slash-commands')
  return args
}

export function buildDiagnosticHint(errorText, stderrTail, effectiveProxy, proxyMeta = null) {
  return buildDiagnosticHintFromText(errorText, stderrTail, effectiveProxy, proxyMeta)
}

/** Spawn a subprocess silently without creating or flashing a console window on Windows. */
export function spawnSilent(binary, args, options = {}) {
  const { command, argv } = prepareExec(binary, args)
  return spawn(command, argv, {
    ...options,
    windowsHide: true,
    detached: false,
    shell: false,
  })
}

export function terminateChildTree(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.killed) {
      resolve()
      return
    }
    let settled = false
    let guard = null
    let timer = null
    let shortTimer = null
    const done = () => {
      if (settled) return
      settled = true
      if (guard) { clearTimeout(guard); guard = null }
      if (timer) { clearTimeout(timer); timer = null }
      if (shortTimer) { clearTimeout(shortTimer); shortTimer = null }
      resolve()
    }

    proc.once('close', done)
    proc.once('exit', done)

    if (process.platform === 'win32' && proc.pid) {
      try {
        const killer = spawn('taskkill', ['/F', '/T', '/PID', String(proc.pid)], {
          windowsHide: true,
          detached: false,
          shell: false,
          stdio: 'ignore',
        })
        killer.once('exit', () => {
          if (proc.exitCode !== null) {
            shortTimer = setTimeout(done, 20)
            if (typeof shortTimer.unref === 'function') shortTimer.unref()
          }
        })
        killer.once('error', () => {
          try { proc.kill() } catch { /* ignore */ }
          shortTimer = setTimeout(done, 150)
          if (typeof shortTimer.unref === 'function') shortTimer.unref()
        })
        guard = setTimeout(done, 3000)
        if (typeof guard.unref === 'function') guard.unref()
        return
      } catch { /* fall through */ }
    }

    try { proc.kill() } catch { /* ignore */ }
    timer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch { /* ignore */ }
      shortTimer = setTimeout(done, 500)
      if (typeof shortTimer.unref === 'function') shortTimer.unref()
    }, 2000)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

export function execQuickCli(binary, args, env, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const proc = spawnSilent(binary, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const outChunks = []
    const errChunks = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      void terminateChildTree(proc)
      reject(new Error(`\`agy ${args.join(' ')}\` timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    proc.stdout.on('data', (chunk) => outChunks.push(chunk))
    proc.stderr.on('data', (chunk) => errChunks.push(chunk))
    proc.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    proc.once('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exitCode: code ?? -1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      })
    })
  })
}
