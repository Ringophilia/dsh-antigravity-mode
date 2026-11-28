/**
 * Redaction: replace detected entities with vault-backed placeholders.
 *
 * Everything that reaches `agy` must pass through here first. The pipeline calls it
 * for the prompt, for attachment blocks, and for every mirrored file body.
 */
import { CATEGORIES, detectEntities, placeholderFor, surrogateFor } from './lexicon.js'

function allocate(scope, vault, cat) {
  if (!vault || !scope) throw new Error('redactText requires a vault scope')
  const id = vault.nextId(scope, cat)
  return { id, needle: placeholderFor(cat, id.slice(cat.length + 1)) }
}

function allocateSurrogate(scope, vault, cat) {
  let ordinal = (scope.entries || []).length
  for (let i = 0; i < 64; i += 1) {
    const candidate = surrogateFor(cat, ordinal + i)
    const taken = (scope.entries || []).some((e) => e.needle === candidate)
    if (!taken) {
      const id = vault.nextId(scope, cat)
      return { id, needle: candidate }
    }
  }
  return allocate(scope, vault, cat)
}

/**
 * @returns {{ text: string, hits: number, tokens: Array<{id,cat,needle,strategy,format}>, byCat: Object }}
 */
export function redactText(text, {
  vault,
  scope,
  level = 'L1',
  glossary = [],
  includePaths = true,
  strategy = 'token',
  forceToken = false,
} = {}) {
  const source = String(text ?? '')
  if (!source) return { text: '', hits: 0, tokens: [], byCat: {} }

  const matches = detectEntities(source, { level, glossary, includePaths })
  if (matches.length === 0 || !vault || !scope) return { text: source, hits: 0, tokens: [], byCat: {} }

  const parts = []
  const tokens = []
  const byCat = {}
  let cursor = 0
  let hits = 0

  for (const match of matches) {
    if (match.start < cursor) continue
    parts.push(source.slice(cursor, match.start))

    const wantSurrogate = !forceToken && (match.mode === 'surrogate' || strategy === 'surrogate')
    let needle = ''
    let id = ''
    const sourceKey = vault.sourceKeyFor(match.cat, match.text)
    const existing = vault.findBySource(scope, sourceKey)
    if (existing && (!forceToken || existing.strategy !== 'surrogate')) {
      needle = existing.needle
      id = existing.id
      existing.hits = (existing.hits || 0) + 1
    } else {
      const allocated = wantSurrogate && match.cat !== CATEGORIES.SECRET
        ? allocateSurrogate(scope, vault, match.cat)
        : allocate(scope, vault, match.cat)
      needle = allocated.needle
      id = allocated.id
      // If upgrading a surrogate to a canonical token, keep the old surrogate entry
      // append-only in scope.entries and point the source index to the new token entry.
      if (existing && scope.index) delete scope.index[sourceKey]
      vault.upsertEntry(scope, {
        id,
        cat: match.cat,
        strategy: wantSurrogate ? 'surrogate' : 'token',
        needle,
        value: match.text,
        format: match.format || '',
        ...(existing ? { sameAs: existing.id } : {}),
      })
    }

    parts.push(needle)
    cursor = match.end
    hits += 1
    byCat[match.cat] = (byCat[match.cat] || 0) + 1
    tokens.push({
      id,
      cat: match.cat,
      needle,
      strategy: wantSurrogate ? 'surrogate' : 'token',
      format: match.format || '',
    })
  }

  parts.push(source.slice(cursor))
  return { text: parts.join(''), hits, tokens, byCat }
}

/** Cheap structural summary safe to persist and show in a panel. */
export function summarizeTokens(tokens = []) {
  const byCat = {}
  for (const token of tokens) byCat[token.cat] = (byCat[token.cat] || 0) + 1
  return {
    count: tokens.length,
    byCat,
    cats: Object.keys(byCat),
  }
}

/**
 * Attachment blocks assembled by `preset-tools` contain real absolute paths.
 * Redaction of that block has to happen with the same vault scope as the prompt.
 */
export function redactAttachmentsBlock(block, { vault, scope, level = 'L1' }) {
  if (!block) return { text: '', hits: 0 }
  return redactText(block, { vault, scope, level, includePaths: true })
}

/**
 * Create a scoped redactor function for persistent step/file diffs and disk step metadata.
 * Combines pattern/glossary detection with exact replacement of existing vault plaintext entries.
 */
export function createDiffRedactor({ vault, scope, level = 'L1', glossary = [] } = {}) {
  if (!vault || !scope) return null
  return (text, { isPath = false } = {}) => {
    const source = String(text ?? '')
    if (!source) return ''
    const res = redactText(source, { vault, scope, level, glossary, includePaths: isPath })
    let out = res.text
    let touched = res.hits > 0
    const entries = vault.decryptedEntries(scope)
      .filter((e) => e && e.needle && typeof e.value === 'string' && e.value.length >= 2)
      .sort((a, b) => b.value.length - a.value.length)
    for (const entry of entries) {
      if (out.includes(entry.value)) {
        out = out.split(entry.value).join(entry.needle)
        entry.hits = (entry.hits || 0) + 1
        touched = true
      }
    }
    if (touched) {
      try { vault.save() } catch { /* non-fatal */ }
    }
    return out
  }
}
