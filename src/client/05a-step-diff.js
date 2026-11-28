function statusBadgeText(status, isRunning, isWaitingQuestion = false) {
  if (isWaitingQuestion && (isRunning || status === "running")) return "等待回答";
  if (status === "queued") return "排队中";
  if (isRunning || status === "running") return "执行中";
  if (status === "completed") return "已完成";
  if (status === "partial") return "部分完成（超时）";
  if (status === "failed") return "失败";
  if (status === "canceled") return "已中止";
  if (status === "interrupted") return "已中断";
  return status || "完成";
}

function renderDiffNumbers(diff) {
  if (!diff || (diff.added <= 0 && diff.removed <= 0 && !diff.isNew && !diff.isDeleted)) return null;
  return h(
    "span",
    { className: "dsh-agy-diff-stat" },
    diff.added > 0 || diff.isNew ? h("span", { className: "dsh-agy-diff-add" }, `+${diff.added}`) : null,
    diff.removed > 0 || diff.isDeleted ? h("span", { className: "dsh-agy-diff-del" }, `-${diff.removed}`) : null
  );
}

function fileChangeKey(fc) {
  if (!fc || typeof fc !== "object") return "";
  return String(fc.path || fc.rel_path || fc.name || "");
}

function diffKindLabel(entry) {
  if (!entry) return "已修改";
  if (entry.kind === "create" || entry.isNew) return "新增文件";
  if (entry.kind === "delete" || entry.isDeleted) return "已删除";
  return "已修改";
}

function diffKindClass(entry) {
  if (!entry) return "edit";
  if (entry.kind === "create" || entry.isNew) return "create";
  if (entry.kind === "delete" || entry.isDeleted) return "delete";
  return "edit";
}

const MUTATION_TOOL_NAMES = new Set([
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit",
  "write_file",
  "write_to_file",
  "delete_file",
  "remove_file",
]);

function isMutationStep(step) {
  if (!step || typeof step !== "object") return false;
  if (step.activity_kind === "edit" || step.activity_kind === "create" || step.activity_kind === "delete") return true;
  if (step.action_label === "Edited" || step.action_label === "Created" || step.action_label === "Deleted") return true;
  return MUTATION_TOOL_NAMES.has(String(step.tool_name || "").trim());
}

function useTaskStepDiffs(taskId, isLive) {
  const [expandedSteps, setExpandedSteps] = react.useState({});
  const [stepDiffCache, setStepDiffCache] = react.useState({});
  const [stepLoadingMap, setStepLoadingMap] = react.useState({});
  const [stepErrorMap, setStepErrorMap] = react.useState({});
  const [diffWrap, setDiffWrap] = react.useState(false);

  react.useEffect(() => {
    setExpandedSteps({});
  }, [taskId]);

  const toggleDiffWrap = react.useCallback(() => {
    setDiffWrap((v) => !v);
  }, []);

  const toggleStepDiff = react.useCallback(async (step) => {
    const idx = Number(step?.step_index);
    if (!Number.isInteger(idx)) return;
    const isCurrentlyOpen = Boolean(expandedSteps[idx]);
    if (isCurrentlyOpen) {
      setExpandedSteps((prev) => {
        if (!prev[idx]) return prev;
        const next = Object.assign({}, prev);
        delete next[idx];
        return next;
      });
      return;
    }

    setExpandedSteps((prev) => Object.assign({}, prev, { [idx]: true }));
    const cleanTaskId = String(taskId || "").trim();
    const cacheKey = `${cleanTaskId}::${idx}`;
    if (!cleanTaskId) {
      setStepDiffCache((prev) => Object.assign({}, prev, { [cacheKey]: { found: false, step: null } }));
      return;
    }
    const cachedEntry = stepDiffCache[cacheKey];
    if (!isLive && cachedEntry && (cachedEntry.found || !step?.has_diff)) return;

    setStepErrorMap((prev) => {
      if (!prev[cacheKey]) return prev;
      const next = Object.assign({}, prev);
      delete next[cacheKey];
      return next;
    });
    setStepLoadingMap((prev) => Object.assign({}, prev, { [cacheKey]: true }));
    try {
      const res = await agyApi("readStepDiff", { taskId: cleanTaskId, stepIndex: idx });
      setStepDiffCache((prev) => Object.assign({}, prev, {
        [cacheKey]: { found: Boolean(res && res.found && res.step), step: res?.step || null },
      }));
    } catch (err) {
      setStepErrorMap((prev) => Object.assign({}, prev, {
        [cacheKey]: err && err.message ? err.message : String(err),
      }));
    } finally {
      setStepLoadingMap((prev) => {
        if (!prev[cacheKey]) return prev;
        const next = Object.assign({}, prev);
        delete next[cacheKey];
        return next;
      });
    }
  }, [taskId, isLive, expandedSteps, stepDiffCache]);

  return { expandedSteps, stepDiffCache, stepLoadingMap, stepErrorMap, toggleStepDiff, diffWrap, toggleDiffWrap };
}

function renderActivityRows(steps, {
  taskId = "",
  openFile,
  onSelectFile,
  onToggleStepDiff,
  expandedSteps = null,
  stepDiffCache = null,
  stepLoadingMap = null,
  stepErrorMap = null,
  diffWrap = false,
  onToggleDiffWrap = null,
  limit = 6,
  showAll = false,
  onToggleAll,
  emptyText = "",
} = {}) {
  const activities = (Array.isArray(steps) ? steps : []).filter(
    (s) => s && (s.step_type === "tool" || s.action_label || s.tool_name)
  );
  if (activities.length === 0) {
    return emptyText ? h("div", { className: "dsh-agy-toggle-sub" }, emptyText) : null;
  }
  const hiddenCount = !showAll && activities.length > limit ? activities.length - limit : 0;
  const visible = hiddenCount > 0 ? activities.slice(-limit) : activities;

  return h(
    "div",
    { className: "dsh-agy-feed" },
    hiddenCount > 0 && typeof onToggleAll === "function"
      ? h(
          "div",
          { className: "dsh-agy-head" },
          h("span", { className: "dsh-agy-toggle-sub" }, `已折叠较早的 ${hiddenCount} 步`),
          h("button", { type: "button", className: "dsh-agy-mini-btn", onClick: onToggleAll }, `展开全部 ${activities.length} 步`)
        )
      : null,
    visible.map((s) => {
      const active = String(s.state || "").toUpperCase() === "ACTIVE";
      const verb = s.action_label || s.tool_name || s.step_type;
      const mutStep = isMutationStep(s);
      const targetText = s.target_label || s.tool_summary || (mutStep ? "受保护文件" : "");
      const detail = s.error
        ? s.error
        : active
        ? "进行中…"
        : s.detail || (s.duration_seconds !== undefined ? formatDuration(s.duration_seconds) : "");
      const hasStepToggle = mutStep && typeof onToggleStepDiff === "function";
      const isStepOpen = hasStepToggle && Boolean(expandedSteps && expandedSteps[s.step_index]);
      const cacheKey = `${taskId || ""}::${s.step_index}`;
      const cached = stepDiffCache ? stepDiffCache[cacheKey] : null;
      const canSelectFileFallback = !hasStepToggle && mutStep && typeof onSelectFile === "function" && (s.target_path || s.target_label);
      const canOpenRaw = !hasStepToggle && !canSelectFileFallback && s.target_path && typeof openFile === "function";

      const rowNode = hasStepToggle
        ? h(
            "button",
            {
              type: "button",
              className: "dsh-agy-act-row dsh-agy-act-row-expandable" + (isStepOpen ? " open" : ""),
              "data-step-row": String(s.step_index),
              "data-step-expandable": "true",
              "data-step-action": verb,
              "aria-expanded": String(isStepOpen),
              title: s.target_path || targetText || verb,
              onClick: (ev) => {
                ev.stopPropagation();
                onToggleStepDiff(s);
              },
            },
            active ? h("span", { className: "dsh-agy-dot busy" }) : h(ActivityIcon, { kind: s.activity_kind || "tool" }),
            h("span", { className: "dsh-agy-act-verb" }, verb),
            targetText ? h("span", { className: "dsh-agy-act-target", title: s.target_path || targetText }, targetText) : null,
            renderDiffNumbers(s.diff),
            detail
              ? h("span", { className: "dsh-agy-act-detail" + (s.error ? " dsh-agy-diff-del" : ""), title: detail }, detail)
              : null,
            h(
              "span",
              { className: "dsh-agy-act-chevron", "aria-hidden": "true" },
              h(
                "svg",
                {
                  width: 12,
                  height: 12,
                  viewBox: "0 0 12 12",
                  fill: "none",
                  stroke: "currentColor",
                  strokeWidth: "1.5",
                  strokeLinecap: "round",
                  strokeLinejoin: "round",
                },
                h("path", { d: "M4.5 2.5L8 6L4.5 9.5" })
              )
            )
          )
        : h(
            "div",
            {
              className: "dsh-agy-act-row",
              "data-step-row": String(s.step_index),
              "data-step-expandable": "false",
              "data-step-action": verb,
            },
            active ? h("span", { className: "dsh-agy-dot busy" }) : h(ActivityIcon, { kind: s.activity_kind || "tool" }),
            h("span", { className: "dsh-agy-act-verb" }, verb),
            canSelectFileFallback
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-agy-file-btn",
                    title: s.target_path || targetText,
                    onClick: (ev) => {
                      ev.stopPropagation();
                      onSelectFile({ path: s.target_path || "", rel_path: s.target_label || "", name: s.target_label || "" });
                    },
                  },
                  targetText
                )
              : canOpenRaw
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-agy-file-btn",
                    title: s.target_path,
                    onClick: (ev) => {
                      ev.stopPropagation();
                      openFile(s.target_path);
                    },
                  },
                  targetText
                )
              : targetText
              ? h("span", { className: "dsh-agy-act-target", title: targetText }, targetText)
              : null,
            renderDiffNumbers(s.diff),
            detail
              ? h("span", { className: "dsh-agy-act-detail" + (s.error ? " dsh-agy-diff-del" : ""), title: detail }, detail)
              : null
          );

      return h(
        "div",
        { key: s.step_index, className: "dsh-agy-act-item", "data-step-index": String(s.step_index) },
        rowNode,
        isStepOpen
          ? h(StepDiffInline, {
              step: s,
              diffEntry: cached && cached.found ? cached.step : null,
              noDiff: Boolean(cached && !cached.found),
              loading: Boolean(stepLoadingMap && stepLoadingMap[cacheKey] && !cached),
              error: (stepErrorMap && stepErrorMap[cacheKey]) || "",
              openFile,
              wrap: diffWrap,
              onToggleWrap: onToggleDiffWrap,
            })
          : null
      );
    }),
    showAll && activities.length > limit && typeof onToggleAll === "function"
      ? h(
          "div",
          { className: "dsh-agy-head" },
          h("span", null),
          h("button", { type: "button", className: "dsh-agy-mini-btn", onClick: onToggleAll }, "收起步骤")
        )
      : null
  );
}

function renderFileChangesBar(fileChanges, opts) {
  if (!Array.isArray(fileChanges) || fileChanges.length === 0) return null;
  const legacyOpenFile = typeof opts === "function" ? opts : opts?.openFile;
  const onSelectFile = typeof opts === "object" && opts ? opts.onSelectFile : null;
  const selectedKey = typeof opts === "object" && opts ? (opts.selectedKey || "") : "";
  let totalAdd = 0;
  let totalDel = 0;
  for (const fc of fileChanges) {
    totalAdd += Number(fc.added || 0);
    totalDel += Number(fc.removed || 0);
  }
  return h(
    "div",
    { className: "dsh-agy-changes-bar" },
    h("span", { className: "dsh-agy-toggle-sub" }, `已变更 ${fileChanges.length} 个文件`),
    renderDiffNumbers({ added: totalAdd, removed: totalDel }),
    fileChanges.map((fc) => {
      const key = fileChangeKey(fc);
      const isSelected = Boolean(selectedKey && key === selectedKey);
      return h(
        "button",
        {
          key,
          type: "button",
          className: "dsh-agy-change-chip" + (isSelected ? " selected" : ""),
          "data-diff-chip": key,
          "aria-pressed": String(isSelected),
          title: fc.path || fc.rel_path,
          onClick: (ev) => {
            ev.stopPropagation();
            if (typeof onSelectFile === "function") return onSelectFile(fc);
            if (fc.path && typeof legacyOpenFile === "function") return legacyOpenFile(fc.path);
            return undefined;
          },
        },
        h("span", null, fc.rel_path || fc.name),
        renderDiffNumbers(fc)
      );
    })
  );
}
