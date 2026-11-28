<div align="center">
  <img src="docs/assets/logo.svg" alt="dsh-antigravity-mode" width="64" height="64" />
  <h1>dsh-antigravity-mode</h1>
  <p>DeepSeek Harness 原生「Antigravity 模式」插件 — 意图直转、提问直达用户、事件通知与多任务并发调度</p>

  <p>
    <a href="https://github.com/Ringophilia/dsh-antigravity-mode/releases">
      <img src="https://img.shields.io/github/v/release/Ringophilia/dsh-antigravity-mode?style=flat&color=2563eb&label=Release" alt="Release" />
    </a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22-16a34a?style=flat&logo=node.js&logoColor=white" alt="Node.js >= 22" />
    <img src="https://img.shields.io/badge/DeepSeek%20Harness-Native%20Plugin-0f172a?style=flat" alt="DeepSeek Harness Native Plugin" />
    <a href="LICENSE">
      <img src="https://img.shields.io/github/license/Ringophilia/dsh-antigravity-mode?style=flat&color=475569&label=License" alt="License" />
    </a>
  </p>

  <p>
    <a href="#快速安装">快速安装</a> ·
    <a href="#架构与角色分工">架构与分工</a> ·
    <a href="#核心能力">核心能力</a> ·
    <a href="#token-用量统计口径">用量口径</a> ·
    <a href="#工具与配置">工具与配置</a> ·
    <a href="docs/PURGE-PIPELINE.md">脱敏通道文档</a>
  </p>
</div>

---

## 快速安装

**前置条件**：已安装 DeepSeek Harness（Desktop / CLI / Web）、`Node.js >= 22`，以及本机已安装并登录 Antigravity CLI（`agy`）。

### 方式一：DeepSeek Harness 桌面端图形界面（推荐）

1. 打开 DeepSeek Harness 桌面端，在左侧栏进入 **「插件」→「添加插件」→「安装第三方插件」**。
2. 在「包名或地址」中填入 Release 安装包直链：
   ```text
   https://github.com/Ringophilia/dsh-antigravity-mode/releases/download/v1.3.1/dsh-antigravity-mode-1.3.1.tgz
   ```
   也可从 [GitHub Releases](https://github.com/Ringophilia/dsh-antigravity-mode/releases) 下载 `.tgz` 后填入本机绝对路径离线安装，或直接填入仓库地址 `https://github.com/Ringophilia/dsh-antigravity-mode`。
3. 点击 **「安装」**，完成后重启 DeepSeek Harness，即可在模式下拉菜单选择 **「Antigravity 模式」**。

### 方式二：DSH CLI

```sh
# 桌面端 profile
dsh plugin --profile desktop add "https://github.com/Ringophilia/dsh-antigravity-mode/releases/download/v1.3.1/dsh-antigravity-mode-1.3.1.tgz"

# Web / CLI profile
dsh plugin --profile web add "https://github.com/Ringophilia/dsh-antigravity-mode/releases/download/v1.3.1/dsh-antigravity-mode-1.3.1.tgz"
```

### 方式三：源码本地链接（开发模式）

```powershell
git clone https://github.com/Ringophilia/dsh-antigravity-mode.git
cd dsh-antigravity-mode
npm run install:desktop
```

卸载恢复：`npm run uninstall:desktop`（或在 DeepSeek Harness 插件管理页点击卸载）。

---

## 架构与角色分工

在「Antigravity 模式」中，DeepSeek 定位为**协调者与意图转达者**（只转达用户意图与用户明确给出的约束/禁止事项，不自行制定验收框架，不向 Antigravity 堆叠要求，也不塞实现步骤、文件级方案或技术选型）。**验收、发布、命名、技术判断**及单任务编码、研究、检索、勘察、构建、测试与验证默认全部交由本机 Antigravity 负责；遇到需求核对提问时，问题直接交由用户本人回答并原样回传。

> [!NOTE]
> 默认行为策略：**默认关闭**脱敏（未脱敏原文不落盘）、**单任务直转**（不拆分需求）、**提问直达用户**（不经 DeepSeek 转述或代答），开放性决策权默认交由 Antigravity。

```mermaid
flowchart LR
  User["用户 (DSH 客户端)"] -->|"意图 / 约束"| DSH["DeepSeek Harness (协调者与意图转达)"]
  DSH -->|"antigravity_* 工具调度"| Host["Host Bridge (并发调度 · 事件通知 · 冲突保护 · 可选脱敏)"]
  Host -->|"直转或脱敏任务 / 续聊"| Agy["Antigravity CLI (agy)"]
  Agy -.->|"ask_question / 权限请求"| QBridge["Host 提问桥 (ACP 直通 · FIFO 排队)"]
  QBridge -.->|"原生问答卡片 / 详情面板"| User
  User -.->|"原话选择或自由作答"| QBridge
  QBridge -.->|"原样编码回传"| Agy
```

---

## 核心能力

| 模块 | 默认行为 | 说明 |
| :--- | :--- | :--- |
| 提问直达用户 | 开启（`interactiveQuestions: true`） | Antigravity 的需求核对提问直接弹给用户本人作答，原话回传，不经 DeepSeek |
| 事件驱动通知 | 开启（`eventNotifications: true`） | `run` / `continue` / `delegate` 立即返回句柄，整棵进程树退出后会话内通知 |
| 多任务并发 | 上限 `3`（可配 `1–8`） | 同会话独立上下文并发运行，超限自动排队，同工作区同文件写冲突保护 |
| 脱敏与拆分 | **默认关闭**（`purge.enabled: false`） | 关闭时严格单任务直转且原文不落盘；开启且敏感时才执行可审计拆分 |
| 双阶段编排 | 支持按模型/强度配置 | 可为 Orchestrator 分别指定 Planner（规划）与 Executor（执行） |
| 控制台与 Diff | 左侧栏独立面板 + 任务日志页 | 配额监控、会话/全局用量隔离、实时步骤流、行级红绿 Diff 与附件自动透传 |

### 1. Antigravity 提问直达用户（不经 DeepSeek 转述或代答）

- **何时提问**：完全尊重 Antigravity 原生需求核对判断（仅在 Antigravity 主动发起提问时弹出，绝不强行提问）；本机无人值守侦察单元强制关闭交互提问。用户也可在聊天输入框快捷弹层或左侧「Antigravity」控制台通过 **「提问直达用户」** 开关按当前会话或全局关闭。
- **传递与呈现**：通过 Agent Client Protocol（`agy acp --stdio`）与宿主提问桥在 Node.js 宿主层直接承接需求核对提问（及非 YOLO 模式下的执行授权确认），优先在 DeepSeek Harness 对话框底部原生问答卡片中呈递给用户本人，**并将用户的原话（单选、多选、自定义输入或自由文本）原样回传给 Antigravity**——全程不经过 DeepSeek 转述、改写或代答。
- **多端互斥与排队**：状态栏 Dock、工具卡片与任务页列表同步展示 `等待回答` 标记；脱敏或持久化允许时，任务详情页也可直接作答并自动收起原生卡片（单次作答原子生效，不重复提交）。同会话多任务并发提问按 FIFO 队列依次呈现，标题附带任务短 ID（`#<shortId>`）。
- **超时暂停与降级**：等待用户作答期间自动暂停本轮超时倒计时；非默认自定义 Orchestrator Planner/Executor 参数（需 `--settings`）或旧版 `agy` CLI 时自动回退传统通道。
- **隐私与脱敏协同**：开启脱敏（Purge）时，展示前先把问题与选项中的占位符还原为真实实体，自定义回答回传前再经本地可逆脱敏；未开启脱敏（`mask_persistence: true`）时，问题与回答原文严禁写入状态文件、`outputs/*.md` 日志或后台通知。

### 2. 事件驱动等待与会话内通知

- **立即返回、整棵进程树结算**：`antigravity_run`、`antigravity_continue` 与 `antigravity_delegate` 默认立即返回任务句柄（`task_id`、`job_id`，脱敏委派含 `run_id`）及 `notification_mode: "event"`；仅当主 `agy` 进程及派生的全部子智能体退出后才判定完成，期间通过步骤流即时更新进度。
- **宿主后台任务通知**：通过宿主 `ctx.jobs` + `@deepseek-ai/dsh-tool-jobs` 投递结果（owner 空闲时唤醒、正忙时注入），严格受宿主字节上限（默认 2048 UTF-8 字节）约束，固定包含：**状态、耗时、文件变更与 diff 可用性、未还原占位符、失败/拒答原因、下一步建议**。
- **显式等待、关闭与去重**：传 `wait: true` 或 `wait_seconds > 0`（最长 300s）或后续 `antigravity_status(wait_seconds: 60)` 同步取果后不重复通知；宿主未挂载后台任务服务时自动退回阻塞/轮询并标注 `fallback_blocking`。单次传 `notify: false` 或在控制台关闭 **「事件驱动完成通知」**（`eventNotifications: false`）可切回旧模式。

### 3. 多智能体并发与文件级冲突保护

- 同会话支持多任务并发（默认 `3`，可配置 `1–8`），超限自动排队（`queued`）并在槽位释放后 FIFO 补位；各任务默认独立 Antigravity 会话，中止、重试、进度与 Diff 互不污染。
- 通过 `target_files` 预声明写文件或运行期写检测保护同工作区同文件并发修改（排队等待或直接报 `FILE_CONFLICT`）；不同文件或不同工作区的任务完全并行。

### 4. 默认直转、脱敏默认关闭与敏感任务可审计拆分

> 详细架构与不变量请参阅 [docs/PURGE-PIPELINE.md](docs/PURGE-PIPELINE.md)。

- **默认关闭与开启方式**：全新安装默认关闭脱敏（状态栏显示「未脱敏」，等级按钮在未开启时禁用）；已有旧版配置自动迁移为关闭（除非曾明确全局开启）。可在**聊天输入框状态栏、模式弹层或左侧控制台**开启并选择等级（`L0–L3`），支持按会话或设为全局默认持久化。
- **关闭时单任务直转**：默认通过 `antigravity_run` 单任务直转（不拆分、不脱敏）；关闭脱敏时 `antigravity_delegate` 退化为与 `antigravity_run` 一致的单任务直转，严格禁止将未脱敏原文写入状态文件、日志或通知。
- **开启脱敏时敏感任务才拆分**：开启脱敏后，普通非敏感任务仍保持单任务直转（仅做本地可逆实体替换与还原）；只有在**脱敏开启且意图确实敏感**（安全评估、逆向分析或易触发拒答的敏感叙事）时，才按攻击面、工件、阶段或结构拆分为只含「目标结果 + 验收条件 + 禁止事项」的声明式切片，输出可审计的 `split_audit`。
- **能做什么**：对凭据、身份词、内网主机与私有路径做本地可逆脱敏与镜像写回；框架中性化保留技术细节与验收标准原样；T3 拒答时从原始需求重新拆分并重脱敏；无人值守侦察采用非交互权限且空产出只返回结构化诊断，不误升脱敏等级。
- **不保证什么**：本通道**不宣称也不保证能够绕过上游模型的安全策略或内容审查**；T1–T3 重试耗尽后将如实返回 `blocked`，绝不回退发送未脱敏原文。

### 5. Orchestrator 双阶段编排、管理台与附件透传

- **双阶段编排**：支持在控制台与聊天快捷面板分别配置 Orchestrator 的 **Planner（规划）** 与 **Executor（执行）** 模型及推理强度。
- **管理台 & 状态同步**：左侧栏提供独立「Antigravity」控制台与任务日志页，支持配额监控（`/usage` & `/credits`）、流式红绿行级 Diff 展开及聊天/侧栏开关双向同步。
- **附件自动透传**：自动提取当前轮次附加的图片与文件传给 Antigravity。

---

## Token 用量统计口径

| 维度 | 口径规则 |
| :--- | :--- |
| **总 Token（实际处理量）** | 严格等于 `输入 Token + 输出 Token`；**缓存命中**（`cache_read_tokens`）与**思考 Token**（`thinking_tokens`）单独列示，绝不混入总计 |
| **会话与全局分离** | 控制台分别展示 **当前会话统计** 与 **全局累计统计**，聊天弹层仅展示当前会话统计 |
| **续聊增量去重** | `antigravity_continue` 等续聊轮次中依据前序基线或步骤用量流计入本轮增量（ACP 按轮直计）；缺基线时明确标注「会话累计（缺前序基线）」 |
| **缺失与部分数据** | 无用量数据显示 `-`（不显示 `0`）；被中止、超时或中断任务保留已产生的部分步骤用量并标注「部分数据」及原因 |

---

## 工具与配置

### 原生工具一览

| 工具 | 用途 |
| :--- | :--- |
| `antigravity_run` | 默认单任务直转（仅转达意图与用户给出的约束，不自行制定验收框架或塞实现方案）；默认立即返回句柄并树退出后通知，支持 `wait` / `wait_seconds` / `notify` 及文件冲突协调 |
| `antigravity_continue` | 针对 `task_id` / `conversation_id` 续聊或返工（默认立即返回 + 事件通知，支持 `wait` / `wait_seconds` / `notify`） |
| `antigravity_status` | 默认立即返回快照（`wait_seconds: 0`）；传 `wait_seconds > 0` 阻塞等结果，传 `all: true` 查看本会话全部并发与排队任务 |
| `antigravity_cancel` | 中止运行中或排队中的指定任务并同步结束宿主后台任务，不影响同会话其他并发任务 |
| `antigravity_models` | 查询可用模型族、当前选择、配额余量与会话用量 |
| `antigravity_delegate` | **可选脱敏与敏感任务切片通道**：默认关闭脱敏时退化为单任务直转；开启脱敏后执行本地脱敏与还原，敏感意图才拆分为带 `split_audit` 的声明式切片并支持分级重试 |
| `antigravity_delegate_status` | 查询委派运行（`run_id`）及 `split_audit` 状态，脱敏运行返回已还原内容 |
| `antigravity_vault` | 查看/销毁当前会话的占位符映射表与历史运行记录 |

### 核心配置项（`settings.json`）

| 键 | 默认 | 说明 |
| :--- | :--- | :--- |
| `interactiveQuestions` | `true` | Antigravity 提问直达用户开关；开启时需求核对提问直接交由用户本人回答，设为 `false` 则不弹出中途提问 |
| `eventNotifications` | `true` | 事件驱动完成通知开关；设为 `false` 退回原有阻塞/轮询模式 |
| `defaultWaitSeconds` | `180` | 显式传 `wait: true`、关闭事件通知或宿主降级时的等待上限（秒，≤300） |
| `maxConcurrentTasks` | `3` | 单会话并发任务上限（1–8），超限自动排队 |
| `fileConflictPolicy` | `queue` | 同工作区同文件冲突策略：`queue`（排队）或 `error`（直接报 `FILE_CONFLICT`） |
| `delegateResearch` | `true` | 研究委派开关；开启时拦截本地联网检索并指引改用 Antigravity 委派，关闭后恢复本地检索 |
| `purge.enabled` | `false` | 默认关闭（旧配置自动迁移为关闭）；关闭时单任务直转且原文不落盘，开启后按等级脱敏 |
| `purge.level` | `L1` | 预设等级（仅开启脱敏后生效）：`L0` 仅凭据 / `L1` +身份词 / `L2` +主机路径与框架中性化 / `L3` 全量 |
| `purge.intentRewrite` | `null` | `null` = 脱敏开启且意图敏感时自动启用，仅中性化外围框架，不改技术细节与验收条件 |
| `purge.mirror` | `false` | 是否默认建脱敏工作区镜像（仅开启脱敏后生效） |
| `purge.scout` | `false` | 默认关闭；开启后在敏感任务拆分前先跑一次无人值守只读侦察 |
| `purge.maxSlices` | `4` | 敏感任务拆分时的单次最多切片数（1–8） |
| `purge.concurrency` | `2` | 委派内并行单元数（1–3） |
| `purge.waitSeconds` | `180` | 每单元等待上限（≤300） |
| `purge.keepMirrorHours` | `24` | 镜像保留时长，`0` 表示任务结束即删 |

---

## 本地开发与测试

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

[MIT License](LICENSE) · [Purge Pipeline 标准文档](docs/PURGE-PIPELINE.md) · [GitHub Releases](https://github.com/Ringophilia/dsh-antigravity-mode/releases)
