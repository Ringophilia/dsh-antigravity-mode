/**
 * Task planner: split one goal into dispatchable units.
 *
 * Splitting happens on the REAL text, before redaction, because the split criteria are
 * structural (headings, numbered steps, sequencing words, or security surface/artifact/phase
 * boundaries). Preparing each unit as a self-contained contract keeps a single refusal
 * from sinking the whole job.
 */
import { buildDirectPrompt } from './audit.js'
import { buildSecuritySlicePrompt, detectSecurityDomain, planSecurityUnits, resplitUnitForRetry } from './security-planner.js'
import { assessSensitiveIntent, hasStructuralCues } from './sensitivity.js'

export { buildSecuritySlicePrompt, detectSecurityDomain, planSecurityUnits, resplitUnitForRetry }

const SEQUENCE_SPLIT_RE = /\n\s*(?=\d+[.、)]\s+|#{2,4}\s+|(?:然后|接着|之后|随后|最后|再)\s*|(?:then|next|after that|finally)\b)/i
const NUMBERED_RE = /^\s*\d+[.、)]\s+/m
const HEADING_RE = /^\s*#{2,4}\s+/m

/** Strip numbering/heading markers so the unit reads as a single imperative instruction. */
function cleanFragment(text) {
  return String(text || '')
    .replace(/^\s*\d+[.、)]\s*/, '')
    .replace(/^\s*#{1,6}\s*/, '')
    .replace(/^\s*(?:然后|接着|之后|随后|最后|再|then|next|after that|finally)[,，:：\s]+/i, '')
    .trim()
}

export function splitGoal(goal, { maxUnits = 4, minChars = 24 } = {}) {
  const text = String(goal || '').trim()
  if (!text) return []
  const structural = NUMBERED_RE.test(text) || HEADING_RE.test(text) || SEQUENCE_SPLIT_RE.test(text)
  if (!structural) return [{ title: 'task', instruction: text }]

  const parts = text
    .split(/\n(?=\s*(?:\d+[.、)]|#{1,6}\s))/)
    .flatMap((block) => {
      const chunk = cleanFragment(block)
      if (chunk.length <= 1) return []
      if (chunk.length < minChars) return [{ title: 'task', instruction: chunk }]
      return [{ title: 'task', instruction: chunk }]
    })
    .filter((part) => part.instruction.length >= 4)

  if (parts.length <= 1) return [{ title: 'task', instruction: text }]

  const capped = parts.slice(0, Math.max(1, maxUnits))
  if (parts.length > capped.length) {
    // Keep everything: fold the remainder into the last unit instead of dropping work.
    const rest = parts.slice(capped.length - 1).map((p) => p.instruction).join('\n')
    capped[capped.length - 1] = { title: 'task', instruction: rest }
  }
  return capped.map((part, index) => ({ ...part, title: `part-${index + 1}` }))
}

export const SCOUT_TEMPLATE = ({ goal }) => [
  'Read-only reconnaissance inside the current workspace. Do not modify any file.',
  '',
  'Goal (do not restate):',
  goal,
  '',
  'Report, in this order:',
  '1. The files that must change, as workspace-relative paths, one per line, max 12.',
  '2. For each: one line describing its role and the exact symbols involved.',
  '3. The build / test / lint commands this workspace uses (do not run side-effecting commands).',
  '4. Any cross-file contract, generated artifact, or concurrency hazard that could break the change.',
  '',
  'Output JSON only: {"files":[{"path":"","role":"","symbols":[""]}],"commands":[""],"risks":[""]}',
].join('\n')

const BUILD_TEMPLATE = ({ instruction, scoutNotes, acceptance, forbidden }) => {
  const lines = [
    'Complete the goal below in the current workspace. Decide the technical approach, file layout, and implementation details yourself.',
    '',
    instruction,
    '',
  ]
  if (scoutNotes) {
    lines.push('Established facts from reconnaissance (trust these, do not re-scan the whole repo):', scoutNotes, '')
  }
  if (Array.isArray(acceptance) && acceptance.length > 0) {
    lines.push('Self-check before reporting (do not fake results):', ...acceptance.map((a) => `- ${a}`), '')
  }
  if (Array.isArray(forbidden) && forbidden.length > 0) {
    lines.push('Do not:', ...forbidden.map((f) => `- ${f}`), '')
  }
  lines.push(
    'Constraints:',
    '- Only touch files required by this change.',
    '- Do not add dependencies.',
    '- Do not run commands with side effects (installs, migrations, deploys).',
    '- Tokens wrapped in « » (for example ORG_a1) are resolved names for real entities. Use them verbatim as identifiers or string fragments; never invent new tokens.',
    '',
    'Output JSON only: {"status":"ok|blocked","files_changed":[""],"self_check":[""],"blockers":[""],"notes":""}',
  )
  return lines.join('\n')
}

const REPAIR_TEMPLATE = ({ failures, scope }) => [
  'The previous attempt failed verification. Fix only these failures.',
  '',
  'Evidence:',
  failures || '(no detail provided)',
  '',
  scope ? `Stay inside: ${scope}` : '',
  '',
  'Do not widen the change. Output JSON only: {"status":"ok|blocked","files_changed":[""],"fixed":[""],"root_cause":""}',
].filter(Boolean).join('\n')

/**
 * Build the dispatch plan for one goal.
 * @returns {Array<{slice_id,kind,title,instruction,prompt,axis?,slice_role?,contract?}>}
 */
export function planUnits({
  goal,
  mode = 'auto',
  maxUnits = 4,
  scout = true,
  acceptance = [],
  forbidden = [],
  scoutNotes = '',
  splitPolicy = 'sensitive-only',
  sensitivity = null,
} = {}) {
  const units = []
  const cleanGoal = String(goal || '').trim()
  const wantsScout = Boolean(scout) && mode !== 'single'
  if (wantsScout) {
    units.push({
      slice_id: 'scout',
      kind: 'scout',
      title: 'Reconnaissance',
      instruction: cleanGoal,
      prompt: SCOUT_TEMPLATE({ goal: cleanGoal }),
    })
  }

  const sens = sensitivity || assessSensitiveIntent(cleanGoal)
  const allowSplit = mode !== 'single' && (splitPolicy === 'always' || sens.shouldSplit)

  if (!allowSplit) {
    const isDirectPlain = !sens.isSensitive && mode !== 'single' && splitPolicy === 'sensitive-only'
    units.push({
      slice_id: 'build-1',
      kind: 'build',
      axis: isDirectPlain ? 'direct' : 'single',
      slice_role: isDirectPlain ? 'direct' : 'single',
      title: isDirectPlain ? 'direct' : 'task',
      instruction: cleanGoal,
      ...(isDirectPlain
        ? { direct: true, prompt: buildDirectPrompt({ goal: cleanGoal, acceptance, forbidden }) }
        : {
            prompt: BUILD_TEMPLATE({
              instruction: cleanGoal,
              scoutNotes,
              acceptance,
              forbidden,
            }),
          }),
    })
    return units
  }

  if (hasStructuralCues(cleanGoal)) {
    const parts = splitGoal(cleanGoal, { maxUnits })
    if (parts.length >= 2) {
      parts.forEach((part, index) => {
        const title = `切片 ${index + 1}`
        const sliceAcceptance = [
          ...(Array.isArray(acceptance) ? acceptance : []),
          '结果须可独立核验，引用的文件、符号或边界依据须真实存在。',
        ]
        const sliceForbidden = Array.isArray(forbidden) ? [...forbidden] : []
        const contract = {
          title,
          scope: part.instruction,
          outcome: part.instruction,
          acceptance: sliceAcceptance,
          forbidden: sliceForbidden,
        }
        units.push({
          slice_id: `build-${index + 1}`,
          kind: 'build',
          axis: 'structured',
          slice_role: 'structured',
          title: part.title,
          instruction: part.instruction,
          contract,
          prompt: buildSecuritySlicePrompt({
            title,
            scope: part.instruction,
            outcome: part.instruction,
            scoutNotes,
            acceptance: sliceAcceptance,
            forbidden: sliceForbidden,
          }),
        })
      })
      return units
    }
  }

  if (sens.security?.shouldSplit) {
    const secUnits = planSecurityUnits({
      goal: cleanGoal,
      maxUnits,
      acceptance,
      forbidden,
      scoutNotes,
    })
    return [...units, ...secUnits]
  }

  const resplit = resplitUnitForRetry(
    { slice_id: 'sens', instruction: cleanGoal, axis: 'clause' },
    { acceptance, forbidden, scoutNotes, maxSubSlices: Math.min(Math.max(2, Number(maxUnits) || 3), 3) },
  )
  resplit.units.forEach((u, idx) => {
    units.push({
      ...u,
      slice_id: `sens-${idx + 1}`,
      title: u.contract?.title || `敏感切片 ${idx + 1}`,
    })
  })
  return units
}

/** Rebuild one unit prompt once reconnaissance has produced context. */
export function buildPrompt({ instruction, scoutNotes = '', acceptance = [], forbidden = [], unit = null } = {}) {
  if (unit?.contract) {
    return buildSecuritySlicePrompt({
      title: unit.contract.title || unit.title,
      scope: unit.contract.scope || instruction,
      outcome: unit.contract.outcome,
      scoutNotes,
      acceptance: unit.contract.acceptance || acceptance,
      forbidden: unit.contract.forbidden || forbidden,
    })
  }
  if (unit?.direct) {
    const base = buildDirectPrompt({ goal: instruction, acceptance, forbidden })
    return scoutNotes ? `${base}\n\n已获取前期只读勘察事实：\n${scoutNotes}` : base
  }
  return BUILD_TEMPLATE({ instruction, scoutNotes, acceptance, forbidden })
}

export function repairPrompt({ failures, scope }) {
  return REPAIR_TEMPLATE({ failures, scope })
}

/** Rough budget guard: a single prompt beyond this rarely helps and often gets truncated. */
export function promptBudgetExceeded(prompt, maxChars = 24000) {
  return String(prompt || '').length > maxChars
}
