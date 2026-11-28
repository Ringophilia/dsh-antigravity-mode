/**
 * Preset-plane Cordis plugin (`dsh-antigravity-mode/tools`):
 * - Registers native Antigravity tools (`antigravity_run`, `antigravity_continue`,
 *   `antigravity_status`, `antigravity_cancel`, `antigravity_models`).
 * - Bridges current-turn DSH image/file attachments via `collectTurnAttachments`.
 * - Enforces `strictDelegation` and `delegateResearch` via `ctx.tools.guard(...)`.
 * - Injects live session Antigravity config & quota via `ctx.systemPrompt.context(...)`.
 */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { collectTurnAttachments } from './attachment-bridge.js'
import { buildAntigravitySystemContext, createDelegationGuard } from './delegation-policy.js'
import { resolveJobOwnerId } from './job-bridge.js'
import { resolveCliModelAndEffort } from './model-catalog.js'

function loadDefineTool() {
  const candidates = []
  const push = (p) => {
    if (p && !candidates.includes(p)) candidates.push(p)
  }
  if (process.argv[1]) {
    const argvDir = dirname(process.argv[1])
    push(join(argvDir, 'package.json'))
    push(join(argvDir, '..', 'package.json'))
    push(join(argvDir, '..', '..', 'package.json'))
  }
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  for (const profile of ['desktop', 'web', 'default']) {
    push(join(home, 'profiles', profile, 'package.json'))
  }
  if (process.env.LOCALAPPDATA) {
    push(join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'package.json'))
  }
  push(join(process.cwd(), 'package.json'))

  for (const pkg of candidates) {
    try {
      if (!existsSync(pkg)) continue
      const mod = createRequire(pkg)('@deepseek-ai/dsh-tools')
      const fn = mod?.defineTool || mod?.default?.defineTool
      if (typeof fn === 'function') return fn
    } catch { /* try next */ }
  }
  throw new Error('dsh-antigravity-mode/tools: cannot resolve @deepseek-ai/dsh-tools from host')
}

function textResult(data) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  return [{ type: 'text', text }]
}

export function resolveRootSessionId(exec) {
  const session = exec?.agent?.session
  if (!session) return ''
  let cur = session
  let lastId = session.id !== undefined ? String(session.id) : ''
  let guard = 0
  while (cur && guard < 64) {
    if (cur.id !== undefined) lastId = String(cur.id)
    const parentId = cur.header?.parentSession
    if (!parentId) break
    let parent
    try {
      parent = cur.store?.get?.(String(parentId))
    } catch { parent = undefined }
    if (!parent) return String(parentId)
    cur = parent
    guard += 1
  }
  return lastId
}

async function resolveWorkspaceCwd(ctx, exec) {
  try {
    const wd = ctx.get('workingDirectory')
    if (wd && exec?.agent && typeof wd.ensure === 'function') {
      const resolved = await wd.ensure(exec.agent, exec.signal)
      if (resolved) return resolved
    }
  } catch { /* fallback below */ }
  const headerCwd = exec?.agent?.session?.header?.cwd
  if (typeof headerCwd === 'string' && headerCwd.trim()) return headerCwd.trim()
  return process.cwd()
}

function getService(ctx) {
  const svc = ctx.get('antigravityMode')
  if (!svc) throw new Error('dsh-antigravity-mode host service is not active.')
  return svc
}

const GLOSSARY_CATS = new Set(['org', 'company', 'person', 'product', 'project', 'db', 'table', 'api', 'biz', 'term', 'err'])

/** `"Acme:org, 王工:person"` / newline lists / array -> glossary records for the redactor. */
function parseGlossary(raw) {
  if (raw === undefined || raw === null || raw === '') return []
  const items = Array.isArray(raw) ? raw : String(raw).split(/[\n,，;；]+/)
  const out = []
  for (const item of items) {
    if (item && typeof item === 'object') { out.push(item); continue }
    const text = String(item || '').trim()
    if (!text) continue
    const idx = Math.max(text.lastIndexOf(':'), text.lastIndexOf('：'))
    if (idx > 0) {
      const term = text.slice(0, idx).trim()
      const cat = text.slice(idx + 1).trim().toLowerCase()
      if (GLOSSARY_CATS.has(cat)) { out.push({ term, cat }); continue }
    }
    out.push(text)
  }
  return out
}

function parseList(raw) {
  if (raw === undefined || raw === null || raw === '') return []
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean)
  return String(raw).split(/[\n;；,，]+/).map((s) => s.trim()).filter(Boolean)
}

export const name = 'dsh-antigravity-tools'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const defineTool = typeof config.defineTool === 'function' ? config.defineTool : loadDefineTool()
  const registerTool = (def) => ctx.tools.register(defineTool(def))

  const prepareAttachments = (svc, exec, rootSessionId, includeAttachments) => {
    if (includeAttachments === false) return { files: [], addDirs: [], promptSuffix: '' }
    const collected = collectTurnAttachments({
      ctx,
      exec,
      stateDir: svc.configStore.stateDir,
      rootSessionId,
    })
    return {
      files: collected.files,
      addDirs: collected.attachmentsDir ? [collected.attachmentsDir] : [],
      promptSuffix: collected.promptBlock,
    }
  }

  registerTool({
    name: 'antigravity_run',
    description:
      'Default direct single-task delegation to local Antigravity (`agy`) for coding, refactoring, debugging, research, exploration, building, test-verification, releasing, or browser tasks. ' +
      'Relay only the user intent and any constraints explicitly stated by the user; do NOT invent acceptance frameworks or stack extra requirements onto Antigravity, and do NOT embed implementation steps, file-level designs, or technology choices (Antigravity decides those). ' +
      'By default, Antigravity owns acceptance, release/publishing, naming, and technical judgment; whenever a task involves making a decision (acceptance, release, naming, branding, product positioning, technical judgment, technology/dependency selection, implementation plan, or directory structure) rather than executing an already-settled decision, delegate that decision to Antigravity instead of deciding locally. ' +
      'Returns immediately by default with `task_id` and `job_id` (`status: "running"` or `"queued"`), and delivers an in-session completion notice once the entire Antigravity process tree (including spawned subagents) exits. ' +
      'When Antigravity asks the user clarification questions (`ask_question`), they are surfaced directly to the human user and answered verbatim without passing through DeepSeek. ' +
      'Pass `wait: true` or `wait_seconds > 0` only when you explicitly want to block; pass `notify: false` to disable event notification. ' +
      'Supports multiple concurrent tasks per DSH session (default limit 3; excess tasks queue automatically). ' +
      'Each task uses an independent Antigravity conversation by default (`new_conversation: true`) unless `new_conversation: false`. ' +
      'Only concurrent writes to the same file in the same workspace are guarded via `target_files` / runtime conflict detection.',
    parameters: {
      prompt: { type: 'string', description: 'User intent plus any user-stated constraints or forbidden items for Antigravity (do NOT invent acceptance frameworks, stack extra requirements, or include implementation steps, file-level plans, tech/dependency choices, directory layouts, or acceptance/release/naming/branding/positioning pre-decisions).' },
      workspace: { type: 'string', description: 'Optional workspace directory override (defaults to current session cwd).' },
      new_conversation: { type: 'boolean', description: 'Use an independent Antigravity thread for this task (default true; set false to reuse idle session thread).' },
      include_attachments: { type: 'boolean', description: 'Auto-pass images/files attached in the user turn to Antigravity (default true).' },
      target_files: { type: 'string', description: 'Optional comma/newline separated file paths this task intends to edit, for same-file conflict queuing.' },
      on_file_conflict: { type: 'string', description: 'Policy when target_files collide with another active task: queue (default) or error.' },
      model: { type: 'string', description: 'Optional model slug override (omit to respect the user UI selection).' },
      effort: { type: 'string', description: 'Optional effort override: low, medium, high, xhigh, or max.' },
      planner: { type: 'string', description: 'Optional Orchestrator planner model slug or display label override.' },
      executor: { type: 'string', description: 'Optional Orchestrator executor model slug or display label override.' },
      permission_mode: { type: 'string', description: 'Optional permission mode override: yolo, auto, accept-edits, plan, or default.' },
      timeout_seconds: { type: 'number', description: 'Optional CLI print timeout override in seconds (defaults to session/global defaultTimeoutSeconds, e.g. 3600).' },
      wait: { type: 'boolean', description: 'Set true to block until settled (default false: returns immediately with job_id and notifies on completion).' },
      wait_seconds: { type: 'number', description: 'Explicit blocking wait bound in seconds (1-300). Omitted returns immediately when host event notifications are active.' },
      notify: { type: 'boolean', description: 'Enable host event completion notification (default follows session config; set false to disable for this call).' },
    },
    required: ['prompt'],
    isConcurrencySafe: () => true,
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    async execute(args, exec) {
      const svc = getService(ctx)
      const rootSessionId = resolveRootSessionId(exec)
      svc.questionBridge?.registerSessionAgent?.(rootSessionId, exec?.agent)
      const workspace = String(args.workspace || '').trim() || await resolveWorkspaceCwd(ctx, exec)
      const att = prepareAttachments(svc, exec, rootSessionId, args.include_attachments)
      const sessionCfg = svc.configStore.getSessionConfig(rootSessionId)
      const result = await svc.jobBridge.dispatchTask({
        ctx,
        exec,
        runner: svc.runner,
        sessionCfg,
        explicitWait: args.wait,
        explicitWaitSeconds: args.wait_seconds,
        explicitNotify: args.notify,
        startParams: {
          prompt: `${args.prompt}${att.promptSuffix}`,
          workspace,
          dshSessionId: rootSessionId,
          permissionMode: args.permission_mode,
          model: args.model,
          effort: args.effort,
          orchestratorPlanner: args.planner,
          orchestratorExecutor: args.executor,
          addDirs: att.addDirs,
          attachedFiles: att.files,
          targetFiles: parseList(args.target_files),
          onFileConflict: args.on_file_conflict,
          ...(args.timeout_seconds !== undefined ? { timeoutSeconds: args.timeout_seconds } : {}),
          newConversation: args.new_conversation !== false,
          ...(sessionCfg.purge?.enabled === true && svc.purge
            ? {
                diffRedactor: svc.purge.createDiffRedactorForSession(rootSessionId),
                purgeQuestionCodec: svc.purge.createQuestionCodecForSession(rootSessionId),
              }
            : {}),
        },
      })
      return JSON.stringify(result, null, 2)
    },
  })

  registerTool({
    name: 'antigravity_continue',
    description:
      'Send follow-up instructions, review feedback, or fixes to an existing Antigravity conversation ' +
      '(identified by `task_id`, `conversation_id`, or the latest idle session thread). ' +
      'Returns immediately by default with `task_id` and `job_id`, delivering an in-session completion notice once the process tree exits; pass `wait: true` or `wait_seconds > 0` only when explicitly waiting. Automatically passes current-turn attachments when present.',
    parameters: {
      prompt: { type: 'string', description: 'Follow-up instruction or review feedback.' },
      task_id: { type: 'string', description: 'Optional prior task_id whose conversation_id should be resumed.' },
      conversation_id: { type: 'string', description: 'Optional explicit Antigravity conversation_id.' },
      workspace: { type: 'string', description: 'Optional workspace directory override.' },
      include_attachments: { type: 'boolean', description: 'Auto-pass images/files attached in the user turn (default true).' },
      target_files: { type: 'string', description: 'Optional comma/newline separated file paths this task intends to edit.' },
      on_file_conflict: { type: 'string', description: 'Policy when target_files collide with another active task: queue (default) or error.' },
      model: { type: 'string', description: 'Optional model slug override.' },
      effort: { type: 'string', description: 'Optional effort override.' },
      planner: { type: 'string', description: 'Optional Orchestrator planner model slug or display label override.' },
      executor: { type: 'string', description: 'Optional Orchestrator executor model slug or display label override.' },
      timeout_seconds: { type: 'number', description: 'Optional CLI print timeout override in seconds.' },
      wait: { type: 'boolean', description: 'Set true to block until settled (default false).' },
      wait_seconds: { type: 'number', description: 'Explicit blocking wait bound in seconds (1-300).' },
      notify: { type: 'boolean', description: 'Enable host event completion notification (default follows session config).' },
    },
    required: ['prompt'],
    isConcurrencySafe: () => true,
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    async execute(args, exec) {
      const svc = getService(ctx)
      const rootSessionId = resolveRootSessionId(exec)
      svc.questionBridge?.registerSessionAgent?.(rootSessionId, exec?.agent)
      let convId = String(args.conversation_id || '').trim()
      let workspace = String(args.workspace || '').trim()
      if (!convId && args.task_id) {
        const prior = svc.runner.tasks.get(String(args.task_id).trim())
        if (!prior) throw new Error(`Unknown task_id: ${args.task_id}`)
        convId = prior.conversation_id || ''
        if (!workspace) workspace = prior.workspace
      }
      if (!convId && rootSessionId) convId = svc.configStore.getBoundConversation(rootSessionId) || ''
      if (!convId) throw new Error('No bound Antigravity conversation_id yet. Call `antigravity_run` first.')
      if (!workspace) workspace = await resolveWorkspaceCwd(ctx, exec)
      const att = prepareAttachments(svc, exec, rootSessionId, args.include_attachments)
      const sessionCfg = svc.configStore.getSessionConfig(rootSessionId)
      const result = await svc.jobBridge.dispatchTask({
        ctx,
        exec,
        runner: svc.runner,
        sessionCfg,
        explicitWait: args.wait,
        explicitWaitSeconds: args.wait_seconds,
        explicitNotify: args.notify,
        startParams: {
          prompt: `${args.prompt}${att.promptSuffix}`,
          workspace,
          dshSessionId: rootSessionId,
          conversationId: convId,
          parentTaskId: String(args.task_id || '').trim(),
          addDirs: att.addDirs,
          attachedFiles: att.files,
          targetFiles: parseList(args.target_files),
          onFileConflict: args.on_file_conflict,
          model: args.model,
          effort: args.effort,
          orchestratorPlanner: args.planner,
          orchestratorExecutor: args.executor,
          ...(args.timeout_seconds !== undefined ? { timeoutSeconds: args.timeout_seconds } : {}),
          ...(sessionCfg.purge?.enabled === true && svc.purge
            ? {
                diffRedactor: svc.purge.createDiffRedactorForSession(rootSessionId),
                purgeQuestionCodec: svc.purge.createQuestionCodecForSession(rootSessionId),
              }
            : {}),
        },
      })
      return JSON.stringify(result, null, 2)
    },
  })

  registerTool({
    name: 'antigravity_status',
    description:
      'Check status, recent tool steps, full_output_path, and output of running, queued, or finished Antigravity tasks. ' +
      'Returns the current snapshot immediately by default (`wait_seconds: 0`); pass `wait_seconds > 0` only when you explicitly want to wait for completion, or `all: true` to inspect all concurrent tasks in this session.',
    parameters: {
      task_id: { type: 'string', description: 'Task ID to inspect (defaults to the latest task in this session).' },
      all: { type: 'boolean', description: 'Set true to return all active/queued and recent tasks for this session.' },
      wait_seconds: { type: 'number', description: 'Seconds to wait if still running/queued (default 0 = instant snapshot; set > 0 up to 300 to block until settled).' },
    },
    isConcurrencySafe: () => true,
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    async execute(args, exec) {
      const svc = getService(ctx)
      const rootSessionId = resolveRootSessionId(exec)
      if (args.all) {
        return JSON.stringify({
          ok: true,
          session_id: rootSessionId || null,
          concurrency: svc.runner.getSessionConcurrency(rootSessionId),
          active_tasks: svc.runner.getActiveTasksForSession(rootSessionId),
          recent_tasks: svc.runner.listTasks({ sessionId: rootSessionId, limit: 20 }),
        }, null, 2)
      }
      const waitSec = args.wait_seconds === undefined ? 0 : args.wait_seconds
      const targetId = String(args.task_id || '').trim() || svc.configStore.getLastTaskId(rootSessionId) || ''
      const handledByJob = waitSec > 0
        ? await svc.jobBridge.waitForTaskJob({
          taskId: targetId,
          waitSeconds: waitSec,
          owner: resolveJobOwnerId(exec),
          signal: exec?.signal,
        })
        : false
      const result = await svc.runner.getTask({
        taskId: targetId,
        dshSessionId: rootSessionId,
        waitSeconds: handledByJob ? 0 : waitSec,
        signal: exec?.signal,
      })
      return JSON.stringify(result, null, 2)
    },
  })

  registerTool({
    name: 'antigravity_cancel',
    description: 'Cancel a currently running Antigravity task and terminate its subprocess tree.',
    parameters: {
      task_id: { type: 'string', description: 'Task ID to cancel (defaults to latest session task).' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    async execute(args, exec) {
      const svc = getService(ctx)
      const rootSessionId = resolveRootSessionId(exec)
      const result = await svc.jobBridge.cancelTaskViaJob({
        taskId: args.task_id || '',
        owner: resolveJobOwnerId(exec),
        runner: svc.runner,
        dshSessionId: rootSessionId,
      })
      return JSON.stringify(result, null, 2)
    },
  })

  registerTool({
    name: 'antigravity_models',
    description: 'List available Antigravity model families, current selection, account quota, and session usage stats.',
    parameters: {
      refresh: { type: 'boolean', description: 'Set true to re-query `agy models` and `/usage`.' },
    },
    isConcurrencySafe: () => true,
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    async execute(args, exec) {
      const svc = getService(ctx)
      const rootSessionId = resolveRootSessionId(exec)
      const [catalog, quota] = await Promise.all([
        svc.runner.getModels({ forceRefresh: Boolean(args.refresh) }),
        svc.quotaService.getQuota({ forceRefresh: Boolean(args.refresh) }),
      ])
      const cfg = svc.configStore.getSessionConfig(rootSessionId)
      return JSON.stringify({
        ok: !catalog.error,
        current_selection: cfg,
        resolved_cli_args: resolveCliModelAndEffort(cfg, catalog.families),
        bound_conversation_id: svc.configStore.getBoundConversation(rootSessionId),
        session_usage: svc.runner.getUsageStats(rootSessionId),
        global_usage: svc.runner.getUsageStats(),
        quota,
        families: catalog.families,
        ...(catalog.error ? { error: catalog.error } : {}),
      }, null, 2)
    },
  })

  // ------------------------------------------------------------------ purge plane
  // Same transport, different contract: the task is redacted, optionally split, and the
  // result comes back already restored. Use this instead of antigravity_run whenever the
  // request carries real credentials, customer names, internal hosts, or framing a strict
  // reviewer tends to refuse.

  registerTool({
    name: 'antigravity_delegate',
    description:
      'Delegation entry for Antigravity with optional local redaction and sensitive-only splitting. '
      + 'Redaction is OFF by default: when OFF, `antigravity_delegate` degenerates to a single-task direct pass-through identical to `antigravity_run` '
      + '(no splitting, no entity replacement, and no plaintext persisted to disk). '
      + 'Relay only the user intent and user-stated constraints—do NOT invent acceptance frameworks or stack extra requirements onto Antigravity. '
      + 'By default, Antigravity owns acceptance, release/publishing, naming, and technical judgment; whenever a task involves making a decision (acceptance, release, naming, branding, product positioning, technical judgment, technology/dependency selection, implementation plan, or directory structure) rather than executing an already-settled decision, delegate that decision to Antigravity instead of deciding locally. '
      + 'When redaction is enabled, it detects sensitive entities (secrets, emails, usernames, customer/product names, internal hosts, project paths), '
      + 'replaces them with stable markers locally, and restores real values on return; ordinary tasks stay single-task direct, and ONLY genuinely sensitive intents '
      + 'are split into auditable declarative slices (outcome + acceptance + forbidden) with framing neutralization. '
      + 'Returns immediately by default with `run_id`, `task_id`, and `job_id`, delivering an in-session completion notice once all units and subprocess trees exit; '
      + 'Antigravity clarification questions (`ask_question`) are surfaced directly to the human user without passing through DeepSeek (and rehydrated/re-redacted locally when redaction is enabled). '
      + 'pass `wait: true` or `wait_seconds > 0` only when explicitly waiting. '
      + 'Does not guarantee bypassing upstream model policies. '
      + 'Set `mirror: true` (when redaction is enabled) to hand Antigravity a redacted COPY of the workspace instead of the real tree. '
      + 'Use `dry_run: true` first to inspect the plan and `split_audit`.',
    parameters: {
      prompt: { type: 'string', description: 'User intent plus any user-stated constraints or forbidden items (do NOT invent acceptance frameworks, stack extra requirements, or include implementation steps, file-level plans, tech/dependency choices, directory layouts, or acceptance/release/naming/branding/positioning pre-decisions). Never persisted in plaintext when redaction is disabled.' },
      workspace: { type: 'string', description: 'Workspace directory (defaults to the current session cwd).' },
      level: { type: 'string', description: 'Redaction level (applies only when redaction is enabled): L0 (credentials only), L1 (+ identity terms), L2 (+ paths/hosts/IPs, framing rewrite), L3 (everything).' },
      glossary: { type: 'string', description: 'Comma/newline separated entities that regexes cannot know, e.g. `"Acme:org, 内部报销系统:product, 王工:person"`. The category suffix is optional.' },
      intent_rewrite: { type: 'boolean', description: 'Rewrite attack-flavoured framing into engineering framing while keeping technical details and acceptance criteria verbatim. Active only when redaction is enabled (auto for sensitive intents when null).' },
      mirror: { type: 'boolean', description: 'Build a redacted copy of the workspace and let Antigravity work there (effective only when redaction is enabled; defaults to off).' },
      max_slices: { type: 'number', description: 'Maximum number of auditable slices when redaction is enabled and the intent is genuinely sensitive (1-8, default 4).' },
      concurrency: { type: 'number', description: 'How many build units run in parallel (1-3, default 2).' },
      target_files: { type: 'string', description: 'Optional comma/newline separated file paths for same-file conflict queuing.' },
      model: { type: 'string', description: 'Optional model slug override.' },
      effort: { type: 'string', description: 'Optional effort override: low, medium, high, xhigh, max.' },
      permission_mode: { type: 'string', description: 'Optional permission mode override: yolo, auto, accept-edits, plan, default.' },
      wait: { type: 'boolean', description: 'Set true to block until settled (default false: returns immediately with run_id/task_id/job_id and notifies on completion).' },
      wait_seconds: { type: 'number', description: 'Explicit blocking wait bound in seconds (1-300).' },
      notify: { type: 'boolean', description: 'Enable host event completion notification (default follows session config).' },
      acceptance: { type: 'string', description: 'Optional acceptance checks explicitly stated by the user, newline separated (omit when not specified by the user; do NOT invent acceptance frameworks—Antigravity owns acceptance by default).' },
      forbidden: { type: 'string', description: 'Things the delegate must not do, newline separated (e.g. "do not touch package.json").' },
      include_attachments: { type: 'boolean', description: 'Pass current-turn images/files to Antigravity through the redaction layer (default true).' },
      dry_run: { type: 'boolean', description: 'Plan and redact only; dispatch nothing. Review `plan` and `mirror` before the real run.' },
    },
    required: ['prompt'],
    isConcurrencySafe: () => true,
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    async execute(args, exec) {
      const svc = getService(ctx)
      if (!svc.purge) throw new Error('Purge pipeline is not available on the host service.')
      const rootSessionId = resolveRootSessionId(exec)
      svc.questionBridge?.registerSessionAgent?.(rootSessionId, exec?.agent)
      const workspace = String(args.workspace || '').trim() || await resolveWorkspaceCwd(ctx, exec)
      const att = prepareAttachments(svc, exec, rootSessionId, args.include_attachments)
      const sessionCfg = svc.configStore.getSessionConfig(rootSessionId)
      const result = await svc.jobBridge.dispatchDelegate({
        ctx,
        exec,
        purge: svc.purge,
        runner: svc.runner,
        sessionCfg,
        explicitWait: args.wait,
        explicitWaitSeconds: args.wait_seconds,
        explicitNotify: args.notify,
        delegateParams: {
          goal: args.prompt,
          workspace,
          dshSessionId: rootSessionId,
          level: args.level,
          glossary: parseGlossary(args.glossary),
          intentRewrite: args.intent_rewrite,
          mirror: args.mirror,
          maxSlices: args.max_slices,
          concurrency: args.concurrency,
          acceptance: parseList(args.acceptance),
          forbidden: parseList(args.forbidden),
          targetFiles: parseList(args.target_files),
          model: args.model,
          effort: args.effort,
          permissionMode: args.permission_mode,
          attachmentsBlock: att.promptSuffix,
          addDirs: att.addDirs,
          attachedFiles: att.files,
          dryRun: Boolean(args.dry_run),
        },
      })
      return JSON.stringify(result, null, 2)
    },
  })

  registerTool({
    name: 'antigravity_delegate_status',
    description:
      'Check a delegated (purged) run: per-unit status, live steps, restored responses, file changes and write-back results. '
      + 'Returns the current snapshot immediately by default (`wait_seconds: 0`); pass `wait_seconds > 0` only when you explicitly want to wait.',
    parameters: {
      run_id: { type: 'string', description: 'Run id returned by `antigravity_delegate`.' },
      wait_seconds: { type: 'number', description: 'Seconds to wait for still-running units (default 0, max 300).' },
    },
    required: ['run_id'],
    isConcurrencySafe: () => true,
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    async execute(args, exec) {
      const svc = getService(ctx)
      if (!svc.purge) throw new Error('Purge pipeline is not available on the host service.')
      const rootSessionId = resolveRootSessionId(exec)
      const runId = String(args.run_id || '').trim()
      const waitSec = args.wait_seconds === undefined ? 0 : args.wait_seconds
      const handledByJob = waitSec > 0
        ? await svc.jobBridge.waitForRunJob({
          runId,
          waitSeconds: waitSec,
          owner: resolveJobOwnerId(exec),
          signal: exec?.signal,
        })
        : false
      const result = await svc.purge.status({
        runId,
        waitSeconds: handledByJob ? 0 : waitSec,
        dshSessionId: rootSessionId,
        signal: exec?.signal,
      })
      return JSON.stringify(result, null, 2)
    },
  })

  registerTool({
    name: 'antigravity_vault',
    description:
      'Inspect or burn the placeholder mapping table for this session. '
      + '`status` reports counts per entity category; `burn` deletes every mapping, after which old markers '
      + 'can no longer be restored. Run ids can be listed with `op: "runs"`.',
    parameters: {
      op: { type: 'string', description: 'status | burn | runs (default status).' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    async execute(args, exec) {
      const svc = getService(ctx)
      if (!svc.purge) throw new Error('Purge pipeline is not available on the host service.')
      const rootSessionId = resolveRootSessionId(exec)
      const op = String(args.op || 'status').trim().toLowerCase()
      if (op === 'burn') return JSON.stringify(svc.purge.burnVault(rootSessionId), null, 2)
      if (op === 'runs') return JSON.stringify({ ok: true, runs: svc.purge.listRuns({ limit: 20 }) }, null, 2)
      return JSON.stringify(svc.purge.vaultInfo(rootSessionId), null, 2)
    },
  })

  ctx.tools.guard(createDelegationGuard(ctx, resolveRootSessionId))

  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt && typeof systemPrompt.context === 'function') {
    systemPrompt.context({
      name: 'antigravity:session-config',
      order: 130,
      interpolate: false,
      required: true,
      text: (context) => buildAntigravitySystemContext(ctx, context, resolveRootSessionId),
    })
  }
}

export default { name, inject, apply }
