/**
 * Real-time Antigravity step classifier and exact line-diff tracker.
 * Maps raw `agy` tool calls into Antigravity-style feed entries (`Analyzed`,
 * `Edited +N -M`, `Created +N`, `Searched`, `Ran`, etc.) without mutating files.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import {
  computeLineDiffStats,
  computeUnifiedDiff,
  diffFromEditParams,
  unifiedDiffFromEditParams,
} from './diff-engine.js'
import { matchDiffFile } from './diff-store.js'
import { summarizeToolInfo } from './stream-parser.js'

export { computeLineDiffStats }

const MAX_DIFF_BYTES = 2 * 1024 * 1024
const PATH_PARAM_KEYS = ['Path', 'TargetFile', 'AbsolutePath', 'path', 'file_path', 'DirectoryPath', 'SearchDirectory']

const ANALYZE_TOOLS = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item'])
const EDIT_TOOLS = new Set(['edit_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit'])
const CREATE_TOOLS = new Set(['write_file', 'write_to_file'])
const DELETE_TOOLS = new Set(['delete_file', 'remove_file'])
const CMD_TOOLS = new Set(['run_command', 'command_status', 'send_command_input'])
const BROWSER_TOOLS = new Set(['open_browser_url', 'read_browser_page', 'capture_browser_screenshot', 'click_browser_pixel', 'execute_browser_javascript', 'list_browser_pages'])
const SUBAGENT_TOOLS = new Set(['invoke_subagent', 'run_workflow'])
const MCP_TOOLS = new Set(['call_mcp_tool', 'read_resource', 'list_resources'])

function resolveTarget(rawPath, workspace) {
  const clean = String(rawPath || '').trim()
  if (!clean) return { targetPath: null, targetLabel: '', name: '' }
  const abs = isAbsolute(clean) ? resolve(clean) : resolve(workspace || process.cwd(), clean)
  const name = basename(abs) || clean
  let relLabel = name
  if (workspace) {
    const rel = relative(resolve(workspace), abs).replace(/\\/g, '/')
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) relLabel = rel
    else if (rel === '') relLabel = '.'
  }
  return { targetPath: abs, targetLabel: relLabel, name }
}

/** Classify a raw `agy` tool step into Antigravity-style UI metadata. */
export function classifyToolActivity(toolName, toolInfo, subagentInfo, workspace) {
  const name = String(toolName || toolInfo?.name || '').trim()
  const params = toolInfo?.parameters && typeof toolInfo.parameters === 'object' ? toolInfo.parameters : {}
  let rawPath = ''
  for (const key of PATH_PARAM_KEYS) {
    if (typeof params[key] === 'string' && params[key].trim()) {
      rawPath = params[key].trim()
      break
    }
  }
  const loc = resolveTarget(rawPath, workspace)
  const outputStr = typeof toolInfo?.output === 'string' ? toolInfo.output.trim() : ''

  if (ANALYZE_TOOLS.has(name)) {
    let hint = outputStr
    if (!hint && (params.StartLine || params.EndLine)) {
      hint = `L${params.StartLine || 1}-${params.EndLine || '?'}`
    }
    return { kind: 'analyze', verb: 'Analyzed', targetPath: loc.targetPath, targetLabel: loc.targetLabel || loc.name || name, detail: hint }
  }
  if (name === 'list_dir') {
    return { kind: 'analyze', verb: 'Listed', targetPath: loc.targetPath, targetLabel: loc.targetLabel || '.', detail: outputStr }
  }
  if (name === 'grep_search') {
    const q = String(params.Query || params.Pattern || params.query || '').trim()
    return { kind: 'search', verb: 'Searched', targetPath: loc.targetPath, targetLabel: q || loc.targetLabel || 'files', detail: loc.targetLabel ? `in ${loc.targetLabel}` : '' }
  }
  if (name === 'find_by_name') {
    const pat = String(params.Pattern || params.pattern || '').trim()
    return { kind: 'search', verb: 'Found', targetPath: loc.targetPath, targetLabel: pat || loc.targetLabel || '*', detail: loc.targetLabel ? `in ${loc.targetLabel}` : '' }
  }
  if (EDIT_TOOLS.has(name)) {
    return { kind: 'edit', verb: 'Edited', targetPath: loc.targetPath, targetLabel: loc.targetLabel || loc.name || name, isMutation: true, detail: '' }
  }
  if (CREATE_TOOLS.has(name)) {
    return { kind: 'create', verb: 'Created', targetPath: loc.targetPath, targetLabel: loc.targetLabel || loc.name || name, isMutation: true, detail: '' }
  }
  if (DELETE_TOOLS.has(name)) {
    return { kind: 'delete', verb: 'Deleted', targetPath: loc.targetPath, targetLabel: loc.targetLabel || loc.name || name, isMutation: true, detail: '' }
  }
  if (CMD_TOOLS.has(name)) {
    const cmd = String(params.CommandLine || params.command || params.Input || '').trim().replace(/[\r\n]+/g, ' ')
    return { kind: 'command', verb: 'Ran', targetPath: null, targetLabel: cmd.length > 96 ? `${cmd.slice(0, 93)}...` : (cmd || name), detail: '' }
  }
  if (name === 'search_web' || name === 'read_url_content') {
    const target = String(params.query || params.Url || params.url || '').trim()
    return { kind: 'web', verb: name === 'search_web' ? 'Searched web' : 'Read URL', targetPath: null, targetLabel: target || name, detail: '' }
  }
  if (name.startsWith('browser_') || BROWSER_TOOLS.has(name)) {
    const target = String(params.Url || params.url || name.replace(/^browser_/, '')).trim()
    return { kind: 'browser', verb: 'Browsed', targetPath: null, targetLabel: target, detail: '' }
  }
  if (SUBAGENT_TOOLS.has(name) || (subagentInfo && Array.isArray(subagentInfo.subagents) && subagentInfo.subagents.length > 0)) {
    const roles = Array.isArray(subagentInfo?.subagents)
      ? subagentInfo.subagents.slice(0, 3).map((s) => s?.role || s?.type_name || 'subagent').join(', ')
      : String(params.Role || params.Description || name)
    const countHint = Array.isArray(subagentInfo?.subagents) && subagentInfo.subagents.length > 3
      ? ` (+${subagentInfo.subagents.length - 3})`
      : ''
    return { kind: 'subagent', verb: 'Delegated', targetPath: null, targetLabel: `${roles}${countHint}`, detail: '' }
  }
  if (MCP_TOOLS.has(name)) {
    const target = params.ServerName && params.ToolName ? `${params.ServerName}/${params.ToolName}` : (params.Uri || params.ServerName || name)
    return { kind: 'mcp', verb: 'MCP', targetPath: null, targetLabel: String(target), detail: '' }
  }
  if (name === 'ask_question') {
    const qs = Array.isArray(params.questions) ? params.questions : []
    const firstQ = String(qs[0]?.question || qs[0] || '').trim().replace(/[\r\n]+/g, ' ')
    const label = firstQ ? (firstQ.length > 80 ? `${firstQ.slice(0, 77)}...` : firstQ) : '向用户核对需求'
    const detail = qs.length > 1 ? `共 ${qs.length} 个问题` : ''
    return { kind: 'question', verb: 'Asked', targetPath: null, targetLabel: label, detail }
  }
  return { kind: 'tool', verb: name || 'Step', targetPath: loc.targetPath, targetLabel: loc.targetLabel || summarizeToolInfo(toolInfo, subagentInfo) || name, detail: '' }
}

function readTextSafe(absPath) {
  if (!absPath || !existsSync(absPath)) return { ok: true, text: null }
  try {
    const st = statSync(absPath)
    if (!st.isFile() || st.size > MAX_DIFF_BYTES) return { ok: false, text: null }
    const fd = openSync(absPath, 'r')
    try {
      const probe = Buffer.alloc(Math.min(4096, st.size))
      const n = readSync(fd, probe, 0, probe.length, 0)
      for (let i = 0; i < n; i += 1) {
        if (probe[i] === 0) return { ok: false, text: null }
      }
    } finally {
      closeSync(fd)
    }
    return { ok: true, text: readFileSync(absPath, 'utf8') }
  } catch {
    return { ok: false, text: null }
  }
}

/** Tracks per-task baselines, inline line diffs, and cumulative file changes + hunks. */
export class TaskActivityTracker {
  constructor(workspace, { onMutation = null } = {}) {
    this.workspace = workspace || process.cwd()
    this.onMutation = typeof onMutation === 'function' ? onMutation : null
    this.baselines = new Map()
    this.initialBaselines = new Map()
    this.pendingBefore = new Map()
    this.fileTotals = new Map()
    this.fileDiffs = new Map()
    this.stepDiffs = new Map()
  }

  keyFor(absPath) {
    return process.platform === 'win32' ? absPath.toLowerCase() : absPath
  }

  recordFileDiff(absPath, targetLabel, diff) {
    const key = this.keyFor(absPath)
    let entry = this.fileTotals.get(key)
    if (!entry) {
      entry = { path: absPath, rel_path: targetLabel || basename(absPath), name: basename(absPath), kind: diff.isNew ? 'create' : (diff.isDeleted ? 'delete' : 'edit'), added: 0, removed: 0, edits: 0 }
      this.fileTotals.set(key, entry)
    }
    entry.added += diff.added
    entry.removed += diff.removed
    entry.edits += 1
    if (!diff.isNew && entry.kind === 'create') entry.kind = 'create'
    else if (diff.isDeleted) entry.kind = 'delete'
  }

  updateCumulativeDiff(absPath, targetLabel, key, initialBefore, afterRes, params) {
    let cum = afterRes.ok ? computeUnifiedDiff(initialBefore, afterRes.text) : null
    if (!cum || (cum.added === 0 && cum.removed === 0 && !cum.isNew && !cum.isDeleted)) {
      const paramUnified = unifiedDiffFromEditParams(params)
      if (paramUnified && (paramUnified.added > 0 || paramUnified.removed > 0 || paramUnified.hunks.length > 0)) {
        cum = paramUnified
      }
    }
    if (!cum) return
    const prev = this.fileDiffs.get(key)
    const kind = cum.isNew ? 'create' : (cum.isDeleted ? 'delete' : 'edit')
    this.fileDiffs.set(key, {
      path: absPath,
      rel_path: targetLabel || basename(absPath),
      name: basename(absPath),
      kind,
      added: cum.added,
      removed: cum.removed,
      isNew: cum.isNew,
      isDeleted: cum.isDeleted,
      edits: (prev?.edits || 0) + 1,
      hunks: cum.hunks,
      truncated: cum.truncated,
      omittedLines: cum.omittedLines,
    })
  }

  processStep(stepObj, rawUpdate) {
    if (!stepObj || (stepObj.step_type !== 'tool' && stepObj.step_type !== 'subagent' && !stepObj.tool_name && !rawUpdate?.tool_info && !rawUpdate?.subagent_info)) return
    const info = classifyToolActivity(stepObj.tool_name, rawUpdate?.tool_info, rawUpdate?.subagent_info, this.workspace)
    stepObj.activity_kind = info.kind
    stepObj.action_label = info.verb
    stepObj.target_label = info.targetLabel
    if (info.targetPath) stepObj.target_path = info.targetPath
    if (info.detail) stepObj.detail = info.detail

    if (!info.targetPath) return
    const key = this.keyFor(info.targetPath)
    const state = String(stepObj.state || '').toUpperCase()

    if (info.kind === 'analyze' && state === 'DONE' && !this.baselines.has(key)) {
      const snap = readTextSafe(info.targetPath)
      if (snap.ok && snap.text !== null) {
        this.baselines.set(key, snap.text)
        if (!this.initialBaselines.has(key)) this.initialBaselines.set(key, snap.text)
      }
      return
    }
    if (!info.isMutation) return

    if (this.onMutation) {
      this.onMutation(info, stepObj)
    }

    if (state !== 'DONE') {
      if (!this.pendingBefore.has(stepObj.step_index)) {
        const fresh = readTextSafe(info.targetPath)
        let beforeText = fresh.ok ? fresh.text : null
        if (this.baselines.has(key) && (!fresh.ok || fresh.text !== this.baselines.get(key))) {
          beforeText = this.baselines.get(key)
        } else if (fresh.ok) {
          this.baselines.set(key, fresh.text)
        }
        if (!this.initialBaselines.has(key)) {
          this.initialBaselines.set(key, beforeText)
        }
        this.pendingBefore.set(stepObj.step_index, { absPath: info.targetPath, beforeText })
      }
      return
    }

    const pending = this.pendingBefore.get(stepObj.step_index)
    this.pendingBefore.delete(stepObj.step_index)
    const hasPriorBaseline = Boolean(pending) || this.baselines.has(key)
    const beforeText = pending ? pending.beforeText : (this.baselines.has(key) ? this.baselines.get(key) : null)
    const afterRes = readTextSafe(info.targetPath)
    const params = rawUpdate?.tool_info?.parameters

    // Avoid falsely turning a baseline-less edit step into a full-file "new" diff.
    if (info.kind === 'edit' && !hasPriorBaseline) {
      const paramDiff = diffFromEditParams(params)
      const paramUnified = unifiedDiffFromEditParams(params)
      if (afterRes.ok) {
        this.baselines.set(key, afterRes.text)
        if (!this.initialBaselines.has(key)) this.initialBaselines.set(key, afterRes.text)
      }
      if (!paramUnified && !(paramDiff && (paramDiff.added > 0 || paramDiff.removed > 0))) {
        return
      }
      const statsOnly = paramDiff || { added: paramUnified.added, removed: paramUnified.removed, isNew: false, isDeleted: false }
      stepObj.diff = statsOnly
      stepObj.action_label = 'Edited'
      stepObj.activity_kind = 'edit'
      if (paramUnified && (paramUnified.hunks.length > 0 || paramUnified.added > 0 || paramUnified.removed > 0)) {
        this.stepDiffs.set(stepObj.step_index, {
          step_index: stepObj.step_index,
          path: info.targetPath,
          rel_path: info.targetLabel || basename(info.targetPath),
          name: basename(info.targetPath),
          kind: 'edit',
          added: paramUnified.added,
          removed: paramUnified.removed,
          isNew: false,
          isDeleted: false,
          hunks: paramUnified.hunks,
          truncated: Boolean(paramUnified.truncated),
          omittedLines: Number(paramUnified.omittedLines || 0),
        })
        stepObj.has_diff = true
      }
      this.recordFileDiff(info.targetPath, info.targetLabel, statsOnly)
      this.updateCumulativeDiff(info.targetPath, info.targetLabel, key, this.initialBaselines.get(key) ?? null, afterRes, params)
      return
    }

    if (!this.initialBaselines.has(key)) {
      this.initialBaselines.set(key, beforeText)
    }
    const initialBefore = this.initialBaselines.get(key)
    let diff = afterRes.ok ? computeLineDiffStats(beforeText, afterRes.text) : null
    if (diff && diff.added === 0 && diff.removed === 0) {
      const paramDiff = diffFromEditParams(params)
      if (paramDiff && (paramDiff.added > 0 || paramDiff.removed > 0)) diff = paramDiff
    }
    let stepUnified = afterRes.ok ? computeUnifiedDiff(beforeText, afterRes.text) : null
    if (!stepUnified || (stepUnified.added === 0 && stepUnified.removed === 0 && !stepUnified.isNew && !stepUnified.isDeleted)) {
      const paramUnified = unifiedDiffFromEditParams(params)
      if (paramUnified && (paramUnified.added > 0 || paramUnified.removed > 0 || paramUnified.hunks.length > 0)) {
        stepUnified = paramUnified
      }
    }
    if (afterRes.ok) this.baselines.set(key, afterRes.text)
    if (!diff) return

    stepObj.diff = diff
    if (diff.isNew) {
      stepObj.action_label = 'Created'
      stepObj.activity_kind = 'create'
    } else if (diff.isDeleted) {
      stepObj.action_label = 'Deleted'
      stepObj.activity_kind = 'delete'
    } else {
      stepObj.action_label = 'Edited'
      stepObj.activity_kind = 'edit'
    }
    if (stepUnified && (stepUnified.isNew || stepUnified.isDeleted || stepUnified.hunks.length > 0)) {
      this.stepDiffs.set(stepObj.step_index, {
        step_index: stepObj.step_index,
        path: info.targetPath,
        rel_path: info.targetLabel || basename(info.targetPath),
        name: basename(info.targetPath),
        kind: stepUnified.isNew ? 'create' : (stepUnified.isDeleted ? 'delete' : 'edit'),
        added: stepUnified.added,
        removed: stepUnified.removed,
        isNew: Boolean(stepUnified.isNew),
        isDeleted: Boolean(stepUnified.isDeleted),
        hunks: stepUnified.hunks,
        truncated: Boolean(stepUnified.truncated),
        omittedLines: Number(stepUnified.omittedLines || 0),
      })
      stepObj.has_diff = true
    }
    this.recordFileDiff(info.targetPath, info.targetLabel, diff)
    this.updateCumulativeDiff(info.targetPath, info.targetLabel, key, initialBefore, afterRes, params)
  }

  getFileChanges() {
    return [...this.fileTotals.values()]
  }

  getFileDiffs() {
    return [...this.fileDiffs.values()]
  }

  getFileDiff(filePath) {
    return matchDiffFile(this.getFileDiffs(), filePath)
  }

  getStepDiffs() {
    return [...this.stepDiffs.values()].sort((a, b) => a.step_index - b.step_index)
  }

  getStepDiff(stepIndex) {
    const idx = Number(stepIndex)
    return Number.isInteger(idx) ? (this.stepDiffs.get(idx) || null) : null
  }
}
