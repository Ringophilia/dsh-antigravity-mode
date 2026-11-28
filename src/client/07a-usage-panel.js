function quotaToneColor(pct) {
  if (pct <= 15) return "var(--agy-red)";
  if (pct <= 40) return "var(--agy-amber)";
  return "var(--agy-accent)";
}

function quotaBarClass(pct) {
  if (pct <= 15) return " low";
  if (pct <= 40) return " warn";
  return pct >= 70 ? " ok" : "";
}

function renderQuotaRing(pct) {
  const safePct = Math.max(0, Math.min(100, Number(pct || 0)));
  const r = 22;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - safePct / 100);
  const strokeColor = quotaToneColor(safePct);
  return h(
    "div",
    { className: "dsh-agy-ring-wrap" },
    h(
      "svg",
      { width: 54, height: 54, viewBox: "0 0 54 54", "aria-hidden": "true" },
      h("circle", {
        cx: 27,
        cy: 27,
        r,
        fill: "none",
        stroke: "var(--agy-border)",
        strokeWidth: "4.5",
      }),
      h("circle", {
        cx: 27,
        cy: 27,
        r,
        fill: "none",
        stroke: strokeColor,
        strokeWidth: "4.5",
        strokeLinecap: "round",
        strokeDasharray: String(circ.toFixed(2)),
        strokeDashoffset: String(offset.toFixed(2)),
        transform: "rotate(-90 27 27)",
      })
    ),
    h("span", { className: "dsh-agy-ring-label" }, `${Math.round(safePct)}%`)
  );
}

function resolveStatsHasUsage(stats) {
  if (!stats || typeof stats !== "object") return false;
  if (stats.usageCoverage && typeof stats.usageCoverage.hasUsage === "boolean") {
    return stats.usageCoverage.hasUsage;
  }
  const t = stats.tokens || {};
  return Boolean(
    stats.totalTasks > 0
    && (Number(t.total || 0) > 0 || Number(t.cacheRead || 0) > 0 || Number(t.thinking || 0) > 0)
  );
}

function renderStatsKpiGroup({ scope, title, scopeBadge, stats, emptyNote }) {
  const t = stats?.tokens || { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0, unclassified: 0 };
  const cov = stats?.usageCoverage || null;
  const hasUsage = resolveStatsHasUsage(stats);
  const tasksCount = Number(stats?.totalTasks || 0);
  const completedCount = Number(stats?.completed || 0);
  const runningCount = Number(stats?.running || 0);
  const failedCount = Number(stats?.failed || 0);
  const canceledCount = Number(stats?.canceled || 0);
  const partialTasks = Number(cov?.partialTasks || 0);
  const unsplitTasks = Number(cov?.unsplitCumulativeTasks || 0);
  const missingTasks = Number(cov?.tasksWithoutUsage || 0);

  const totalDisplay = hasUsage ? formatTokens(t.total) : "-";
  const ioDisplay = !hasUsage
    ? "-"
    : (Number(t.unclassified || 0) > 0 && Number(t.input || 0) === 0 && Number(t.output || 0) === 0)
    ? "- / -"
    : `${formatTokens(t.input)} / ${formatTokens(t.output)}`;
  const ioSub = !hasUsage
    ? "暂无上游输入/输出数据"
    : (Number(t.unclassified || 0) > 0 && Number(t.input || 0) === 0 && Number(t.output || 0) === 0)
    ? `仅总计 ${formatExactTokens(t.unclassified)}（无输入/输出分项）`
    : `输入 ${formatExactTokens(t.input)} + 输出 ${formatExactTokens(t.output)}${Number(t.unclassified || 0) > 0 ? ` + 未分项 ${formatExactTokens(t.unclassified)}` : ""}`;
  const extraDisplay = hasUsage ? `${formatTokens(t.cacheRead)} / ${formatTokens(t.thinking)}` : "-";
  const durationDisplay = stats && tasksCount > 0 ? formatDuration(stats.totalDurationSeconds) : "-";

  const taskSubParts = [];
  if (stats) {
    taskSubParts.push(`运行中 ${runningCount}`);
    taskSubParts.push(`失败 ${failedCount}`);
    if (canceledCount > 0) taskSubParts.push(`中止 ${canceledCount}`);
  }
  const taskSub = stats ? `完成任务（${taskSubParts.join(" · ")}）` : (emptyNote || "未关联活跃会话");

  return h(
    "section",
    { className: "dsh-agy-usage-scope", "data-usage-scope": scope },
    h(
      "div",
      { className: "dsh-agy-usage-head" },
      h("span", { className: "dsh-agy-label" }, title),
      h("span", { className: "dsh-agy-badge" }, scopeBadge)
    ),
    h(
      "div",
      { className: "dsh-agy-kpi-row" },
      h(
        "div",
        { className: "dsh-agy-stat-box" },
        h("span", { className: "dsh-agy-stat-val" }, stats ? `${completedCount}/${tasksCount}` : "-"),
        h("span", { className: "dsh-agy-stat-k" }, taskSub)
      ),
      h(
        "div",
        { className: "dsh-agy-stat-box" },
        h("span", { className: "dsh-agy-stat-val", "data-usage-metric": "total" }, totalDisplay),
        h("span", { className: "dsh-agy-stat-k" }, "总 Token（实际处理：输入 + 输出）"),
        (partialTasks > 0 || unsplitTasks > 0 || missingTasks > 0)
          ? h(
              "div",
              { className: "dsh-agy-stat-badges" },
              partialTasks > 0 ? h("span", { className: "dsh-agy-badge partial" }, `含 ${partialTasks} 条部分数据`) : null,
              unsplitTasks > 0 ? h("span", { className: "dsh-agy-badge warn" }, `含 ${unsplitTasks} 条未拆累计`) : null,
              missingTasks > 0 ? h("span", { className: "dsh-agy-badge" }, `${missingTasks} 条缺失`) : null
            )
          : null
      ),
      h(
        "div",
        { className: "dsh-agy-stat-box" },
        h("span", { className: "dsh-agy-stat-val", "data-usage-metric": "io" }, ioDisplay),
        h("span", { className: "dsh-agy-stat-k" }, ioSub)
      ),
      h(
        "div",
        { className: "dsh-agy-stat-box" },
        h("span", { className: "dsh-agy-stat-val", "data-usage-metric": "extra" }, extraDisplay),
        h("span", { className: "dsh-agy-stat-k" }, "缓存命中 / 思考（另计，不计入总数）")
      ),
      h(
        "div",
        { className: "dsh-agy-stat-box" },
        h("span", { className: "dsh-agy-stat-val" }, durationDisplay),
        h("span", { className: "dsh-agy-stat-k" }, scope === "session" ? "当前会话累计耗时" : "全局累计执行耗时")
      )
    )
  );
}

function renderQuotaAndKpiSection({ quota, sessionStats, globalStats, activeSessionId, refreshing }) {
  const groups = Array.isArray(quota?.groups) ? quota.groups : [];
  const sessionBadge = activeSessionId ? `会话 ${String(activeSessionId).slice(0, 8)}` : "未关联会话";
  return h(
    "div",
    { className: "dsh-agy-section" },
    quota?.error
      ? h("div", { className: "dsh-agy-err" }, quota.error, quota.hint ? ` · ${quota.hint}` : "")
      : null,
    h(
      "div",
      { className: "dsh-agy-grid" },
      groups.length > 0
        ? groups.map((grp) => {
            const b5h = (grp.buckets || []).find((b) => b.window === "5h") || (grp.buckets || [])[0];
            const ringPct = b5h ? b5h.remainingPercent : 100;
            return h(
              "div",
              { key: grp.name, className: "dsh-agy-quota-card" },
              renderQuotaRing(ringPct),
              h(
                "div",
                { className: "dsh-agy-quota-meta" },
                h(
                  "div",
                  { className: "dsh-agy-head" },
                  h("span", { className: "dsh-agy-title" }, grp.name),
                  quota?.credits !== null && quota?.credits !== undefined
                    ? h("span", { className: "dsh-agy-badge" }, `Credits ${quota.credits}`)
                    : null
                ),
                (grp.buckets || []).map((b) =>
                  h(
                    "div",
                    { key: b.id || b.name, className: "dsh-agy-section" },
                    h(
                      "div",
                      { className: "dsh-agy-head" },
                      h("span", { className: "dsh-agy-toggle-sub" }, b.window === "5h" ? "5 小时配额" : b.window === "weekly" ? "每周配额" : b.name),
                      h("span", { className: "dsh-agy-toggle-sub" }, `${b.remainingPercent}% · ${formatResetTime(b.resetTime)}`)
                    ),
                    h(
                      "div",
                      { className: "dsh-agy-bar-track" },
                      h("div", {
                        className: "dsh-agy-bar-fill" + quotaBarClass(b.remainingPercent),
                        style: { width: `${b.remainingPercent}%` },
                      })
                    )
                  )
                )
              )
            );
          })
        : h(
            "div",
            { className: "dsh-agy-panel-card" },
            h("h3", null, "账号配额（/usage）"),
            h("span", { className: "dsh-agy-toggle-sub" }, refreshing ? "正在从 Antigravity CLI 同步最新配额…" : "暂未获取到配额数据，可点击右上角「刷新状态与配额」。")
          )
    ),
    renderStatsKpiGroup({
      scope: "session",
      title: "当前会话统计（仅统计本会话及其委派切片）",
      scopeBadge: sessionBadge,
      stats: activeSessionId ? sessionStats : null,
      emptyNote: activeSessionId ? "当前会话暂无任务" : "请先在聊天窗口选择会话",
    }),
    renderStatsKpiGroup({
      scope: "global",
      title: "全局累计统计（全部会话汇总 · 独立于当前会话）",
      scopeBadge: "全部会话",
      stats: globalStats,
      emptyNote: "暂无全局任务记录",
    }),
    h(
      "div",
      { className: "dsh-agy-usage-legend", "data-usage-methodology": "true" },
      USAGE_METHODOLOGY_NOTE
    )
  );
}
