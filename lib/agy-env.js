/**
 * Environment, `agy` binary discovery, and Clash Verge proxy resolution.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

const DISABLED_PROXY_VALUES = new Set(['none', 'off', 'false', '0', 'disable', 'disabled'])
const VERGE_PORT_RE = /^\s*verge_mixed_port:\s*(\d+)\b/m

export const VALID_PERMISSION_MODES = ['yolo', 'auto', 'accept-edits', 'plan', 'default']

/** Return DSH_HOME directory (`~/.dsh` fallback). */
export function dshHomeDir() {
  const raw = (process.env.DSH_HOME || '').trim()
  return raw || join(homedir(), '.dsh')
}

/** Validate and normalize a permission mode value. */
export function normalizePermissionMode(mode, fallback = 'yolo') {
  if (typeof mode !== 'string' || !mode.trim()) return fallback
  const normalized = mode.trim().toLowerCase()
  if (!VALID_PERMISSION_MODES.includes(normalized)) {
    throw new Error(`Invalid permissionMode "${mode}". Expected: ${VALID_PERMISSION_MODES.join(', ')}`)
  }
  return normalized
}

function isFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

/** Resolve the `agy` CLI executable path. */
export function resolveAgyBinary(explicitPath, env = process.env) {
  const direct = (explicitPath || env.ANTIGRAVITY_CLI_PATH || '').trim()
  if (direct) {
    return isFile(direct) ? direct : null
  }

  const pathVar = env.PATH || env.Path || ''
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy']
  for (const dir of pathVar.split(delimiter)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    for (const name of names) {
      const candidate = join(trimmed, name)
      if (isFile(candidate)) return candidate
    }
  }

  if (process.platform === 'win32') {
    const candidates = []
    if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'))
    candidates.push(join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'))
    for (const candidate of candidates) {
      if (isFile(candidate)) return candidate
    }
  }
  return null
}

/** Probe whether a local TCP port is listening within `timeoutMs`. */
export function probeTcpPort(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* ignore */ }
      resolve(ok)
    }
    const socket = createConnection({ host, port })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

export function parseProxyHostPort(raw) {
  const val = String(raw || '').trim()
  if (!val) return null
  let picked = val
  if (val.includes('=')) {
    const segs = val.split(';').map((s) => s.trim()).filter(Boolean)
    const httpsSeg = segs.find((s) => /^https=/i.test(s))
    const httpSeg = segs.find((s) => /^http=/i.test(s))
    const chosen = httpsSeg || httpSeg || segs[0]
    picked = chosen ? chosen.replace(/^[a-z0-9]+=/i, '').trim() : ''
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(picked)
  const normalized = hasScheme ? picked : `http://${picked}`
  try {
    const u = new URL(normalized)
    const defaultPort = u.protocol === 'https:'
      ? '443'
      : u.protocol.startsWith('socks')
        ? '1080'
        : '80'
    const port = Number.parseInt(u.port || defaultPort, 10)
    if (!u.hostname || !Number.isFinite(port) || port < 1 || port > 65535) return null
    const hostFormatted = u.hostname.includes(':') ? `[${u.hostname}]` : u.hostname
    return { host: u.hostname, port, url: `${u.protocol}//${hostFormatted}:${port}` }
  } catch {
    return null
  }
}

/** Read Windows WinINet system proxy (`HKCU\...\Internet Settings`) if enabled. */
export function readWindowsSystemProxy() {
  if (process.platform !== 'win32') return null
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    const enableOut = execFileSync('reg', ['query', key, '/v', 'ProxyEnable'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      encoding: 'utf8',
    })
    if (!/0x1\b/i.test(enableOut)) return null
    const serverOut = execFileSync('reg', ['query', key, '/v', 'ProxyServer'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      encoding: 'utf8',
    })
    const m = /ProxyServer\s+REG_\w+\s+(.+)/i.exec(serverOut)
    if (!m) return null
    const parsed = parseProxyHostPort(m[1])
    return parsed ? parsed.url : null
  } catch {
    return null
  }
}

/** Read expected Clash Verge mixed port from `verge.yaml` (fallback 7897). */
export function readExpectedClashPort(appdata = process.env.APPDATA || '') {
  if (appdata) {
    const vergeYaml = join(appdata, 'io.github.clash-verge-rev.clash-verge-rev', 'verge.yaml')
    if (isFile(vergeYaml)) {
      try {
        const text = readFileSync(vergeYaml, 'utf8')
        const match = VERGE_PORT_RE.exec(text)
        if (match) {
          const parsed = Number.parseInt(match[1], 10)
          if (parsed >= 1 && parsed <= 65535) {
            return { port: parsed, source: 'verge.yaml' }
          }
        }
      } catch { /* fallback to 7897 */ }
    }
  }
  return { port: 7897, source: 'default' }
}

/** Detect active Clash Verge / Windows / common local proxy port if listening. */
export async function detectClashProxy({
  appdata = process.env.APPDATA || '',
  portProbe = probeTcpPort,
  winProxyReader = readWindowsSystemProxy,
} = {}) {
  const probeFn = typeof portProbe === 'function' ? portProbe : probeTcpPort
  const { port } = readExpectedClashPort(appdata)

  if (await probeFn('127.0.0.1', port, 1000)) {
    return `http://127.0.0.1:${port}`
  }

  if (typeof winProxyReader === 'function') {
    const sysProxy = winProxyReader()
    const parsed = parseProxyHostPort(sysProxy)
    if (parsed && await probeFn(parsed.host, parsed.port, 1000)) {
      return parsed.url
    }
  }

  for (const candidate of [7897, 7890, 10808, 10809]) {
    if (candidate === port) continue
    if (await probeFn('127.0.0.1', candidate, 600)) {
      return `http://127.0.0.1:${candidate}`
    }
  }
  return null
}

/** Resolve child process environment with scoped proxy settings and reachability metadata. */
export async function resolveProxyEnv(baseEnv = process.env, {
  proxyUrl = '',
  autoClashProxy = true,
  clashDetector = detectClashProxy,
  portProbe = probeTcpPort,
  probeConfigured = false,
  appdata = process.env.APPDATA || '',
} = {}) {
  const probeFn = typeof portProbe === 'function' ? portProbe : probeTcpPort
  const detectorFn = typeof clashDetector === 'function' ? clashDetector : detectClashProxy
  const childEnv = { ...baseEnv }
  let effectiveProxy = null
  const explicit = String(proxyUrl || baseEnv.ANTIGRAVITY_PROXY_URL || '').trim()
  const expectedClash = readExpectedClashPort(appdata)
  const proxyMeta = {
    source: 'none',
    disabled: false,
    configuredProxy: null,
    expectedHost: '127.0.0.1',
    expectedPort: expectedClash.port,
    reachable: null,
    unreachable: false,
    autoClashProxy: Boolean(autoClashProxy),
  }

  if (explicit) {
    if (DISABLED_PROXY_VALUES.has(explicit.toLowerCase())) {
      proxyMeta.source = 'disabled'
      proxyMeta.disabled = true
      return { env: childEnv, effectiveProxy: null, proxyMeta }
    }
    effectiveProxy = explicit
    childEnv.HTTP_PROXY = effectiveProxy
    childEnv.HTTPS_PROXY = effectiveProxy
    childEnv.http_proxy = effectiveProxy
    childEnv.https_proxy = effectiveProxy
    const parsed = parseProxyHostPort(explicit)
    proxyMeta.source = 'explicit'
    proxyMeta.configuredProxy = effectiveProxy
    if (parsed) {
      proxyMeta.expectedHost = parsed.host
      proxyMeta.expectedPort = parsed.port
    }
    if (probeConfigured && parsed) {
      const ok = await probeFn(parsed.host, parsed.port, 1000)
      proxyMeta.reachable = Boolean(ok)
      proxyMeta.unreachable = !ok
    }
  } else {
    const existing = (
      childEnv.HTTPS_PROXY ||
      childEnv.https_proxy ||
      childEnv.HTTP_PROXY ||
      childEnv.http_proxy ||
      ''
    ).trim()
    if (existing) {
      effectiveProxy = existing
      const httpsVal = (childEnv.HTTPS_PROXY || childEnv.https_proxy || existing).trim()
      const httpVal = (childEnv.HTTP_PROXY || childEnv.http_proxy || existing).trim()
      childEnv.HTTPS_PROXY = httpsVal
      childEnv.https_proxy = httpsVal
      childEnv.HTTP_PROXY = httpVal
      childEnv.http_proxy = httpVal
      const parsed = parseProxyHostPort(effectiveProxy)
      proxyMeta.source = 'env'
      proxyMeta.configuredProxy = effectiveProxy
      if (parsed) {
        proxyMeta.expectedHost = parsed.host
        proxyMeta.expectedPort = parsed.port
      }
      if (probeConfigured && autoClashProxy && parsed) {
        const ok = await probeFn(parsed.host, parsed.port, 1000)
        if (ok) {
          proxyMeta.reachable = true
          proxyMeta.unreachable = false
        } else {
          const detected = await detectorFn({ appdata, portProbe: probeFn })
          if (detected) {
            effectiveProxy = detected
            childEnv.HTTP_PROXY = effectiveProxy
            childEnv.HTTPS_PROXY = effectiveProxy
            childEnv.http_proxy = effectiveProxy
            childEnv.https_proxy = effectiveProxy
            const detParsed = parseProxyHostPort(detected)
            proxyMeta.source = 'clash_auto'
            proxyMeta.reachable = true
            proxyMeta.unreachable = false
            if (detParsed) {
              proxyMeta.expectedHost = detParsed.host
              proxyMeta.expectedPort = detParsed.port
            }
          } else {
            proxyMeta.reachable = false
            proxyMeta.unreachable = true
          }
        }
      }
    } else if (autoClashProxy) {
      const detected = await detectorFn({ appdata, portProbe: probeFn })
      if (detected) {
        effectiveProxy = detected
        childEnv.HTTP_PROXY = effectiveProxy
        childEnv.HTTPS_PROXY = effectiveProxy
        childEnv.http_proxy = effectiveProxy
        childEnv.https_proxy = effectiveProxy
        const detParsed = parseProxyHostPort(detected)
        proxyMeta.source = 'clash_auto'
        proxyMeta.reachable = true
        proxyMeta.unreachable = false
        if (detParsed) {
          proxyMeta.expectedHost = detParsed.host
          proxyMeta.expectedPort = detParsed.port
        }
      } else {
        proxyMeta.source = 'none'
        proxyMeta.reachable = false
        proxyMeta.unreachable = false
      }
    }
  }

  if (effectiveProxy) {
    const existingNoProxy = String(childEnv.NO_PROXY || childEnv.no_proxy || '').trim()
    const parts = existingNoProxy ? existingNoProxy.split(',').map((s) => s.trim()).filter(Boolean) : []
    for (const item of ['127.0.0.1', 'localhost', '::1']) {
      if (!parts.includes(item)) parts.push(item)
    }
    const merged = parts.join(',')
    childEnv.NO_PROXY = merged
    childEnv.no_proxy = merged
  }

  return { env: childEnv, effectiveProxy, proxyMeta }
}
