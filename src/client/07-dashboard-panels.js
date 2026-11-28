function AntigravitySidebarIcon({ size = 16 }) {
  return h(AntigravityEmblem, { size, spin: false, spectral: false });
}

const VENDOR_GROUPS = [
  { id: "gemini", title: "Gemini 系列" },
  { id: "orchestrator", title: "Orchestrator 双阶段编排（支持自定义规划 / 执行强度）" },
  { id: "claude", title: "Claude 系列" },
  { id: "gpt", title: "GPT / 其他模型" },
];

function groupModelsByVendor(families) {
  const buckets = new Map(VENDOR_GROUPS.map((g) => [g.id, []]));
  for (const fam of families) {
    const v = fam.vendor || (/orchestrator/i.test(fam.id) ? "orchestrator" : fam.id.startsWith("claude") ? "claude" : fam.id.startsWith("gemini") ? "gemini" : "gpt");
    const target = buckets.has(v) ? v : "gpt";
    buckets.get(target).push(fam);
  }
  return VENDOR_GROUPS.map((g) => ({ ...g, items: buckets.get(g.id) })).filter((g) => g.items.length > 0);
}

function renderLiveTasksSection({
  runningTasks,
  selectedDiffByTask = {},
  diffCache = {},
  diffLoadingKey = "",
  diffErrors = {},
  toggleTaskFileDiff,
  closeTaskFileDiff,
  expandedStepsByTask = {},
  stepDiffCache = {},
  stepLoadingMap = {},
  stepErrorMap = {},
  toggleTaskStepDiff,
  busy,
  cancelTask,
}) {
  if (!Array.isArray(runningTasks) || runningTasks.length === 0) return null;
  return h(
    "section",
    { className: "dsh-agy-section", "data-live-tasks": "true" },
    runningTasks.map((t) => {
      const steps = Array.isArray(t.recent_steps) ? t.recent_steps : [];
      const fileChanges = Array.isArray(t.file_changes) ? t.file_changes : [];
      const selKey = selectedDiffByTask[t.task_id] || "";
      const diffCacheKey = selKey ? `${t.task_id}::${selKey}` : "";
      const diffEntry = diffCacheKey ? (diffCache[diffCacheKey] || null) : null;
      const fallbackMeta = selKey
        ? (fileChanges.find((fc) => fileChangeKey(fc) === selKey) || { path: selKey, rel_path: selKey })
        : null;
      const onSelectFile = typeof toggleTaskFileDiff === "function" ? (fc) => toggleTaskFileDiff(t, fc) : null;
      const elapsedSec = t.created_at ? Math.max(0, (Date.now() - Date.parse(t.created_at)) / 1000) : null;
      const lastInfo = formatActivityLine(t.last_step);

      return h(
        "div",
        { key: t.task_id, className: "dsh-agy-card dsh-agy-live-card", "data-status": t.status || "running", "data-task-id": t.task_id },
        h(
          "div",
          { className: "dsh-agy-card-head" },
          h(
            "div",
            { className: "dsh-agy-card-left" },
            h(AntigravityEmblem, { size: 15, spin: t.status !== "queued", spectral: t.status !== "queued" }),
            h(
              "span",
              { className: "dsh-agy-card-title" },
              t.status === "queued"
                ? `排队中（第 ${t.queue_position || 1} 位） · ${t.task_id}`
                : `实时执行中 · ${t.task_id}`
            ),
            t.model ? h("span", { className: "dsh-agy-badge" }, t.model) : null,
            h("span", { className: "dsh-agy-card-summary", title: lastInfo.plain || t.prompt_preview }, lastInfo.plain || t.prompt_preview)
          ),
          h(
            "div",
            { className: "dsh-agy-card-right" },
            elapsedSec !== null ? h("span", null, formatDuration(elapsedSec)) : null,
            t.total_steps > 0 ? h("span", null, `${t.total_steps} 步`) : null,
            h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn danger",
                disabled: busy,
                onClick: (ev) => {
                  ev.stopPropagation();
                  void cancelTask(t.task_id);
                },
              },
              "中止"
            )
          )
        ),
        steps.length > 0
          ? renderActivityRows(steps, {
              limit: 8,
              taskId: t.task_id,
              onSelectFile,
              onToggleStepDiff: toggleTaskStepDiff ? (s) => toggleTaskStepDiff(t, s) : null,
              expandedSteps: expandedStepsByTask[t.task_id] || null,
              stepDiffCache,
              stepLoadingMap,
              stepErrorMap,
            })
          : h(
              "div",
              { className: "dsh-agy-feed" },
              h(
                "span",
                { className: "dsh-agy-toggle-sub" },
                t.status === "queued"
                  ? (t.queued_reason === "file_conflict" ? "等待同一文件的写任务完成后自动启动…" : "等待并发槽位空闲后自动启动…")
                  : "正在等待 Antigravity 返回首条执行步骤…"
              )
            ),
        renderFileChangesBar(fileChanges, { selectedKey: selKey, onSelectFile }),
        selKey
          ? h(FileDiffViewer, {
              diffEntry,
              fallbackMeta,
              loading: diffLoadingKey === diffCacheKey && !diffEntry,
              error: diffErrors[t.task_id] || "",
              onClose: typeof closeTaskFileDiff === "function" ? () => closeTaskFileDiff(t.task_id) : null,
            })
          : null
      );
    })
  );
}

function renderTaskHistorySection({
  allTasks,
  visibleTasks,
  statusFilter,
  setStatusFilter,
  expandedTaskId,
  setExpandedTaskId,
  logCache,
  selectedDiffByTask = {},
  diffCache = {},
  diffLoadingKey = "",
  diffErrors = {},
  toggleTaskFileDiff,
  closeTaskFileDiff,
  expandedStepsByTask = {},
  stepDiffCache = {},
  stepLoadingMap = {},
  stepErrorMap = {},
  toggleTaskStepDiff,
  busy,
  cancelTask,
  loadFullLog,
  copyText,
  openTasksPage,
}) {
  const countBy = (st) => {
    if (st === "all") return allTasks.length;
    if (st === "failed") return allTasks.filter((t) => t.status === "failed" || t.status === "partial").length;
    return allTasks.filter((t) => t.status === st).length;
  };
  return h(
    "section",
    { className: "dsh-agy-panel-card" },
    h(
      "div",
      { className: "dsh-agy-head" },
      h("h3", null, `任务执行记录（${visibleTasks.length}）`),
      h(
        "div",
        { className: "dsh-agy-head-actions" },
        [
          ["all", "全部"],
          ["running", "运行中"],
          ["queued", "排队中"],
          ["completed", "已完成"],
          ["failed", "失败"],
        ].map(([id, label]) =>
          h(
            "button",
            {
              key: id,
              type: "button",
              className: "dsh-agy-mini-btn" + (statusFilter === id ? " active" : ""),
              onClick: () => setStatusFilter(id),
            },
            `${label} ${countBy(id)}`
          )
        )
      )
    ),
    visibleTasks.length === 0
      ? h("span", { className: "dsh-agy-toggle-sub" }, "暂无符合筛选条件的 Antigravity 任务记录。")
      : visibleTasks.map((t) => {
          const isExp = expandedTaskId === t.task_id;
          const logObj = logCache[t.task_id];
          const selKey = selectedDiffByTask[t.task_id] || "";
          const diffCacheKey = selKey ? `${t.task_id}::${selKey}` : "";
          const diffEntry = diffCacheKey ? (diffCache[diffCacheKey] || null) : null;
          const fallbackMeta = selKey
            ? ((Array.isArray(t.file_changes) ? t.file_changes : []).find((fc) => fileChangeKey(fc) === selKey) || { path: selKey, rel_path: selKey })
            : null;
          const onSelectFile = typeof toggleTaskFileDiff === "function" ? (fc) => toggleTaskFileDiff(t, fc) : null;
          const usageView = getTaskUsageView(t);
          return h(
            "div",
            { key: t.task_id, className: "dsh-agy-task-item" },
            h(
              "div",
              {
                className: "dsh-agy-task-row",
                onClick: () => setExpandedTaskId(isExp ? null : t.task_id),
              },
              h(
                "div",
                { className: "dsh-agy-card-left" },
                h("span", {
                  className: "dsh-agy-dot" + (t.status === "running" ? " busy" : (t.status === "queued" || t.status === "partial") ? " queued" : t.status === "failed" ? " err" : ""),
                }),
                h("span", { className: "dsh-agy-card-title" }, t.task_id),
                t.orchestrator?.plannerLabel
                  ? h(
                      "span",
                      {
                        className: "dsh-agy-badge",
                        title: `${t.model || "Orchestrator"} · Planner: ${t.orchestrator.plannerLabel} | Executor: ${t.orchestrator.executorLabel || "-"}`,
                      },
                      `${shortModelName(t.orchestrator.plannerLabel)} → ${shortModelName(t.orchestrator.executorLabel || "-")}`
                    )
                  : t.model
                  ? h("span", { className: "dsh-agy-badge" }, t.model)
                  : null,
                h("span", { className: "dsh-agy-card-summary" }, t.prompt_preview)
              ),
              h(
                "div",
                { className: "dsh-agy-card-right" },
                Array.isArray(t.file_changes) && t.file_changes.length > 0
                  ? h(
                      "span",
                      { className: "dsh-agy-badge" },
                      `${t.file_changes.length} 文件 ` +
                        `+${t.file_changes.reduce((s, x) => s + Number(x.added || 0), 0)} ` +
                        `-${t.file_changes.reduce((s, x) => s + Number(x.removed || 0), 0)}`
                    )
                  : null,
                t.duration_seconds !== undefined ? h("span", null, formatDuration(t.duration_seconds)) : null,
                h("span", { className: "dsh-agy-task-tok", "data-task-usage-inline": t.task_id, title: usageView.tooltip }, usageView.inlineText),
                h("span", null, statusBadgeText(t.status, t.status === "running")),
                (t.status === "running" || t.status === "queued")
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-agy-mini-btn danger",
                        disabled: busy,
                        onClick: (ev) => {
                          ev.stopPropagation();
                          void cancelTask(t.task_id);
                        },
                      },
                      "中止"
                    )
                  : null,
                h("span", null, isExp ? "▾" : "▸")
              )
            ),
            isExp
              ? h(
                  "div",
                  { className: "dsh-agy-section" },
                  h(
                    "div",
                    { className: "dsh-agy-head" },
                    h("span", { className: "dsh-agy-toggle-sub" }, `工作区: ${t.workspace} · AGY 会话: ${t.conversation_id || "-"}${t.job_id ? ` · Job: ${t.job_id}` : ""}`),
                    h(
                      "div",
                      { className: "dsh-agy-head-actions" },
                      t.conversation_id
                        ? h(
                            "button",
                            {
                              type: "button",
                              className: "dsh-agy-mini-btn",
                              onClick: () => copyText(t.conversation_id, "AGY 会话 ID"),
                            },
                            "复制会话 ID"
                          )
                        : null,
                      t.full_output_path
                        ? h(
                            "button",
                            {
                              type: "button",
                              className: "dsh-agy-mini-btn",
                              onClick: () => copyText(t.full_output_path, "日志路径"),
                            },
                            "复制路径"
                          )
                        : null,
                      h(
                        "button",
                        {
                          type: "button",
                          className: "dsh-agy-mini-btn",
                          onClick: () => loadFullLog(t.task_id),
                        },
                        logObj ? "刷新日志" : "加载完整日志"
                      ),
                      openTasksPage
                        ? h(
                            "button",
                            {
                              type: "button",
                              className: "dsh-agy-mini-btn",
                              onClick: () => openTasksPage(t.task_id),
                            },
                            "任务详情"
                          )
                        : null
                    )
                  ),
                  t.error ? h("div", { className: "dsh-agy-err" }, t.error, t.hint ? ` · ${t.hint}` : "") : null,
                  renderTaskUsageDetailBlock(t),
                  Array.isArray(t.recent_steps) && t.recent_steps.length > 0
                    ? renderActivityRows(t.recent_steps, {
                        showAll: true,
                        taskId: t.task_id,
                        onSelectFile,
                        onToggleStepDiff: toggleTaskStepDiff ? (s) => toggleTaskStepDiff(t, s) : null,
                        expandedSteps: expandedStepsByTask[t.task_id] || null,
                        stepDiffCache,
                        stepLoadingMap,
                        stepErrorMap,
                      })
                    : null,
                  renderFileChangesBar(t.file_changes, { selectedKey: selKey, onSelectFile }),
                  selKey
                    ? h(FileDiffViewer, {
                        diffEntry,
                        fallbackMeta,
                        loading: diffLoadingKey === diffCacheKey && !diffEntry,
                        error: diffErrors[t.task_id] || "",
                        onClose: typeof closeTaskFileDiff === "function" ? () => closeTaskFileDiff(t.task_id) : null,
                      })
                    : null,
                  logObj
                    ? logObj.ok
                      ? h("pre", { className: "dsh-agy-pre" }, logObj.content)
                      : h("div", { className: "dsh-agy-err" }, logObj.error)
                    : t.response
                    ? h("pre", { className: "dsh-agy-pre" }, t.response)
                    : null
                )
              : null
          );
        })
  );
}

function renderPurgePolicySection({
  purgeCfg,
  purgeVault,
  activeSessionId,
  purgeScope = "session",
  busy,
  onChangePurgeScope,
  onSavePurgeAsGlobal,
  onTogglePurge,
  onSelectLevel,
}) {
  const enabled = Boolean(purgeCfg?.enabled);
  const level = purgeCfg?.level || "L1";
  const vaultEntries = Number(purgeVault?.entries || 0);
  const vaultHits = Number(purgeVault?.hits || 0);
  return h(
    "section",
    {
      className: "dsh-agy-panel-card",
      "data-purge-panel": "dashboard",
      "data-purge-enabled": enabled ? "true" : "false",
      "data-purge-level": level,
    },
    h(
      "div",
      { className: "dsh-agy-head" },
      h("h3", null, "委派脱敏开关"),
      h(
        "div",
        { className: "dsh-agy-head-actions" },
        h(
          "span",
          { className: "dsh-agy-badge " + (enabled ? "purge-on" : "purge-off"), "data-purge-status": enabled ? "on" : "off" },
          enabled ? `已脱敏 · ${level}` : "未脱敏"
        ),
        activeSessionId && typeof onChangePurgeScope === "function"
          ? [
              h(
                "button",
                {
                  key: "scope-session",
                  type: "button",
                  className: "dsh-agy-mini-btn" + (purgeScope === "session" ? " active" : ""),
                  "data-purge-scope": "session",
                  disabled: busy,
                  onClick: () => onChangePurgeScope("session"),
                },
                `当前会话 ${String(activeSessionId).slice(0, 8)}`
              ),
              h(
                "button",
                {
                  key: "scope-global",
                  type: "button",
                  className: "dsh-agy-mini-btn" + (purgeScope === "global" ? " active" : ""),
                  "data-purge-scope": "global",
                  disabled: busy,
                  onClick: () => onChangePurgeScope("global"),
                },
                "全局默认"
              ),
              purgeScope === "session" && typeof onSavePurgeAsGlobal === "function"
                ? h(
                    "button",
                    {
                      key: "save-global",
                      type: "button",
                      className: "dsh-agy-mini-btn",
                      "data-purge-save-global": "dashboard",
                      disabled: busy,
                      title: "将当前会话脱敏设置设为全局默认",
                      onClick: onSavePurgeAsGlobal,
                    },
                    "设为全局默认"
                  )
                : null,
            ]
          : h("span", { className: "dsh-agy-badge" }, activeSessionId ? `会话 ${String(activeSessionId).slice(0, 8)}` : "全局默认")
      )
    ),
    !enabled
      ? h(
          "div",
          { className: "dsh-agy-purge-hint" },
          "未脱敏（默认关闭）：当前默认走单任务直转，不做实体替换与拆分（原文仍不落盘）；开启脱敏后下方等级才生效"
        )
      : null,
    h(
      "div",
      { className: "dsh-agy-toggle-row" },
      h(
        "div",
        { className: "dsh-agy-toggle-copy" },
        h("span", null, enabled ? `启用委派脱敏（当前等级 ${level}）` : "未脱敏（默认关闭）"),
        h(
          "span",
          { className: "dsh-agy-toggle-sub" },
          enabled
            ? "开启后仅对敏感任务拆分为可审计切片并替换敏感实体，普通任务保持单任务直转；与聊天窗开关同步"
            : "关闭后直接发送原始任务文本，antigravity_delegate 退化为与 antigravity_run 一致的单任务直转"
        )
      ),
      h("button", {
        type: "button",
        role: "switch",
        "aria-checked": String(enabled),
        "data-purge-toggle": "dashboard",
        className: "dsh-agy-switch",
        disabled: busy,
        onClick: onTogglePurge,
      })
    ),
    h(
      "div",
      { className: "dsh-agy-section" },
      h("span", { className: "dsh-agy-label" }, "脱敏等级（开启后生效，与聊天窗同步）"),
      h(
        "div",
        { className: "dsh-agy-pills" + (enabled ? "" : " disabled") },
        PURGE_LEVEL_CHOICES.map((lv) =>
          h(
            "button",
            {
              key: lv.id,
              type: "button",
              className: "dsh-agy-pill" + (level === lv.id ? " selected" : ""),
              "data-purge-level-btn": lv.id,
              "aria-pressed": String(enabled && level === lv.id),
              "aria-disabled": String(!enabled),
              disabled: busy || !enabled,
              title: enabled ? `${lv.id} · ${lv.desc}` : "未脱敏：请先开启脱敏后再选择等级",
              onClick: () => {
                if (!enabled || busy) return undefined;
                return onSelectLevel(lv.id);
              },
            },
            `${lv.label} ${lv.desc}`
          )
        )
      )
    ),
    vaultEntries > 0
      ? h("span", { className: "dsh-agy-toggle-sub" }, `本会话映射表：已记录 ${vaultEntries} 个实体 · 累计替换 ${vaultHits} 次`)
      : null
  );
}
