/**
 * Route selection for dispatched units.
 *
 * The matrix encodes empirical guesswork, not proof: reviewer strictness per vendor has not
 * been A/B measured here. What is defensible is the ordering — retrieval wants a large cheap
 * context, implementation wants instruction-following, and a refusal is best answered by
 * changing family rather than by raising effort (higher effort tends to raise caution too).
 */
import { EFFORT_ORDER, groupModelFamilies, isEffortUnsupportedModel, normalizeEffortValue, resolveCliModelAndEffort } from '../model-catalog.js'

const MATRIX = {
  scout: { family: 'gemini', effort: 'low', why: 'wide context, cheapest pass over a repository' },
  build: { family: 'claude', effort: 'high', why: 'best instruction-following for local rewrites' },
  repair: { family: 'claude', effort: 'medium', why: 'narrow fix, strict adherence to the failing assertion' },
  review: { family: 'gpt', effort: 'xhigh', why: 'cross-check with a different family' },
}

const FALLBACK_ORDER = ['claude', 'gpt', 'gemini', 'orchestrator']

function vendorOf(family) {
  const id = String(family?.id || family?.name || '').toLowerCase()
  if (id.includes('claude')) return 'claude'
  if (id.includes('gpt')) return 'gpt'
  if (id.includes('gemini')) return 'gemini'
  if (id.includes('orchestrator')) return 'orchestrator'
  return 'other'
}

function familyForVendor(families = [], vendor = '') {
  const match = families.find((family) => vendorOf(family) === vendor)
  if (!match) return null
  return match
}

/**
 * @param {{ kind?: string, attempt?: number, families?: Array, model?: string, effort?: string }} input
 * @returns {{ model: string, effort: string, family: string, reason: string }}
 */
export function chooseRoute({ kind = 'build', attempt = 1, families = [], model = '', effort = '' } = {}) {
  const cleanModel = String(model || '').trim()
  if (cleanModel) {
    const cleanEffort = isEffortUnsupportedModel(cleanModel) ? '' : normalizeEffortValue(effort)
    return { model: cleanModel, effort: cleanEffort, family: 'explicit', reason: 'caller supplied an explicit model' }
  }
  const preferred = MATRIX[kind] || MATRIX.build
  const order = attempt >= 3
    ? FALLBACK_ORDER.filter((vendor) => vendor !== preferred.family).concat(preferred.family)
    : [preferred.family, ...FALLBACK_ORDER.filter((vendor) => vendor !== preferred.family)]

  for (const vendor of order) {
    const family = familyForVendor(families, vendor)
    if (!family) continue
    const wantedEffort = attempt >= 2 ? demoteEffort(effort || preferred.effort) : (effort || preferred.effort)
    const resolved = resolveCliModelAndEffort({ modelFamily: family.id, modelSlug: '', effort: wantedEffort }, families)
    return {
      model: resolved.model || '',
      effort: resolved.effort || '',
      family: family.id,
      reason: attempt >= 3
        ? `attempt ${attempt}: switched family to ${family.id} (${preferred.why})`
        : `${family.id} @ ${wantedEffort || 'default'} — ${preferred.why}`,
    }
  }
  return {
    model: '',
    effort: effort || '',
    family: 'auto',
    reason: 'no catalog match (agy models unavailable or empty); falling back to the CLI default',
  }
}

function demoteEffort(effort) {
  const index = EFFORT_ORDER.indexOf(String(effort || '').toLowerCase())
  if (index <= 0) return 'low'
  return EFFORT_ORDER[Math.max(0, index - 1)]
}

/** Convenience for callers that already have `agy models` output rather than grouped families. */
export function routeFromRawModels({ rawModels = [], ...input } = {}) {
  return chooseRoute({ ...input, families: groupModelFamilies(rawModels) })
}
