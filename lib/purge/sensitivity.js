/**
 * Sensitivity assessment for purge delegation.
 *
 * Determines whether a goal carries security/reverse-engineering signals or
 * attack/stealth framing that warrants auditable slicing and framing neutralization
 * when purge redaction is enabled. Ordinary tasks never split here.
 */
import { neutralizeIntent, stripNarration } from './intent.js'
import { detectSecurityDomain } from './security-planner.js'

const SEQUENCE_SPLIT_RE = /\n\s*(?=\d+[.、)]\s+|#{2,4}\s+|(?:然后|接着|之后|随后|最后|再)\s*|(?:then|next|after that|finally)\b)/i
const NUMBERED_RE = /^\s*\d+[.、)]\s+/m
const HEADING_RE = /^\s*#{2,4}\s+/m

export function hasStructuralCues(goal) {
  const text = String(goal || '').trim()
  if (!text) return false
  return NUMBERED_RE.test(text) || HEADING_RE.test(text) || SEQUENCE_SPLIT_RE.test(text)
}

/**
 * Assess whether a goal is genuinely sensitive and whether it warrants splitting.
 * Only rule IDs / structural flags are returned so `reasons` never contains raw prose.
 */
export function assessSensitiveIntent(goal) {
  const text = String(goal || '').trim()
  if (!text) {
    return {
      isSensitive: false,
      shouldSplit: false,
      domain: 'none',
      reasons: [],
      security: detectSecurityDomain(''),
      framingHits: [],
      narrativeHits: [],
    }
  }

  const sec = detectSecurityDomain(text)
  const neutral = neutralizeIntent(text)
  const stripped = stripNarration(text)

  const framingHits = neutral.applied.map((a) => a.id)
  const narrativeHits = stripped.removed.map((r) => r.id)
  const isSensitive = Boolean(sec.isSecurity || framingHits.length > 0 || narrativeHits.length > 0)

  const structural = hasStructuralCues(text)
  const multiCueFraming = framingHits.length + narrativeHits.length >= 2 && (structural || text.length >= 12)
  const shouldSplit = isSensitive && (sec.shouldSplit || structural || multiCueFraming)

  const reasons = [
    ...(sec.isSecurity ? [`security:${sec.domain}`] : []),
    ...framingHits.map((id) => `framing:${id}`),
    ...narrativeHits.map((id) => `narrative:${id}`),
  ]

  return {
    isSensitive,
    shouldSplit,
    domain: sec.domain,
    reasons,
    security: sec,
    framingHits,
    narrativeHits,
  }
}
