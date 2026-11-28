function computePopoverStyle(anchorEl) {
  if (!anchorEl) return { right: "16px", bottom: "72px" };
  const rect = anchorEl.getBoundingClientRect();
  const right = Math.max(12, Math.round(window.innerWidth - rect.right));
  const bottom = Math.max(12, Math.round(window.innerHeight - rect.top + 8));
  return { right: `${right}px`, bottom: `${bottom}px` };
}

function AntigravitySelector({ sessionId, sessions, openDashboard }) {
  ensureStylesInjected();
  const snap = react.useSyncExternalStore(
    (cb) => (sessions?.list?.subscribe ? sessions.list.subscribe(cb) : () => {}),
    () => (sessions?.list?.getSnapshot ? sessions.list.getSnapshot() : { byId: {} })
  );
  const presetId = snap?.byId?.[sessionId]?.projectionValues?.agentPreset;
  const active = presetId === "antigravity";

  const [open, setOpen] = react.useState(false);
  const [state, setState] = react.useState(() => agyStateBus.get(sessionId));
  const [scope, setScope] = react.useState("session");
  const [query, setQuery] = react.useState("");
  const [busy, setBusy] = react.useState(false);
  const [error, setError] = react.useState("");

  const rootRef = react.useRef(null);
  const popRef = react.useRef(null);

  const loadState = react.useCallback(async (force = false, opts = {}) => {
    try {
      const next = await agyStateBus.load(sessionId, force, opts);
      setState(next);
      setError(next.modelsError || "");
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    }
  }, [sessionId]);

  const activeTasks = Array.isArray(state?.activeTasks)
    ? state.activeTasks
    : (state?.activeTask ? [state.activeTask] : []);
  const runningCount = activeTasks.filter((t) => t && t.status === "running").length;
  const queuedCount = activeTasks.filter((t) => t && t.status === "queued").length;
  const isRunning = runningCount > 0 || state?.activeTask?.status === "running";
  const hasActiveOrQueued = runningCount > 0 || queuedCount > 0;

  react.useEffect(() => {
    if (!active) {
      setOpen(false);
      return undefined;
    }
    if (sessionId) agyStateBus.setActiveSessionId(sessionId);
    const unsub = agyStateBus.subscribe(sessionId, (next) => setState(next));
    void loadState(false, { lightweight: true });
    return unsub;
  }, [active, sessionId, loadState]);

  react.useEffect(() => {
    if (!open && !hasActiveOrQueued) return undefined;
    const ms = hasActiveOrQueued ? 1500 : 12000;
    const iv = safeInterval(() => {
      void loadState(true, { lightweight: true });
    }, ms);
    return () => clearInterval(iv);
  }, [open, hasActiveOrQueued, loadState]);

  react.useEffect(() => {
    if (!open) return undefined;
    const onDocDown = (ev) => {
      if (rootRef.current && rootRef.current.contains(ev.target)) return;
      if (popRef.current && popRef.current.contains(ev.target)) return;
      setOpen(false);
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!active) return null;

  const patchConfig = async (patch, targetScope = scope) => {
    setBusy(true);
    setError("");
    try {
      const next = await agyStateBus.mutate(sessionId, "updateConfig", { scope: targetScope, patch });
      setState(next);
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const refreshModels = async () => {
    setBusy(true);
    setError("");
    try {
      const next = await agyStateBus.mutate(sessionId, "refreshAll", {});
      setState(next);
      if (next.modelsError) setError(next.modelsError);
      else if (next.quota?.error) setError(next.quota.error);
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const resetConv = async () => {
    setBusy(true);
    try {
      const next = await agyStateBus.mutate(sessionId, "resetConversation", {});
      setState(next);
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cancelRunning = async (taskId) => {
    setBusy(true);
    try {
      const next = await agyStateBus.mutate(sessionId, "cancelTask", { taskId });
      setState(next);
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cfg = state?.effective || {
    modelFamily: "auto",
    modelSlug: "",
    effort: "",
    permissionMode: "yolo",
    strictDelegation: false,
    delegateResearch: true,
  };
  const families = Array.isArray(state?.families) ? state.families : [];
  const trimmedQ = query.trim().toLowerCase();
  const visibleFamilies = trimmedQ
    ? families.filter((f) => f.name.toLowerCase().includes(trimmedQ) || f.id.toLowerCase().includes(trimmedQ))
    : families;

  const currentFamily = resolveCurrentFamily(families, cfg);
  const isOrchSelected = isOrchestratorConfig(families, cfg);
  const supportsEffort = currentFamily
    ? Boolean(currentFamily.efforts && currentFamily.efforts.length > 0)
    : !cfg.modelFamily || cfg.modelFamily === "auto";
  const effortChoices = currentFamily && currentFamily.efforts.length > 0
    ? currentFamily.efforts.map((e) => ({ id: e.id, label: e.label, slug: e.slug }))
    : GENERIC_EFFORTS;
  const activeEffort = cfg.effort || (currentFamily?.defaultEffort || "");
  const purgeCfg = resolvePurgeState(state);
  const popoverPurgeCfg = scope === "global" && state?.defaults?.purge
    ? resolvePurgeState({ purge: state.defaults.purge })
    : purgeCfg;
  const summary = formatTriggerSummary(state);
  const quotaLine = formatQuotaSummaryLine(state?.quota, cfg.modelFamily);
  const sessStats = state?.sessionStats || null;
  const sessHasUsage = Boolean(
    sessStats?.usageCoverage?.hasUsage
    || (sessStats && sessStats.totalTasks > 0 && (Number(sessStats.tokens?.total || 0) > 0 || Number(sessStats.tokens?.cacheRead || 0) > 0 || Number(sessStats.tokens?.thinking || 0) > 0))
  );
  const sessTokText = sessHasUsage
    ? `本会话 ${formatTokens(sessStats.tokens.total)} tok${sessStats.usageCoverage?.partialTasks > 0 ? "（含部分）" : ""}${sessStats.usageCoverage?.unsplitCumulativeTasks > 0 ? "（含累计）" : ""}`
    : (sessStats && sessStats.totalTasks > 0 ? "本会话 Token -" : "");
  const sessTokTitle = sessHasUsage
    ? `当前会话实际处理量：输入 ${formatExactTokens(sessStats.tokens?.input)} + 输出 ${formatExactTokens(sessStats.tokens?.output)} = ${formatExactTokens(sessStats.tokens?.total)}（不含缓存命中 ${formatExactTokens(sessStats.tokens?.cacheRead)} 与思考 ${formatExactTokens(sessStats.tokens?.thinking)}）`
    : (sessStats && sessStats.totalTasks > 0 ? "当前会话任务暂无 Token 用量数据" : "");

  const selectFamily = (fam) => {
    if (!fam) {
      void patchConfig({ modelFamily: "auto", modelSlug: "", effort: "" });
      return;
    }
    if (isOrchestratorFamily(fam)) {
      void patchConfig(defaultOrchestratorPatchForFamily(fam, families, cfg));
      return;
    }
    if (fam.efforts.length > 0) {
      const wanted = fam.efforts.find((e) => e.id === cfg.effort)
        || fam.efforts.find((e) => e.id === fam.defaultEffort)
        || fam.efforts[0];
      void patchConfig({ modelFamily: fam.id, modelSlug: wanted.slug, effort: wanted.id });
    } else {
      void patchConfig({ modelFamily: fam.id, modelSlug: fam.standaloneSlug || fam.id, effort: "" });
    }
  };

  const selectEffort = (choice) => {
    if (choice.slug) {
      void patchConfig({ modelFamily: currentFamily.id, modelSlug: choice.slug, effort: choice.id });
    } else {
      void patchConfig({ effort: choice.id });
    }
  };

  const popover = open
    ? reactDom.createPortal(
        h(
          "div",
          {
            ref: popRef,
            className: "dsh-agy-popover",
            style: computePopoverStyle(rootRef.current),
            role: "dialog",
            "aria-label": "Antigravity 模式设置",
          },
          h(
            "div",
            { className: "dsh-agy-head" },
            h(
              "span",
              { className: "dsh-agy-title" },
              h(AntigravityEmblem, { size: 15, spin: isRunning, spectral: true }),
              h("span", null, "Antigravity 引擎")
            ),
            h(
              "div",
              { className: "dsh-agy-head-actions" },
              h(
                "button",
                {
                  type: "button",
                  className: "dsh-agy-mini-btn" + (scope === "session" ? " active" : ""),
                  onClick: () => setScope("session"),
                },
                "当前会话"
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "dsh-agy-mini-btn" + (scope === "global" ? " active" : ""),
                  onClick: () => setScope("global"),
                },
                "设为默认"
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "dsh-agy-mini-btn",
                  disabled: busy,
                  onClick: refreshModels,
                  title: "刷新模型和配额",
                },
                busy ? "…" : "刷新"
              )
            )
          ),
          quotaLine || sessTokText
            ? h(
                "div",
                { className: "dsh-agy-quota-strip" },
                h("span", null, quotaLine || "本机 Antigravity"),
                h("span", { "data-selector-session-tokens": "true", title: sessTokTitle }, sessTokText)
              )
            : null,
          error ? h("div", { className: "dsh-agy-err" }, error) : null,
          h(
            "div",
            { className: "dsh-agy-section" },
            h("span", { className: "dsh-agy-label" }, "Antigravity 模型"),
            families.length > 5
              ? h("input", {
                  type: "text",
                  className: "dsh-agy-search",
                  placeholder: "搜索模型…",
                  value: query,
                  onChange: (e) => setQuery(e.target.value),
                })
              : null,
            h(
              "div",
              { className: "dsh-agy-model-list" },
              h(
                "button",
                {
                  type: "button",
                  className: "dsh-agy-model-item" + (!currentFamily && !cfg.modelSlug ? " selected" : ""),
                  disabled: busy,
                  onClick: () => selectFamily(null),
                },
                h("span", null, "自动（CLI 默认模型）"),
                !currentFamily && !cfg.modelSlug ? h("span", null, "✓") : null
              ),
              visibleFamilies.map((fam) => {
                const isSel = currentFamily && currentFamily.id === fam.id;
                const badgeText = isOrchestratorFamily(fam) ? "双阶段编排" : (fam.efforts.length === 0 ? "固定策略" : "");
                return h(
                  "button",
                  {
                    key: fam.id,
                    type: "button",
                    className: "dsh-agy-model-item" + (isSel ? " selected" : ""),
                    disabled: busy,
                    onClick: () => selectFamily(fam),
                  },
                  h("span", null, fam.name),
                  isSel ? h("span", null, "✓") : badgeText ? h("span", { className: "dsh-agy-toggle-sub" }, badgeText) : null
                );
              })
            )
          ),
          h(
            "div",
            { className: "dsh-agy-section" },
            h("span", { className: "dsh-agy-label" }, isOrchSelected ? "Orchestrator 规划 / 执行模型与强度" : "推理强度（Effort）"),
            isOrchSelected
              ? h(OrchestratorRolePicker, {
                  families,
                  cfg,
                  busy,
                  compact: true,
                  onChange: (p) => patchConfig(p),
                })
              : supportsEffort
              ? h(
                  "div",
                  { className: "dsh-agy-pills" },
                  effortChoices.map((choice) => {
                    const isSel = activeEffort === choice.id;
                    return h(
                      "button",
                      {
                        key: choice.id || "default",
                        type: "button",
                        className: "dsh-agy-pill" + (isSel ? " selected" : ""),
                        disabled: busy,
                        onClick: () => selectEffort(choice),
                      },
                      choice.label
                    );
                  })
                )
              : h("div", { className: "dsh-agy-quota-strip" }, "内置固定推理策略（无需配置强度）")
          ),
          h(
            "div",
            { className: "dsh-agy-section" },
            h("span", { className: "dsh-agy-label" }, "Antigravity 执行权限"),
            h(
              "div",
              { className: "dsh-agy-pills" },
              PERMISSION_CHOICES.map((p) =>
                h(
                  "button",
                  {
                    key: p.id,
                    type: "button",
                    className: "dsh-agy-pill" + (cfg.permissionMode === p.id ? " selected" : ""),
                    disabled: busy,
                    onClick: () => patchConfig({ permissionMode: p.id }),
                  },
                  p.label
                )
              )
            )
          ),
          h(
            "div",
            { className: "dsh-agy-toggle-row" },
            h(
              "div",
              { className: "dsh-agy-toggle-copy" },
              h("span", null, "严格委派（禁用 DeepSeek 直接改文件）"),
              h("span", { className: "dsh-agy-toggle-sub" }, "保留只读核验，写/改文件必须由 Antigravity 执行")
            ),
            h("button", {
              type: "button",
              role: "switch",
              "aria-checked": String(Boolean(cfg.strictDelegation)),
              className: "dsh-agy-switch",
              disabled: busy,
              onClick: () => patchConfig({ strictDelegation: !cfg.strictDelegation }),
            })
          ),
          h(
            "div",
            { className: "dsh-agy-toggle-row" },
            h(
              "div",
              { className: "dsh-agy-toggle-copy" },
              h("span", null, "研究委派（研究与查资料默认交由 Antigravity）"),
              h("span", { className: "dsh-agy-toggle-sub" }, "开启时拦截本地联网检索并指引改用委派，仅保留只读核验；简单常识问答直接作答")
            ),
            h("button", {
              type: "button",
              role: "switch",
              "aria-checked": String(cfg.delegateResearch !== false),
              "data-research-delegation-toggle": "selector",
              className: "dsh-agy-switch",
              disabled: busy,
              onClick: () => patchConfig({ delegateResearch: cfg.delegateResearch === false }),
            })
          ),
          h(
            "div",
            { className: "dsh-agy-toggle-row" },
            h(
              "div",
              { className: "dsh-agy-toggle-copy" },
              h("span", null, "提问直达用户（不经 DeepSeek 转述或代答）"),
              h("span", { className: "dsh-agy-toggle-sub" }, "Antigravity 需要核对需求时直接弹出给你作答并原样回传")
            ),
            h("button", {
              type: "button",
              role: "switch",
              "aria-checked": String(cfg.interactiveQuestions !== false),
              "data-interactive-questions-toggle": "selector",
              className: "dsh-agy-switch",
              disabled: busy,
              onClick: () => patchConfig({ interactiveQuestions: cfg.interactiveQuestions === false }),
            })
          ),
          h(
            "div",
            { className: "dsh-agy-section" },
            h("span", { className: "dsh-agy-label" }, "委派脱敏（Purge）"),
            h(
              "div",
              { className: "dsh-agy-toggle-row" },
              h(
                "div",
                { className: "dsh-agy-toggle-copy" },
                h("span", null, popoverPurgeCfg.enabled ? `委派脱敏（已开启 · ${popoverPurgeCfg.level}）` : "未脱敏（默认关闭）"),
                h(
                  "span",
                  { className: "dsh-agy-toggle-sub" },
                  popoverPurgeCfg.enabled
                    ? "开启后按所选等级替换敏感实体，仅意图敏感时才拆分，返回时本地还原"
                    : "关闭时默认单任务直转，不做实体替换与拆分；开启后下方等级才生效"
                )
              ),
              h("button", {
                type: "button",
                role: "switch",
                "aria-checked": String(popoverPurgeCfg.enabled),
                "data-purge-toggle": "selector",
                className: "dsh-agy-switch",
                disabled: busy,
                onClick: () => patchConfig({ purge: { enabled: !popoverPurgeCfg.enabled } }),
              })
            ),
            !popoverPurgeCfg.enabled
              ? h("div", { className: "dsh-agy-purge-hint" }, "未脱敏：默认走单任务直转（原文仍不落盘）；开启脱敏后可选择 L0–L3 等级")
              : null,
            h(
              "div",
              { className: "dsh-agy-pills" + (popoverPurgeCfg.enabled ? "" : " disabled") },
              PURGE_LEVEL_CHOICES.map((lv) =>
                h(
                  "button",
                  {
                    key: lv.id,
                    type: "button",
                    className: "dsh-agy-pill" + (popoverPurgeCfg.level === lv.id ? " selected" : ""),
                    "data-purge-level-btn": lv.id,
                    "aria-pressed": String(popoverPurgeCfg.enabled && popoverPurgeCfg.level === lv.id),
                    "aria-disabled": String(!popoverPurgeCfg.enabled),
                    disabled: busy || !popoverPurgeCfg.enabled,
                    title: popoverPurgeCfg.enabled ? `${lv.id} · ${lv.desc}` : "未脱敏：请先开启脱敏后再选择等级",
                    onClick: () => {
                      if (!popoverPurgeCfg.enabled || busy) return undefined;
                      return patchConfig({ purge: { level: lv.id } });
                    },
                  },
                  `${lv.label} ${lv.desc}`
                )
              )
            )
          ),
          h(
            "div",
            { className: "dsh-agy-foot" },
            h(
              "span",
              null,
              isRunning
                ? `运行中: ${state.activeTask.last_step?.tool_name || state.activeTask.task_id}`
                : state?.boundConversationId
                ? `AGY 会话 ${String(state.boundConversationId).slice(0, 8)}`
                : "尚未建立 AGY 会话"
            ),
            h(
              "div",
              { className: "dsh-agy-head-actions" },
              isRunning
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "dsh-agy-mini-btn danger",
                      disabled: busy,
                      onClick: () => cancelRunning(state.activeTask.task_id),
                    },
                    "中止"
                  )
                : null,
              state?.boundConversationId
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "dsh-agy-mini-btn",
                      disabled: busy,
                      onClick: resetConv,
                    },
                    "新开会话"
                  )
                : null,
              openDashboard
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "dsh-agy-mini-btn",
                      onClick: () => {
                        setOpen(false);
                        openDashboard();
                      },
                    },
                    "控制台"
                  )
                : null
            )
          )
        ),
        document.body
      )
    : null;

  return h(
    "div",
    { ref: rootRef, className: "dsh-agy-root" },
    h(
      "button",
      {
        type: "button",
        className: "dsh-agy-trigger",
        "aria-expanded": open,
        title: "配置 Antigravity 模型、推理强度与委派策略",
        onClick: () => {
          const nextOpen = !open;
          setOpen(nextOpen);
          if (nextOpen) void loadState(true);
        },
      },
      h(AntigravityEmblem, { size: 14, spin: isRunning, spectral: isRunning }),
      h(
        "span",
        { className: "dsh-agy-trigger-text" },
        runningCount + queuedCount > 1
          ? `AGY · ${summary} (${runningCount}运行/${queuedCount}排队)`
          : `AGY · ${summary}`
      ),
      purgeCfg.enabled
        ? h("span", { className: "dsh-agy-badge purge-on", "data-purge-badge": "on" }, `脱敏 ${purgeCfg.level}`)
        : h("span", { className: "dsh-agy-badge purge-off", "data-purge-badge": "off" }, "未脱敏"),
      cfg.strictDelegation ? h("span", { className: "dsh-agy-badge" }, "严格") : null
    ),
    popover
  );
}
