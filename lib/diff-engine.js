/**
 * Pure line-diff and unified-hunk computation for Antigravity task file changes.
 */

const LCS_CELL_BUDGET = 250_000
const DEFAULT_CONTEXT_LINES = 3
const DEFAULT_MAX_DIFF_LINES = 1200

export function splitLines(text) {
  const norm = String(text).replace(/\r\n/g, '\n')
  if (norm.length === 0) return []
  const lines = norm.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function lcsLength(a, b) {
  let prev = new Uint32Array(b.length + 1)
  let curr = new Uint32Array(b.length + 1)
  for (let i = 0; i < a.length; i += 1) {
    const ai = a[i]
    for (let j = 0; j < b.length; j += 1) {
      curr[j + 1] = ai === b[j] ? prev[j] + 1 : (prev[j + 1] >= curr[j] ? prev[j + 1] : curr[j])
    }
    const tmp = prev
    prev = curr
    curr = tmp
    curr.fill(0)
  }
  return prev[b.length]
}

function multisetIntersectionSize(a, b) {
  const counts = new Map()
  for (const line of a) counts.set(line, (counts.get(line) || 0) + 1)
  let common = 0
  for (const line of b) {
    const n = counts.get(line) || 0
    if (n > 0) {
      common += 1
      counts.set(line, n - 1)
    }
  }
  return common
}

/** Compute exact added/removed line counts between two file snapshots. */
export function computeLineDiffStats(beforeText, afterText) {
  if (beforeText === null && afterText !== null) {
    return { added: splitLines(afterText).length, removed: 0, isNew: true, isDeleted: false }
  }
  if (beforeText !== null && afterText === null) {
    return { added: 0, removed: splitLines(beforeText).length, isNew: false, isDeleted: true }
  }
  if (beforeText === null && afterText === null) return null

  const linesA = splitLines(beforeText)
  const linesB = splitLines(afterText)
  let start = 0
  while (start < linesA.length && start < linesB.length && linesA[start] === linesB[start]) {
    start += 1
  }
  let endA = linesA.length - 1
  let endB = linesB.length - 1
  while (endA >= start && endB >= start && linesA[endA] === linesB[endB]) {
    endA -= 1
    endB -= 1
  }

  const sliceA = linesA.slice(start, endA + 1)
  const sliceB = linesB.slice(start, endB + 1)
  if (sliceA.length === 0 && sliceB.length === 0) {
    return { added: 0, removed: 0, isNew: false, isDeleted: false }
  }

  const common = sliceA.length * sliceB.length <= LCS_CELL_BUDGET
    ? lcsLength(sliceA, sliceB)
    : multisetIntersectionSize(sliceA, sliceB)

  return {
    added: Math.max(0, sliceB.length - common),
    removed: Math.max(0, sliceA.length - common),
    isNew: false,
    isDeleted: false,
  }
}

function lcsEditOps(sliceA, sliceB, baseOldLine, baseNewLine) {
  const m = sliceA.length
  const n = sliceB.length
  const cols = n + 1
  const dp = new Uint32Array((m + 1) * cols)
  for (let i = m - 1; i >= 0; i -= 1) {
    const ai = sliceA[i]
    const row = i * cols
    const nextRow = (i + 1) * cols
    for (let j = n - 1; j >= 0; j -= 1) {
      if (ai === sliceB[j]) {
        dp[row + j] = 1 + dp[nextRow + j + 1]
      } else {
        const down = dp[nextRow + j]
        const right = dp[row + j + 1]
        dp[row + j] = down >= right ? down : right
      }
    }
  }

  const ops = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (sliceA[i] === sliceB[j]) {
      ops.push({ type: 'ctx', oldLine: baseOldLine + i, newLine: baseNewLine + j, text: sliceA[i] })
      i += 1
      j += 1
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      ops.push({ type: 'del', oldLine: baseOldLine + i, newLine: null, text: sliceA[i] })
      i += 1
    } else {
      ops.push({ type: 'add', oldLine: null, newLine: baseNewLine + j, text: sliceB[j] })
      j += 1
    }
  }
  while (i < m) {
    ops.push({ type: 'del', oldLine: baseOldLine + i, newLine: null, text: sliceA[i] })
    i += 1
  }
  while (j < n) {
    ops.push({ type: 'add', oldLine: null, newLine: baseNewLine + j, text: sliceB[j] })
    j += 1
  }
  return ops
}

function blockEditOps(sliceA, sliceB, baseOldLine, baseNewLine) {
  const ops = []
  for (let i = 0; i < sliceA.length; i += 1) {
    ops.push({ type: 'del', oldLine: baseOldLine + i, newLine: null, text: sliceA[i] })
  }
  for (let j = 0; j < sliceB.length; j += 1) {
    ops.push({ type: 'add', oldLine: null, newLine: baseNewLine + j, text: sliceB[j] })
  }
  return ops
}

function buildHunk(lines) {
  const firstOld = lines.find((l) => l.oldLine !== null)
  const firstNew = lines.find((l) => l.newLine !== null)
  const oldCount = lines.filter((l) => l.type !== 'add').length
  const newCount = lines.filter((l) => l.type !== 'del').length
  const oldStart = oldCount > 0 ? (firstOld ? firstOld.oldLine : 1) : (firstNew ? Math.max(0, firstNew.newLine - 1) : 0)
  const newStart = newCount > 0 ? (firstNew ? firstNew.newLine : 1) : (firstOld ? Math.max(0, firstOld.oldLine - 1) : 0)
  return {
    oldStart,
    oldCount,
    newStart,
    newCount,
    header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    lines,
  }
}

function buildHunksFromOps(ops, context) {
  const changeIndices = []
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].type !== 'ctx') changeIndices.push(i)
  }
  if (changeIndices.length === 0) return []

  const hunks = []
  let groupStart = Math.max(0, changeIndices[0] - context)
  let groupEnd = Math.min(ops.length - 1, changeIndices[0] + context)

  for (let k = 1; k < changeIndices.length; k += 1) {
    const idx = changeIndices[k]
    const nextStart = Math.max(0, idx - context)
    const nextEnd = Math.min(ops.length - 1, idx + context)
    if (nextStart <= groupEnd + 1) {
      groupEnd = nextEnd
    } else {
      hunks.push(buildHunk(ops.slice(groupStart, groupEnd + 1)))
      groupStart = nextStart
      groupEnd = nextEnd
    }
  }
  hunks.push(buildHunk(ops.slice(groupStart, groupEnd + 1)))
  return hunks
}

function capHunkLines(hunks, maxLines) {
  if (!Number.isFinite(maxLines) || maxLines <= 0) {
    return { hunks, truncated: false, omittedLines: 0 }
  }
  let totalLines = 0
  for (const hk of hunks) totalLines += hk.lines.length
  if (totalLines <= maxLines) {
    return { hunks, truncated: false, omittedLines: 0 }
  }

  const out = []
  let remaining = maxLines
  for (const hk of hunks) {
    if (remaining <= 0) break
    if (hk.lines.length <= remaining) {
      out.push(hk)
      remaining -= hk.lines.length
    } else {
      out.push(buildHunk(hk.lines.slice(0, remaining)))
      remaining = 0
      break
    }
  }
  let kept = 0
  for (const hk of out) kept += hk.lines.length
  return { hunks: out, truncated: true, omittedLines: Math.max(0, totalLines - kept) }
}

/** Compute line-level unified diff hunks between two snapshots. */
export function computeUnifiedDiff(beforeText, afterText, { context = DEFAULT_CONTEXT_LINES, maxLines = DEFAULT_MAX_DIFF_LINES } = {}) {
  const ctxLines = Math.max(0, Number.isFinite(context) ? Math.round(context) : DEFAULT_CONTEXT_LINES)
  if (beforeText === null && afterText !== null) {
    const linesB = splitLines(afterText)
    const rawLines = linesB.map((text, idx) => ({ type: 'add', oldLine: null, newLine: idx + 1, text }))
    const rawHunks = rawLines.length > 0
      ? [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: rawLines.length, header: `@@ -0,0 +1,${rawLines.length} @@`, lines: rawLines }]
      : []
    const capped = capHunkLines(rawHunks, maxLines)
    return {
      added: linesB.length,
      removed: 0,
      isNew: true,
      isDeleted: false,
      hunks: capped.hunks,
      truncated: capped.truncated,
      omittedLines: capped.omittedLines,
    }
  }

  if (beforeText !== null && afterText === null) {
    const linesA = splitLines(beforeText)
    const rawLines = linesA.map((text, idx) => ({ type: 'del', oldLine: idx + 1, newLine: null, text }))
    const rawHunks = rawLines.length > 0
      ? [{ oldStart: 1, oldCount: rawLines.length, newStart: 0, newCount: 0, header: `@@ -1,${rawLines.length} +0,0 @@`, lines: rawLines }]
      : []
    const capped = capHunkLines(rawHunks, maxLines)
    return {
      added: 0,
      removed: linesA.length,
      isNew: false,
      isDeleted: true,
      hunks: capped.hunks,
      truncated: capped.truncated,
      omittedLines: capped.omittedLines,
    }
  }

  if (beforeText === null && afterText === null) return null

  const linesA = splitLines(beforeText)
  const linesB = splitLines(afterText)
  let start = 0
  while (start < linesA.length && start < linesB.length && linesA[start] === linesB[start]) {
    start += 1
  }
  let endA = linesA.length - 1
  let endB = linesB.length - 1
  while (endA >= start && endB >= start && linesA[endA] === linesB[endB]) {
    endA -= 1
    endB -= 1
  }

  const sliceA = linesA.slice(start, endA + 1)
  const sliceB = linesB.slice(start, endB + 1)
  if (sliceA.length === 0 && sliceB.length === 0) {
    return { added: 0, removed: 0, isNew: false, isDeleted: false, hunks: [], truncated: false, omittedLines: 0 }
  }

  const prefixStart = Math.max(0, start - ctxLines)
  const suffixEndA = Math.min(linesA.length - 1, endA + ctxLines)
  const ops = []
  for (let p = prefixStart; p < start; p += 1) {
    ops.push({ type: 'ctx', oldLine: p + 1, newLine: p + 1, text: linesA[p] })
  }

  const useLcs = sliceA.length * sliceB.length <= LCS_CELL_BUDGET
  const midOps = useLcs
    ? lcsEditOps(sliceA, sliceB, start + 1, start + 1)
    : blockEditOps(sliceA, sliceB, start + 1, start + 1)
  for (const op of midOps) ops.push(op)

  const oldAfter = endA + 1
  const newAfter = endB + 1
  const suffixCount = suffixEndA - endA
  for (let s = 0; s < suffixCount; s += 1) {
    ops.push({ type: 'ctx', oldLine: oldAfter + s + 1, newLine: newAfter + s + 1, text: linesA[oldAfter + s] })
  }

  const stats = computeLineDiffStats(beforeText, afterText)
  const rawHunks = buildHunksFromOps(ops, ctxLines)
  const capped = capHunkLines(rawHunks, maxLines)
  return {
    added: stats.added,
    removed: stats.removed,
    isNew: false,
    isDeleted: false,
    hunks: capped.hunks,
    truncated: capped.truncated,
    omittedLines: capped.omittedLines,
  }
}

function extractPair(obj) {
  if (!obj || typeof obj !== 'object') return null
  const before = typeof obj.TargetContent === 'string' ? obj.TargetContent
    : typeof obj.old_string === 'string' ? obj.old_string
      : typeof obj.Target === 'string' ? obj.Target : null
  const after = typeof obj.ReplacementContent === 'string' ? obj.ReplacementContent
    : typeof obj.new_string === 'string' ? obj.new_string
      : typeof obj.Replacement === 'string' ? obj.Replacement : null
  if (before === null || after === null) return null
  return { before, after }
}

export function diffFromEditParams(params) {
  const single = extractPair(params)
  if (single) return computeLineDiffStats(single.before, single.after)
  if (Array.isArray(params?.ReplacementChunks) && params.ReplacementChunks.length > 0) {
    let added = 0
    let removed = 0
    for (const chunk of params.ReplacementChunks) {
      const pair = extractPair(chunk)
      if (!pair) continue
      const st = computeLineDiffStats(pair.before, pair.after)
      if (st) {
        added += st.added
        removed += st.removed
      }
    }
    return { added, removed, isNew: false, isDeleted: false }
  }
  return null
}

export function unifiedDiffFromEditParams(params, opts = {}) {
  const single = extractPair(params)
  if (single) return computeUnifiedDiff(single.before, single.after, opts)
  if (Array.isArray(params?.ReplacementChunks) && params.ReplacementChunks.length > 0) {
    let added = 0
    let removed = 0
    const hunks = []
    let truncated = false
    let omittedLines = 0
    for (const chunk of params.ReplacementChunks) {
      const pair = extractPair(chunk)
      if (!pair) continue
      const res = computeUnifiedDiff(pair.before, pair.after, opts)
      if (!res) continue
      added += res.added
      removed += res.removed
      for (const hk of res.hunks) hunks.push(hk)
      if (res.truncated) {
        truncated = true
        omittedLines += res.omittedLines
      }
    }
    if (hunks.length === 0 && added === 0 && removed === 0) return null
    return { added, removed, isNew: false, isDeleted: false, hunks, truncated, omittedLines }
  }
  return null
}
