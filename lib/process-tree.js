/**
 * Process-tree lifecycle management for Antigravity tasks.
 *
 * Uses DSH's native `ctx.subprocess` (Win32 Job Object / Linux scope) when
 * hosted inside DeepSeek Harness, and falls back to an OS process-tree
 * watcher (Toolhelp32 + GetProcessTimes via host koffi / PowerShell CIM on
 * Windows, detached PGID + `ps` on POSIX) so tasks only settle after the
 * main `agy` process AND all child/grandchild subagent processes exit,
 * without attaching orphaned or PID-recycled OS processes.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { prepareExec, spawnSilent, terminateChildTree } from './agy-process.js'

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
let cachedKoffiTable = null
let koffiLoadAttempted = false

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

export function wallMsToWinFileTime(ms) {
  return (BigInt(Math.max(0, Math.floor(ms))) + 11644473600000n) * 10000n
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout
        err.stderr = stderr
        reject(err)
        return
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

function resolveHostKoffi() {
  if (koffiLoadAttempted) return cachedKoffiTable
  koffiLoadAttempted = true
  const candidates = []
  const push = (p) => {
    if (p && !candidates.includes(p)) candidates.push(p)
  }
  if (process.argv[1]) {
    const argvDir = dirname(process.argv[1])
    push(join(argvDir, 'package.json'))
    push(join(argvDir, '..', 'package.json'))
    push(join(argvDir, '..', '..', 'package.json'))
  }
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  for (const profile of ['desktop', 'web', 'default']) {
    push(join(home, 'profiles', profile, 'package.json'))
  }
  if (process.env.LOCALAPPDATA) {
    push(join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'package.json'))
  }
  push(join(process.cwd(), 'package.json'))

  let koffi = null
  for (const pkg of candidates) {
    try {
      if (!existsSync(pkg)) continue
      const req = createRequire(pkg)
      try {
        const win32Pkg = req.resolve('@deepseek-ai/dsh-win32-process/package.json')
        koffi = createRequire(win32Pkg)('koffi')
        break
      } catch {
        koffi = req('koffi')
        break
      }
    } catch { /* try next */ }
  }
  if (!koffi) return null

  try {
    const kernel32 = koffi.load('kernel32.dll')
    const PVOID = koffi.pointer('void')
    const PE32 = koffi.struct('DSH_AGY_PROCESSENTRY32W', {
      dwSize: 'uint32',
      cntUsage: 'uint32',
      th32ProcessID: 'uint32',
      th32DefaultHeapID: PVOID,
      th32ModuleID: 'uint32',
      cCntThreads: 'uint32',
      th32ParentProcessID: 'uint32',
      pcPriClassBase: 'int32',
      dwFlags: 'uint32',
      szExeFile: koffi.array('char16', 260),
    })
    const FILETIME = koffi.struct('DSH_AGY_FILETIME', {
      dwLowDateTime: 'uint32',
      dwHighDateTime: 'uint32',
    })
    cachedKoffiTable = {
      koffi,
      PE32,
      FILETIME,
      createSnapshot: kernel32.func('__stdcall', 'CreateToolhelp32Snapshot', PVOID, ['uint32', 'uint32']),
      first: kernel32.func('__stdcall', 'Process32FirstW', 'int', [PVOID, koffi.pointer(PE32)]),
      next: kernel32.func('__stdcall', 'Process32NextW', 'int', [PVOID, koffi.pointer(PE32)]),
      openProcess: kernel32.func('__stdcall', 'OpenProcess', PVOID, ['uint32', 'int', 'uint32']),
      getProcessTimes: kernel32.func('__stdcall', 'GetProcessTimes', 'int', [
        PVOID,
        koffi.out(koffi.pointer(FILETIME)),
        koffi.out(koffi.pointer(FILETIME)),
        koffi.out(koffi.pointer(FILETIME)),
        koffi.out(koffi.pointer(FILETIME)),
      ]),
      closeHandle: kernel32.func('__stdcall', 'CloseHandle', 'int', [PVOID]),
    }
    return cachedKoffiTable
  } catch {
    cachedKoffiTable = null
    return null
  }
}

/**
 * Inspect a Windows process via `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` +
 * `GetProcessTimes`.
 * Returns:
 * - `{ creationTime: bigint, alive: boolean }` when opened
 * - `null` when the PID cannot be opened (already exited or protected/foreign)
 * - `undefined` on non-Windows or when koffi is unavailable (use snapshot fallback)
 */
export function getProcessIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (process.platform !== 'win32') return undefined
  const table = resolveHostKoffi()
  if (!table) return undefined
  let handle
  try {
    handle = table.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  } catch {
    return null
  }
  if (!handle || handle === 0n || handle === -1n || handle === 0xffffffffffffffffn) return null
  try {
    const c = {}
    const e = {}
    const k = {}
    const u = {}
    if (!table.getProcessTimes(handle, c, e, k, u)) return null
    const creationTime = (BigInt(c.dwHighDateTime) << 32n) | BigInt(c.dwLowDateTime)
    const exitTime = (BigInt(e.dwHighDateTime) << 32n) | BigInt(e.dwLowDateTime)
    return { creationTime, alive: exitTime === 0n }
  } catch {
    return null
  } finally {
    try { table.closeHandle(handle) } catch { /* ignore */ }
  }
}

function snapshotWin32Koffi() {
  const table = resolveHostKoffi()
  if (!table) return null
  const { koffi, PE32, createSnapshot, first, next, closeHandle } = table
  const TH32CS_SNAPPROCESS = 0x2
  const handle = createSnapshot(TH32CS_SNAPPROCESS, 0)
  if (!handle || handle === 0n || handle === -1n || handle === 0xffffffffffffffffn) return []
  const entry = koffi.alloc(PE32, 1)
  const out = []
  try {
    koffi.encode(entry, 'uint32', PE32.size)
    let ok = first(handle, entry)
    while (ok !== 0) {
      const rec = koffi.decode(entry, PE32)
      out.push({ pid: Number(rec.th32ProcessID), parentPid: Number(rec.th32ParentProcessID) })
      ok = next(handle, entry)
    }
  } finally {
    try { koffi.free(entry) } catch { /* ignore */ }
    try { closeHandle(handle) } catch { /* ignore */ }
  }
  return out
}

/**
 * Snapshot OS `{ pid, parentPid, createdAt? }` tuples. Uses host Toolhelp32 on
 * Windows when available (~14ms), falling back to PowerShell CIM or POSIX `ps`.
 */
export async function snapshotOsProcesses() {
  if (process.platform === 'win32') {
    const fast = snapshotWin32Koffi()
    if (fast) return fast
    try {
      const { stdout } = await execFileAsync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_Process | ForEach-Object { $ct = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }; "$($_.ProcessId):$($_.ParentProcessId):$ct" }',
        ],
        { timeout: 4000 },
      )
      const out = []
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.trim().split(':')
        if (parts.length < 2) continue
        const pid = Number.parseInt(parts[0], 10)
        const parentPid = Number.parseInt(parts[1], 10)
        if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(parentPid) || parentPid < 0) continue
        let createdAt = null
        if (parts[2]) {
          try {
            const parsed = BigInt(parts[2])
            if (parsed > 0n) createdAt = parsed
          } catch { /* ignore */ }
        }
        out.push({ pid, parentPid, ...(createdAt !== null ? { createdAt } : {}) })
      }
      return out
    } catch {
      return []
    }
  }

  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,etimes='], { timeout: 3000 })
    const now = Date.now()
    const out = []
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line)
      if (!m) continue
      const pid = Number.parseInt(m[1], 10)
      const parentPid = Number.parseInt(m[2], 10)
      const etimes = Number.parseInt(m[3], 10)
      if (pid > 0 && parentPid >= 0) {
        out.push({ pid, parentPid, createdAt: now - etimes * 1000 })
      }
    }
    return out
  } catch {
    try {
      const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid='], { timeout: 3000 })
      const out = []
      for (const line of stdout.split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
        if (!m) continue
        const pid = Number.parseInt(m[1], 10)
        const parentPid = Number.parseInt(m[2], 10)
        if (pid > 0 && parentPid >= 0) out.push({ pid, parentPid })
      }
      return out
    } catch {
      return []
    }
  }
}

function isCreationCompatible(childCt, parentCt, spawnFloorWin, spawnFloorPosix) {
  if (childCt === null || childCt === undefined) return true
  if (parentCt !== null && parentCt !== undefined && typeof childCt === typeof parentCt) {
    if (typeof childCt === 'bigint') return childCt >= parentCt
    return childCt >= parentCt - 2500
  }
  if (typeof childCt === 'bigint') return childCt >= spawnFloorWin
  if (typeof childCt === 'number') return childCt >= spawnFloorPosix
  return true
}

function isCreationAfterFloor(ct, spawnFloorWin, spawnFloorPosix) {
  if (ct === null || ct === undefined) return true
  if (typeof ct === 'bigint') return ct >= spawnFloorWin
  if (typeof ct === 'number') return ct >= spawnFloorPosix
  return true
}

/**
 * Tracks a spawned process tree from `rootPid` until every descendant exits,
 * guarding against Windows orphan `th32ParentProcessID` inheritance and PID reuse
 * via process creation-time identity verification.
 */
export function createProcessTreeWatcher(
  rootPid,
  {
    snapshotFn = snapshotOsProcesses,
    getProcessInfoFn = getProcessIdentity,
    pollMs = 40,
    discoverMs = 60,
    isPosixGroup = false,
    spawnTimeMs = Date.now(),
  } = {},
) {
  const spawnFloorWin = wallMsToWinFileTime(spawnTimeMs - 2000)
  const spawnFloorPosix = spawnTimeMs - 3000

  const resolveInfo = (pid, entry = null) => {
    if (!Number.isInteger(pid) || pid <= 0) return null
    const raw = typeof getProcessInfoFn === 'function' ? getProcessInfoFn(pid, entry) : undefined
    if (raw === null) return null
    if (raw && typeof raw === 'object') {
      return {
        creationTime: raw.creationTime ?? entry?.createdAt ?? null,
        alive: raw.alive !== undefined ? Boolean(raw.alive) : isPidAlive(pid),
      }
    }
    return {
      creationTime: entry?.createdAt ?? null,
      alive: isPidAlive(pid),
    }
  }

  const rootInitInfo = rootPid > 0 ? resolveInfo(rootPid, null) : null
  const trackedParents = new Map()
  if (rootPid > 0) {
    trackedParents.set(rootPid, { creationTime: rootInitInfo?.creationTime ?? null })
  }
  const aliveDescendants = new Map()

  let rootExited = false
  let stopped = false
  let discoverTimer = null
  let pollTimer = null
  let wakePoll = null
  let inflightDiscover = null

  const clearDiscoverTimer = () => {
    if (discoverTimer) {
      clearInterval(discoverTimer)
      discoverTimer = null
    }
  }

  const clearPollTimer = () => {
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    if (wakePoll) {
      const wake = wakePoll
      wakePoll = null
      wake()
    }
  }

  const runDiscover = async () => {
    if (stopped || !rootPid || rootPid <= 0) return []
    let entries = []
    try {
      entries = await snapshotFn()
    } catch {
      entries = []
    }
    if (stopped) return []

    const entryByPid = new Map()
    for (const e of entries) {
      if (e && Number.isInteger(e.pid) && e.pid > 0) {
        entryByPid.set(e.pid, e)
      }
    }

    // Verify tracked parents haven't exited and been recycled by another process.
    for (const [pPid, pMeta] of [...trackedParents.entries()]) {
      const info = resolveInfo(pPid, entryByPid.get(pPid) || null)
      if (pMeta.creationTime !== null && info && info.creationTime !== null && info.creationTime !== pMeta.creationTime) {
        trackedParents.delete(pPid)
        aliveDescendants.delete(pPid)
        continue
      }
      if (pPid === rootPid && pMeta.creationTime === null && info && info.creationTime !== null) {
        if (isCreationAfterFloor(info.creationTime, spawnFloorWin, spawnFloorPosix)) {
          pMeta.creationTime = info.creationTime
        } else {
          trackedParents.delete(pPid)
        }
      }
    }

    // Expand parent -> child relationships with creation-time causality guard.
    let changed = true
    while (changed) {
      changed = false
      for (const e of entries) {
        if (!e || !Number.isInteger(e.pid) || e.pid <= 0) continue
        if (e.pid === rootPid || trackedParents.has(e.pid)) continue
        const pMeta = trackedParents.get(e.parentPid)
        if (!pMeta) continue

        const childInfo = resolveInfo(e.pid, e)
        if (childInfo === null || childInfo.alive === false) continue
        if (!isCreationCompatible(childInfo.creationTime, pMeta.creationTime, spawnFloorWin, spawnFloorPosix)) {
          continue
        }

        const meta = { creationTime: childInfo.creationTime ?? null }
        trackedParents.set(e.pid, meta)
        aliveDescendants.set(e.pid, meta)
        changed = true
      }
    }

    // Refresh liveness of tracked descendants; prune dead or PID-recycled entries.
    for (const [pid, meta] of [...aliveDescendants.entries()]) {
      const entry = entryByPid.get(pid) || null
      const info = resolveInfo(pid, entry)
      const sameInstance = Boolean(entry)
        && info !== null
        && info.alive !== false
        && (meta.creationTime === null || info.creationTime === null || info.creationTime === meta.creationTime)
      if (!sameInstance) {
        aliveDescendants.delete(pid)
        trackedParents.delete(pid)
      }
    }

    if (rootExited) {
      trackedParents.delete(rootPid)
    }
    for (const pid of [...trackedParents.keys()]) {
      if (pid !== rootPid && !aliveDescendants.has(pid)) {
        trackedParents.delete(pid)
      }
    }

    return [...aliveDescendants.keys()]
  }

  const discover = () => {
    if (inflightDiscover) return inflightDiscover
    inflightDiscover = runDiscover().finally(() => {
      inflightDiscover = null
    })
    return inflightDiscover
  }

  const start = () => {
    if (stopped || !rootPid || rootPid <= 0) return
    void discover()
    if (!discoverTimer) {
      discoverTimer = setInterval(() => {
        if (rootExited || stopped) {
          clearDiscoverTimer()
          return
        }
        void discover()
      }, discoverMs)
      if (typeof discoverTimer.unref === 'function') discoverTimer.unref()
    }
  }

  const nudge = () => {
    if (stopped || !rootPid || rootPid <= 0) return
    void discover()
  }

  const isPosixGroupAlive = () => {
    if (!isPosixGroup || !rootPid || rootPid <= 0) return false
    try {
      process.kill(-rootPid, 0)
      return true
    } catch (err) {
      return err?.code === 'EPERM'
    }
  }

  const getActiveDescendants = () => {
    const out = []
    for (const [pid, meta] of [...aliveDescendants.entries()]) {
      const info = resolveInfo(pid, null)
      const sameInstance = info !== null
        && info.alive !== false
        && (meta.creationTime === null || info.creationTime === null || info.creationTime === meta.creationTime)
      if (sameInstance) {
        out.push(pid)
      } else {
        aliveDescendants.delete(pid)
        trackedParents.delete(pid)
      }
    }
    return out
  }

  const waitForTreeExit = async ({ onWaiting = null } = {}) => {
    try {
      if (inflightDiscover) {
        try { await inflightDiscover } catch { /* ignore */ }
      }
      rootExited = true
      clearDiscoverTimer()
      if (stopped || !rootPid || rootPid <= 0) return

      let active = await discover()
      let groupAlive = isPosixGroupAlive()
      if (active.length === 0 && !groupAlive) return

      if (typeof onWaiting === 'function') {
        try { onWaiting(active) } catch { /* ignore */ }
      }

      let ticks = 0
      while (!stopped) {
        await new Promise((resolve) => {
          if (stopped) {
            resolve()
            return
          }
          wakePoll = () => {
            pollTimer = null
            wakePoll = null
            resolve()
          }
          pollTimer = setTimeout(() => {
            if (wakePoll) wakePoll()
            else resolve()
          }, pollMs)
          if (typeof pollTimer.unref === 'function') pollTimer.unref()
        })
        if (stopped) return
        ticks += 1
        if (ticks % 3 === 0) {
          active = await discover()
        } else {
          active = getActiveDescendants()
        }
        groupAlive = isPosixGroupAlive()
        if (active.length === 0 && !groupAlive) return
      }
    } finally {
      clearDiscoverTimer()
      clearPollTimer()
    }
  }

  const stop = () => {
    stopped = true
    clearDiscoverTimer()
    clearPollTimer()
  }

  const terminateTree = async (proc) => {
    try {
      const targets = new Set([rootPid, ...getActiveDescendants()].filter((p) => Number.isInteger(p) && p > 0))
      if (proc) {
        try { await terminateChildTree(proc) } catch { /* ignore */ }
      }
      if (process.platform === 'win32') {
        const killers = []
        for (const pid of targets) {
          if (!isPidAlive(pid)) continue
          killers.push(execFileAsync('taskkill', ['/F', '/T', '/PID', String(pid)], { timeout: 2500 }).catch(() => {}))
        }
        if (killers.length > 0) await Promise.allSettled(killers)
      } else {
        if (isPosixGroup && rootPid > 0) {
          try { process.kill(-rootPid, 'SIGTERM') } catch { /* ignore */ }
        }
        for (const pid of targets) {
          try { process.kill(pid, 'SIGTERM') } catch { /* ignore */ }
        }
        await new Promise((r) => setTimeout(r, 150))
        for (const pid of [...targets]) {
          if (isPidAlive(pid)) {
            try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
          }
        }
      }
      await waitForTreeExit()
    } finally {
      stop()
    }
  }

  return {
    start,
    nudge,
    getActiveDescendants,
    waitForTreeExit,
    terminateTree,
    stop,
  }
}

/**
 * Spawn an Antigravity process with full process-tree exit tracking.
 * Prefers `ctx.subprocess` when hosted inside DSH; otherwise uses standalone
 * child spawning paired with `createProcessTreeWatcher`.
 */
export function spawnManagedProcess({
  binary,
  args,
  cwd,
  env,
  stdinPayload,
  interactiveStdin = false,
  subprocessRuntime = null,
  treePollMs = 40,
}) {
  if (subprocessRuntime && typeof subprocessRuntime.spawn === 'function') {
    const { command, argv } = prepareExec(binary, args)
    const handle = subprocessRuntime.spawn({
      argv: [command, ...argv],
      cwd,
      env,
      stdio: {
        stdin: interactiveStdin ? 'pipe' : { data: stdinPayload },
        stdout: 'pipe',
        stderr: 'pipe',
      },
      graceMs: 3000,
    })
    let waitTimer = null
    return {
      mode: 'host-subprocess',
      pid: null,
      stdin: interactiveStdin ? (handle.stdin || null) : null,
      stdout: handle.stdout,
      stderr: handle.stderr,
      done: handle.done,
      onFirstOutput() {},
      getActiveDescendants: () => [],
      async waitForTreeExit({ onWaiting = null } = {}) {
        let notified = false
        waitTimer = typeof onWaiting === 'function'
          ? setTimeout(() => {
            waitTimer = null
            notified = true
            try { onWaiting([]) } catch { /* ignore */ }
          }, 30)
          : null
        if (waitTimer && typeof waitTimer.unref === 'function') waitTimer.unref()
        try {
          await handle.waitForExit()
        } catch {
          /* ignore */
        } finally {
          if (waitTimer && !notified) clearTimeout(waitTimer)
          waitTimer = null
        }
      },
      async terminate() {
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null }
        try { handle.terminate() } catch { /* ignore */ }
        try { await handle.waitForExit() } catch { /* ignore */ }
      },
      stop() {
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null }
      },
    }
  }

  const spawnTimeMs = Date.now()
  const isPosix = process.platform !== 'win32'
  let proc
  if (isPosix) {
    const { command, argv } = prepareExec(binary, args)
    proc = spawn(command, argv, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
      windowsHide: true,
      shell: false,
    })
  } else {
    proc = spawnSilent(binary, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  }

  const watcher = createProcessTreeWatcher(proc.pid || 0, {
    pollMs: treePollMs,
    isPosixGroup: isPosix,
    spawnTimeMs,
  })
  if (proc.pid) watcher.start()
  else proc.once('spawn', () => watcher.start())

  const done = new Promise((resolve, reject) => {
    let settled = false
    proc.once('error', (err) => {
      if (settled) return
      settled = true
      watcher.stop()
      reject(err)
    })
    proc.once('exit', () => {
      watcher.nudge()
    })
    proc.once('close', (code, signal) => {
      if (settled) return
      settled = true
      resolve({ exitCode: code ?? -1, signal: signal || null })
    })
  })

  if (proc.stdin) {
    proc.stdin.on('error', () => { /* best-effort stdin write */ })
    if (interactiveStdin) {
      if (stdinPayload) proc.stdin.write(stdinPayload, 'utf8')
    } else {
      proc.stdin.end(stdinPayload, 'utf8')
    }
  }

  return {
    mode: isPosix ? 'posix-pgid' : 'win32-tree',
    pid: proc.pid || null,
    stdin: interactiveStdin ? (proc.stdin || null) : null,
    stdout: proc.stdout,
    stderr: proc.stderr,
    done,
    onFirstOutput: () => watcher.nudge(),
    getActiveDescendants: () => watcher.getActiveDescendants(),
    waitForTreeExit: (opts) => watcher.waitForTreeExit(opts),
    terminate: () => watcher.terminateTree(proc),
    stop: () => watcher.stop(),
  }
}
