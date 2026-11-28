function AntigravityTasksSidebarIcon({ size = 16 }) {
  return h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 20 20",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: "1.5",
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
    },
    h("rect", { x: "3", y: "3", width: "14", height: "14", rx: "3" }),
    h("circle", { cx: "6.8", cy: "7.2", r: "0.9", fill: "currentColor", stroke: "none" }),
    h("path", { d: "M9.5 7.2H14" }),
    h("circle", { cx: "6.8", cy: "10.3", r: "0.9", fill: "currentColor", stroke: "none" }),
    h("path", { d: "M9.5 10.3H14" }),
    h("circle", { cx: "6.8", cy: "13.4", r: "0.9", fill: "currentColor", stroke: "none" }),
    h("path", { d: "M9.5 13.4H12.5" })
  );
}

const TASK_STATUS_FILTERS = [
  { id: "all", label: "全部" },
  { id: "active", label: "进行中" },
  { id: "running", label: "运行中" },
  { id: "queued", label: "排队中" },
  { id: "completed", label: "已完成" },
  { id: "failed", label: "失败" },
  { id: "canceled", label: "已中止" },
];

const TASK_TIME_FILTERS = [
  { id: "all", label: "全部时间" },
  { id: "1h", label: "近 1 小时" },
  { id: "24h", label: "近 24 小时" },
  { id: "7d", label: "近 7 天" },
];

const TASK_TIME_WINDOWS_MS = {
  "1h": 3600_000,
  "24h": 24 * 3600_000,
  "7d": 7 * 24 * 3600_000,
};

function matchesTaskStatus(task, filterId) {
  if (!task) return false;
  if (filterId === "all") return true;
  if (filterId === "active") return task.status === "running" || task.status === "queued";
  if (filterId === "canceled") return task.status === "canceled" || task.status === "interrupted";
  if (filterId === "failed") return task.status === "failed" || task.status === "partial";
  return task.status === filterId;
}

function matchesTaskTime(task, timeFilter, nowMs) {
  if (timeFilter === "all") return true;
  const win = TASK_TIME_WINDOWS_MS[timeFilter] || 0;
  if (!win) return true;
  const ms = Date.parse(task?.created_at || "");
  return Number.isFinite(ms) && nowMs - ms <= win;
}

function matchesTaskSearch(task, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return true;
  return String(task?.task_id || "").toLowerCase().includes(q)
    || String(task?.prompt_preview || "").toLowerCase().includes(q);
}

function statusPillClass(status, pendingQuestion = null) {
  if (status === "running" && pendingQuestion) return "dsh-agy-status-pill waiting";
  if (status === "running" || status === "queued" || status === "completed" || status === "failed" || status === "partial") {
    return "dsh-agy-status-pill " + status;
  }
  return "dsh-agy-status-pill";
}

function taskStatusLabel(task) {
  if (!task) return "-";
  if (task.status === "queued") return `排队中 #${task.queue_position || 1}`;
  if (task.status === "running" && task.pending_question) return "等待回答";
  return statusBadgeText(task.status, task.status === "running");
}

function renderTasksListView({
  tasks,
  visibleTasks,
  loading,
  error,
  statusFilter,
  setStatusFilter,
  timeFilter,
  setTimeFilter,
  searchQuery,
  setSearchQuery,
  cancelingId,
  onSelectTask,
  onCancelTask,
  onRefresh,
}) {
  const runningCount = tasks.filter((t) => t && t.status === "running").length;
  const queuedCount = tasks.filter((t) => t && t.status === "queued").length;

  return h(
    "div",
    { className: "dsh-agy-tasks-wrap", "data-tasks-page": "list" },
    h(
      "div",
      { className: "dsh-agy-tasks-head" },
      h(
        "div",
        { className: "dsh-agy-tasks-head-left" },
        h(
          "div",
          { className: "dsh-agy-hero-icon" },
          h(AntigravityEmblem, { size: 20, spin: runningCount > 0, spectral: true })
        ),
        h(
          "div",
          null,
          h("h2", { className: "dsh-agy-tasks-title" }, "Antigravity 任务日志"),
          h(
            "div",
            { className: "dsh-agy-tasks-sub" },
            `运行中 ${runningCount} · 排队中 ${queuedCount} · 共 ${tasks.length} 条记录`
          )
        )
      ),
      h(
        "div",
        { className: "dsh-agy-head-actions" },
        h(
          "button",
          {
            type: "button",
            className: "dsh-agy-mini-btn",
            "data-tasks-refresh": "true",
            onClick: onRefresh,
          },
          loading ? "刷新中…" : "刷新"
        )
      )
    ),
    error ? h("div", { className: "dsh-agy-err" }, error) : null,
    h(
      "div",
      { className: "dsh-agy-tasks-toolbar", "data-tasks-toolbar": "true" },
      h(
        "div",
        { className: "dsh-agy-tasks-search-row" },
        h(
          "div",
          { className: "dsh-agy-tasks-search-wrap" },
          h("input", {
            type: "text",
            className: "dsh-agy-search",
            "data-tasks-search": "true",
            placeholder: "按任务 ID 或摘要搜索…",
            value: searchQuery,
            onChange: (ev) => setSearchQuery(ev.target.value),
          }),
          searchQuery
            ? h(
                "button",
                {
                  type: "button",
                  className: "dsh-agy-mini-btn",
                  onClick: () => setSearchQuery(""),
                },
                "清空"
              )
            : null
        )
      ),
      h(
        "div",
        { className: "dsh-agy-tasks-filters" },
        h(
          "div",
          { className: "dsh-agy-filter-group", role: "group", "aria-label": "按状态筛选" },
          TASK_STATUS_FILTERS.map((f) => {
            const count = tasks.filter((t) => matchesTaskStatus(t, f.id)).length;
            return h(
              "button",
              {
                key: f.id,
                type: "button",
                className: "dsh-agy-mini-btn" + (statusFilter === f.id ? " active" : ""),
                "data-status-filter": f.id,
                "aria-pressed": String(statusFilter === f.id),
                onClick: () => setStatusFilter(f.id),
              },
              `${f.label} ${count}`
            );
          })
        ),
        h(
          "div",
          { className: "dsh-agy-filter-group", role: "group", "aria-label": "按时间筛选" },
          TASK_TIME_FILTERS.map((tf) =>
            h(
              "button",
              {
                key: tf.id,
                type: "button",
                className: "dsh-agy-mini-btn" + (timeFilter === tf.id ? " active" : ""),
                "data-time-filter": tf.id,
                "aria-pressed": String(timeFilter === tf.id),
                onClick: () => setTimeFilter(tf.id),
              },
              tf.label
            )
          )
        )
      )
    ),
    visibleTasks.length === 0
      ? h(
          "div",
          { className: "dsh-agy-panel-card" },
          h(
            "span",
            { className: "dsh-agy-toggle-sub" },
            loading ? "正在加载任务日志…" : "暂无符合当前筛选条件的任务记录。"
          )
        )
      : h(
          "div",
          { className: "dsh-agy-task-list" },
          visibleTasks.map((t) => {
            const stepsCount = Number(t.total_steps || (Array.isArray(t.recent_steps) ? t.recent_steps.length : 0));
            const fileSummary = summarizeTaskFileChanges(t);
            const usageView = getTaskUsageView(t);
            const isLive = t.status === "running" || t.status === "queued";
            return h(
              "div",
              {
                key: t.task_id,
                className: "dsh-agy-task-list-row",
                "data-task-list-row": t.task_id,
                "data-status": t.status,
                role: "button",
                tabIndex: 0,
                onClick: () => onSelectTask(t.task_id),
                onKeyDown: (ev) => {
                  if (ev.key === "Enter" || ev.key === " ") {
                    ev.preventDefault();
                    onSelectTask(t.task_id);
                  }
                },
              },
              h(
                "div",
                { className: "dsh-agy-task-row-top" },
                h(
                  "div",
                  { className: "dsh-agy-task-row-main" },
                  h("span", { className: statusPillClass(t.status, t.pending_question) }, taskStatusLabel(t)),
                  h("span", { className: "dsh-agy-task-id-mono" }, t.task_id),
                  h("span", { className: "dsh-agy-task-summary-text", title: t.prompt_preview || "" }, t.prompt_preview || "(无摘要)")
                ),
                h(
                  "div",
                  { className: "dsh-agy-task-row-meta" },
                  h("span", { className: "dsh-agy-badge" }, formatTaskModelShort(t)),
                  h("span", null, formatDuration(taskElapsedSeconds(t))),
                  h("span", { "data-task-row-tokens": t.task_id, title: usageView.tooltip }, usageView.missing ? "Token -" : usageView.inlineText),
                  h("span", null, `${stepsCount} 步`),
                  h("span", null, fileSummary.label),
                  h("span", null, formatTaskTime(t.created_at)),
                  isLive
                    ? h(
                        "button",
                        {
                          type: "button",
                          className: "dsh-agy-mini-btn danger",
                          "data-list-cancel-task": t.task_id,
                          disabled: cancelingId === t.task_id,
                          onClick: (ev) => {
                            ev.stopPropagation();
                            onCancelTask(t.task_id);
                          },
                        },
                        cancelingId === t.task_id ? "中止中" : "取消"
                      )
                    : null
                )
              )
            );
          })
        )
  );
}
