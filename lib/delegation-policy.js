/**
 * Delegation guard & dynamic system-prompt context builder for Antigravity mode.
 * Enforces `strictDelegation` (local write tools) and `delegateResearch` (local web retrieval tools)
 * in a single host tool guard, and renders live session state into `antigravity:session-config`.
 */
import { isOrchestratorSlug, resolveCliModelAndEffort } from './model-catalog.js'

export const STRICT_BLOCKED_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'tool:write',
  'tool:edit',
  'tool:apply_patch',
])

export const RESEARCH_BLOCKED_TOOLS = new Set([
  'web_search',
  'web_fetch',
  'tool:web_search',
  'tool:web_fetch',
  'search_web',
  'fetch_url',
  'tool:search_web',
  'tool:fetch_url',
])

export function isResearchDelegationEnabled(cfg) {
  return cfg?.delegateResearch !== false
}

function formatCompactQuota(quota) {
  if (!quota?.ok || !Array.isArray(quota.groups) || quota.groups.length === 0) return ''
  const parts = []
  for (const g of quota.groups) {
    const fiveH = g.buckets?.find((b) => b.window === '5h')
    const weekly = g.buckets?.find((b) => b.window === 'weekly')
    const shortName = g.name.toLowerCase().includes('gemini') ? 'Gemini' : 'Claude/GPT'
    const bits = []
    if (fiveH) bits.push(`5h ${fiveH.remainingPercent}%`)
    if (weekly) bits.push(`周 ${weekly.remainingPercent}%`)
    if (bits.length > 0) parts.push(`${shortName}(${bits.join('/')})`)
  }
  return parts.join(' · ')
}

/**
 * Create the single unified tool guard for `strictDelegation` and `delegateResearch`.
 * @param {object} ctx
 * @param {(exec: any) => string} resolveRootSessionId
 */
export function createDelegationGuard(ctx, resolveRootSessionId) {
  return (exec) => {
    const toolName = exec?.name
    if (typeof toolName !== 'string') return undefined
    const svc = ctx.get('antigravityMode')
    if (!svc) return undefined
    const rootSessionId = resolveRootSessionId(exec)
    const cfg = svc.configStore.getSessionConfig(rootSessionId)

    if (STRICT_BLOCKED_TOOLS.has(toolName) && cfg.strictDelegation) {
      return (
        `严格委派模式已开启：当前禁止 DeepSeek 直接修改或写入本地文件（${toolName}）。` +
        '请调用 `antigravity_run` 或 `antigravity_continue` 交由 Antigravity 完成代码修改，' +
        '或提示用户在输入框工具栏关闭「严格委派」开关。'
      )
    }

    if (RESEARCH_BLOCKED_TOOLS.has(toolName) && isResearchDelegationEnabled(cfg)) {
      return (
        `研究委派模式已开启：当前已拦截本地联网检索工具（${toolName}）。` +
        '凡涉及研究、查资料、比对文档、代码库勘察或信息搜集（需要外部资料或多步检索）的任务，' +
        '请改用 `antigravity_run`（含敏感信息、内部主机或安全/逆向内容时改用 `antigravity_delegate`）将检索、阅读与汇总委派给 Antigravity，' +
        '本地仅保留只读核验与最终归纳；若确需使用本地联网检索，请提示用户在 Antigravity 设置面板或控制台关闭「研究委派」开关。'
      )
    }

    return undefined
  }
}

/**
 * Build dynamic runtime context injected into the Antigravity preset system prompt.
 * @param {object} ctx
 * @param {object} context
 * @param {(exec: any) => string} resolveRootSessionId
 */
export function buildAntigravitySystemContext(ctx, context, resolveRootSessionId) {
  const svc = ctx.get('antigravityMode')
  if (!svc) return ''
  const rootSessionId = resolveRootSessionId({ agent: context?.scope })
  const cfg = svc.configStore.getSessionConfig(rootSessionId)
  const resolved = resolveCliModelAndEffort(cfg, svc.runner.modelsCache.families)
  const modelText = resolved.model || 'CLI 默认模型'
  const effortText = resolved.effort || ''
  const convId = svc.configStore.getBoundConversation(rootSessionId)
  const activeTasks = svc.runner.getActiveTasksForSession(rootSessionId)
  const concurrency = svc.runner.getSessionConcurrency(rootSessionId)
  const quotaText = formatCompactQuota(svc.quotaService?.getCached?.())
  const purgeCfg = svc.purge?.getConfig?.(rootSessionId) || null
  const hasHostJobs = Boolean(ctx.get('jobs')?.start)
  const researchEnabled = isResearchDelegationEnabled(cfg)

  const notifyLine = cfg.eventNotifications === false
    ? '已关闭（已退回原有阻塞/轮询模式；派发默认阻塞等待，传 wait_seconds: 0 或 wait: false 可立即返回并用 antigravity_status / antigravity_delegate_status 轮询）'
    : hasHostJobs
      ? '已开启（run / continue / delegate 默认立即返回 task_id 与 job_id，整棵进程树退出后自动在会话内通知，无需轮询；仅需显式阻塞等待时传 wait: true 或 wait_seconds > 0）'
      : '已降级（宿主未挂载 ctx.jobs 后台任务服务，自动退回阻塞/轮询模式）'

  const modelDesc = resolved.orchestrator
    ? `${modelText}（Orchestrator 双阶段编排 · Planner: ${resolved.orchestrator.plannerLabel || '默认'} · Executor: ${resolved.orchestrator.executorLabel || '默认'}）`
    : isOrchestratorSlug(resolved.model)
      ? `${modelText}（Orchestrator 双阶段编排 · 默认 Planner / Executor 强度 High）`
      : `${modelText}${effortText ? `（--effort ${effortText}）` : '（无需额外 --effort）'}`

  const lines = [
    'Antigravity 模式实时配置：',
    '- 角色定位与默认派发：DeepSeek 为协调者与意图转达者，不是实现者，也不是验收框架制定者；默认采用单任务直转（`antigravity_run`，不拆分、不脱敏），只转达用户意图及用户明确给出的约束/禁止事项，不要自行制定验收框架，不要向 Antigravity 堆叠要求，也不要在任务里塞实现步骤、文件级方案或技术选型（均由 Antigravity 负责）。凡是 Antigravity 能做的编码、研究、检索、勘察、构建、测试、验证、发布一律优先交给它，本地仅保留必要的只读核验与结果归纳。',
    '- 决策与责任边界规则（默认由 Antigravity 负责）：验收、发布、命名、技术判断，以及任何涉及「做一个决定」而不是「执行一个已定的决定」的判断（含品牌、产品定位、技术选型、实现方案、目录结构、依赖选择），默认全部由 Antigravity 负责，DeepSeek 不要自行拍板；DeepSeek 只转达用户意图，不要自行制定验收框架，也不要向 Antigravity 堆叠要求，收到结果后仅做简洁的只读核验与结果归纳。',
    `- 当前 Antigravity 模型：${modelDesc}`,
    `- 权限策略：${cfg.permissionMode}`,
    `- 并发调度：本会话并发上限 ${concurrency.limit}（当前运行 ${concurrency.running} · 排队 ${concurrency.queued}；超限自动排队，仅同工作区同文件写入冲突协调）`,
    `- 事件驱动等待与通知：${notifyLine}`,
    `- 委派模式：${cfg.strictDelegation ? '严格委派（已禁用本地 write/edit/apply_patch，写改文件必须交由 Antigravity）' : '优先委派（保留本地只读工具用于核验）'}`,
    researchEnabled
      ? '- 研究委派策略：研究委派开（已拦截本地 web_search / web_fetch；凡需要外部资料、查资料、比对文档、代码库勘察、信息搜集或多步检索的研究任务，必须先委派给 Antigravity（常规用 `antigravity_run`，涉敏感/内部信息且开启脱敏时用 `antigravity_delegate`）完成检索、阅读与汇总，本地仅保留只读核验与最终归纳；不涉及外部资料或多步检索的简单一两句话常识问答直接作答，不要强行委派）'
      : '- 研究委派策略：研究委派关（已恢复放行本地 web_search / web_fetch，行为与本地直接检索一致；需要深度多步检索或长文汇总时仍可按需委派 Antigravity；简单常识问答直接作答）',
    `- 提问直达用户：${cfg.interactiveQuestions !== false ? '已开启（Antigravity 的需求核对提问直接交给用户本人回答，答案原样回传，不经 DeepSeek 转述或代答；若返回文本中仍有未决提问，必须原样转给用户本人，严禁改写或代答）' : '已关闭（当前任务不会弹出中途交互提问；若返回文本中仍有留给用户的提问，必须原样转给用户本人，严禁改写或代答）'}`,
    `- 脱敏委派通道：${purgeCfg
      ? (purgeCfg.enabled
        ? `已开启（等级 ${purgeCfg.level}）· 镜像工作区=${purgeCfg.mirror ? 'on' : 'off'} · 单次最多 ${purgeCfg.maxSlices} 个切片 · 并发 ${purgeCfg.concurrency}`
        : `未脱敏（默认关闭 · 预设等级 ${purgeCfg.level} 未生效）`)
      : 'unavailable'}`
      + (purgeCfg?.enabled
        ? '；普通任务即使脱敏开启也保持单任务直转（仅做实体替换与本地还原），只有在意图确实敏感（安全评估、逆向分析或易触发拒答的敏感叙事）时才通过 `antigravity_delegate` 拆分为可审计切片并做表述中性化；专有词可用 `glossary` 补充。'
        : '；默认走 `antigravity_run` 单任务直转（不拆分、不脱敏），此时调用 `antigravity_delegate` 也会退化为单任务直转（不拆分、不做实体替换，且不将未脱敏原文写入持久化日志）；如需脱敏请在聊天窗输入框状态栏或侧边栏控制台开启。'),
    `- 当前绑定的 Antigravity 会话 ID：${convId || '尚未建立（首次调用 antigravity_run 自动创建并绑定）'}`,
    '- 调用约束：禁止在 pwsh/bash 终端直接运行 `agy` 命令（易缺代理超时），统一通过 `antigravity_run` / `antigravity_continue` / `antigravity_status` 调用；覆盖模型时不要为 standalone 模型传不支持的 effort。',
  ]
  if (quotaText) lines.push(`- 账号当前配额余量：${quotaText}`)
  if (activeTasks.length > 0) {
    const summary = activeTasks
      .map((t) => `${t.task_id}(${t.status}${t.queue_position ? `#${t.queue_position}` : ''})`)
      .join(', ')
    lines.push(`- 进行中/排队中的 Antigravity 任务：${summary}（完成后自动通知；也可调用 antigravity_status(all: true) 或传 task_id 立即返回进度快照）`)
  }
  return lines.join('\n')
}
