# dsh-antigravity-mode

DeepSeek Harness 原生插件（v1.3）：在模式下拉菜单中提供 **「Antigravity 模式」**，在左侧边栏增加 **「Antigravity」** 管理台。DeepSeek 定位为**协调者与意图转达者**（只转达用户意图与用户明确给出的约束/禁止事项，不自行制定验收框架，不向 Antigravity 堆叠要求，也不塞实现步骤、文件级方案或技术选型），默认把**验收、发布、命名、技术判断**及单任务编码、研究、检索、勘察、构建、测试与验证直接交由本机 Antigravity 负责；任务执行中 Antigravity 发起的需求核对提问直接交给用户本人回答（不经 DeepSeek 转述、改写或代答）；支持同一 DSH 会话多智能体并发、工作区文件级写冲突保护、实时进度/红绿 diff、以及**默认关闭**的可选可逆脱敏与敏感任务可审计拆分通道。

## 安装

### 前置条件

- 已安装 DeepSeek Harness（Desktop 或 CLI/Web）
- Node.js >= 22
- 本机已安装并登录 Antigravity CLI（`agy`）

### 方式一：DeepSeek Harness 桌面端图形界面（推荐）

1. 打开 DeepSeek Harness 桌面端，在左侧栏进入 **「插件」** → **「添加插件」** → **「安装第三方插件」**。
2. 在「包名或地址」中填入 Release 安装包直链：
   ```text
   https://github.com/Ringophilia/dsh-antigravity-mode/releases/download/v1.3.0/dsh-antigravity-mode-1.3.0.tgz
   ```
   （也可从 [GitHub Releases](https://github.com/Ringophilia/dsh-antigravity-mode/releases) 下载 `.tgz` 后填入本机绝对路径离线安装，或直接填入仓库地址 `https://github.com/Ringophilia/dsh-antigravity-mode`。）
3. 点击 **「安装」**，完成后重启 DeepSeek Harness 即可在模式下拉菜单选择 **「Antigravity 模式」**。

### 方式二：DSH CLI

```sh
# 桌面端 profile
dsh plugin --profile desktop add "https://github.com/Ringophilia/dsh-antigravity-mode/releases/download/v1.3.0/dsh-antigravity-mode-1.3.0.tgz"

# Web / CLI profile
dsh plugin --profile web add "https://github.com/Ringophilia/dsh-antigravity-mode/releases/download/v1.3.0/dsh-antigravity-mode-1.3.0.tgz"
```

### 方式三：源码本地链接（开发模式）

```powershell
git clone https://github.com/Ringophilia/dsh-antigravity-mode.git
cd dsh-antigravity-mode
npm run install:desktop
```

卸载恢复：`npm run uninstall:desktop`（或在 DSH 插件管理页点击卸载）。

## 核心能力

1. **事件驱动等待与会话内通知（无固定阻塞等待）**：
   - `antigravity_run`、`antigravity_continue` 与 `antigravity_delegate` **默认立即返回**，带回任务句柄（`task_id` 与 `job_id`，脱敏委派同时返回 `run_id`）及 `notification_mode: "event"`，不再固定阻塞 180 秒；模型在任务运行期间可继续执行其他独立操作，无需轮询或 sleep。
   - **整棵进程树退出才结算**：只有当主 `agy` 进程及它派生的所有子智能体进程全部退出后才判定结算；运行期间的工具步骤与子代理活动仍通过现有实时步骤流（工具卡片 / 侧边栏 / `antigravity_status`）即时可见。
   - **宿主后台任务通知**：通过宿主 `ctx.jobs` + `@deepseek-ai/dsh-tool-jobs` 将结果作为会话内通知送达（owner 空闲时唤醒、正忙时注入下一步）。通知严格受宿主字节上限（默认 2048 UTF-8 字节）约束，固定包含：**状态、耗时、文件变更清单与 diff 可用性、未还原占位符、拒答或失败原因、下一步建议**。
   - **并发与排队可见**：并发多任务各自发送独立通知，互不吞并；排队任务入队与开始/结束均更新可见进度。
   - **自动降级与去重**：同一完成事件绝不重复通知；通过显式等待或 `antigravity_cancel` 已内联取得结果时不额外发通知。宿主未挂载后台任务服务（或无在线 owner / 超出宿主任务上限）时自动退回阻塞/轮询模式，并在返回值中标注 `job_id: null`、`notification_mode: "fallback_blocking"`、`fallback_reason` 与 `fallback_message`。
   - **显式等待方式**：如需同步等结果，派发时传 `wait: true` 或 `wait_seconds > 0`（最长 300s），或后续调用 `antigravity_status(task_id: "...", wait_seconds: 60)` / `antigravity_delegate_status(run_id: "...", wait_seconds: 60)`；内联结算后不会再发重复通知。
   - **如何关闭事件通知**：单次派发传 `notify: false`；会话/全局永久关闭可在左侧「Antigravity」控制台关闭 **「事件驱动完成通知」** 开关，或在 `settings.json` 中设置 `"eventNotifications": false`（退回原有阻塞/轮询模式）。
   - **隐私与落盘纪律**：未脱敏原文与还原后的真值绝不写入状态文件、后台任务进度/标签或事件通知。
2. **Antigravity 提问直达用户（不经 DeepSeek 转述或代答）**：
   - **何时提问**：完全尊重 Antigravity 原生需求核对判断（仅在 Antigravity 主动发起提问时弹出，绝不强行提问）；本机无人值守侦察单元强制关闭交互提问。用户也可在聊天输入框快捷弹层或左侧「Antigravity」控制台通过 **「提问直达用户」** 开关按当前会话或全局关闭。
   - **提问如何传递与呈现**：通过 Agent Client Protocol (`agy acp --stdio`) 与宿主提问桥在 Node.js 宿主层直接承接 Antigravity 的需求核对提问（及非 YOLO 模式下的执行授权确认），优先在 DeepSeek Harness 对话框底部原生问答卡片中把原问题与推荐选项直接交给用户本人作答，**并将用户的原话（单选、多选、自定义输入或自由文本）原样回传给 Antigravity**——全程不经过 DeepSeek 大模型转述、改写或代答。
   - **多端互斥与并发排队**：状态栏 Dock、工具卡片与任务页列表均同步展示冷静的 `等待回答` 标记；脱敏或持久化允许时，任务详情页也可直接作答并会实时自动收起主对话原生卡片（单次作答原子生效，绝不重复提交）。同会话多任务并发提问时按先进先出（FIFO）队列依次呈现，并在问题标题附带任务短 ID（`#<shortId>`）以便区分。
   - **超时暂停与自动降级**：等待用户作答期间自动暂停本轮 Antigravity 执行超时倒计时，用户答完或跳过后再恢复计时；当启用非默认自定义 Orchestrator Planner/Executor 参数（需 `--settings`）或遇到不支持该协议的旧版 `agy` CLI 时自动回退传统通道。
   - **脱敏与隐私保护**：开启脱敏（Purge）时，向用户展示前先把问题与选项中的占位符还原为真实实体，用户补充输入的自定义回答在回传给 Antigravity 前再经过本地可逆脱敏；未开启脱敏（`mask_persistence: true`）时，问题与回答原文严禁写入状态文件、`outputs/*.md` 日志或后台通知。
3. **多智能体并发与文件级冲突保护**：
   - 同一 DSH 会话可同时运行多个 Antigravity 任务（默认并发上限 `3`，可在管理台或配置调整 `1–8`）；超过上限自动排队（`queued`），并在前面任务结束或中止后自动补位执行，不直接报错。
   - 每个 `antigravity_run` 默认使用独立 Antigravity 会话，上下文互不污染；单任务取消、重试、实时进度与红绿 diff 互不影响。
   - 仅当两个任务修改同一工作区的同一文件时触发冲突保护（预声明可排队或报 `FILE_CONFLICT`，运行期未声明撞车会保护先写方并中止后写方）；修改不同文件或不同工作区的任务完全并行。
4. **默认直转、脱敏默认关闭与敏感任务可审计拆分（[docs/PURGE-PIPELINE.md](docs/PURGE-PIPELINE.md)）**：
   - **默认关闭与开启方式**：全新安装默认关闭脱敏（状态栏显示「未脱敏」，等级按钮在未开启时禁用不可误点）；已有旧配置会自动迁移为关闭（除非用户曾明确全局开启）。可在**聊天输入框状态栏、模式弹层或左侧「Antigravity」控制台**打开脱敏开关并选择等级（`L0–L3`，开启后等级才生效），支持保存为**当前会话**或**设为全局默认**，重启后保持。
   - **关闭时单任务直转**：默认路径为 `antigravity_run` 单任务直转（只传递目标、约束、验收标准与禁止事项，不拆分、不脱敏）；关闭脱敏时，`antigravity_delegate` 退化为与 `antigravity_run` 一致的单任务直转（不拆分、不做实体替换，且未脱敏原文绝不写入状态文件、日志或通知）。
   - **开启脱敏时敏感任务才拆分**：开启脱敏后，**普通任务即使脱敏开启也保持单任务直转**（仅做本地可逆实体替换与还原）；只有在**脱敏开启且意图确实敏感**（安全评估、逆向分析或易触发拒答的敏感叙事）时，才按攻击面、工件、阶段或结构拆成只含「要达成的结果 + 验收条件 + 禁止事项」的声明式切片并做表述中性化，同时输出可审计的 `split_audit`（含原始意图摘要、各切片目标与验收条件）。
   - **能做什么**：在脱敏开启时对凭据、客户/产品名、内网主机与私有路径做本地可逆脱敏与镜像写回；框架中性化保留技术细节、目标类型与验收标准原样；T3 拒答时从原始需求重新拆分并重脱敏；无人值守侦察采用非交互权限且空产出只给出结构化原因，不误升脱敏等级。
   - **不保证什么**：本通道**不宣称也不保证能够绕过上游模型的安全策略或内容审查**；T1–T3 重试耗尽后将如实返回 `blocked`，绝不回退发送未脱敏原文。
5. **Orchestrator 双阶段编排**：支持在控制台与聊天输入框快捷面板分别指定 **Planner（规划）** 与 **Executor（执行）** 的模型及推理强度。
6. **左侧栏独立「Antigravity」管理台 & 实时流式 Diff**：
   - 配额监控（`/usage` & `/credits`）、本机用量统计（当前会话与全局累计严格分离）、并发上限与全局策略设置、实时任务/排队卡片、行级红绿 diff 展开与完整 Markdown 日志查看。
7. **原生模式下拉 & 聊天状态栏 & 工具卡片**：
   - 支持聊天窗与侧边栏双向实时同步脱敏开关（默认 `未脱敏` / 开启后 `已脱敏 · Lx`）、脱敏等级（未开启时禁用，`L0–L3` 仅在开启后生效；支持会话持久化与设为全局默认）、严格委派开关，以及多任务并发/排队状态展示与单任务中止。
8. **附件自动透传**：自动提取当前轮附加图片与文件传给 Antigravity。

## Token 用量统计口径

- **总 Token（实际处理量）**：严格等于 `输入 Token + 输出 Token`（即实际处理量）。**缓存命中**（`cache_read_tokens`）与**思考 Token**（`thinking_tokens`）均单独列出，不与总 Token 混算；每个任务明细里的输入与输出之和严格等于该任务总 Token，且任务明细之和与统计总计保持一致。
- **会话统计与全局统计分离**：控制台分别展示 **当前会话统计**（仅统计当前 DSH 会话及其委派切片）与 **全局累计统计**（全部会话汇总），聊天设置弹层仅展示当前会话统计，二者绝不混用。
- **续聊任务增量去重**：同一 Antigravity 会话（`conversation_id`）通过 `antigravity_continue` 或绑定续聊的后续轮次中，上游 `agy` 在 `result.usage` 返回的是整个会话的累计值；插件会依据前序轮次基线或本轮步骤用量流按**本轮增量**计入，避免重复累加。若因前序基线缺失且无步骤用量而无法拆出本轮增量，界面将明确标注为「会话累计（缺前序基线）」。
- **缺失与部分数据**：无 usage 数据的任务显示 `-`（不显示为 `0`）；被取消、超时、失败或中断的任务若已产生部分步骤用量，会保留并在界面与 Markdown 日志中明确标注为「部分数据」及原因。

## 工具

| 工具 | 用途 |
| :--- | :--- |
| `antigravity_run` | 默认单任务直转（不拆分、不脱敏；仅转达用户意图及用户明确给出的约束/禁止事项，不自行制定验收框架、不堆叠要求、不塞实现方案）；默认立即返回任务句柄（`task_id` + `job_id`），整棵进程树退出后会话内通知；传 `wait: true` / `wait_seconds > 0` 显式阻塞，传 `notify: false` 关闭单次通知；支持多任务并发与 `target_files` / `on_file_conflict` 文件冲突协调 |
| `antigravity_continue` | 针对指定 `task_id` / `conversation_id` 续聊或打回返工（默认立即返回 + 事件通知，支持 `wait` / `wait_seconds` / `notify`） |
| `antigravity_status` | 默认立即返回快照（`wait_seconds: 0`）；传 `wait_seconds > 0` 阻塞等待（内联结算后不重复通知），传 `all: true` 查看本会话全部并发与排队任务 |
| `antigravity_cancel` | 中止运行中或排队中的指定任务并同步结束宿主后台任务（不发重复通知，不影响同会话其他并发任务） |
| `antigravity_models` | 模型族、当前选择、配额与会话用量 |
| `antigravity_delegate` | **可选脱敏与敏感任务切片通道**：默认关闭脱敏时退化为与 `antigravity_run` 一致的单任务直转（不拆分、不做实体替换，原文不落盘）；开启脱敏后执行本地脱敏与还原，普通任务保持单任务直转，仅意图确实敏感时才拆分为可审计切片（输出 `split_audit`）并支持分级重试；不保证绕过上游模型策略；支持 `wait` / `wait_seconds` / `notify` |
| `antigravity_delegate_status` | 查委派运行（`run_id`）及 `split_audit`，默认立即返回快照；传 `wait_seconds > 0` 显式等待，脱敏运行返回已还原内容 |
| `antigravity_vault` | 查看/焚毁本会话的占位符映射表，列出历史运行 |

### 核心配置项（`settings.json`）

| 键 | 默认 | 说明 |
| :--- | :--- | :--- |
| `eventNotifications` | `true` | 事件驱动完成通知总开关；设为 `false` 关闭事件通知并退回原有阻塞/轮询模式 |
| `interactiveQuestions` | `true` | Antigravity 提问直达用户总开关；开启时任务中需求核对提问直接交由用户本人回答，设为 `false` 则不弹出中途交互提问 |
| `defaultWaitSeconds` | `180` | 显式传 `wait: true`、关闭事件通知或宿主降级阻塞模式时的默认等待上限（秒，≤300） |
| `maxConcurrentTasks` | `3` | 单会话并发任务上限（1–8），超限自动排队 |
| `fileConflictPolicy` | `queue` | 同工作区同文件冲突策略：`queue`（排队）或 `error`（直接报 `FILE_CONFLICT`） |
| `delegateResearch` | `true` | 研究委派开关；开启时拦截本地联网检索并指引改用 Antigravity 委派，关闭后恢复本地检索 |
| `purge.enabled` | `false` | 默认关闭（旧配置自动迁移为关闭）；关闭时走单任务直转且严禁把未脱敏原文写入状态文件与日志；开启后按所选等级脱敏 |
| `purge.level` | `L1` | 预设等级（仅开启脱敏后生效）：`L0` 仅凭据 / `L1` +身份词 / `L2` +主机路径与框架中性化 / `L3` 全量 |
| `purge.intentRewrite` | `null` | `null` = 脱敏开启且意图敏感时自动启用，只改框架不改技术细节与验收条件 |
| `purge.mirror` | `false` | 是否默认建脱敏工作区（仅开启脱敏后生效） |
| `purge.scout` | `false` | 默认关闭；显式传 `scout: true` 或开启后，在敏感任务拆分前先跑一次无人值守只读侦察 |
| `purge.maxSlices` | `4` | 敏感任务拆分时的单次最多切片数（1–8） |
| `purge.concurrency` | `2` | 委派内并行单元数（1–3） |
| `purge.waitSeconds` | `180` | 每单元等待上限（≤300） |
| `purge.keepMirrorHours` | `24` | 镜像保留时长，`0` 表示任务结束即删 |

## 命令

```powershell
# 构建浏览器端 bundle（lib/client.js）
npm run build:client

# 运行全部测试
npm test

# 安装链接到本机 DeepSeek Harness Desktop（自动备份 package.json）
npm run install:desktop

# 卸载恢复
npm run uninstall:desktop
```
