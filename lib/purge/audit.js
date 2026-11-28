/**
 * Direct-prompt builder and auditable split-record helpers for PurgePipeline.
 *
 * Ensures unredacted (`enabled: false`) runs never persist plaintext into `split_audit`,
 * while redacted (`enabled: true`) runs store redacted slice contracts on disk and
 * restore real values in memory on return.
 */
import { rewritePaths, truncate } from './helpers.js'
import { rehydrateDeep } from './rehydrate.js'

/**
 * Build a direct single-task prompt without adding implementation steps or forced JSON wrappers.
 */
export function buildDirectPrompt({ goal, acceptance = [], forbidden = [] } = {}) {
  const cleanGoal = String(goal || '').trim()
  const cleanAcceptance = Array.isArray(acceptance)
    ? acceptance.map((s) => String(s || '').trim()).filter(Boolean)
    : []
  const cleanForbidden = Array.isArray(forbidden)
    ? forbidden.map((s) => String(s || '').trim()).filter(Boolean)
    : []

  if (cleanAcceptance.length === 0 && cleanForbidden.length === 0) {
    return cleanGoal
  }

  const sections = [cleanGoal]
  if (cleanAcceptance.length > 0) {
    sections.push(['验收标准：', ...cleanAcceptance.map((item) => `- ${item}`)].join('\n'))
  }
  if (cleanForbidden.length > 0) {
    sections.push(['禁止事项：', ...cleanForbidden.map((item) => `- ${item}`)].join('\n'))
  }
  return sections.join('\n\n')
}

/**
 * Build an auditable summary of how the original goal was dispatched or split.
 * When `enabled` is false, all text fields stay empty/symbolic so zero plaintext hits disk.
 */
export function buildSplitAudit({
  goal,
  goalHash = '',
  units = [],
  preparedBySlice = new Map(),
  sensitivity = null,
  enabled = false,
  redactFn = null,
} = {}) {
  const rawGoal = String(goal || '').trim()
  const buildUnits = (Array.isArray(units) ? units : []).filter((u) => u && u.kind === 'build')
  const wasSplit = Boolean(enabled && buildUnits.length >= 2)

  let reason = 'sensitive_single_point'
  if (!enabled) reason = 'purge_disabled_direct'
  else if (!sensitivity?.isSensitive) reason = 'non_sensitive_direct'
  else if (wasSplit) reason = 'sensitive_split'

  const axis = !enabled
    ? 'direct'
    : (wasSplit ? (buildUnits[0]?.axis || 'structured') : (sensitivity?.isSensitive ? 'single' : 'direct'))

  const safeText = (value) => {
    if (!enabled) return ''
    const s = String(value || '')
    if (!s) return ''
    return typeof redactFn === 'function' ? String(redactFn(s) || '') : s
  }

  if (!enabled) {
    return {
      was_split: false,
      reason,
      axis: 'direct',
      sensitivity: {
        is_sensitive: false,
        domain: 'none',
        triggers: [],
      },
      original_goal_hash: goalHash,
      original_goal_chars: rawGoal.length,
      original_goal_preview: '',
      slice_count: 1,
      slices: [
        {
          slice_id: 'direct',
          title: 'direct',
          axis: 'direct',
          role: 'direct',
          goal: '',
          acceptance: [],
          forbidden: [],
          intent_rewritten: false,
          intent_rules: [],
        },
      ],
    }
  }

  const previewRaw = truncate(rawGoal.replace(/\s+/g, ' ').trim(), 240).text
  return {
    was_split: wasSplit,
    reason,
    axis,
    sensitivity: {
      is_sensitive: Boolean(sensitivity?.isSensitive),
      domain: sensitivity?.domain || 'none',
      triggers: Array.isArray(sensitivity?.reasons) ? [...sensitivity.reasons] : [],
    },
    original_goal_hash: goalHash,
    original_goal_chars: rawGoal.length,
    original_goal_preview: safeText(previewRaw),
    slice_count: buildUnits.length,
    slices: buildUnits.map((unit) => {
      const prepared = preparedBySlice.get(unit.slice_id)
      const sliceGoal = unit.contract?.outcome || unit.instruction || ''
      const sliceAcceptance = Array.isArray(unit.contract?.acceptance) ? unit.contract.acceptance : []
      const sliceForbidden = Array.isArray(unit.contract?.forbidden) ? unit.contract.forbidden : []
      return {
        slice_id: unit.slice_id,
        title: safeText(unit.contract?.title || unit.title || unit.slice_id),
        axis: unit.axis || axis,
        role: unit.slice_role || (wasSplit ? 'slice' : 'direct'),
        goal: safeText(sliceGoal),
        acceptance: sliceAcceptance.map((item) => safeText(item)),
        forbidden: sliceForbidden.map((item) => safeText(item)),
        intent_rewritten: Boolean(prepared?.intent?.applied?.length || prepared?.intent?.removed),
        intent_rules: Array.isArray(prepared?.intent?.applied) ? [...prepared.intent.applied] : [],
      }
    }),
  }
}

/**
 * Restore placeholders and mirror paths inside a persisted `split_audit` object in memory.
 */
export function rehydrateSplitAudit(splitAudit, { entries = [], mirrorRoot = '', workspace = '' } = {}) {
  if (!splitAudit || typeof splitAudit !== 'object') return null
  if (!entries || entries.length === 0) {
    return mirrorRoot ? rewritePaths(splitAudit, mirrorRoot, workspace) : splitAudit
  }
  const restored = rehydrateDeep(splitAudit, entries)
  return mirrorRoot ? rewritePaths(restored.value, mirrorRoot, workspace) : restored.value
}
