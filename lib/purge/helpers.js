/**
 * Shared pure helpers for the purge pipeline.
 */

export function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

export async function runPool(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const width = Math.max(1, Math.min(limit, items.length))
  const lanes = Array.from({ length: width }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(lanes)
  return results
}

export function truncate(text, max = 12000) {
  const source = String(text || '')
  if (source.length <= max) return { text: source, truncated: false }
  return { text: `${source.slice(0, max)}\n... [truncated ${source.length - max} chars]`, truncated: true }
}

/** Rewrite mirror paths back to the real workspace inside an already-restored value. */
export function rewritePaths(value, fromRoot, toRoot) {
  if (!fromRoot || !toRoot) return value
  const normalizedFrom = String(fromRoot).replace(/\\/g, '/')
  const normalizedTo = String(toRoot).replace(/\\/g, '/')
  const pairs = [
    [fromRoot, toRoot],
    [normalizedFrom, normalizedTo],
    [fromRoot.replace(/\//g, '\\'), toRoot.replace(/\//g, '\\')],
  ].filter(([from]) => from && from !== toRoot)
  const walk = (node) => {
    if (typeof node === 'string') {
      let out = node
      for (const [from, to] of pairs) {
        if (from && out.includes(from)) out = out.split(from).join(to)
      }
      return out
    }
    if (Array.isArray(node)) return node.map(walk)
    if (node && typeof node === 'object') {
      const out = {}
      for (const [key, child] of Object.entries(node)) out[key] = walk(child)
      return out
    }
    return node
  }
  return walk(value)
}
