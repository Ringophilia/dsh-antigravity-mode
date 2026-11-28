function resolveLatestActiveTask(activeTasks) {
  if (!Array.isArray(activeTasks) || activeTasks.length === 0) return null;
  const running = activeTasks.filter((t) => t && t.status === "running");
  if (running.length > 0) {
    const withStarted = running.filter((t) => Boolean(t.started_at) || t.started_seq !== undefined);
    if (withStarted.length > 0) {
      return [...withStarted].sort((a, b) => {
        const seqDiff = Number(b.started_seq || 0) - Number(a.started_seq || 0);
        if (seqDiff !== 0) return seqDiff;
        const startDiff = String(b.started_at || b.created_at || "").localeCompare(String(a.started_at || a.created_at || ""));
        if (startDiff !== 0) return startDiff;
        return String(b.created_at || "").localeCompare(String(a.created_at || ""));
      })[0];
    }
    return running[0];
  }
  const queued = activeTasks.filter((t) => t && t.status === "queued");
  return queued[0] || activeTasks[0] || null;
}

function AntigravityModeDock({ sessionId, sessions, openDashboard, openTasksPage }) {
  ensureStylesInjected();
  const snap = react.useSyncExternalStore(
    (cb) => (sessions?.list?.subscribe ? sessions.list.subscribe(cb) : () => {}),
    () => (sessions?.list?.getSnapshot ? sessions.list.getSnapshot() : { byId: {} })
  );
  const active = snap?.byId?.[sessionId]?.projectionValues?.agentPreset === "antigravity";

  const [state, setState] = react.useState(() => agyStateBus.get(sessionId));
  const [canceling, setCanceling] = react.useState(false);
  const [purgeBusy, setPurgeBusy] = react.useState(false);
  const [showLastSteps, setShowLastSteps] = react.useState(false);
  const [pinnedTaskId, setPinnedTaskId] = react.useState(null);
  const [switcherCollapsed, setSwitcherCollapsed] = react.useState(false);
  const [selectedDiffKey, setSelectedDiffKey] = react.useState("");
  const [diffCache, setDiffCache] = react.useState({});
  const [diffLoading, setDiffLoading] = react.useState(false);
  const [diffError, setDiffError] = react.useState("");

  react.useEffect(() => {
    setPinnedTaskId(null);
    setSelectedDiffKey("");
    setDiffError("");
  }, [sessionId]);

  react.useEffect(() => {
    if (!active) return;
    if (sessionId) agyStateBus.setActiveSessionId(sessionId);
    setState(agyStateBus.get(sessionId));
    const unsub = agyStateBus.subscribe(sessionId, (next) => setState(next));
    void agyStateBus.load(sessionId, false, { lightweight: true }).catch(() => {});
    return unsub;
  }, [active, sessionId]);

  const activeTasks = Array.isArray(state?.activeTasks)
    ? state.activeTasks
    : (state?.activeTask ? [state.activeTask] : []);
  const runningTasks = activeTasks.filter((t) => t && t.status === "running");
  const queuedTasks = activeTasks.filter((t) => t && t.status === "queued");
  const anyRunning = runningTasks.length > 0;
  const hasActiveOrQueued = runningTasks.length > 0 || queuedTasks.length > 0;
  const activeTaskIdsKey = activeTasks.map((t) => (t ? `${t.task_id}:${t.status}` : "")).join(",");

  react.useEffect(() => {
    if (!state || !pinnedTaskId) return;
    const stillActive = activeTasks.some(
      (t) => t && t.task_id === pinnedTaskId && (t.status === "running" || t.status === "queued")
    );
    if (!stillActive) setPinnedTaskId(null);
  }, [state, pinnedTaskId, activeTaskIdsKey]);

  const pinnedTask = pinnedTaskId
    ? activeTasks.find((t) => t && t.task_id === pinnedTaskId && (t.status === "running" || t.status === "queued")) || null
    : null;
  const latestTask = resolveLatestActiveTask(activeTasks);
  const selectedTask = pinnedTask || latestTask || state?.activeTask || null;
  const isPinned = Boolean(pinnedTask);
  const selectedTaskId = selectedTask?.task_id || "";
  const isSelectedRunning = selectedTask?.status === "running";
  const isSelectedQueued = selectedTask?.status === "queued";
  const isSelectedActive = isSelectedRunning || isSelectedQueued;
  const selectedPendingQuestion = isSelectedRunning ? (selectedTask?.pending_question || null) : null;

  react.useEffect(() => {
    setSelectedDiffKey("");
    setDiffError("");
  }, [selectedTaskId]);

  const stepTargetTaskId = isSelectedActive ? selectedTaskId : (state?.lastTask?.task_id || "");
  const stepDiffs = useTaskStepDiffs(stepTargetTaskId, isSelectedRunning);

  react.useEffect(() => {
    if (!active) return;
    const ms = hasActiveOrQueued ? 1200 : 2000;
    const iv = safeInterval(() => {
      void agyStateBus.load(sessionId, true, { lightweight: true }).catch(() => {});
    }, ms);
    return () => clearInterval(iv);
  }, [active, hasActiveOrQueued, sessionId]);

  if (!active) return null;

  const cfg = state?.effective || {};
  const purgeCfg = resolvePurgeState(state);
  const purgeEnabled = purgeCfg.enabled;
  const purgeLevel = purgeCfg.level;
  const modelText = formatTriggerSummary(state);
  const quotaText = formatQuotaSummaryLine(state?.quota, cfg.modelFamily);
  const stepInfo = formatActivityLine(selectedTask?.last_step);
  const stepText = stepInfo.plain || selectedTask?.prompt_preview || "";
  const elapsedSec = isSelectedActive && selectedTask?.created_at
    ? taskElapsedSeconds(selectedTask)
    : null;
  const selectedSteps = isSelectedRunning && Array.isArray(selectedTask?.recent_steps) ? selectedTask.recent_steps : [];
  const selectedFileChanges = isSelectedActive && Array.isArray(selectedTask?.file_changes) ? selectedTask.file_changes : [];
  const lastTaskSteps = !isSelectedActive && Array.isArray(state?.lastTask?.recent_steps) ? state.lastTask.recent_steps : [];
  const lastTaskFileChanges = !isSelectedActive && Array.isArray(state?.lastTask?.file_changes) ? state.lastTask.file_changes : [];
  const concurrencyLimit = Math.max(1, Number(state?.concurrency?.limit || cfg.maxConcurrentTasks || 3));
  const runningCount = Math.max(runningTasks.length, Number(state?.concurrency?.running || 0));
  const queuedCount = Math.max(queuedTasks.length, Number(state?.concurrency?.queued || 0));
  const concurrencyText = queuedCount > 0
    ? `并发 ${runningCount}/${concurrencyLimit} · 排队 ${queuedCount}`
    : `并发 ${runningCount}/${concurrencyLimit}`;
  const concurrencyTitle = queuedCount > 0
    ? `当前运行 ${runningCount} / 上限 ${concurrencyLimit}，排队中 ${queuedCount}`
    : runningCount > 0
    ? `当前运行 ${runningCount} / 上限 ${concurrencyLimit}`
    : `当前空闲，单会话并发上限 ${concurrencyLimit}`;

  const patchPurge = async (purgePatch) => {
    setPurgeBusy(true);
    try {
      await agyStateBus.mutate(sessionId, "updateConfig", {
        scope: "session",
        patch: { purge: purgePatch },
      });
    } catch { /* ignore */ } finally {
      setPurgeBusy(false);
    }
  };

  const onCancel = async () => {
    if (!selectedTask?.task_id) return;
    setCanceling(true);
    try {
      await agyStateBus.mutate(sessionId, "cancelTask", { taskId: selectedTask.task_id });
    } catch { /* ignore */ } finally {
      setCanceling(false);
    }
  };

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
    const tid = stepTargetTaskId;
    if (!tid) {
      setDiffError("当前任务尚未生成标识");
      return;
    }
    const cacheKey = `${tid}::${key}`;
    if (!isSelectedRunning && diffCache[cacheKey]) return;
    setDiffLoading(true);
    try {
      const res = await agyApi("readDiff", { taskId: tid, filePath: fc.path || fc.rel_path || fc.name });
      if (res && res.file) {
        setDiffCache((prev) => ({ ...prev, [cacheKey]: res.file }));
      }
    } catch (err) {
      setDiffError(err && err.message ? err.message : String(err));
    } finally {
      setDiffLoading(false);
    }
  };

  const shownFileChanges = isSelectedActive ? selectedFileChanges : (showLastSteps ? lastTaskFileChanges : []);
  const activeDiffCacheKey = selectedDiffKey && stepTargetTaskId ? `${stepTargetTaskId}::${selectedDiffKey}` : "";
  const selectedDiffEntry = activeDiffCacheKey ? (diffCache[activeDiffCacheKey] || null) : null;
  const selectedFallbackMeta = selectedDiffKey
    ? (shownFileChanges.find((fc) => fileChangeKey(fc) === selectedDiffKey) || { path: selectedDiffKey, rel_path: selectedDiffKey })
    : null;

  return h(
    "div",
    {
      className: "dsh-agy-mode-dock",
      "data-busy": anyRunning ? "true" : "false",
      "data-purge-enabled": purgeEnabled ? "true" : "false",
      "data-purge-level": purgeLevel,
      "data-selected-task": selectedTaskId || "",
      "data-pinned-task": pinnedTask ? pinnedTask.task_id : "",
    },
    h(
      "div",
      { className: "dsh-agy-dock-main" },
      h(
        "div",
        { className: "dsh-agy-dock-left" },
        h(AntigravityEmblem, { size: 15, spin: anyRunning, spectral: true }),
        h("span", { className: "dsh-agy-dock-brand" }, "Antigravity"),
        h("span", { className: "dsh-agy-dock-chip dsh-agy-dock-model", "data-agy-model-chip": "true", title: modelText }, modelText),
        h(
          "span",
          {
            className: "dsh-agy-dock-chip dsh-agy-dock-concurrency" + (queuedCount > 0 ? " warn" : runningCount > 0 ? " busy" : " idle"),
            "data-agy-concurrency": "true",
            "data-running": String(runningCount),
            "data-queued": String(queuedCount),
            "data-limit": String(concurrencyLimit),
            title: concurrencyTitle,
          },
          concurrencyText
        ),
        cfg.strictDelegation ? h("span", { className: "dsh-agy-dock-chip warn dsh-agy-dock-strict" }, "严格委派") : null,
        selectedPendingQuestion ? h("span", { className: "dsh-agy-dock-chip warn", "data-agy-dock-waiting": "true" }, "等待回答") : null,
        isSelectedActive
          ? h(
              "span",
              { className: "dsh-agy-dock-ticker", "data-agy-dock-ticker": "true", title: stepText },
              isSelectedQueued
                ? `排队中 · 第 ${selectedTask.queue_position || 1} 位 · ${formatShortTaskId(selectedTaskId)}${stepText ? ` · ${stepText}` : ""}`
                : selectedPendingQuestion
                ? `等待你回答 · ${formatShortTaskId(selectedTaskId)} · 共 ${selectedPendingQuestion.count || 1} 题`
                : `执行中 · ${formatShortTaskId(selectedTaskId)}${selectedTask?.total_steps ? ` · 第 ${selectedTask.total_steps} 步` : ""}${stepText ? ` · ${stepText}` : ""}`
            )
          : null
      ),
      h(
        "div",
        { className: "dsh-agy-dock-right" },
        h(
          "div",
          { className: "dsh-agy-purge-bar", role: "group", "aria-label": "脱敏开关与等级" },
          h(
            "button",
            {
              type: "button",
              className: "dsh-agy-purge-toggle " + (purgeEnabled ? "on" : "off"),
              "data-purge-toggle": "dock",
              "aria-pressed": String(purgeEnabled),
              disabled: purgeBusy,
              title: purgeEnabled
                ? `已开启脱敏（等级 ${purgeLevel}），点击切换为未脱敏直通`
                : "当前未脱敏（默认单任务直转，不做实体替换与拆分），点击开启脱敏",
              onClick: () => patchPurge({ enabled: !purgeEnabled }),
            },
            purgeEnabled ? `已脱敏 · ${purgeLevel}` : "未脱敏"
          ),
          h(
            "div",
            { className: "dsh-agy-purge-levels" + (purgeEnabled ? "" : " disabled"), role: "group", "aria-label": "脱敏等级" },
            PURGE_LEVEL_CHOICES.map((lv) =>
              h(
                "button",
                {
                  key: lv.id,
                  type: "button",
                  className: "dsh-agy-purge-lvl" + (purgeLevel === lv.id ? " selected" : ""),
                  "data-purge-level-btn": lv.id,
                  "aria-pressed": String(purgeEnabled && purgeLevel === lv.id),
                  "aria-disabled": String(!purgeEnabled),
                  disabled: purgeBusy || !purgeEnabled,
                  title: purgeEnabled ? `${lv.id} · ${lv.desc}` : "未脱敏：请先开启脱敏后再选择等级",
                  onClick: () => {
                    if (!purgeEnabled || purgeBusy) return undefined;
                    return patchPurge({ level: lv.id });
                  },
                },
                lv.label
              )
            )
          )
        ),
        isSelectedRunning && elapsedSec !== null ? h("span", { className: "dsh-agy-dock-meta dsh-agy-dock-elapsed" }, formatDuration(elapsedSec)) : null,
        !isSelectedActive && quotaText ? h("span", { className: "dsh-agy-dock-meta dsh-agy-dock-quota", title: quotaText }, quotaText) : null,
        !isSelectedActive && lastTaskSteps.length > 0
          ? h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn dsh-agy-dock-last-steps" + (showLastSteps ? " active" : ""),
                onClick: () => setShowLastSteps((v) => !v),
              },
              showLastSteps ? "收起步骤" : `上次步骤 (${lastTaskSteps.length})`
            )
          : null,
        isSelectedActive
          ? h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn danger dsh-agy-dock-cancel",
                "data-cancel-task": selectedTaskId,
                disabled: canceling,
                onClick: onCancel,
              },
              canceling ? "中止中" : (isSelectedQueued ? "取消排队" : "中止")
            )
          : openDashboard
          ? h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn dsh-agy-dock-console",
                onClick: openDashboard,
              },
              "控制台"
            )
          : null
      )
    ),
    activeTasks.length > 1
      ? h(
          "div",
          { className: "dsh-agy-dock-switcher", "data-agy-task-switcher": "true" },
          switcherCollapsed && activeTasks.length >= 4
            ? h(
                "span",
                { className: "dsh-agy-dock-switcher-summary" },
                `已折叠 ${activeTasks.length} 个并发/排队任务 · 当前 ${formatShortTaskId(selectedTaskId)} (${formatTaskModelShort(selectedTask)})`
              )
            : h(
                "div",
                { className: "dsh-agy-task-tabs", role: "tablist", "aria-label": "并发与排队任务切换" },
                activeTasks.map((t) => {
                  const isSel = t.task_id === selectedTaskId;
                  const stepsCount = Number(t.total_steps || (Array.isArray(t.recent_steps) ? t.recent_steps.length : 0));
                  const stLabel = t.status === "queued"
                    ? `排队#${t.queue_position || 1}`
                    : t.pending_question
                    ? "等待回答"
                    : "运行";
                  return h(
                    "button",
                    {
                      key: t.task_id,
                      type: "button",
                      role: "tab",
                      className: "dsh-agy-task-tab" + (isSel ? " selected" : ""),
                      "data-task-switch": t.task_id,
                      "data-status": t.status,
                      "aria-selected": String(isSel),
                      "aria-pressed": String(isSel),
                      title: `${t.task_id} · ${formatTaskModelShort(t)} · ${t.prompt_preview || ""}`,
                      onClick: () => setPinnedTaskId(t.task_id),
                    },
                    h("span", { className: "dsh-agy-dot " + (t.status === "queued" ? "queued" : "busy") }),
                    h("span", null, stLabel),
                    h("span", { className: "dsh-agy-task-tab-model" }, formatTaskModelShort(t)),
                    h("span", { className: "dsh-agy-task-tab-meta" }, formatDuration(taskElapsedSeconds(t))),
                    h("span", { className: "dsh-agy-task-tab-meta" }, `${stepsCount}步`),
                    h("span", { className: "dsh-agy-task-tab-id" }, formatShortTaskId(t.task_id))
                  );
                })
              ),
          h(
            "div",
            { className: "dsh-agy-dock-switcher-actions" },
            isPinned
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-agy-mini-btn active",
                    "data-agy-follow-latest": "true",
                    onClick: () => setPinnedTaskId(null),
                  },
                  "跟随最新"
                )
              : null,
            activeTasks.length >= 4
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-agy-mini-btn",
                    "data-agy-switcher-collapse": "true",
                    onClick: () => setSwitcherCollapsed((v) => !v),
                  },
                  switcherCollapsed ? `展开 (${activeTasks.length})` : "折叠"
                )
              : null,
            openTasksPage && selectedTaskId
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-agy-mini-btn",
                    "data-agy-open-task-detail": "true",
                    onClick: () => openTasksPage(selectedTaskId),
                  },
                  "详情"
                )
              : null
          )
        )
      : null,
    selectedPendingQuestion
      ? (selectedPendingQuestion.channel === "native"
        ? h(
            "div",
            { className: "dsh-agy-dock-question-hint", "data-agy-question-hint": "native" },
            `Antigravity 正在等待你的直接回答（${selectedPendingQuestion.count || 1} 题），请在下方问答卡片作答`
          )
        : h(AntigravityQuestionCard, {
            pendingQuestion: selectedPendingQuestion,
            sessionId,
            compact: true,
          }))
      : null,
    isSelectedRunning && selectedSteps.length > 0
      ? h(
          "div",
          { className: "dsh-agy-dock-steps" },
          renderActivityRows(selectedSteps, {
            limit: 4,
            taskId: selectedTaskId,
            onToggleStepDiff: stepDiffs.toggleStepDiff,
            expandedSteps: stepDiffs.expandedSteps,
            stepDiffCache: stepDiffs.stepDiffCache,
            stepLoadingMap: stepDiffs.stepLoadingMap,
            stepErrorMap: stepDiffs.stepErrorMap,
            diffWrap: stepDiffs.diffWrap,
            onToggleDiffWrap: stepDiffs.toggleDiffWrap,
          })
        )
      : isSelectedQueued
      ? h(
          "div",
          { className: "dsh-agy-dock-steps" },
          h(
            "div",
            { className: "dsh-agy-toggle-sub" },
            `排队中 · 第 ${selectedTask.queue_position || 1} 位 · ${selectedTask.queued_reason === "file_conflict" ? "等待同文件任务释放后自动启动" : "等待并发槽位空闲后自动启动"}`
          )
        )
      : !isSelectedActive && showLastSteps && lastTaskSteps.length > 0
      ? h(
          "div",
          { className: "dsh-agy-dock-steps" },
          renderActivityRows(lastTaskSteps, {
            limit: 6,
            taskId: state?.lastTask?.task_id || "",
            onToggleStepDiff: stepDiffs.toggleStepDiff,
            expandedSteps: stepDiffs.expandedSteps,
            stepDiffCache: stepDiffs.stepDiffCache,
            stepLoadingMap: stepDiffs.stepLoadingMap,
            stepErrorMap: stepDiffs.stepErrorMap,
            diffWrap: stepDiffs.diffWrap,
            onToggleDiffWrap: stepDiffs.toggleDiffWrap,
          })
        )
      : null,
    shownFileChanges.length > 0
      ? h(
          "div",
          { className: "dsh-agy-dock-file-wrap" },
          renderFileChangesBar(shownFileChanges, { selectedKey: selectedDiffKey, onSelectFile: toggleFileDiff }),
          selectedDiffKey
            ? h(FileDiffViewer, {
                diffEntry: selectedDiffEntry,
                fallbackMeta: selectedFallbackMeta,
                loading: diffLoading && !selectedDiffEntry,
                error: diffError,
                wrap: stepDiffs.diffWrap,
                onToggleWrap: stepDiffs.toggleDiffWrap,
                onClose: () => {
                  setSelectedDiffKey("");
                  setDiffError("");
                },
              })
            : null
        )
      : null
  );
}
