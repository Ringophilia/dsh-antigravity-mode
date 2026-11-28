const USAGE_METHODOLOGY_NOTE =
  "统计口径：总 Token = 实际输入 + 输出（不含缓存命中，思考 Token 单独列出不重复叠加）；同一 AGY 会话的续聊按本轮增量计入；无数据记「-」，中止/超时/失败任务的已有数据标为「部分」。";

const USAGE_SCOPE_LABELS = {
  turn_delta: "本轮增量",
  single_turn: "单轮",
  turn_direct: "按轮回报",
  step_sum: "步骤汇总",
  unsplit_cumulative: "口径：会话累计（缺前序基线）",
  total_only: "仅总计（无输入/输出分项）",
};

const PARTIAL_REASON_TEXT = {
  canceled: "部分 · 已中止",
  timeout: "部分 · 超时",
  partial: "部分 · 不完整",
  failed: "部分 · 失败",
  interrupted: "部分 · 已中断",
  running: "部分 · 进行中",
};

function isFiniteNonNeg(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function formatTokens(count) {
  if (count === null || count === undefined) return "-";
  const raw = Number(count);
  if (!Number.isFinite(raw)) return "-";
  const n = Math.max(0, raw);
  if (n === 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatExactTokens(count) {
  if (count === null || count === undefined) return "-";
  const raw = Number(count);
  if (!Number.isFinite(raw)) return "-";
  return Math.round(Math.max(0, raw)).toLocaleString("en-US");
}

function getTaskUsageView(task) {
  const u = task && task.usage && typeof task.usage === "object" ? task.usage : null;
  if (!u) {
    return {
      missing: true,
      hasBreakdown: false,
      input: null,
      output: null,
      total: null,
      thinking: null,
      cacheRead: null,
      isPartial: false,
      partialReason: "",
      partialLabel: "",
      scope: "none",
      scopeLabel: "",
      isUnsplit: false,
      upstreamCumulative: null,
      inlineText: "-",
      shortValue: "-",
      formulaText: "",
      separateText: "",
      tooltip: "暂无上游 Token 用量数据",
    };
  }

  const hasIn = isFiniteNonNeg(u.input_tokens);
  const hasOut = isFiniteNonNeg(u.output_tokens);
  const hasTotal = isFiniteNonNeg(u.total_tokens);
  const hasThink = isFiniteNonNeg(u.thinking_tokens);
  const hasCache = isFiniteNonNeg(u.cache_read_tokens);
  if (!hasIn && !hasOut && !hasTotal && !hasThink && !hasCache) {
    return getTaskUsageView(null);
  }

  const hasBreakdown = hasIn || hasOut;
  const input = hasBreakdown ? Math.round(hasIn ? u.input_tokens : 0) : null;
  const output = hasBreakdown ? Math.round(hasOut ? u.output_tokens : 0) : null;
  const total = hasBreakdown ? input + output : Math.round(hasTotal ? u.total_tokens : 0);
  const thinking = Math.round(hasThink ? u.thinking_tokens : 0);
  const cacheRead = Math.round(hasCache ? u.cache_read_tokens : 0);

  const st = String(task?.status || "").toLowerCase();
  const isNonCompleted = Boolean(st && st !== "completed");
  if (isNonCompleted && total === 0 && thinking === 0 && cacheRead === 0) {
    return getTaskUsageView(null);
  }

  const isPartial = Boolean(u.partial) || isNonCompleted;
  let partialReason = u.partial_reason || "";
  if (!partialReason && isNonCompleted) {
    if (st === "canceled") partialReason = "canceled";
    else if (st === "interrupted") partialReason = "interrupted";
    else if (st === "running" || st === "queued") partialReason = "running";
    else if (st === "partial" || st === "failed") {
      const errText = `${task?.cli_status || ""} ${task?.error || ""}`;
      partialReason = task?.error_code === "PRINT_TIMEOUT" || task?.truncated_by_timeout || /TIMEOUT|DEADLINE_EXCEEDED|timed?\s*out/i.test(errText)
        ? "timeout"
        : (st === "partial" ? "partial" : "failed");
    }
  }
  const partialLabel = PARTIAL_REASON_TEXT[partialReason] || (isPartial ? "部分数据" : "");

  const scope = u.scope || (hasBreakdown ? "single_turn" : "total_only");
  const scopeLabel = USAGE_SCOPE_LABELS[scope] || "";
  const isUnsplit = scope === "unsplit_cumulative";

  let upstreamCumulative = null;
  if (u.upstream_cumulative && typeof u.upstream_cumulative === "object") {
    const uc = u.upstream_cumulative;
    const ucHasBreak = isFiniteNonNeg(uc.input_tokens) || isFiniteNonNeg(uc.output_tokens);
    const ucIn = ucHasBreak ? Math.round(uc.input_tokens || 0) : 0;
    const ucOut = ucHasBreak ? Math.round(uc.output_tokens || 0) : 0;
    const ucTotal = ucHasBreak ? ucIn + ucOut : (isFiniteNonNeg(uc.total_tokens) ? Math.round(uc.total_tokens) : null);
    if (ucTotal !== null) upstreamCumulative = { total: ucTotal };
  }

  const suffix = (isPartial ? " (部分)" : "") + (isUnsplit ? " (会话累计)" : "");
  const inlineText = `${formatTokens(total)} tok${suffix}`;
  const shortValue = `${formatTokens(total)}${suffix}`;
  const formulaText = hasBreakdown
    ? `输入 ${formatExactTokens(input)} + 输出 ${formatExactTokens(output)} = 总计 ${formatExactTokens(total)}`
    : `仅总计 ${formatExactTokens(total)}（上游未分输入/输出）`;
  const separateText = `缓存命中 ${formatExactTokens(cacheRead)} · 思考 ${formatExactTokens(thinking)}（另计，不计入总 Token）`;

  const tipParts = [formulaText, separateText];
  if (scopeLabel) tipParts.push(`口径：${scopeLabel}`);
  if (partialLabel) tipParts.push(partialLabel);
  if (scope === "turn_delta" && upstreamCumulative) {
    tipParts.push(`上游会话累计参考：${formatExactTokens(upstreamCumulative.total)}`);
  }

  return {
    missing: false,
    hasBreakdown,
    input,
    output,
    total,
    thinking,
    cacheRead,
    isPartial,
    partialReason,
    partialLabel,
    scope,
    scopeLabel,
    isUnsplit,
    upstreamCumulative,
    inlineText,
    shortValue,
    formulaText,
    separateText,
    tooltip: tipParts.join(" | "),
  };
}

function renderTaskUsageDetailBlock(task) {
  const view = getTaskUsageView(task);
  if (view.missing) {
    return h(
      "div",
      {
        className: "dsh-agy-usage-detail",
        "data-task-usage-detail": "true",
        "data-usage-missing": "true",
        "data-usage-partial": "false",
        "data-usage-scope-kind": "none",
      },
      h("span", { className: "dsh-agy-toggle-sub" }, "Token 用量：-（暂无上游用量数据）")
    );
  }
  return h(
    "div",
    {
      className: "dsh-agy-usage-detail",
      "data-task-usage-detail": "true",
      "data-usage-missing": "false",
      "data-usage-partial": String(view.isPartial),
      "data-usage-scope-kind": view.scope,
    },
    h(
      "div",
      { className: "dsh-agy-usage-detail-row" },
      h("span", { className: "dsh-agy-usage-formula" }, `总 Token（实际处理）：${view.formulaText}`),
      view.scopeLabel
        ? h(
            "span",
            { className: "dsh-agy-badge" + (view.isUnsplit ? " warn" : "") },
            view.scopeLabel
          )
        : null,
      view.isPartial && view.partialLabel
        ? h("span", { className: "dsh-agy-badge partial" }, view.partialLabel)
        : null
    ),
    h(
      "div",
      { className: "dsh-agy-usage-detail-row dsh-agy-toggle-sub" },
      h("span", null, `另计：${view.separateText}`),
      view.scope === "turn_delta" && view.upstreamCumulative
        ? h("span", null, `会话累计参考 ${formatExactTokens(view.upstreamCumulative.total)}`)
        : null
    )
  );
}
