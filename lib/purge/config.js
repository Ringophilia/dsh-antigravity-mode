/**
 * Purge configuration surface.
 *
 * Lives in its own module so `config-store` and the pipeline can both read it without
 * importing each other (config-store -> purge/config is the only direction).
 */
export const PURGE_LEVELS = Object.freeze(['L0', 'L1', 'L2', 'L3'])

export const PURGE_DEFAULTS = Object.freeze({
  enabled: false,
  level: 'L1',
  intentRewrite: null,      // null = auto (on only for sensitive intents when purge is enabled)
  mirror: false,            // shadow workspace: closes the file-read leak path
  scout: false,             // off by default; only explicit scout:true runs read-only recon
  maxSlices: 4,
  concurrency: 2,
  waitSeconds: 180,
  retainPlaintext: false,   // false = responses are restored on return, never persisted
  keepMirrorHours: 24,
})

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

/** Whitelist sanitizer: unknown keys are dropped, values are clamped to safe ranges. */
export function sanitizePurgeConfig(patch = {}) {
  const out = {}
  if (typeof patch.enabled === 'boolean') out.enabled = patch.enabled
  if (typeof patch.level === 'string') {
    const level = patch.level.trim().toUpperCase()
    out.level = PURGE_LEVELS.includes(level) ? level : PURGE_DEFAULTS.level
  }
  if (patch.intentRewrite === null) out.intentRewrite = null
  else if (typeof patch.intentRewrite === 'boolean') out.intentRewrite = patch.intentRewrite
  if (typeof patch.mirror === 'boolean') out.mirror = patch.mirror
  if (typeof patch.scout === 'boolean') out.scout = patch.scout
  if (patch.maxSlices !== undefined) out.maxSlices = clampInt(patch.maxSlices, 1, 8, PURGE_DEFAULTS.maxSlices)
  if (patch.concurrency !== undefined) out.concurrency = clampInt(patch.concurrency, 1, 3, PURGE_DEFAULTS.concurrency)
  if (patch.waitSeconds !== undefined) out.waitSeconds = clampInt(patch.waitSeconds, 0, 300, PURGE_DEFAULTS.waitSeconds)
  if (typeof patch.retainPlaintext === 'boolean') out.retainPlaintext = patch.retainPlaintext
  if (patch.keepMirrorHours !== undefined) out.keepMirrorHours = clampInt(patch.keepMirrorHours, 1, 168, PURGE_DEFAULTS.keepMirrorHours)
  return out
}

export function mergePurgeConfig(base = {}, override = {}) {
  return { ...PURGE_DEFAULTS, ...base, ...override }
}
