/**
 * Rehydration: restore real values into text the remote model produced.
 *
 * Rules:
 * - single pass, longest needle first, output is never rescanned (idempotent);
 * - a placeholder glued to identifier characters is left alone (the model may have
 *   used it as an identifier; restoring there would corrupt the code);
 * - tolerant matching accepts the mutations models make: `«ORG_a1»`, `<<ORG_a1>>`,
 *   `«ORG-a1»`, `« ORG_a1 »`.
 */

const PLACEHOLDER_RE = /[«<]{1,2}\s*([A-Z]{2,6})[_:\-． ]([A-Za-z0-9]{1,8})\s*[»>]{1,2}/g
// The loose form also catches malformed residue, but it must contain something token-like:
// a bare « » used in prose is not a placeholder.
const LOOSE_PLACEHOLDER_RE = /[«<]{1,2}\s*([A-Z]{2,6})[_:\-． ]([A-Za-z0-9]{1,8})\s*[»>]{1,2}|«[^»\n]*[A-Za-z0-9][^»\n]*»/g

function isIdentChar(ch) {
  return /[A-Za-z0-9_$]/.test(ch || '')
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Build one alternation covering every tolerant spelling of a placeholder.
 * `«ORG_a1»` also matches `<<ORG_a1>>`, `«ORG-a1»`, `« ORG a1 »`.
 */
function patternFor(needle) {
  const m = /^[«<]+([A-Z]{2,6})[_:\-． ]?([A-Za-z0-9]{1,8})[»>]+$/.exec(String(needle).trim())
  if (!m) return escapeRegExp(needle)
  const [, cat, slug] = m
  return `[«<]{1,2}\\s*${cat}[_:\\-． ]${slug}\\s*[»>]{1,2}`
}

/** Placeholders still present after a restore attempt, plus anything that merely looks like one. */
export function findResidualPlaceholders(text) {
  const out = []
  const seen = new Set()
  for (const m of String(text || '').matchAll(LOOSE_PLACEHOLDER_RE)) {
    const value = m[0]
    // Documentation examples inside prompts (`«CAT_id»`, `«KIND_n»`) are not real residue.
    if (/^[«<]{1,2}\s*(?:CAT|KIND|EXAMPLE)[_:\-． ]/i.test(value)) continue
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

export function hasPlaceholders(text) {
  PLACEHOLDER_RE.lastIndex = 0
  return PLACEHOLDER_RE.test(String(text || ''))
}

/**
 * @param {string} text
 * @param {Array<{needle: string, value: string|null}>} entries
 * @returns {{ text: string, hits: number, unresolved: string[] }}
 */
export function rehydrateText(text, entries = []) {
  const source = String(text ?? '')
  if (!source) return { text: '', hits: 0, unresolved: [] }

  const usable = entries.filter((e) => e && e.needle && typeof e.value === 'string')
  if (usable.length === 0) {
    return { text: source, hits: 0, unresolved: findResidualPlaceholders(source) }
  }

  usable.sort((a, b) => b.needle.length - a.needle.length)
  const byNeedle = new Map()
  const alternatives = []
  for (const entry of usable) {
    byNeedle.set(entry.needle, entry.value)
    alternatives.push(patternFor(entry.needle))
  }

  // Map a tolerant match back to its canonical needle.
  const canonical = (matched) => {
    const direct = byNeedle.get(matched)
    if (direct !== undefined) return matched
    const m = /[«<]{1,2}\s*([A-Z]{2,6})[_:\-． ]([A-Za-z0-9]{1,8})\s*[»>]{1,2}/.exec(matched)
    if (!m) return ''
    for (const candidate of byNeedle.keys()) {
      const cm = /^[«<]+([A-Z]{2,6})[_:\-． ]?([A-Za-z0-9]{1,8})[»>]+$/.exec(candidate)
      if (cm && cm[1] === m[1] && cm[2].toLowerCase() === m[2].toLowerCase()) return candidate
    }
    return ''
  }

  const re = new RegExp(alternatives.join('|'), 'g')
  let hits = 0
  const out = source.replace(re, (matched, offset, whole) => {
    const needle = canonical(matched)
    if (!needle) return matched
    const prev = offset > 0 ? whole[offset - 1] : ''
    const next = offset + matched.length < whole.length ? whole[offset + matched.length] : ''
    if (isIdentChar(prev) && isIdentChar(matched[0])) return matched
    if (isIdentChar(next) && isIdentChar(matched[matched.length - 1])) return matched
    hits += 1
    return byNeedle.get(needle)
  })

  return { text: out, hits, unresolved: findResidualPlaceholders(out) }
}

/**
 * Restore every string value inside a JSON-ish structure (task snapshots, step lists).
 * Non-string leaves are preserved by reference; strings are restored.
 */
export function rehydrateDeep(value, entries = []) {
  const report = { hits: 0, unresolved: new Set() }
  const walk = (node) => {
    if (typeof node === 'string') {
      const res = rehydrateText(node, entries)
      report.hits += res.hits
      for (const item of res.unresolved) report.unresolved.add(item)
      return res.text
    }
    if (Array.isArray(node)) return node.map(walk)
    if (node && typeof node === 'object') {
      const out = {}
      for (const [key, child] of Object.entries(node)) out[key] = walk(child)
      return out
    }
    return node
  }
  const restored = walk(value)
  return { value: restored, hits: report.hits, unresolved: [...report.unresolved] }
}

/** EOL/whitespace drift makes rehydrated files fail a hash check even when content matches. */
export function normalizeEol(text, eol = '\n') {
  return String(text || '').replace(/\r\n/g, '\n').replace(/\n/g, eol)
}
