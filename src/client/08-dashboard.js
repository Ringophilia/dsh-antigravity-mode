const WAIT_CHOICES = [60, 180, 300];
const CONCURRENCY_CHOICES = [1, 2, 3, 4, 6];

function AntigravityDashboard({ openNewAntigravitySession, openTasksPage }) {
  ensureStylesInjected();
  const [activeSessionId, setActiveSessionId] = react.useState(() => agyStateBus.getActiveSessionId());
  const targetSessionId = activeSessionId || "";
  const [data, setData] = react.useState(() => agyStateBus.get(targetSessionId));
  const [busy, setBusy] = react.useState(false);
  const [error, setError] = react.useState("");
  const [tab, setTab] = react.useState("policy");
  const [statusFilter, setStatusFilter] = react.useState("all");
  const [expandedTaskId, setExpandedTaskId] = react.useState(null);
  const [logCache, setLogCache] = react.useState({});
  const [selectedDiffByTask, setSelectedDiffByTask] = react.useState({});
  const [diffCache, setDiffCache] = react.useState({});
  const [diffLoadingKey, setDiffLoadingKey] = react.useState("");
  const [diffErrors, setDiffErrors] = react.useState({});
  const [expandedStepsByTask, setExpandedStepsByTask] = react.useState({});
  const [stepDiffCache, setStepDiffCache] = react.useState({});
  const [stepLoadingMap, setStepLoadingMap] = react.useState({});
  const [stepErrorMap, setStepErrorMap] = react.useState({});
  const [proxyInput, setProxyInput] = react.useState("");
  const [copiedMsg, setCopiedMsg] = react.useState("");
  const [purgeScope, setPurgeScope] = react.useState("session");

  react.useEffect(() => agyStateBus.subscribeActiveSession((sid) => setActiveSessionId(sid)), []);

  const loadDashboard = react.useCallback(async (force = true, opts = {}) => {
    try {
      const next = await agyStateBus.loadDashboard(targetSessionId, force, opts);
      setData(next);
      if (next?.defaults) setProxyInput(next.defaults.proxyUrl || "");
      setError("");
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    }
  }, [targetSessionId]);

  react.useEffect(() => {
    const cached = agyStateBus.get(targetSessionId);
    if (cached) {
      setData(cached);
      if (cached.defaults) setProxyInput(cached.defaults.proxyUrl || "");
    }
    const unsub = agyStateBus.subscribe(targetSessionId, (next) => {
      if (!next) return;
      setData(next);
      if (next.defaults) setProxyInput(next.defaults.proxyUrl || "");
    });
    void loadDashboard(true);
    return unsub;
  }, [targetSessionId, loadDashboard]);

  const tasks = Array.isArray(data?.recentTasks) ? data.recentTasks : [];
  const listedLive = tasks.filter((t) => t && (t.status === "running" || t.status === "queued"));
  const runningTasks = listedLive.length > 0
    ? listedLive
    : (Array.isArray(data?.activeTasks) && data.activeTasks.length > 0
      ? data.activeTasks
      : (data?.activeTask && (data.activeTask.status === "running" || data.activeTask.status === "queued") ? [data.activeTask] : []));
  const hasRunning = runningTasks.length > 0;

  react.useEffect(() => {
    const ms = hasRunning ? 1500 : 2500;
    const iv = safeInterval(() => {
      void loadDashboard(true, { lightweight: true });
    }, ms);
    return () => clearInterval(iv);
  }, [hasRunning, loadDashboard]);

  const refreshAll = async () => {
    setBusy(true);
    setError("");
    try {
      const next = await agyStateBus.mutate(targetSessionId, "refreshAll", {});
      setData(next);
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const patchGlobal = async (patch) => {
    setBusy(true);
    setError("");
    try {
      const next = await agyStateBus.mutate(targetSessionId, "updateConfig", {
        scope: "global",
        patch,
        includeTasks: true,
      });
      setData(next);
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const effectivePurgeScope = targetSessionId ? purgeScope : "global";
  const shownPurgeCfg = effectivePurgeScope === "global"
    ? resolvePurgeState({ purge: data?.defaults?.purge })
    : resolvePurgeState(data);

  const patchPurge = async (purgePatch, explicitScope = effectivePurgeScope) => {
    setBusy(true);
    setError("");
    try {
      const targetScope = explicitScope === "global" || !targetSessionId ? "global" : "session";
      const next = await agyStateBus.mutate(targetSessionId, "updateConfig", {
        scope: targetScope,
        patch: { purge: purgePatch },
        includeTasks: true,
      });
      setData(next);
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cancelTask = async (taskId) => {
    setBusy(true);
    try {
      const next = await agyStateBus.mutate(targetSessionId, "cancelTask", { taskId, includeTasks: true });
      setData(next);
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadFullLog = async (taskId) => {
    try {
      const res = await agyApi("readOutput", { taskId, maxChars: 60000 });
      setLogCache((prev) => ({ ...prev, [taskId]: res }));
    } catch (err) {
      setLogCache((prev) => ({
        ...prev,
        [taskId]: { ok: false, error: err && err.message ? err.message : String(err) },
      }));
    }
  };

  const closeTaskFileDiff = (taskId) => {
    setSelectedDiffByTask((prev) => {
      if (!prev[taskId]) return prev;
      const next = Object.assign({}, prev);
      delete next[taskId];
      return next;
    });
    setDiffErrors((prev) => {
      if (!prev[taskId]) return prev;
      const next = Object.assign({}, prev);
      delete next[taskId];
      return next;
    });
  };

  const toggleTaskFileDiff = async (task, fc) => {
    const taskId = task?.task_id || "";
    const key = fileChangeKey(fc);
    if (!taskId || !key) return;
    if (selectedDiffByTask[taskId] === key) {
      closeTaskFileDiff(taskId);
      return;
    }
    setSelectedDiffByTask((prev) => ({ ...prev, [taskId]: key }));
    setDiffErrors((prev) => {
      if (!prev[taskId]) return prev;
      const next = Object.assign({}, prev);
      delete next[taskId];
      return next;
    });
    const cacheKey = `${taskId}::${key}`;
    if (task.status !== "running" && diffCache[cacheKey]) return;
    setDiffLoadingKey(cacheKey);
    try {
      const res = await agyApi("readDiff", { taskId, filePath: fc.path || fc.rel_path || fc.name });
      if (res && res.file) {
        setDiffCache((prev) => ({ ...prev, [cacheKey]: res.file }));
      }
    } catch (err) {
      setDiffErrors((prev) => ({ ...prev, [taskId]: err && err.message ? err.message : String(err) }));
    } finally {
      setDiffLoadingKey((cur) => (cur === cacheKey ? "" : cur));
    }
  };

  const toggleTaskStepDiff = async (task, step) => {
    const taskId = task?.task_id || "";
    const idx = Number(step?.step_index);
    if (!taskId || !Number.isInteger(idx)) return;
    const isOpen = Boolean(expandedStepsByTask[taskId]?.[idx]);
    setExpandedStepsByTask((prev) => {
      const cur = Object.assign({}, prev[taskId] || {});
      if (isOpen) delete cur[idx];
      else cur[idx] = true;
      return Object.assign({}, prev, { [taskId]: cur });
    });
    if (isOpen) return;
    const cacheKey = `${taskId}::${idx}`;
    if (task.status !== "running" && stepDiffCache[cacheKey] && (stepDiffCache[cacheKey].found || !step?.has_diff)) return;
    setStepLoadingMap((prev) => Object.assign({}, prev, { [cacheKey]: true }));
    try {
      const res = await agyApi("readStepDiff", { taskId, stepIndex: idx });
      setStepDiffCache((prev) => Object.assign({}, prev, {
        [cacheKey]: { found: Boolean(res && res.found && res.step), step: res?.step || null },
      }));
    } catch (err) {
      setStepErrorMap((prev) => Object.assign({}, prev, { [cacheKey]: err && err.message ? err.message : String(err) }));
    } finally {
      setStepLoadingMap((prev) => {
        if (!prev[cacheKey]) return prev;
        const next = Object.assign({}, prev);
        delete next[cacheKey];
        return next;
      });
    }
  };

  const copyText = (text, label) => {
    if (!text) return;
    try {
      navigator.clipboard?.writeText(text);
      setCopiedMsg(`已复制 ${label}`);
      setTimeout(() => setCopiedMsg(""), 2000);
    } catch { /* ignore */ }
  };

  const defaults = data?.defaults || {
    modelFamily: "auto",
    modelSlug: "",
    effort: "",
    permissionMode: "yolo",
    strictDelegation: false,
    delegateResearch: true,
    interactiveQuestions: true,
    eventNotifications: true,
    maxConcurrentTasks: 3,
    defaultWaitSeconds: 180,
    autoClashProxy: true,
    proxyUrl: "",
  };
  const families = Array.isArray(data?.families) ? data.families : [];
  const currentFamily = resolveCurrentFamily(families, defaults);
  const isOrchSelected = isOrchestratorConfig(families, defaults);
  const supportsEffort = currentFamily
    ? Boolean(currentFamily.efforts && currentFamily.efforts.length > 0)
    : !defaults.modelFamily || defaults.modelFamily === "auto";
  const effortChoices = currentFamily && currentFamily.efforts.length > 0
    ? currentFamily.efforts.map((e) => ({ id: e.id, label: e.label, slug: e.slug }))
    : GENERIC_EFFORTS;
  const activeEffort = defaults.effort || (currentFamily?.defaultEffort || "");

  const quota = data?.quota;
  const stats = data?.globalStats || {
    totalTasks: 0,
    completed: 0,
    failed: 0,
    running: 0,
    canceled: 0,
    totalDurationSeconds: 0,
    tokens: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0, unclassified: 0 },
    usageCoverage: {
      hasUsage: false,
      tasksWithUsage: 0,
      tasksWithoutUsage: 0,
      partialTasks: 0,
      unsplitCumulativeTasks: 0,
      deltaTasks: 0,
      totalOnlyTasks: 0,
    },
  };
  const health = data?.health;
  const visibleTasks = statusFilter === "all"
    ? tasks
    : statusFilter === "failed"
    ? tasks.filter((t) => t.status === "failed" || t.status === "partial")
    : tasks.filter((t) => t.status === statusFilter);
  const vendorGroups = groupModelsByVendor(families);

  const selectFamily = (fam) => {
    if (!fam) {
      void patchGlobal({ modelFamily: "auto", modelSlug: "", effort: "" });
      return;
    }
    if (isOrchestratorFamily(fam)) {
      void patchGlobal(defaultOrchestratorPatchForFamily(fam, families, defaults));
      return;
    }
    if (fam.efforts.length > 0) {
      const eff = fam.efforts.find((e) => e.id === defaults.effort) || fam.efforts.find((e) => e.id === fam.defaultEffort) || fam.efforts[0];
      void patchGlobal({ modelFamily: fam.id, modelSlug: eff.slug, effort: eff.id });
    } else {
      void patchGlobal({ modelFamily: fam.id, modelSlug: fam.standaloneSlug || fam.id, effort: "" });
    }
  };

  return h(
    "div",
    { className: "dsh-agy-page" },
    h(
      "div",
      { className: "dsh-agy-wrap" },
      h(
        "div",
        { className: "dsh-agy-hero" },
        h(
          "div",
          { className: "dsh-agy-hero-id" },
          h(
            "div",
            { className: "dsh-agy-hero-icon" },
            h(AntigravityEmblem, { size: 22, spin: busy || stats.running > 0, spectral: true })
          ),
          h(
            "div",
            null,
            h("h2", { className: "dsh-agy-page-title" }, "Antigravity"),
            h(
              "div",
              { className: "dsh-agy-page-sub" },
              h("span", { className: "dsh-agy-dot" + (health ? (health.ok ? (stats.running > 0 ? " busy" : "") : " err") : "") }),
              health
                ? health.ok
                  ? h("span", null, `已连接 · agy ${health.agy_version || "?"} · 代理 ${health.effective_proxy || "直连"} · ${data?.rawModels?.length ?? 0} 个可用模型`)
                  : h("span", null, `CLI 异常：${health.error || "未知错误"}`)
                : h("span", null, "正在连接本机 Antigravity…")
            )
          )
        ),
        h(
          "div",
          { className: "dsh-agy-head-actions" },
          copiedMsg ? h("span", { className: "dsh-agy-badge" }, copiedMsg) : null,
          h(
            "button",
            { type: "button", className: "dsh-agy-mini-btn", disabled: busy, onClick: refreshAll },
            busy ? "同步中…" : "刷新状态与配额"
          ),
          openTasksPage
            ? h(
                "button",
                { type: "button", className: "dsh-agy-mini-btn", onClick: () => openTasksPage("") },
                "任务日志页"
              )
            : null,
          openNewAntigravitySession
            ? h(
                "button",
                { type: "button", className: "dsh-agy-primary-btn", onClick: openNewAntigravitySession },
                "新建 Antigravity 对话"
              )
            : null
        )
      ),
      error ? h("div", { className: "dsh-agy-err" }, error) : null,
      renderQuotaAndKpiSection({
        quota,
        sessionStats: data?.sessionStats || null,
        globalStats: stats,
        activeSessionId: targetSessionId,
        refreshing: busy,
      }),
      hasRunning
        ? renderLiveTasksSection({
            runningTasks,
            selectedDiffByTask,
            diffCache,
            diffLoadingKey,
            diffErrors,
            toggleTaskFileDiff,
            closeTaskFileDiff,
            expandedStepsByTask,
            stepDiffCache,
            stepLoadingMap,
            stepErrorMap,
            toggleTaskStepDiff,
            busy,
            cancelTask,
          })
        : null,
      h(
        "div",
        { className: "dsh-agy-tabs" },
        h(
          "button",
          { type: "button", className: "dsh-agy-tab" + (tab === "policy" ? " active" : ""), onClick: () => setTab("policy") },
          "模型与默认策略"
        ),
        h(
          "button",
          { type: "button", className: "dsh-agy-tab" + (tab === "tasks" ? " active" : ""), onClick: () => setTab("tasks") },
          `任务记录 (${tasks.length})`
        )
      ),
      tab === "policy"
        ? h(
            "div",
            { className: "dsh-agy-section" },
            renderPurgePolicySection({
              purgeCfg: shownPurgeCfg,
              purgeVault: data?.purgeVault,
              activeSessionId: targetSessionId,
              purgeScope: effectivePurgeScope,
              busy,
              onChangePurgeScope: setPurgeScope,
              onSavePurgeAsGlobal: () => patchPurge({ enabled: shownPurgeCfg.enabled, level: shownPurgeCfg.level }, "global"),
              onTogglePurge: () => patchPurge({ enabled: !shownPurgeCfg.enabled }),
              onSelectLevel: (level) => patchPurge({ level }),
            }),
            h(
              "section",
              { className: "dsh-agy-panel-card" },
              h("h3", null, "全局默认模型（新会话自动继承）"),
            h(
              "div",
              { className: "dsh-agy-model-grid" },
              h(
                "button",
                {
                  type: "button",
                  className: "dsh-agy-model-tile" + (!currentFamily ? " selected" : ""),
                  disabled: busy,
                  onClick: () => selectFamily(null),
                },
                h("span", { className: "dsh-agy-card-title" }, "自动（CLI 默认）"),
                h("span", { className: "dsh-agy-toggle-sub" }, "跟随本机 agy 默认路由")
              )
            ),
            vendorGroups.map((grp) =>
              h(
                "div",
                { key: grp.id, className: "dsh-agy-section" },
                h("span", { className: "dsh-agy-label" }, grp.title),
                h(
                  "div",
                  { className: "dsh-agy-model-grid" },
                  grp.items.map((fam) => {
                    const isSel = currentFamily && currentFamily.id === fam.id;
                    return h(
                      "button",
                      {
                        key: fam.id,
                        type: "button",
                        className: "dsh-agy-model-tile" + (isSel ? " selected" : ""),
                        disabled: busy,
                        onClick: () => selectFamily(fam),
                      },
                      h("span", { className: "dsh-agy-card-title" }, fam.name),
                      h(
                        "span",
                        { className: "dsh-agy-toggle-sub" },
                        isOrchestratorFamily(fam)
                          ? "自定义 Planner / Executor 强度"
                          : fam.efforts.length > 0
                          ? fam.efforts.map((e) => e.label).join(" / ")
                          : "固定推理策略"
                      )
                    );
                  })
                )
              )
            ),
            h(
              "div",
              { className: "dsh-agy-grid" },
              h(
                "div",
                { className: "dsh-agy-section" },
                h("span", { className: "dsh-agy-label" }, isOrchSelected ? "Orchestrator 规划 / 执行模型与强度" : "默认推理强度"),
                isOrchSelected
                  ? h(OrchestratorRolePicker, {
                      families,
                      cfg: defaults,
                      busy,
                      compact: false,
                      onChange: (p) => patchGlobal(p),
                    })
                  : supportsEffort
                  ? h(
                      "div",
                      { className: "dsh-agy-pills" },
                      effortChoices.map((c) =>
                        h(
                          "button",
                          {
                            key: c.id || "default",
                            type: "button",
                            className: "dsh-agy-pill" + (activeEffort === c.id ? " selected" : ""),
                            disabled: busy,
                            onClick: () => patchGlobal(c.slug ? { modelFamily: currentFamily.id, modelSlug: c.slug, effort: c.id } : { effort: c.id }),
                          },
                          c.label
                        )
                      )
                    )
                  : h("span", { className: "dsh-agy-toggle-sub" }, "当前模型内置固定推理策略，调用时自动省略 --effort。")
              ),
              h(
                "div",
                { className: "dsh-agy-section" },
                h("span", { className: "dsh-agy-label" }, "默认执行权限 & 显式/降级等待上限"),
                h(
                  "div",
                  { className: "dsh-agy-pills" },
                  PERMISSION_CHOICES.map((p) =>
                    h(
                      "button",
                      {
                        key: p.id,
                        type: "button",
                        className: "dsh-agy-pill" + (defaults.permissionMode === p.id ? " selected" : ""),
                        disabled: busy,
                        onClick: () => patchGlobal({ permissionMode: p.id }),
                      },
                      p.label
                    )
                  ),
                  WAIT_CHOICES.map((sec) =>
                    h(
                      "button",
                      {
                        key: `w-${sec}`,
                        type: "button",
                        className: "dsh-agy-pill" + (defaults.defaultWaitSeconds === sec ? " selected" : ""),
                        disabled: busy,
                        onClick: () => patchGlobal({ defaultWaitSeconds: sec }),
                      },
                      `等 ${sec}s`
                    )
                  )
                ),
                h("span", { className: "dsh-agy-label" }, "单会话最大并发任务数（超出自动排队）"),
                h(
                  "div",
                  { className: "dsh-agy-pills" },
                  CONCURRENCY_CHOICES.map((n) =>
                    h(
                      "button",
                      {
                        key: `c-${n}`,
                        type: "button",
                        className: "dsh-agy-pill" + ((defaults.maxConcurrentTasks || 3) === n ? " selected" : ""),
                        disabled: busy,
                        onClick: () => patchGlobal({ maxConcurrentTasks: n }),
                      },
                      `${n} 并发`
                    )
                  )
                )
              )
            ),
            h(
              "div",
              { className: "dsh-agy-grid" },
              h(
                "div",
                { className: "dsh-agy-toggle-row" },
                h(
                  "div",
                  { className: "dsh-agy-toggle-copy" },
                  h("span", null, "默认开启严格委派"),
                  h("span", { className: "dsh-agy-toggle-sub" }, "新会话默认禁用 DeepSeek 直接写改文件")
                ),
                h("button", {
                  type: "button",
                  role: "switch",
                  "aria-checked": String(Boolean(defaults.strictDelegation)),
                  className: "dsh-agy-switch",
                  disabled: busy,
                  onClick: () => patchGlobal({ strictDelegation: !defaults.strictDelegation }),
                })
              ),
              h(
                "div",
                { className: "dsh-agy-toggle-row" },
                h(
                  "div",
                  { className: "dsh-agy-toggle-copy" },
                  h("span", null, "默认开启研究委派"),
                  h("span", { className: "dsh-agy-toggle-sub" }, "新会话默认将研究、查资料、文档比对与多步检索交由 Antigravity，关闭后恢复本地联网检索")
                ),
                h("button", {
                  type: "button",
                  role: "switch",
                  "aria-checked": String(defaults.delegateResearch !== false),
                  "data-research-delegation-toggle": "dashboard",
                  className: "dsh-agy-switch",
                  disabled: busy,
                  onClick: () => patchGlobal({ delegateResearch: defaults.delegateResearch === false }),
                })
              ),
              h(
                "div",
                { className: "dsh-agy-toggle-row" },
                h(
                  "div",
                  { className: "dsh-agy-toggle-copy" },
                  h("span", null, "事件驱动完成通知"),
                  h("span", { className: "dsh-agy-toggle-sub" }, "开启后派发立即返回并在整棵进程树退出后自动通知；关闭则退回阻塞/轮询等待")
                ),
                h("button", {
                  type: "button",
                  role: "switch",
                  "aria-checked": String(defaults.eventNotifications !== false),
                  "data-event-notify-toggle": "dashboard",
                  className: "dsh-agy-switch",
                  disabled: busy,
                  onClick: () => patchGlobal({ eventNotifications: defaults.eventNotifications === false }),
                })
              ),
              h(
                "div",
                { className: "dsh-agy-toggle-row" },
                h(
                  "div",
                  { className: "dsh-agy-toggle-copy" },
                  h("span", null, "默认开启提问直达用户"),
                  h("span", { className: "dsh-agy-toggle-sub" }, "开启后 Antigravity 任务中的需求核对提问直接交给你作答，不经 DeepSeek 转述或代答")
                ),
                h("button", {
                  type: "button",
                  role: "switch",
                  "aria-checked": String(defaults.interactiveQuestions !== false),
                  "data-interactive-questions-toggle": "dashboard",
                  className: "dsh-agy-switch",
                  disabled: busy,
                  onClick: () => patchGlobal({ interactiveQuestions: defaults.interactiveQuestions === false }),
                })
              ),
              h(
                "div",
                { className: "dsh-agy-toggle-row" },
                h("input", {
                  type: "text",
                  className: "dsh-agy-input",
                  placeholder: "自定义代理 URL（留空自动探测 Clash/系统代理，填 off 关闭）",
                  value: proxyInput,
                  onChange: (e) => setProxyInput(e.target.value),
                }),
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-agy-mini-btn",
                    disabled: busy,
                    onClick: () => patchGlobal({ proxyUrl: proxyInput.trim() }),
                  },
                  "保存代理"
                )
              )
            )
            )
          )
        : renderTaskHistorySection({
            allTasks: tasks,
            visibleTasks,
            statusFilter,
            setStatusFilter,
            expandedTaskId,
            setExpandedTaskId,
            logCache,
            selectedDiffByTask,
            diffCache,
            diffLoadingKey,
            diffErrors,
            toggleTaskFileDiff,
            closeTaskFileDiff,
            expandedStepsByTask,
            stepDiffCache,
            stepLoadingMap,
            stepErrorMap,
            toggleTaskStepDiff,
            busy,
            cancelTask,
            loadFullLog,
            copyText,
            openTasksPage,
          })
    )
  );
}
