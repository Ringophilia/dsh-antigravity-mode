# 脱敏委派标准流程（Purge Pipeline v1.3）

面向「DeepSeek Harness → 本机 Antigravity (`agy`)」的委派与调度层。**默认状态下脱敏开关处于关闭（「未脱敏」），系统优先通过 `antigravity_run` 单任务直转**；只有用户主动开启脱敏时，才在本地替换敏感实体并还原结果，且**仅当脱敏开启并判定意图确实敏感时才执行可审计的任务拆分与表述中性化**。

---

## 0. 默认行为、角色定位与能力边界

### 默认关闭、直转与开启方式

1. **脱敏默认关闭与旧配置迁移**：全新安装时 `purge.enabled` 默认为 `false`（界面显示「未脱敏」，等级按钮不可误点）。已存在的旧版 `settings.json`（未带 `schemaVersion >= 2` 且未记录明确全局开启标记）会在加载时自动迁移为 `enabled: false`。
2. **如何开启与持久化**：用户可在**聊天输入框底部状态栏、聊天框模式弹层或左侧「Antigravity」控制台**打开脱敏开关，开启后方可选择 `L0–L3` 等级；配置默认持久化到当前会话，也可通过「设为默认 / 设为全局默认」保存到全局默认配置，重启后继续保持。
3. **关闭脱敏时直转**：默认派发路径为单任务直转（`antigravity_run`）；关闭脱敏时调用 `antigravity_delegate` 同样退化为单任务直转（`dispatch_mode: "direct"`），行为与 `antigravity_run` 一致——**不拆分、不做实体替换、不构建镜像，且严格禁止把未脱敏原文写入磁盘状态文件与日志**。
4. **开启脱敏时仅敏感任务才拆分**：开启脱敏后，普通非敏感任务仍保持单任务直转（`dispatch_mode: "redacted_direct"`），仅执行本地可逆脱敏与结果还原；只有当意图确实敏感（包含安全评估、逆向分析或易触发拒答的攻击/隐匿叙事）时，才执行可审计拆分（`dispatch_mode: "redacted_split"`）与表述中性化。
5. **协调者角色与决策边界**：DeepSeek 在本模式中仅负责**理解并忠实转达用户意图（及用户明确给出的约束/禁止事项），以及必要的只读核验与结果归纳**，不要自行制定验收框架，也不要向 Antigravity 堆叠要求。当任务涉及「做一个决定」而不是「执行一个已定的决定」时，默认交给 Antigravity 负责，DeepSeek 不自行拍板；验收、发布、命名、技术判断、品牌、产品定位、技术选型、实现方案、目录结构、依赖选择以及编码、研究、检索、勘察、构建、测试与验证均默认由 Antigravity 负责。
6. **交互提问直达用户与脱敏双向保护**：当 Antigravity 在任务执行中向用户发起需求核对提问（`ask_question`）时，插件在宿主层将问题直接呈递给用户本人回答并原样回传，不经 DeepSeek 转述、改写或代答。若当前会话开启了脱敏，插件先用本地映射表把问题与选项里的占位符还原为真实实体再展示给用户，用户填写的自定义回答在回传给 Antigravity 前先经过 `redactText` 本地脱敏；本机无人值守侦察单元强制 `interactiveQuestions: false`，保持非交互执行。

### 这套通道能做什么

1. **实体级本地脱敏与还原**：开启脱敏后，在派发前用 AES-256-GCM 映射表把凭据、邮箱、用户目录、内部域名/IP、私有路径及 `glossary` 专有词替换为可逆占位符（`«CAT_slug»`），返回结果及镜像写回时再还原真值。
2. **敏感任务可审计拆分**：仅在脱敏开启且意图确实敏感时，按攻击面、工件、阶段或结构拆分为只含「要达成的结果 + 验收条件 + 禁止事项」的声明式切片，并在返回值与 `antigravity_delegate_status` 中附带可审计的 `split_audit`（记录原始意图摘要及每个切片的目标与验收标准）。
3. **框架中性化（不改技术含义）**：当脱敏开启且意图敏感时（`intentRewrite: null` 默认自动启用），仅替换外围叙述框架与威胁修辞，保护代码块、行内代码、文件名/路径、十六进制地址、CVE 编号、目标权限类型与验收条件原文不动。
4. **分级重试与 T3 重新拆分（仅脱敏开启时）**：T1 换新会话重试；T2 提升脱敏等级并从**原始文本**重新脱敏；T3 换模型族并从**原始需求**切换切分边界或细分粒度重新拆分、按 L3 重新脱敏后派发。
5. **多智能体并发与文件写冲突保护**：同一 DSH 会话支持多任务并发（默认 3，可配置 1–8，超出自动排队）；各任务使用独立 Antigravity 会话互不干扰；仅同一工作区同一文件的并发写入才会排队或报冲突。
6. **空产出与环境阻塞诊断**：本机无人值守侦察使用非交互权限模式（`yolo`/`auto`）；若出现无拒答标记的空产出，直接输出可执行的结构化原因（`EMPTY_OUTPUT`），**不误判为敏感拦截而连续升级脱敏等级**。

### 这套通道**不保证**什么

- **不宣称、不保证绕过上游模型的安全策略或内容审查**。下游模型仍有独立的策略判断，T1–T3 耗尽后本层会如实返回 `status: "blocked"`，不会通过隐藏原文以外的手段强行规避上游策略，也不会将未脱敏原文回退发送。
- **不替代人工授权确认**：安全评估与逆向切片仅适用于已获授权的目标资产或本地代码/工件；本层不负责校验外部目标授权合法性。
- **实体识别不是通用 NER**：规则仅覆盖常见凭据/邮箱/用户路径/内网后缀/Windows 绝对路径，业务专有词必须由调用方通过 `glossary` 显式补充。
- **不自动执行本地验收命令**：`verification.suggested` 仅返回建议清单，仍由 DSH 侧用只读/受控命令核验。

---

## 1. 不变量

违反任意一条即视为实现缺陷：

1. `enabled: false`（默认状态）时，不替换实体、不拆分需求，严格执行 `mask_persistence: true`：**未脱敏原文及交互问答（提问标题、选项与用户回答内容）绝不写入 `settings.json`、`tasks.json`、`run.json`、`events.ndjson`、`outputs/*.md`、`diffs/*.json` 或宿主通知**。
2. `enabled: true` 时进入 `agy` 的每一个字节都先经过 `redactText`。`AntigravityRunner.startTask` 用收到的 prompt 生成 `prompt_preview`，因此**在调用前脱敏**即可同步闭合 `tasks.json`、`outputs/*.md`、`run.json`（含 `split_audit`）与前端卡片路径。
3. 开启脱敏且意图敏感时的拆分与 T3 重新拆分都发生在**原始需求文本**上，从原始文本重新脱敏，绝不在已脱敏文本上叠加脱敏。
4. 映射表按 **DSH 会话**单例、只追加（append-only）。同一会话内多个并发或拆分任务共用同一张表，跨切片引用不会错位。
5. 镜像回填时任何残留占位符或真实文件并发篡改都会拒绝写回该文件，不会写出一半还原的损坏代码。

## 2. 架构

```
DSH 工具层  antigravity_run / antigravity_delegate / _status / _vault
     │
     ▼
PurgePipeline.delegate
     │  关闭脱敏 ──▶ 单任务直转（与 antigravity_run 一致，不拆分、不替换、原文不落盘）
     │  开启脱敏 ──▶ sensitivity.js  敏感意图判定（普通任务保持单任务直转，敏感任务才拆分）
     │    ├─ plan     planner.js + security-planner.js + audit.js  声明式切片 + 可审计 split_audit
     │    ├─ purge    intent.js + lexicon.js + redact.js           框架中性化 + 实体替换
     │    ├─ mirror   mirror.js                                    白名单复制 + 逐文件脱敏（可选）
     │    ├─ dispatch dispatch.js + agy-runner                     并发池 + T1/T2/T3 + 空产出诊断
     │    ├─ observe  refusal.js                                   硬/软拒答分级 vs 空产出诊断
     │    ├─ restore  rehydrate.js + audit.js                      占位符 → 真值、镜像路径 → 真实路径
     │    └─ writeback mirror.js                                   整文件比对 + 哈希守卫 + 残留检查
     ▼
真实结果（已是真值）
```

| 模块 | 职责 |
| :--- | :--- |
| `sensitivity.js` | 敏感意图识别（安全/逆向/攻击叙事）与是否需要拆分的门控判断 |
| `audit.js` | 直转提示词构造与可审计 `split_audit`（磁盘脱敏/不落盘，返回时还原） |
| `status.js` | `antigravity_delegate_status` 状态组装、实时步骤与 `split_audit` 还原 |
| `lexicon.js` | 14 类实体识别、标识符边界保护、`glossary` 归一 |
| `redact.js` | 实体 → 占位符，支持 `forceToken` 强制标记策略 |
| `rehydrate.js` | 占位符 → 真值，容忍变体，幂等 |
| `vault.js` | AES-256-GCM 映射表（原子写盘），AAD 绑 scope |
| `intent.js` | 仅改叙述框架，保护代码块/路径/文件名/十六进制/CVE/验收条件 |
| `refusal.js` | 硬/软拒答分级、空产出结构化诊断（不误升脱敏等级）、T1/T2/T3 计划 |
| `security-planner.js` | 安全/逆向识别、按攻击面/工件/阶段切片、T3 从原文换边界重拆 |
| `planner.js` | 敏感任务结构拆分、安全切片路由与统一声明式契约模板 |
| `dispatch.js` | 无人值守侦察权限解析、关闭直转快路径、T1/T2/T3 阶梯派发、空产出早停 |
| `router.js` | 单元类型 → 模型族 / effort |
| `mirror.js` | 镜像构建、变更收集、回填、GC |
| `store.js` | 每次运行的 `run.json` + `events.ndjson` |
| `pipeline.js` | 编排主状态机 |

---

## 3. 操作 SOP

**第零步，按需开启脱敏。** 默认情况下脱敏处于关闭状态（「未脱敏」），常规编码与研究直接调用 `antigravity_run` 即可；如需启用脱敏，在聊天输入框状态栏、模式弹层或左侧「Antigravity」控制台打开脱敏开关，选择等级（`L0–L3`，当前会话生效或点击设为全局默认）。

**第一步，勘察（可选）。** 脱敏开启后可先跑 `dry_run`，只产出计划、`split_audit` 与脱敏报告，不派发任何任务：

```
antigravity_delegate(prompt: "<真实任务>", glossary: "客户A:org, 内部报销系统:product", dry_run: true)
```

看四件事：`dispatch_mode`（普通任务为 `redacted_direct`，敏感任务为 `redacted_split`）、`split_audit`（原始意图拆成了哪几块、每块目标与验收）、`plan[].hits`、`mirror.redacted`。若 `hits` 为 0 而任务确实含敏感词，说明 `glossary` 不够，补上再试。

**第二步，执行（默认立即返回 + 事件通知）。**

```
antigravity_delegate(prompt: "<真实任务>", glossary: "...", level: "L1", acceptance: "npm test\nnpx tsc --noEmit")
```

默认立即返回 `run_id`、`task_id`、`job_id` 与 `notification_mode: "event"`；后台会在全部分片与整棵 Antigravity 进程树退出后通过宿主通知送达结果（上限 2048 字节，且绝不把未脱敏原文或还原真值写入状态文件或通知）。收到通知后再调用 `antigravity_delegate_status(run_id: "r-...")` 读取已还原的完整输出、`split_audit` 与镜像写回详情。

**第三步，显式等待与关闭事件通知。**

- **显式等待**：在派发时传 `wait: true` 或 `wait_seconds > 0`（最长 300s），或事后调用 `antigravity_delegate_status(run_id: "r-...", wait_seconds: 120)` 显式阻塞等待。凡是已通过显式等待或 `antigravity_cancel` 已内联结算的运行，都不会再重复发送完成通知。
- **关闭事件通知**：单次传 `notify: false`，或在 Antigravity 控制台关闭「事件驱动完成通知」（对应 `settings.json` 中 `eventNotifications: false`），退回阻塞/轮询模式。宿主未挂载后台任务服务时也会自动降级并在返回体标注 `fallback_reason`。

**第四步，验收。** 本工具不执行验收命令，`verification.suggested` 返回原样保留的验收清单，由 DSH 侧用只读/受控命令跑。

---

## 4. 脱敏等级（仅开启脱敏后生效）

> **注意**：脱敏开关关闭（「未脱敏」）时，以下等级均**不会生效**，界面等级按钮处于禁用状态；只有打开脱敏开关后才可选择并按所选等级执行替换。

| 级 | 处理范围 | 说明与权衡 |
| :--- | :--- | :--- |
| `L0` | 仅凭据、邮箱、用户目录用户名 | 对代码与技术语义影响最小，几乎可直接运行 |
| `L1`（开启后预设等级） | L0 + `glossary` 实体（公司/人/产品/内部系统） | 适合多数含业务名称的任务；建议优先使用 token 策略避免替身被缩写 |
| `L2` | L1 + 外网 IP / 内网主机 / 仓库标识 + 框架中性化（敏感任务） | 框架中性化仅改外围叙述，保留代码、路径、目标类型与验收条件 |
| `L3` | L2 + 工作区外绝对路径 + 强制 token 策略 | T2/T3 升级终点；建议涉及本地文件读取时配合 `mirror: true` |

升级触发：仅在脱敏已开启、检测到真实拒答信号（`refusal.isRefusal === true`）且 T1 重试无效时，pipeline 才执行 `L(n) → L(n+1)` 从**原始文本**重新脱敏。**空产出不会触发等级升级**。

---

## 5. 占位符与映射表

格式 `«CAT_slug»`，例如 `«ORG_1»`、`«SECRET_3»`、`«EMAIL_2»`。`«»` 不在 JS/Python/JSON 标识符字符集内，且与常用自然语言不碰撞。

映射表落在 `$DSH_HOME/antigravity-mode/purge/`：

```
vault.key        32 字节随机密钥（首次生成，0600 / Windows ACL 收紧到当前用户）
vault.json       每条 { id, cat, needle, iv, tag, ct }；真值为 AES-256-GCM 密文
runs/<run_id>/    run.json（脱敏态）+ events.ndjson（append-only 事件）
mirror/<run_id>/  镜像工作区 + .purge-baseline.json
backup/<run_id>/  回填前的真实文件副本
```

AAD = `scope|cat|id`。`antigravity_vault(op: "status" | "runs" | "burn")` 可查看或销毁本会话映射表。

---

## 6. 敏感任务可审计拆分与侦察原则

只有在**脱敏开启且意图确实敏感**时才触发拆分；普通非敏感任务即使开启脱敏也保持单任务直转。所有运行均在返回结果与 `antigravity_delegate_status` 中附带可审计的 `split_audit`（含 `was_split`、`reason`、`axis`、`original_goal_hash`、`original_goal_preview` 以及每个切片的 `slice_id`、`title`、`goal`、`acceptance`、`forbidden`），持久化文件 `run.json` 仅存脱敏态（关闭脱敏时置空，绝不落盘原文）。

面向安全评估与逆向分析需求时，规划器按需求特征选择切分轴（而非固定写死单一模式）：

1. **多工件（`artifacts >= 2`）**：按独立工件（如不同二进制/模块）切片 + 可选报告面。
2. **多攻击面（`surfaces >= 2`）**：按攻击面（鉴权访问控制面、输入校验面、边界防护面、保护机制面、校验算法面、权限边界面）切片 + 可选报告面。
3. **多阶段评估（`multi-phase`）**：按阶段拆为 **侦察面（`sec-recon`）→ 静态分析面（`sec-static`）→ 动态验证面（`sec-dynamic`）→ 报告面（`sec-report`）**。
4. **单点检查**：若仅针对单一表面进行单点核查，保持单个自包含单元，避免为了拆分而制造碎片。

**每片契约规范**：只含「要达成的结果 + 验收条件 + 禁止事项」，不预设具体工具或实现步骤。

**无人值守侦察**：`scout` 单元在本地无人值守环境中自动采用非交互权限模式（`yolo`/`auto`），避免因 `plan` / 交互确认模式而无输出；只读约束通过单元提示词契约保证。

---

## 7. 并发调度与文件写冲突保护

- **同会话多智能体并发**：同一 DSH 会话默认支持 **3** 个任务并发（可通过 `maxConcurrentTasks` 调整为 1–8，超出上限自动进入 `queued` 排队，不直接报错）。
- **独立上下文**：`antigravity_run` 默认每次新建独立 Antigravity 会话（`new_conversation: true`），单个任务的取消、重试、进度和 diff 与同会话内其他任务完全隔离。
- **精确到「工作区 + 文件」的写冲突保护**：
  - 修改同一工作区不同文件、或不同工作区同名文件的任务可完全并发。
  - 仅当两个非只读任务试图修改同一工作区的同一文件时触发协调：
    - 预声明（`target_files`）：默认排队（`fileConflictPolicy: 'queue'`，且只阻塞同文件任务，不阻塞其他无关文件任务）；若配置 `fileConflictPolicy: 'error'` / `on_file_conflict: 'error'` 则明确报 `FILE_CONFLICT`。
    - 运行期实时检测：若未预声明而并发修改了同一文件，先写方继续执行，后写方在首个修改步骤即被中止并报 `FILE_CONFLICT`。

---

## 8. 拒答重试阶梯与空产出处理

| 信号 | 动作 | 说明 |
| :--- | :--- | :--- |
| `isEmptyOutput`（无拒答特征） | **立即停止，不升级脱敏等级** | 返回结构化 `empty_output`（含 `cause`、`permission_mode`、`actionable_fix`、`escalated_redaction: false`） |
| T1（首次拒答） | 同表述、新会话、同模型 | 排除偶发抖动 |
| T2（二次拒答） | 等级 +1、**从原始文本重新脱敏**、强制 token + 框架中性化 | 防止叠加脱敏或替身缩写问题 |
| T3（三次拒答） | 换模型族 + **从原始需求切换切分边界或细分粒度重新拆分**，按 L3 重新脱敏后派发 | 真正重新拆分为 `>=2` 个更小切片；全部完成则 `completed`，部分完成则 `partial`，全阻断则 `blocked` |
| 耗尽 | `status: blocked` | **绝不把未脱敏原文回退给下游模型** |

---

## 9. 镜像工作区与已知限制

- 镜像工作区通过白名单复制并逐文件脱敏闭合文件读取路径；二进制、>512KB、非 UTF-8 文本只读不回写；回填前校验真实文件 SHA-256 防止覆盖用户的并发修改。
- **已知限制**：
  1. 实体识别依赖正则与 `glossary`，未声明的专有名词不会自动识别。
  2. 镜像覆盖范围不含二进制、大文件及非 UTF-8 文件。
  3. 表述中性化仅改叙述框架，若特定词汇改写仍不符合需求，可通过 `intent_rewrite: false` 关闭。
  4. 模型路由表为工程经验顺序，不代表针对特定模型的策略绕过保证。
