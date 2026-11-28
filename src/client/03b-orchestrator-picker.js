const ORCH_PLANNER_PREF = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "claude-opus-5-5"];
const ORCH_EXECUTOR_PREF = ["gemini-4-hydrogen", "claude-sonnet-5-5"];

function isOrchestratorFamily(fam) {
  return Boolean(fam && (fam.vendor === "orchestrator" || /orchestrator/i.test(fam.id || "")));
}

function isOrchestratorConfig(families, cfg) {
  const matched = resolveCurrentFamily(families, cfg);
  if (matched) return isOrchestratorFamily(matched);
  return /orchestrator/i.test((cfg && (cfg.modelSlug || cfg.modelFamily)) || "");
}

function defaultPlannerFamilyIdFor(orchId) {
  const low = String(orchId || "").toLowerCase();
  if (low.includes("neon")) return "gemini-4-neon";
  if (low.includes("argon")) return "gemini-4-argon";
  return "gemini-4-carbon";
}

function orderedRoleFamilies(families, preferredIds) {
  const nonOrch = (Array.isArray(families) ? families : []).filter((f) => !isOrchestratorFamily(f));
  const rank = new Map(preferredIds.map((id, i) => [id, i]));
  return [...nonOrch].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id) : 999;
    const rb = rank.has(b.id) ? rank.get(b.id) : 999;
    return ra - rb;
  });
}

function pickEffortVariant(fam, wantedEffort) {
  if (!fam || !Array.isArray(fam.efforts) || fam.efforts.length === 0) return null;
  return fam.efforts.find((e) => e.id === wantedEffort)
    || fam.efforts.find((e) => e.id === "high")
    || fam.efforts.find((e) => e.id === fam.defaultEffort)
    || fam.efforts[0];
}

function resolveRoleSelection(rawValue, families, fallbackFamilyId, fallbackEffort = "high") {
  const nonOrch = (Array.isArray(families) ? families : []).filter((f) => !isOrchestratorFamily(f));
  if (nonOrch.length === 0) return null;
  const clean = String(rawValue || "").trim();
  if (clean) {
    for (const fam of nonOrch) {
      for (const eff of fam.efforts || []) {
        const dl = eff.displayLabel || `${fam.name} (${eff.label})`;
        if (eff.slug === clean || dl === clean) {
          return { family: fam, effortId: eff.id, effortLabel: eff.label, slug: eff.slug, displayLabel: dl };
        }
      }
      const sd = fam.displayLabel || fam.name;
      if (fam.standaloneSlug === clean || sd === clean || fam.id === clean || fam.name === clean) {
        const picked = pickEffortVariant(fam, fallbackEffort);
        if (picked) {
          const dl = picked.displayLabel || `${fam.name} (${picked.label})`;
          return { family: fam, effortId: picked.id, effortLabel: picked.label, slug: picked.slug, displayLabel: dl };
        }
        return { family: fam, effortId: "", effortLabel: "", slug: fam.standaloneSlug || fam.id, displayLabel: sd };
      }
    }
  }
  const fb = nonOrch.find((f) => f.id === fallbackFamilyId) || nonOrch[0];
  const picked = pickEffortVariant(fb, fallbackEffort);
  if (picked) {
    const dl = picked.displayLabel || `${fb.name} (${picked.label})`;
    return { family: fb, effortId: picked.id, effortLabel: picked.label, slug: picked.slug, displayLabel: dl };
  }
  return { family: fb, effortId: "", effortLabel: "", slug: fb.standaloneSlug || fb.id, displayLabel: fb.displayLabel || fb.name };
}

function shortModelName(name) {
  return String(name || "")
    .trim()
    .replace(/^Gemini\s+(?:4\s+)?/i, "")
    .replace(/^Claude\s+/i, "");
}

function formatOrchestratorBrief(families, cfg) {
  const matched = resolveCurrentFamily(families, cfg);
  const orchId = matched?.id || cfg?.modelSlug || cfg?.modelFamily || "";
  const planner = resolveRoleSelection(cfg?.orchestratorPlanner, families, defaultPlannerFamilyIdFor(orchId), "high");
  const executor = resolveRoleSelection(cfg?.orchestratorExecutor, families, "gemini-4-hydrogen", "high");
  if (!planner && !executor) return matched?.name || "Orchestrator";
  const pText = planner ? [shortModelName(planner.family.name), planner.effortLabel].filter(Boolean).join(" ") : "";
  const eText = executor ? [shortModelName(executor.family.name), executor.effortLabel].filter(Boolean).join(" ") : "";
  if (planner && executor && planner.slug === executor.slug) {
    return `Orchestrator · ${pText} (单代理)`;
  }
  if (pText && eText) return `Orchestrator · ${pText} → ${eText}`;
  return matched?.name || "Orchestrator";
}

function defaultOrchestratorPatchForFamily(fam, families, cfg) {
  const curPlanner = resolveRoleSelection(cfg?.orchestratorPlanner, families, defaultPlannerFamilyIdFor(fam.id), "high");
  const curExecutor = resolveRoleSelection(cfg?.orchestratorExecutor, families, "gemini-4-hydrogen", "high");
  const nextPlannerFam = (Array.isArray(families) ? families : []).find((f) => f.id === defaultPlannerFamilyIdFor(fam.id));
  const pickedPlanner = nextPlannerFam
    ? pickEffortVariant(nextPlannerFam, curPlanner?.effortId || "high")
    : null;
  return {
    modelFamily: fam.id,
    modelSlug: fam.standaloneSlug || fam.id,
    effort: "",
    orchestratorPlanner: pickedPlanner ? pickedPlanner.slug : (curPlanner?.slug || ""),
    orchestratorExecutor: curExecutor ? curExecutor.slug : "",
  };
}

function renderRolePickerRow({ roleKey, roleLabel, roleTag, options, selected, busy, onSelectFamily, onSelectEffort }) {
  const effList = selected?.family?.efforts || [];
  return h(
    "div",
    { className: "dsh-agy-orch-row" },
    h(
      "div",
      { className: "dsh-agy-orch-row-head" },
      h("span", { className: `dsh-agy-role-tag ${roleKey}` }, roleTag),
      h("span", { className: "dsh-agy-toggle-sub" }, roleLabel),
      h(
        "select",
        {
          className: "dsh-agy-select",
          "aria-label": roleLabel,
          disabled: busy,
          value: selected?.family?.id || "",
          onChange: (ev) => onSelectFamily(ev.target.value),
        },
        options.map((f) => h("option", { key: f.id, value: f.id }, f.name))
      )
    ),
    effList.length > 0
      ? h(
          "div",
          { className: "dsh-agy-pills" },
          effList.map((eff) =>
            h(
              "button",
              {
                key: eff.id,
                type: "button",
                className: "dsh-agy-pill" + (selected?.effortId === eff.id ? " selected" : ""),
                disabled: busy,
                onClick: () => onSelectEffort(eff),
              },
              eff.label
            )
          )
        )
      : h("span", { className: "dsh-agy-toggle-sub" }, "固定强度")
  );
}

function OrchestratorRolePicker({ families, cfg, busy, onChange, compact = false }) {
  const matched = resolveCurrentFamily(families, cfg);
  const orchId = matched?.id || cfg?.modelSlug || cfg?.modelFamily || "";
  const planner = resolveRoleSelection(cfg?.orchestratorPlanner, families, defaultPlannerFamilyIdFor(orchId), "high");
  const executor = resolveRoleSelection(cfg?.orchestratorExecutor, families, "gemini-4-hydrogen", "high");
  if (!planner || !executor) {
    return h("div", { className: "dsh-agy-quota-strip" }, "正在加载可用模型以配置 Planner / Executor…");
  }

  const plannerOptions = orderedRoleFamilies(families, ORCH_PLANNER_PREF);
  const executorOptions = orderedRoleFamilies(families, ORCH_EXECUTOR_PREF);

  const commit = (nextPlannerSlug, nextExecutorSlug) => {
    onChange({
      orchestratorPlanner: nextPlannerSlug,
      orchestratorExecutor: nextExecutorSlug,
    });
  };

  const selectFamilyFor = (role, familyId) => {
    const fam = (families || []).find((f) => f.id === familyId);
    if (!fam) return;
    const prevEff = role === "planner" ? planner.effortId : executor.effortId;
    const picked = pickEffortVariant(fam, prevEff || "high");
    const nextSlug = picked ? picked.slug : (fam.standaloneSlug || fam.id);
    if (role === "planner") commit(nextSlug, executor.slug);
    else commit(planner.slug, nextSlug);
  };

  const sameAgent = planner.slug && planner.slug === executor.slug;

  return h(
    "div",
    { className: "dsh-agy-orch-box" + (compact ? " compact" : "") },
    renderRolePickerRow({
      roleKey: "planner",
      roleLabel: "规划 Planner",
      roleTag: "Planner",
      options: plannerOptions,
      selected: planner,
      busy,
      onSelectFamily: (id) => selectFamilyFor("planner", id),
      onSelectEffort: (eff) => commit(eff.slug, executor.slug),
    }),
    renderRolePickerRow({
      roleKey: "executor",
      roleLabel: "执行 Executor",
      roleTag: "Executor",
      options: executorOptions,
      selected: executor,
      busy,
      onSelectFamily: (id) => selectFamilyFor("executor", id),
      onSelectEffort: (eff) => commit(planner.slug, eff.slug),
    }),
    h(
      "div",
      { className: "dsh-agy-orch-note" },
      sameAgent ? "规划与执行一致，将直接以单代理模式运行" : "Plan & Execute 双阶段编排 · 已同步至 agy --settings"
    )
  );
}
