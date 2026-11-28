const TOOL_TITLES = {
  antigravity_run: "Antigravity 执行",
  antigravity_continue: "Antigravity 续聊修正",
  antigravity_status: "Antigravity 状态检查",
  antigravity_cancel: "Antigravity 中止任务",
  antigravity_models: "Antigravity 模型与配额",
};

function safeParseJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractBlockOutput(block) {
  if (!block || !Array.isArray(block.content)) return null;
  for (const part of block.content) {
    if (part && part.type === "text" && typeof part.text === "string") {
      return part.text;
    }
  }
  return null;
}

function AntigravityToolCard(props) {
  ensureStylesInjected();
  const { toolName, phase, block, sessionId, openFile } = props;
  const done = Boolean(block && "kind" in block);
  const rawArgs = done ? block.call?.args : block?.args;
  const rawOutput = done ? extractBlockOutput(block) : null;
  const parsed = safeParseJson(rawOutput);

  const [expanded, setExpanded] = react.useState(false);
  const [showAllSteps, setShowAllSteps] = react.useState(false);
  const [liveTask, setLiveTask] = react.useState(null);
  const [hydratedTask, setHydratedTask] = react.useState(null);
  const [canceling, setCanceling] = react.useState(false);
  const [selectedDiffKey, setSelectedDiffKey] = react.useState("");
  const [diffCache, setDiffCache] = react.useState({});
  const [diffLoading, setDiffLoading] = react.useState(false);
  const [diffError, setDiffError] = react.useState("");

  const targetTaskId = parsed?.task_id || rawArgs?.task_id || "";
  const settledFromLive = Boolean(liveTask && liveTask.status && liveTask.status !== "running" && liveTask.status !== "queued");
  const isActive = (!done || (parsed && (parsed.status === "running" || parsed.status === "queued"))) && !settledFromLive;
  const needsStepHydration = Boolean(
    done &&
    targetTaskId &&
    !isActive &&
    (!Array.isArray(parsed?.recent_steps) || (parsed?.total_steps > 0 && parsed.recent_steps.length < parsed.total_steps))
  );

  react.useEffect(() => {
    if (!isActive || (!targetTaskId && !sessionId)) return;
    let dead = false;
    const poll = async () => {
      try {
        if (targetTaskId) {
          const res = await agyApi("getTask", { taskId: targetTaskId, sessionId: sessionId || "", maxSteps: 200 });
          if (!dead && res && res.task) setLiveTask(res.task);
        } else if (sessionId) {
          const next = await agyStateBus.load(sessionId, true, { lightweight: true });
          if (dead || !next) return;
          const list = Array.isArray(next.activeTasks) ? next.activeTasks : (next.activeTask ? [next.activeTask] : []);
          const rawPrompt = String(rawArgs?.prompt || "").trim().replace(/[\r\n]+/g, " ");
          const matched = (rawPrompt && list.find((t) => t && t.prompt_preview && rawPrompt.startsWith(String(t.prompt_preview).replace(/\.\.\.$/, "")))) || list[0] || next.activeTask;
          if (matched) setLiveTask(matched);
        }
      } catch { /* ignore */ }
    };
    void poll();
    const iv = safeInterval(poll, 1200);
    return () => {
      dead = true;
      clearInterval(iv);
    };
  }, [isActive, sessionId, targetTaskId]);

  react.useEffect(() => {
    if (!needsStepHydration || (hydratedTask && hydratedTask.task_id === targetTaskId)) return;
    let dead = false;
    void agyApi("getTask", { taskId: targetTaskId, sessionId: sessionId || "", maxSteps: 200 })
      .then((res) => {
        if (!dead && res && res.task) setHydratedTask(res.task);
      })
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [needsStepHydration, targetTaskId, sessionId, hydratedTask ? hydratedTask.task_id : ""]);

  const taskData = done && parsed && parsed.status && parsed.status !== "running" && parsed.status !== "queued"
    ? (hydratedTask && hydratedTask.task_id === targetTaskId ? Object.assign({}, parsed, hydratedTask) : parsed)
    : liveTask
    ? Object.assign({}, parsed || {}, liveTask)
    : (parsed && parsed.task_id ? parsed : null);
  const status = taskData?.status || (done ? (block?.isError ? "failed" : "completed") : "running");
  const isQueued = status === "queued";
  const isRunning = !isQueued && isActive;
  const pendingQuestion = isRunning ? (taskData?.pending_question || null) : null;
  const isWaitingQuestion = Boolean(pendingQuestion);
  const cardStatus = isQueued ? "queued" : (isRunning || phase === "preparing" ? "running" : status);
  const steps = Array.isArray(taskData?.recent_steps) ? taskData.recent_steps : [];
  const fileChanges = Array.isArray(taskData?.file_changes) ? taskData.file_changes : [];
  const lastInfo = formatActivityLine(taskData?.last_step);
  const usageView = getTaskUsageView(taskData);
  const promptPreview = rawArgs?.prompt || taskData?.prompt_preview || "";
  const title = TOOL_TITLES[toolName] || toolName;
  const selectedTaskId = taskData?.task_id || "";
  const stepDiffs = useTaskStepDiffs(selectedTaskId, isRunning);

  const queueDesc = isQueued
    ? `排队中 · 第 ${taskData?.queue_position || 1} 位${taskData?.queued_reason === "file_conflict" ? "（等待文件释放）" : "（等待并发槽位）"}`
    : "";
  const summaryText = isQueued
    ? `${queueDesc}${promptPreview ? ` · ${promptPreview}` : ""}`
    : isWaitingQuestion
    ? `等待你直接回答提问（${pendingQuestion.count || 1} 个问题）`
    : isRunning
    ? lastInfo.plain || promptPreview || "正在调起本地 Antigravity…"
    : promptPreview || taskData?.model || "";

  const toggleFileDiff = async (fc) => {
    const key = fileChangeKey(fc);
    if (!key) return;
    if (selectedDiffKey === key) {
      setSelectedDiffKey("");
      setDiffError("");
      return;
    }
    setSelectedDiffKey(key);
    setDiffError("");
    if (!selectedTaskId) {
      setDiffError("当前任务尚未生成标识");
      return;
    }
    const cacheKey = `${selectedTaskId}::${key}`;
    if (!isRunning && diffCache[cacheKey]) return;
    setDiffLoading(true);
    try {
      const res = await agyApi("readDiff", { taskId: selectedTaskId, filePath: fc.path || fc.rel_path || fc.name });
      if (res && res.file) {
        setDiffCache((prev) => ({ ...prev, [cacheKey]: res.file }));
      }
    } catch (err) {
      setDiffError(err && err.message ? err.message : String(err));
    } finally {
      setDiffLoading(false);
    }
  };

  const activeDiffCacheKey = selectedDiffKey && selectedTaskId ? `${selectedTaskId}::${selectedDiffKey}` : "";
  const selectedDiffEntry = activeDiffCacheKey ? (diffCache[activeDiffCacheKey] || null) : null;
  const selectedFallbackMeta = selectedDiffKey
    ? (fileChanges.find((fc) => fileChangeKey(fc) === selectedDiffKey) || { path: selectedDiffKey, rel_path: selectedDiffKey })
    : null;

  const onCancel = async (ev) => {
    ev.stopPropagation();
    if (!taskData?.task_id && !sessionId) return;
    setCanceling(true);
    try {
      await agyStateBus.mutate(sessionId || "", "cancelTask", { taskId: taskData?.task_id || "" });
    } catch { /* ignore */ } finally {
      setCanceling(false);
    }
  };

  return h(
    "div",
    { className: "dsh-agy-card", "data-status": cardStatus },
    h(
      "div",
      {
        className: "dsh-agy-card-head",
        onClick: () => setExpanded((v) => !v),
      },
      h(
        "div",
        { className: "dsh-agy-card-left" },
        h(AntigravityEmblem, { size: 14, spin: cardStatus === "running", spectral: cardStatus === "running" }),
        h("span", { className: "dsh-agy-card-title" }, title),
        taskData?.model ? h("span", { className: "dsh-agy-badge" }, taskData.model) : null,
        h("span", { className: "dsh-agy-card-summary", title: summaryText }, summaryText)
      ),
      h(
        "div",
        { className: "dsh-agy-card-right" },
        taskData?.duration_seconds !== undefined ? h("span", null, formatDuration(taskData.duration_seconds)) : null,
        !usageView.missing
          ? h("span", { "data-tool-card-tokens": "true", title: usageView.tooltip }, usageView.inlineText)
          : (done && !isRunning && !isQueued ? h("span", { "data-tool-card-tokens": "true", title: usageView.tooltip }, "Token -") : null),
        taskData?.total_steps > 0 ? h("span", null, `${taskData.total_steps} 步`) : null,
        h("span", isWaitingQuestion ? { className: "dsh-agy-status-pill waiting" } : null, statusBadgeText(status, isRunning, isWaitingQuestion)),
        (isRunning || isQueued) && (taskData?.task_id || sessionId)
          ? h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn danger",
                disabled: canceling,
                onClick: onCancel,
              },
              canceling ? "中止中" : "中止"
            )
          : null,
        h("span", null, expanded ? "▾" : "▸")
      )
    ),
    renderActivityRows(steps, {
      taskId: selectedTaskId,
      openFile,
      onToggleStepDiff: stepDiffs.toggleStepDiff,
      expandedSteps: stepDiffs.expandedSteps,
      stepDiffCache: stepDiffs.stepDiffCache,
      stepLoadingMap: stepDiffs.stepLoadingMap,
      stepErrorMap: stepDiffs.stepErrorMap,
      diffWrap: stepDiffs.diffWrap,
      onToggleDiffWrap: stepDiffs.toggleDiffWrap,
      limit: 6,
      showAll: showAllSteps,
      onToggleAll: () => setShowAllSteps((v) => !v),
    }),
    renderFileChangesBar(fileChanges, { selectedKey: selectedDiffKey, onSelectFile: toggleFileDiff }),
    selectedDiffKey
      ? h(FileDiffViewer, {
          diffEntry: selectedDiffEntry,
          fallbackMeta: selectedFallbackMeta,
          loading: diffLoading && !selectedDiffEntry,
          error: diffError,
          openFile,
          wrap: stepDiffs.diffWrap,
          onToggleWrap: stepDiffs.toggleDiffWrap,
          onClose: () => {
            setSelectedDiffKey("");
            setDiffError("");
          },
        })
      : null,
    expanded
      ? h(
          "div",
          { className: "dsh-agy-card-body" },
          taskData ? renderTaskUsageDetailBlock(taskData) : null,
          taskData?.job_id
            ? h("div", { className: "dsh-agy-toggle-sub" }, `宿主后台任务：${taskData.job_id}${taskData.notification_mode ? ` (${taskData.notification_mode})` : ""}`)
            : null,
          (taskData?.fallback_reason || parsed?.fallback_reason)
            ? h("div", { className: "dsh-agy-toggle-sub" }, `已降级为阻塞等待：${taskData?.fallback_message || parsed?.fallback_message || taskData?.fallback_reason || parsed?.fallback_reason}`)
            : null,
          Array.isArray(taskData?.attached_files) && taskData.attached_files.length > 0
            ? h(
                "div",
                { className: "dsh-agy-toggle-sub" },
                `已透传 ${taskData.attached_files.length} 个附件：` +
                  taskData.attached_files.map((f) => f.name).join("、")
              )
            : null,
          taskData?.truncated_by_timeout
            ? h("div", { className: "dsh-agy-toggle-sub" }, "提示：被超时截断，结果不完整；已保留部分输出、步骤与用量。")
            : null,
          taskData?.model_fallback?.reason
            ? h("div", { className: "dsh-agy-toggle-sub" }, `模型回落：${taskData.model_fallback.reason}`)
            : null,
          taskData?.error
            ? h(
                "div",
                { className: "dsh-agy-err" },
                taskData.error,
                taskData.hint ? ` · ${taskData.hint}` : ""
              )
            : null,
          taskData?.response
            ? h("pre", { className: "dsh-agy-pre" }, taskData.response)
            : !taskData && rawOutput
            ? h("pre", { className: "dsh-agy-pre" }, rawOutput)
            : null,
          taskData?.full_output_path && typeof openFile === "function"
            ? h(
                "div",
                { className: "dsh-agy-foot" },
                h("span", null, `完整日志：${taskData.full_output_path}`),
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-agy-mini-btn",
                    onClick: () => openFile(taskData.full_output_path),
                  },
                  "查看完整日志"
                )
              )
            : null
        )
      : null
  );
}
