/**
 * Parse `agy models` output into grouped model families + effort variants,
 * and resolve UI selections into concrete CLI `--model` / `--effort` arguments.
 */

export const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max']

export const ORCHESTRATOR_PLANNER_PREFERRED = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-argon',
  'claude-opus-5-5',
]

export const ORCHESTRATOR_EXECUTOR_PREFERRED = [
  'gemini-4-hydrogen',
  'claude-sonnet-5-5',
]

const EFFORT_LABELS = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

const LABEL_EFFORT_RE = /^(.*?)\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i
const SLUG_EFFORT_RE = /-(low|medium|high|xhigh|max)$/i
const STATUS_LINE_RE = /^(?:fetching|loading|error:|warning:|available models)/i

/** Parse `slug\tLabel` lines emitted by `agy models`. */
export function parseModelsOutput(stdout) {
  const models = []
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const tabIdx = line.indexOf('\t')
    if (tabIdx > 0) {
      const slug = line.slice(0, tabIdx).trim()
      const label = line.slice(tabIdx + 1).trim()
      if (slug) models.push({ slug, label: label || slug })
    } else {
      if (STATUS_LINE_RE.test(line) || line.endsWith('...') || /\s/.test(line)) continue
      models.push({ slug: line, label: line })
    }
  }
  return models
}

function detectVendor(id) {
  const low = String(id || '').toLowerCase()
  if (low.includes('orchestrator')) return 'orchestrator'
  if (low.startsWith('claude')) return 'claude'
  if (low.startsWith('gpt')) return 'gpt'
  if (low.startsWith('gemini')) return 'gemini'
  return 'other'
}

/** Group flat `agy models` items into families with ordered effort variants. */
export function groupModelFamilies(models) {
  const familyMap = new Map()
  const order = []

  for (const item of models) {
    const slug = String(item.slug || '').trim()
    const label = String(item.label || slug).trim()
    if (!slug) continue

    const labelMatch = LABEL_EFFORT_RE.exec(label)
    const slugMatch = SLUG_EFFORT_RE.exec(slug)

    if (labelMatch && slugMatch && labelMatch[2].toLowerCase() === slugMatch[1].toLowerCase()) {
      const effortId = slugMatch[1].toLowerCase()
      const baseSlug = slug.slice(0, slug.length - slugMatch[0].length)
      const baseName = labelMatch[1].trim()
      let family = familyMap.get(baseSlug)
      if (!family) {
        family = {
          id: baseSlug,
          name: baseName,
          vendor: detectVendor(baseSlug),
          supportsEffort: true,
          efforts: [],
          defaultEffort: null,
          standaloneSlug: null,
        }
        familyMap.set(baseSlug, family)
        order.push(family)
      }
      if (!family.efforts.some((e) => e.id === effortId)) {
        family.efforts.push({
          id: effortId,
          label: EFFORT_LABELS[effortId] || labelMatch[2],
          slug,
          displayLabel: label,
        })
      }
    } else {
      const familyId = slug
      let family = familyMap.get(familyId)
      if (!family) {
        family = {
          id: familyId,
          name: label,
          displayLabel: label,
          vendor: detectVendor(familyId),
          supportsEffort: false,
          efforts: [],
          defaultEffort: null,
          standaloneSlug: slug,
        }
        familyMap.set(familyId, family)
        order.push(family)
      }
    }
  }

  for (const family of order) {
    if (family.efforts.length > 0) {
      family.supportsEffort = true
      family.efforts.sort((a, b) => {
        const ai = EFFORT_ORDER.indexOf(a.id)
        const bi = EFFORT_ORDER.indexOf(b.id)
        return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi)
      })
      const preferred = family.efforts.find((e) => e.id === 'high')
        || family.efforts.find((e) => e.id === 'medium')
        || family.efforts[0]
      family.defaultEffort = preferred ? preferred.id : null
    }
  }

  return order
}

export function normalizeEffortValue(raw) {
  const clean = String(raw || '').trim().toLowerCase()
  if (!clean || clean === 'default' || clean === 'none' || clean === 'off') return ''
  return clean
}

function isStandaloneSlugPattern(slug) {
  const clean = String(slug || '').trim()
  return SLUG_EFFORT_RE.test(clean) || LABEL_EFFORT_RE.test(clean) || /orchestrator/i.test(clean)
}

export function isOrchestratorSlug(id) {
  return /orchestrator/i.test(String(id || ''))
}

export function isEffortUnsupportedModel(model) {
  const clean = String(model || '').trim()
  if (!clean) return false
  return isStandaloneSlugPattern(clean)
}

export function extractOrchestratorTier(raw) {
  const low = String(raw || '').trim().toLowerCase()
  if (!low || !low.includes('orchestrator')) return ''
  if (/\bneon\b|[-_(]neon\b/.test(low)) return 'neon'
  if (/\bargon\b|[-_(]argon\b/.test(low)) return 'argon'
  if (/\bcarbon\b|[-_(]carbon\b/.test(low)) return 'carbon'
  // Legacy CLI default slug `gemini-pro-orchestrator` maps to Carbon
  if (/^gemini-pro-orchestrator$/.test(low)) return 'carbon'
  return ''
}

export function matchOrchestratorFamily(rawValue, families = []) {
  const clean = String(rawValue || '').trim()
  if (!clean || !isOrchestratorSlug(clean)) return null
  const low = clean.toLowerCase()
  const orchFamilies = (Array.isArray(families) ? families : []).filter(
    (f) => f && (f.vendor === 'orchestrator' || isOrchestratorSlug(f.id) || isOrchestratorSlug(f.name)),
  )
  if (orchFamilies.length === 0) return null

  const exact = orchFamilies.find(
    (f) => f.standaloneSlug === clean || f.id === clean || f.name === clean || f.displayLabel === clean,
  )
  if (exact) return exact

  const ci = orchFamilies.find(
    (f) =>
      String(f.standaloneSlug || '').toLowerCase() === low ||
      String(f.id || '').toLowerCase() === low ||
      String(f.name || '').toLowerCase() === low ||
      String(f.displayLabel || '').toLowerCase() === low,
  )
  if (ci) return ci

  const wantedTier = extractOrchestratorTier(clean)
  if (wantedTier) {
    const byTier = orchFamilies.find((f) => {
      const fTier = extractOrchestratorTier(f.standaloneSlug || f.id) || extractOrchestratorTier(f.name || f.displayLabel)
      return fTier === wantedTier
    })
    if (byTier) return byTier
  }

  // Generic "orchestrator" selection resolves to the first available orchestrator in the live CLI catalog
  if (/^orchestrator$/i.test(clean)) return orchFamilies[0]
  return null
}

export function defaultPlannerFamilyForOrchestrator(orchSlug) {
  const low = String(orchSlug || '').toLowerCase()
  if (low.includes('neon')) return 'gemini-4-neon'
  if (low.includes('argon')) return 'gemini-4-argon'
  return 'gemini-4-carbon'
}

function synthesizeDisplayLabelFromSlug(slug) {
  const clean = String(slug || '').trim()
  if (!clean) return ''
  const effMatch = SLUG_EFFORT_RE.exec(clean)
  const effId = effMatch ? effMatch[1].toLowerCase() : ''
  const base = effMatch ? clean.slice(0, clean.length - effMatch[0].length) : clean
  const words = base
    .split('-')
    .filter(Boolean)
    .map((part) => {
      if (/^gpt$/i.test(part)) return 'GPT'
      if (/^oss$/i.test(part)) return 'OSS'
      if (/^\d+(?:\.\d+)*b$/i.test(part)) return part.toUpperCase()
      if (/^\d+(?:\.\d+)*$/.test(part)) return part
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
    })
  // Merge consecutive numeric tokens like "5", "5" -> "5.5" for Claude-style slugs
  const merged = []
  for (const w of words) {
    if (merged.length > 0 && /^\d+$/.test(merged[merged.length - 1]) && /^\d+$/.test(w)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}.${w}`
    } else {
      merged.push(w)
    }
  }
  const title = merged.join(' ')
  if (!title) return clean
  return effId ? `${title} (${EFFORT_LABELS[effId] || effId})` : title
}

export function resolveRoleVariant(rawValue, families = []) {
  const clean = String(rawValue || '').trim()
  if (!clean) return null
  const low = clean.toLowerCase()
  const roleFamilies = (Array.isArray(families) ? families : []).filter(
    (f) => f && f.vendor !== 'orchestrator' && !isOrchestratorSlug(f.id),
  )
  for (const f of roleFamilies) {
    for (const e of f.efforts || []) {
      const displayLabel = e.displayLabel || `${f.name} (${e.label})`
      if (e.slug === clean || displayLabel === clean || e.slug.toLowerCase() === low || displayLabel.toLowerCase() === low) {
        return { slug: e.slug, displayLabel, familyId: f.id, familyName: f.name, effort: e.id }
      }
    }
    const standaloneDisplay = f.displayLabel || f.name
    if (
      f.standaloneSlug === clean ||
      standaloneDisplay === clean ||
      String(f.standaloneSlug || '').toLowerCase() === low ||
      String(standaloneDisplay || '').toLowerCase() === low
    ) {
      return { slug: f.standaloneSlug || f.id, displayLabel: standaloneDisplay, familyId: f.id, familyName: f.name, effort: '' }
    }
    if (f.id === clean || f.name === clean || String(f.id || '').toLowerCase() === low || String(f.name || '').toLowerCase() === low) {
      if ((f.efforts || []).length > 0) {
        const picked = f.efforts.find((e) => e.id === 'high')
          || f.efforts.find((e) => e.id === f.defaultEffort)
          || f.efforts[0]
        return {
          slug: picked.slug,
          displayLabel: picked.displayLabel || `${f.name} (${picked.label})`,
          familyId: f.id,
          familyName: f.name,
          effort: picked.id,
        }
      }
      return { slug: f.standaloneSlug || f.id, displayLabel: standaloneDisplay, familyId: f.id, familyName: f.name, effort: '' }
    }
  }
  if (/[ ()]/.test(clean)) {
    return { slug: clean, displayLabel: clean, familyId: '', familyName: clean, effort: '' }
  }
  if (roleFamilies.length === 0 && SLUG_EFFORT_RE.test(clean)) {
    const effMatch = SLUG_EFFORT_RE.exec(clean)
    const effort = effMatch ? effMatch[1].toLowerCase() : ''
    const familyId = effMatch ? clean.slice(0, clean.length - effMatch[0].length) : clean
    return {
      slug: clean,
      displayLabel: synthesizeDisplayLabelFromSlug(clean),
      familyId,
      familyName: synthesizeDisplayLabelFromSlug(familyId),
      effort,
    }
  }
  return null
}

function resolveBaseCliSelection(selection = {}, families = []) {
  const rawFamily = String(selection.modelFamily || '').trim()
  const rawSlug = String(selection.modelSlug || '').trim()
  const rawEffort = normalizeEffortValue(selection.effort)

  if (rawSlug) {
    const lowSlug = rawSlug.toLowerCase()
    for (const fam of families) {
      const exactVariant = (fam.efforts || []).find(
        (e) => e.slug === rawSlug || e.slug.toLowerCase() === lowSlug || String(e.displayLabel || '').toLowerCase() === lowSlug,
      )
      if (exactVariant) {
        if (rawEffort && rawEffort !== exactVariant.id) {
          const overrideVariant = fam.efforts.find((e) => e.id === rawEffort)
          if (overrideVariant) return { model: overrideVariant.slug, effort: undefined }
        }
        return { model: exactVariant.slug, effort: undefined }
      }
      if (
        fam.standaloneSlug === rawSlug ||
        String(fam.standaloneSlug || '').toLowerCase() === lowSlug ||
        String(fam.displayLabel || fam.name || '').toLowerCase() === lowSlug
      ) {
        return { model: fam.standaloneSlug || fam.id, effort: undefined }
      }
    }
    const orchMatch = matchOrchestratorFamily(rawSlug, families) || matchOrchestratorFamily(rawFamily, families)
    if (orchMatch) {
      return { model: orchMatch.standaloneSlug || orchMatch.id, effort: undefined }
    }
    return {
      model: rawSlug,
      effort: isStandaloneSlugPattern(rawSlug) ? undefined : (rawEffort || undefined),
    }
  }

  if (!rawFamily || rawFamily === 'auto') {
    return {
      model: undefined,
      effort: rawEffort || undefined,
    }
  }

  const lowFamily = rawFamily.toLowerCase()
  const family = families.find(
    (f) =>
      f.id === rawFamily ||
      f.name === rawFamily ||
      String(f.id || '').toLowerCase() === lowFamily ||
      String(f.name || '').toLowerCase() === lowFamily ||
      String(f.displayLabel || '').toLowerCase() === lowFamily,
  ) || matchOrchestratorFamily(rawFamily, families)
  if (!family) {
    return {
      model: rawFamily,
      effort: isStandaloneSlugPattern(rawFamily) ? undefined : (rawEffort || undefined),
    }
  }

  if ((family.efforts || []).length > 0) {
    const wantedEffort = rawEffort || family.defaultEffort
    const exact = family.efforts.find((e) => e.id === wantedEffort)
      || family.efforts.find((e) => e.id === family.defaultEffort)
      || family.efforts[0]
    return {
      model: exact ? exact.slug : undefined,
      effort: undefined,
    }
  }

  return {
    model: family.standaloneSlug || family.id,
    effort: undefined,
  }
}

/**
 * Resolve UI selection (`modelFamily`, `modelSlug`, `effort`, and optional
 * `orchestratorPlanner` / `orchestratorExecutor`) into exact CLI `--model`,
 * `--effort`, and `--settings` arguments.
 */
export function resolveCliModelAndEffort(selection = {}, families = [], options = {}) {
  const base = resolveBaseCliSelection(selection, families)
  if (!base.model || !isOrchestratorSlug(base.model)) return base

  const rawPlanner = String(selection.orchestratorPlanner || '').trim()
  const rawExecutor = String(selection.orchestratorExecutor || '').trim()
  if (!rawPlanner && !rawExecutor) return { model: base.model, effort: undefined }

  const planner = resolveRoleVariant(rawPlanner, families)
    || resolveRoleVariant(defaultPlannerFamilyForOrchestrator(base.model), families)
  const executor = resolveRoleVariant(rawExecutor, families)
    || resolveRoleVariant('gemini-4-hydrogen', families)

  const settingsKey = typeof options.orchestratorSettingsKey === 'string' && options.orchestratorSettingsKey.trim()
    ? options.orchestratorSettingsKey.trim()
    : 'orchestrator'
  const valueFormat = options.orchestratorValueFormat === 'slug' ? 'slug' : 'label'
  const pickVal = (role) => (valueFormat === 'slug' ? (role?.slug || role?.displayLabel) : (role?.displayLabel || role?.slug))

  const plannerVal = pickVal(planner)
  const executorVal = pickVal(executor)
  const orchestratorSettings = {
    ...(plannerVal ? { planner: plannerVal } : {}),
    ...(executorVal ? { executor: executorVal } : {}),
  }
  if (Object.keys(orchestratorSettings).length === 0) {
    return { model: base.model, effort: undefined }
  }
  return {
    model: base.model,
    effort: undefined,
    settings: { [settingsKey]: orchestratorSettings },
    orchestrator: {
      plannerSlug: planner?.slug || null,
      plannerLabel: planner?.displayLabel || null,
      executorSlug: executor?.slug || null,
      executorLabel: executor?.displayLabel || null,
    },
  }
}

/**
 * Return true when `cliSettings` carries no override beyond the tier's built-in
 * Orchestrator planner (`<tier>-high`) and executor (`gemini-4-hydrogen-high`),
 * so ACP can run without `--settings`.
 */
export function isDefaultOrchestratorSettings(model, orchestrator, cliSettings) {
  if (!cliSettings || typeof cliSettings !== 'object' || Object.keys(cliSettings).length === 0) {
    return true
  }
  if (!isOrchestratorSlug(model)) return false
  const keys = Object.keys(cliSettings)
  if (keys.some((k) => k !== 'orchestrator')) return false
  const expectedPlanner = `${defaultPlannerFamilyForOrchestrator(model)}-high`
  const plannerSlug = String(orchestrator?.plannerSlug || '').trim().toLowerCase()
  const executorSlug = String(orchestrator?.executorSlug || '').trim().toLowerCase()
  if (plannerSlug && plannerSlug !== expectedPlanner) return false
  if (executorSlug && executorSlug !== 'gemini-4-hydrogen-high') return false
  return Boolean(orchestrator && (plannerSlug || executorSlug))
}
