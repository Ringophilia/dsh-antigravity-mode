/**
 * Entity lexicon for the purge pipeline.
 *
 * Design rule: precision over recall. A wrong replacement inside an identifier
 * destroys the delegated code, which costs far more than one missed entity.
 * Recall is raised deliberately by the caller through `glossary` (the DSH side
 * knows the real project terms; regexes never will).
 */
export const CATEGORIES = Object.freeze({
  SECRET: 'SECRET',
  EMAIL: 'EMAIL',
  USER: 'USER',
  IP: 'IP',
  HOST: 'HOST',
  PATH: 'PATH',
  REPO: 'REPO',
  ORG: 'ORG',
  PERSON: 'PERSON',
  PRODUCT: 'PRODUCT',
  DB: 'DB',
  API: 'API',
  ERR: 'ERR',
  BIZ: 'BIZ',
})

export const ALL_CATS = Object.freeze(Object.values(CATEGORIES))

/** Categories whose replacement must stay syntactically identical (length/charset preserving). */
export const FORMAT_KEEPING = new Set([CATEGORIES.SECRET])

/** Loopback / private / documentation ranges never identify the user, so they stay untouched. */
const SAFE_IP_RE = /^(0\.0\.0\.0|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc|fd|example)/i

/** Infrastructure hosts that carry no client identity and are load-bearing for imports/docs. */
const SAFE_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  'github.com',
  'raw.githubusercontent.com',
  'gist.githubusercontent.com',
  'npmjs.com',
  'registry.npmjs.org',
  'nodejs.org',
  'python.org',
  'pypi.org',
  'json-schema.org',
  'w3.org',
  'schema.org',
  'microsoft.com',
  'learn.microsoft.com',
  'developer.mozilla.org',
  'stackoverflow.com',
  'google.com',
  'antigravity.google',
  'openai.com',
  'anthropic.com',
  'deepseek.com',
])

const PATTERNS = [
  // --- high confidence secrets -------------------------------------------
  {
    cat: CATEGORIES.SECRET,
    // OpenAI/Anthropic-style keys, GitHub tokens, AWS keys, Slack, Google API keys, JWTs, bearer headers.
    re: /\b(?:sk|rk|pk|api|key|tok)[-_][A-Za-z0-9_-]{16,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g,
    minLevel: 'L0',
    format: 'secret',
  },
  {
    cat: CATEGORIES.SECRET,
    // Assignment-style credentials: password=..., api_key: "...", token := '...'
    re: /\b(?:passw(?:or)?d|passwd|pwd|secret|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token|private[_-]?key|npm[_-]?token)\s*[:=]\s*(["'`]?)([^\s"'`,;]{6,})\1/gi,
    minLevel: 'L0',
    format: 'secret',
    captureGroup: 2,
  },
  {
    cat: CATEGORIES.SECRET,
    // PEM private key blocks (multi-line, so handled as a whole block).
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    minLevel: 'L0',
    format: 'secret',
    multiline: true,
  },
  // --- identifiers that carry the operator's identity ---------------------
  {
    cat: CATEGORIES.EMAIL,
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g,
    minLevel: 'L0',
    format: 'email',
  },
  {
    cat: CATEGORIES.USER,
    // C:\Users\<name>\... and /home/<name>/... and /Users/<name>/...
    re: /\b(?:[A-Za-z]:\\Users\\|\/home\/|\/Users\/)([A-Za-z0-9._-]{2,32})(?=[\\/])/g,
    minLevel: 'L0',
    format: 'ident',
    captureGroup: 1,
    keepPrefix: true,
  },
  // --- network identity ---------------------------------------------------
  {
    cat: CATEGORIES.IP,
    re: /\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?\b/g,
    minLevel: 'L2',
    format: 'ip',
    filter: (text) => !SAFE_IP_RE.test(text),
  },
  {
    cat: CATEGORIES.HOST,
    // host:port and bare hostnames ending in an internal-ish suffix
    re: /\b[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,63})*\.(?:internal|local|lan|corp|intra|private|localdomain)\b/gi,
    minLevel: 'L2',
    format: 'host',
  },
  {
    cat: CATEGORIES.REPO,
    re: /\b(?:git@|https?:\/\/)(?:github\.com|gitlab\.com|bitbucket\.org|gitee\.com)[:/]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\b/g,
    minLevel: 'L2',
    format: 'repo',
  },
  // --- project-specific terms supplied by the caller ----------------------
  {
    cat: CATEGORIES.PATH,
    // Windows absolute paths outside the user home (user home is handled by USER).
    re: /\b[A-Za-z]:\\(?:[^\\\s"'`<>|:*?]{1,64}\\){1,12}[^\\\s"'`<>|:*?]{1,64}/g,
    minLevel: 'L3',
    format: 'path',
    filter: (text) => !/\\Users\\/i.test(text) && !/\\Windows\\|\\Program Files/i.test(text),
  },
]

const GLOSSARY_CAT_BY_LABEL = {
  org: CATEGORIES.ORG,
  company: CATEGORIES.ORG,
  person: CATEGORIES.PERSON,
  product: CATEGORIES.PRODUCT,
  project: CATEGORIES.PRODUCT,
  db: CATEGORIES.DB,
  table: CATEGORIES.DB,
  api: CATEGORIES.API,
  biz: CATEGORIES.BIZ,
  term: CATEGORIES.BIZ,
  err: CATEGORIES.ERR,
}

const LEVEL_ORDER = ['L0', 'L1', 'L2', 'L3']

export function levelAtLeast(level, minLevel) {
  const a = LEVEL_ORDER.indexOf(String(level || 'L1').toUpperCase())
  const b = LEVEL_ORDER.indexOf(String(minLevel || 'L0').toUpperCase())
  return (a === -1 ? 1 : a) >= (b === -1 ? 0 : b)
}

function isIdentChar(ch) {
  return /[A-Za-z0-9_$]/.test(ch || '')
}

/** Entity ranges must never straddle an identifier boundary, or the code stops compiling. */
function boundarySafe(text, start, end) {
  const prev = start > 0 ? text[start - 1] : ''
  const next = end < text.length ? text[end] : ''
  const body = text.slice(start, end)
  if (isIdentChar(prev) && isIdentChar(body[0])) return false
  if (isIdentChar(next) && isIdentChar(body[body.length - 1])) return false
  return true
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Normalize a caller-supplied glossary into `{ term, cat, mode }` records.
 * Accepts `['Acme']`, `['Acme:org']`, `{ term: 'Acme', cat: 'org' }`, or `{ 'Acme': 'org' }`.
 */
export function normalizeGlossary(input) {
  const out = []
  const push = (term, catLabel, mode) => {
    const clean = String(term || '').trim()
    if (clean.length < 2) return
    const cat = GLOSSARY_CAT_BY_LABEL[String(catLabel || '').toLowerCase()] || CATEGORIES.BIZ
    out.push({ term: clean, cat, mode: mode === 'surrogate' ? 'surrogate' : 'token' })
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        const parsed = splitGlossaryTerm(item)
        push(parsed.term, parsed.cat, '')
      } else if (item && typeof item === 'object') {
        push(item.term || item.name || item.value, item.cat || item.kind, item.mode)
      }
    }
  } else if (input && typeof input === 'object') {
    for (const [term, catLabel] of Object.entries(input)) push(term, catLabel, '')
  }
  // Longest first so `Acme Holdings` wins over `Acme`.
  out.sort((a, b) => b.term.length - a.term.length)
  return out
}

/** `"Acme Holdings:org"` -> `{ term: 'Acme Holdings', cat: 'org' }`; unknown suffixes stay in the term. */
function splitGlossaryTerm(raw) {
  const text = String(raw || '').trim()
  const idx = Math.max(text.lastIndexOf(':'), text.lastIndexOf('：'))
  if (idx > 0) {
    const term = text.slice(0, idx).trim()
    const cat = text.slice(idx + 1).trim().toLowerCase()
    if (GLOSSARY_CAT_BY_LABEL[cat]) return { term, cat }
  }
  return { term: text, cat: '' }
}

/**
 * Scan text and return non-overlapping entity ranges.
 * @returns {Array<{cat,start,end,text,format,captureGroup?,mode?}>}
 */
export function detectEntities(text, { level = 'L1', glossary = [], includePaths = true } = {}) {
  const raw = String(text || '')
  if (!raw) return []
  const matches = []

  for (const rule of PATTERNS) {
    if (!levelAtLeast(level, rule.minLevel)) continue
    if (!includePaths && rule.cat === CATEGORIES.PATH) continue
    const flags = rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`
    const re = new RegExp(rule.re.source, flags)
    let m
    let guard = 0
    while ((m = re.exec(raw)) !== null && guard < 5000) {
      guard += 1
      if (m[0].length === 0) { re.lastIndex += 1; continue }
      let start = m.index
      let end = m.index + m[0].length
      if (rule.captureGroup && m[rule.captureGroup] !== undefined) {
        const offset = m[0].indexOf(m[rule.captureGroup])
        if (offset >= 0) {
          start = m.index + offset
          end = start + m[rule.captureGroup].length
        }
      }
      const body = raw.slice(start, end)
      if (rule.filter && !rule.filter(body)) continue
      if (!rule.multiline && body.includes('\n')) continue
      if (!boundarySafe(raw, start, end)) continue
      matches.push({ cat: rule.cat, start, end, text: body, format: rule.format || '', mode: 'token' })
    }
  }

  for (const entry of normalizeGlossary(glossary)) {
    const re = new RegExp(escapeRegExp(entry.term), 'gi')
    let m
    let guard = 0
    while ((m = re.exec(raw)) !== null && guard < 500) {
      guard += 1
      if (m[0].length === 0) { re.lastIndex += 1; continue }
      const start = m.index
      const end = start + m[0].length
      if (!boundarySafe(raw, start, end)) continue
      matches.push({ cat: entry.cat, start, end, text: m[0], format: '', mode: entry.mode })
    }
  }

  // Longest-match wins; ties break toward the earlier position then higher-priority category.
  matches.sort((a, b) => {
    const lenDiff = (b.end - b.start) - (a.end - a.start)
    if (lenDiff !== 0) return lenDiff
    if (a.start !== b.start) return a.start - b.start
    return ALL_CATS.indexOf(a.cat) - ALL_CATS.indexOf(b.cat)
  })

  const accepted = []
  for (const match of matches) {
    const overlaps = accepted.some((other) => match.start < other.end && other.start < match.end)
    if (!overlaps) accepted.push(match)
  }
  accepted.sort((a, b) => a.start - b.start)
  return accepted
}

/** Marker placeholders are `«CAT_slug»`: outside JS/Python identifier charsets, legal in strings. */
export function placeholderFor(cat, slug) {
  return `«${cat}_${slug}»`
}

const SURROGATES = {
  ORG: ['Northwind', 'Contoso', 'Fabrikam', 'Initech', 'Umbrella Labs'],
  PERSON: ['Alex Turner', 'Morgan Reed', 'Dana Whitfield', 'Casey Nolan'],
  PRODUCT: ['Product A', 'Product B', 'Service C'],
  DB: ['tbl_a', 'tbl_b', 'tbl_c'],
  API: ['/api/v1/resource', '/api/v1/entity'],
  BIZ: ['Term A', 'Term B', 'Term C'],
  DOMAIN: ['northwind.example', 'contoso.example'],
  HOST: ['svc-a.internal', 'svc-b.internal'],
  REPO: ['northwind/app'],
  PATH: ['C:\\workspace\\proj-a'],
  EMAIL: ['user.a@example.com'],
}

/** Deterministic neutral stand-in for one entity, indexed by its ordinal. */
export function surrogateFor(cat, ordinal = 0) {
  const pool = SURROGATES[cat]
  if (!pool || pool.length === 0) return placeholderFor(cat, ordinal.toString(36) || 'a')
  return pool[ordinal % pool.length]
}
