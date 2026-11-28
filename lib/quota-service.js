/**
 * Antigravity CLI account quota & AI credits fetcher (`agy -p /usage` & `/credits`).
 */
import { resolveAgyBinary, resolveProxyEnv } from './agy-env.js'
import { buildDiagnosticHint, execQuickCli } from './agy-process.js'

const QUOTA_TTL_MS = 60_000

function normalizeFraction(raw) {
  const num = Number(raw)
  if (!Number.isFinite(num)) return 0
  return Math.max(0, Math.min(1, num))
}

function parseUsageTsv(text) {
  const groupsMap = new Map()
  const groups = []
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const cols = line.split('\t')
    if (cols.length < 3) continue
    const groupName = cols[0].trim()
    const bucketName = cols[1].trim()
    const pctMatch = /(\d+(?:\.\d+)?)%/.exec(cols[2])
    const fraction = pctMatch ? normalizeFraction(Number.parseFloat(pctMatch[1]) / 100) : 0
    const resetTime = cols[3] ? cols[3].trim() : ''
    let group = groupsMap.get(groupName)
    if (!group) {
      group = { name: groupName, description: '', buckets: [] }
      groupsMap.set(groupName, group)
      groups.push(group)
    }
    group.buckets.push({
      id: `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${bucketName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      name: bucketName,
      window: bucketName.toLowerCase().includes('weekly') ? 'weekly' : '5h',
      description: '',
      remainingFraction: fraction,
      remainingPercent: Math.round(fraction * 100),
      resetTime,
    })
  }
  return groups
}

/** Parse `agy -p /usage --output-format json` stdout into normalized quota groups. */
export function parseUsageJson(stdout) {
  const text = String(stdout || '').trim()
  if (!text) return { description: '', groups: [] }

  try {
    const parsed = JSON.parse(text)
    const data = parsed?.command?.data
    if (data && Array.isArray(data.groups)) {
      const groups = data.groups.map((grp) => ({
        name: String(grp.name || ''),
        description: String(grp.description || ''),
        buckets: Array.isArray(grp.buckets)
          ? grp.buckets.map((b) => {
              const frac = normalizeFraction(b.remaining_fraction)
              return {
                id: String(b.id || ''),
                name: String(b.name || ''),
                window: String(b.window || ''),
                description: String(b.description || ''),
                remainingFraction: frac,
                remainingPercent: Math.round(frac * 100),
                resetTime: String(b.reset_time || ''),
              }
            })
          : [],
      }))
      return { description: String(data.description || ''), groups }
    }
    if (typeof parsed?.response === 'string') {
      return { description: '', groups: parseUsageTsv(parsed.response) }
    }
  } catch {
    /* fall through to TSV */
  }
  return { description: '', groups: parseUsageTsv(text) }
}

/** Parse `agy -p /credits` output into remaining credits and optional upgrade URL. */
export function parseCreditsOutput(stdout) {
  let credits = null
  let upgradeUrl = null
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const key = line.slice(0, tab).trim().toLowerCase()
    const val = line.slice(tab + 1).trim()
    if (key.includes('remaining credits')) {
      const parsed = Number.parseFloat(val)
      if (Number.isFinite(parsed)) credits = parsed
    } else if (key === 'upgrade' && val) {
      upgradeUrl = val
    }
  }
  return { credits, upgradeUrl }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isTimeoutError(msg) {
  const low = String(msg || '').toLowerCase()
  if (low.includes('authentication') || low.includes('unauthenticated') || low.includes('login')) return false
  return low.includes('timed out') || low.includes('timeout')
}

export class QuotaService {
  constructor(
    configStore,
    { ttlMs = QUOTA_TTL_MS, execFn = execQuickCli, retryDelayMs = 800, maxRetries = 1, staleInflightMs = 10_000 } = {},
  ) {
    this.configStore = configStore
    this.ttlMs = ttlMs
    this.execFn = execFn
    this.retryDelayMs = retryDelayMs
    this.maxRetries = maxRetries
    this.staleInflightMs = staleInflightMs
    this.cache = {
      ok: false,
      updatedAt: null,
      updatedAtMs: 0,
      description: '',
      groups: [],
      credits: null,
      upgradeUrl: null,
      effectiveProxy: null,
      error: null,
      hint: null,
    }
    this.inflight = null
    this.inflightStartedAt = 0
    this.generation = 0
  }

  getCached() {
    const { updatedAtMs: _ignore, ...rest } = this.cache
    return rest
  }

  async runUsageWithRetry(binary, env) {
    const args = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '35s']
    let lastErr = null
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (attempt > 0 && this.retryDelayMs > 0) await sleep(this.retryDelayMs)
      try {
        const res = await this.execFn(binary, args, env, 38000)
        if (res.exitCode === 0) return res
        const msg = (res.stderr || res.stdout || `agy /usage exited ${res.exitCode}`).trim()
        lastErr = msg
        if (!isTimeoutError(msg) || attempt === this.maxRetries) {
          throw new Error(msg)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        lastErr = msg
        if (!isTimeoutError(msg) || attempt === this.maxRetries) {
          throw err
        }
      }
    }
    throw new Error(lastErr || 'agy /usage failed')
  }

  async getQuota({ forceRefresh = false } = {}) {
    const age = Date.now() - this.cache.updatedAtMs
    if (!forceRefresh && this.cache.ok && age < this.ttlMs) {
      return this.getCached()
    }
    if (this.inflight) {
      const stuck = forceRefresh && (Date.now() - this.inflightStartedAt) > this.staleInflightMs
      if (!stuck) return this.inflight
    }

    const gen = ++this.generation
    const op = (async () => {
      const defaults = this.configStore.getDefaults()
      const binary = resolveAgyBinary(defaults.cliPath)
      if (!binary) {
        const nextCache = {
          ...this.cache,
          ok: false,
          updatedAt: new Date().toISOString(),
          updatedAtMs: Date.now(),
          effectiveProxy: null,
          error: '未找到 agy.exe',
          hint: '请先安装 Antigravity CLI 或配置 cliPath。',
        }
        if (gen === this.generation) this.cache = nextCache
        return this.getCached()
      }

      const { env, effectiveProxy } = await resolveProxyEnv(process.env, {
        proxyUrl: defaults.proxyUrl,
        autoClashProxy: defaults.autoClashProxy,
      })

      try {
        const usageRes = await this.runUsageWithRetry(binary, env)
        const parsedUsage = parseUsageJson(usageRes.stdout)

        let credits = this.cache.credits
        let upgradeUrl = this.cache.upgradeUrl
        try {
          const creditsRes = await this.execFn(binary, ['-p', '/credits', '--print-timeout', '25s'], env, 28000)
          if (creditsRes.exitCode === 0) {
            const parsedCredits = parseCreditsOutput(creditsRes.stdout)
            if (parsedCredits.credits !== null) credits = parsedCredits.credits
            if (parsedCredits.upgradeUrl) upgradeUrl = parsedCredits.upgradeUrl
          }
        } catch { /* non-fatal credits failure */ }

        if (gen === this.generation) {
          this.cache = {
            ok: true,
            updatedAt: new Date().toISOString(),
            updatedAtMs: Date.now(),
            description: parsedUsage.description,
            groups: parsedUsage.groups,
            credits,
            upgradeUrl,
            effectiveProxy: effectiveProxy || null,
            error: null,
            hint: null,
          }
        }
        return this.getCached()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (gen === this.generation) {
          this.cache = {
            ...this.cache,
            ok: false,
            updatedAt: new Date().toISOString(),
            updatedAtMs: Date.now(),
            effectiveProxy: effectiveProxy || null,
            error: msg,
            hint: buildDiagnosticHint(msg, [], effectiveProxy),
          }
        }
        return this.getCached()
      }
    })().finally(() => {
      if (gen === this.generation) {
        this.inflight = null
        this.inflightStartedAt = 0
      }
    })

    this.inflight = op
    this.inflightStartedAt = Date.now()
    return op
  }
}
