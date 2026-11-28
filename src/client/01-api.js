const react = require("react");
const reactDom = require("react-dom");
const h = react.createElement;

let dshPrimitives = null;
try {
  dshPrimitives = require("@deepseek-ai/dsh-client-ui-primitives");
} catch {
  dshPrimitives = null;
}

const PERMISSION_CHOICES = [
  { id: "yolo", label: "YOLO（免确认）" },
  { id: "auto", label: "Auto" },
  { id: "accept-edits", label: "仅改文件" },
  { id: "plan", label: "Plan 只读" },
];

const GENERIC_EFFORTS = [
  { id: "", label: "默认" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "XHigh" },
  { id: "max", label: "Max" },
];

const PURGE_LEVEL_CHOICES = [
  { id: "L0", label: "L0", desc: "仅凭据" },
  { id: "L1", label: "L1", desc: "+身份词" },
  { id: "L2", label: "L2", desc: "+主机与改写" },
  { id: "L3", label: "L3", desc: "全量脱敏" },
];

const DEFAULT_PURGE_CFG = { enabled: false, level: "L1" };

function resolvePurgeState(state) {
  const raw = (state && (state.purge || (state.effective && state.effective.purge) || (state.defaults && state.defaults.purge))) || null;
  const enabled = raw && typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_PURGE_CFG.enabled;
  const level = raw && typeof raw.level === "string" && raw.level ? raw.level.toUpperCase() : DEFAULT_PURGE_CFG.level;
  return Object.assign({}, DEFAULT_PURGE_CFG, raw || {}, { enabled, level });
}

function safeInterval(fn, ms) {
  const iv = setInterval(fn, ms);
  if (iv && typeof iv.unref === "function") iv.unref();
  return iv;
}

function apiUrl(path) {
  try {
    return new URL(path, window.location.origin).toString();
  } catch {
    return path;
  }
}

async function agyApi(op, payload) {
  const timeoutMs = op === "refreshQuota" || op === "refreshAll" ? 65000 : op === "dashboard" ? 45000 : 20000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl("/antigravity/api"), {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      signal: ctrl.signal,
      body: JSON.stringify(Object.assign({ op }, payload || {})),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new Error(res.status + " non-json response");
    }
    if (!res.ok || (data && data.ok === false)) {
      throw new Error((data && data.error) || (res.status + " " + res.statusText));
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

const agyStateBus = (() => {
  const ACTIVE_SESSION_KEY = "dsh-agy:activeSessionId";
  const states = new Map();
  const listeners = new Map();
  const inflight = new Map();
  const inflightDashboard = new Map();
  const versions = new Map();
  const mutationQueues = new Map();
  const activeSessionListeners = new Set();
  const pendingTaskListeners = new Set();
  let pendingTaskId = "";

  const readStoredSessionId = () => {
    try {
      if (typeof window === "undefined") return "";
      return window.sessionStorage?.getItem(ACTIVE_SESSION_KEY) || window.localStorage?.getItem(ACTIVE_SESSION_KEY) || "";
    } catch {
      return "";
    }
  };

  const writeStoredSessionId = (sid) => {
    try {
      if (typeof window === "undefined") return;
      if (sid) {
        window.sessionStorage?.setItem(ACTIVE_SESSION_KEY, sid);
        window.localStorage?.setItem(ACTIVE_SESSION_KEY, sid);
      } else {
        window.sessionStorage?.removeItem(ACTIVE_SESSION_KEY);
        window.localStorage?.removeItem(ACTIVE_SESSION_KEY);
      }
    } catch { /* ignore storage errors */ }
  };

  let activeSessionId = readStoredSessionId();

  let syncChannel = null;
  try {
    if (typeof window !== "undefined" && typeof document !== "undefined" && typeof BroadcastChannel === "function") {
      syncChannel = new BroadcastChannel("dsh-antigravity-mode");
      if (typeof syncChannel.unref === "function") syncChannel.unref();
    }
  } catch { syncChannel = null; }

  const notify = (sid) => {
    const set = listeners.get(sid);
    if (!set) return;
    const val = states.get(sid) || null;
    for (const fn of set) {
      try { fn(val); } catch { /* ignore */ }
    }
  };

  const mergeCachedFields = (sid, next) => {
    if (!next || typeof next !== "object") return next;
    const prev = states.get(sid);
    if (!prev) return next;
    const patch = {};
    if (prev.recentTasks !== undefined && next.recentTasks === undefined) {
      patch.recentTasks = prev.recentTasks;
    }
    if (Array.isArray(prev.families) && prev.families.length > 0 && (!Array.isArray(next.families) || next.families.length === 0)) {
      patch.families = prev.families;
      if (prev.rawModels && (!next.rawModels || next.rawModels.length === 0)) patch.rawModels = prev.rawModels;
    }
    return Object.keys(patch).length > 0 ? Object.assign({}, next, patch) : next;
  };

  const bumpVersion = (sid) => {
    const v = (versions.get(sid) || 0) + 1;
    versions.set(sid, v);
    return v;
  };

  const resolveLatestState = async (sid, startVer, fallback) => {
    while ((versions.get(sid) || 0) !== startVer) {
      const pendingMutation = mutationQueues.get(sid);
      if (!pendingMutation) break;
      const verBefore = versions.get(sid) || 0;
      await pendingMutation.catch(() => {});
      if ((versions.get(sid) || 0) === verBefore && mutationQueues.get(sid) === pendingMutation) break;
    }
    return states.get(sid) || fallback;
  };

  const runRead = (inflightMap, opName, sessionId, force = false, opts = {}) => {
    const sid = sessionId || "";
    if (!force && inflightMap.has(sid)) return inflightMap.get(sid);
    const startVer = versions.get(sid) || 0;
    const payload = opts && opts.lightweight ? { sessionId: sid, lightweight: true } : { sessionId: sid };
    const op = agyApi(opName, payload).then(async (next) => {
      if ((versions.get(sid) || 0) !== startVer) {
        return resolveLatestState(sid, startVer, next);
      }
      const merged = mergeCachedFields(sid, next);
      states.set(sid, merged);
      notify(sid);
      return merged;
    }).finally(() => {
      inflightMap.delete(sid);
    });
    inflightMap.set(sid, op);
    return op;
  };

  const loadState = (sessionId, force = false, opts = {}) =>
    runRead(inflight, "state", sessionId, force, opts);

  const loadDashboard = (sessionId, force = false, opts = {}) =>
    runRead(inflightDashboard, "dashboard", sessionId, force, opts);

  if (syncChannel) {
    syncChannel.onmessage = (ev) => {
      const msg = ev && ev.data;
      if (!msg || msg.type !== "agy-state-sync") return;
      const targetSid = typeof msg.sessionId === "string" ? msg.sessionId : "";
      if (listeners.has(targetSid) || states.has(targetSid)) {
        void loadState(targetSid, true).catch(() => {});
      }
    };
  }

  return {
    get(sessionId) {
      return states.get(sessionId || "") || null;
    },
    getActiveSessionId() {
      return activeSessionId;
    },
    setActiveSessionId(sessionId) {
      const sid = typeof sessionId === "string" ? sessionId : "";
      if (!sid || sid === activeSessionId) return;
      activeSessionId = sid;
      writeStoredSessionId(sid);
      for (const fn of activeSessionListeners) {
        try { fn(sid); } catch { /* ignore */ }
      }
    },
    subscribeActiveSession(fn) {
      activeSessionListeners.add(fn);
      return () => {
        activeSessionListeners.delete(fn);
      };
    },
    setPendingTaskId(taskId) {
      pendingTaskId = typeof taskId === "string" ? taskId.trim() : "";
      for (const fn of pendingTaskListeners) {
        try { fn(pendingTaskId); } catch { /* ignore */ }
      }
    },
    getPendingTaskId() {
      return pendingTaskId;
    },
    consumePendingTaskId() {
      const id = pendingTaskId;
      pendingTaskId = "";
      return id;
    },
    subscribePendingTask(fn) {
      pendingTaskListeners.add(fn);
      return () => {
        pendingTaskListeners.delete(fn);
      };
    },
    subscribe(sessionId, fn) {
      const sid = sessionId || "";
      if (!listeners.has(sid)) listeners.set(sid, new Set());
      listeners.get(sid).add(fn);
      return () => {
        const set = listeners.get(sid);
        if (set) {
          set.delete(fn);
          if (set.size === 0) listeners.delete(sid);
        }
      };
    },
    setState(sessionId, next) {
      const sid = sessionId || "";
      const merged = mergeCachedFields(sid, next);
      states.set(sid, merged);
      notify(sid);
      return merged;
    },
    load: loadState,
    loadDashboard,
    mutate(sessionId, op, payload) {
      const sid = sessionId || "";
      const prevQueue = mutationQueues.get(sid) || Promise.resolve();
      bumpVersion(sid);
      const run = prevQueue.catch(() => {}).then(async () => {
        bumpVersion(sid);
        const next = await agyApi(op, Object.assign({ sessionId: sid }, payload || {}));
        bumpVersion(sid);
        const merged = mergeCachedFields(sid, next);
        states.set(sid, merged);
        notify(sid);
        if (payload && payload.scope === "global") {
          for (const otherSid of listeners.keys()) {
            if (otherSid === sid) continue;
            const prevOther = states.get(otherSid);
            if (prevOther && next.defaults) {
              states.set(otherSid, Object.assign({}, prevOther, { defaults: next.defaults }));
              notify(otherSid);
            }
            void loadState(otherSid, true).catch(() => {});
          }
        }
        try {
          if (syncChannel) syncChannel.postMessage({ type: "agy-state-sync", sessionId: sid });
        } catch { /* ignore */ }
        return merged;
      });
      mutationQueues.set(sid, run);
      return run;
    },
  };
})();

function AntigravityEmblem({ size = 16, spin = false, spectral = false }) {
  const cls = spin ? "dsh-agy-emblem spin" : "dsh-agy-emblem";
  const stroke = spectral ? "url(#dsh-agy-grad)" : "currentColor";
  return h(
    "svg",
    {
      className: cls,
      width: size,
      height: size,
      viewBox: "0 0 20 20",
      fill: "none",
      "aria-hidden": "true",
    },
    spectral
      ? h(
          "defs",
          null,
          h(
            "linearGradient",
            { id: "dsh-agy-grad", x1: "2", y1: "2", x2: "18", y2: "18", gradientUnits: "userSpaceOnUse" },
            h("stop", { offset: "0%", stopColor: "#4285F4" }),
            h("stop", { offset: "50%", stopColor: "#6366F1" }),
            h("stop", { offset: "100%", stopColor: "#22D3EE" })
          )
        )
      : null,
    h("path", {
      d: "M10 3.2L15.4 15.8C12.9 13.8 11.4 13.1 10 13.1C8.6 13.1 7.1 13.8 4.6 15.8L10 3.2Z",
      stroke,
      strokeWidth: "1.6",
      strokeLinejoin: "round",
    }),
    h(
      "g",
      { className: "dsh-agy-orbit-ring" },
      h("ellipse", {
        cx: "10",
        cy: "11",
        rx: "7.6",
        ry: "3.1",
        transform: "rotate(-22 10 11)",
        stroke,
        strokeOpacity: "0.72",
        strokeWidth: "1.2",
      }),
      h("circle", { cx: "16.4", cy: "8.2", r: "1.35", fill: spectral ? "#38BDF8" : "currentColor" })
    )
  );
}

function resolveCurrentFamily(families, cfg) {
  if (!Array.isArray(families) || !cfg) return null;
  return families.find(
    (f) => f.id === cfg.modelFamily || (cfg.modelSlug && (f.standaloneSlug === cfg.modelSlug || (Array.isArray(f.efforts) && f.efforts.some((e) => e.slug === cfg.modelSlug))))
  ) || null;
}

function formatTriggerSummary(state) {
  if (!state || !state.effective) return "AGY";
  const cfg = state.effective;
  const families = Array.isArray(state.families) ? state.families : [];
  if (isOrchestratorConfig(families, cfg)) {
    return formatOrchestratorBrief(families, cfg);
  }
  let modelLabel = "自动";
  let effortLabel = "";
  const matchedFamily = resolveCurrentFamily(families, cfg);

  if (cfg.modelSlug) {
    for (const fam of families) {
      const hit = Array.isArray(fam.efforts) ? fam.efforts.find((e) => e.slug === cfg.modelSlug) : null;
      if (hit) {
        modelLabel = fam.name;
        effortLabel = hit.label;
        break;
      }
      if (fam.standaloneSlug === cfg.modelSlug) {
        modelLabel = fam.name;
        break;
      }
    }
    if (modelLabel === "自动") modelLabel = cfg.modelSlug;
  } else if (matchedFamily) {
    modelLabel = matchedFamily.name;
    const effId = cfg.effort || matchedFamily.defaultEffort;
    const hit = effId && Array.isArray(matchedFamily.efforts) ? matchedFamily.efforts.find((e) => e.id === effId) : null;
    if (hit) effortLabel = hit.label;
  } else if (cfg.modelFamily && cfg.modelFamily !== "auto") {
    modelLabel = cfg.modelFamily;
  }

  const supportsEffort = matchedFamily
    ? Boolean(matchedFamily.efforts && matchedFamily.efforts.length > 0)
    : !/orchestrator/i.test(cfg.modelSlug || cfg.modelFamily || "");
  if (supportsEffort && !effortLabel && cfg.effort && cfg.effort !== "default") {
    effortLabel = cfg.effort.toUpperCase();
  }
  return effortLabel ? `${modelLabel} · ${effortLabel}` : modelLabel;
}

function formatDuration(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return "-";
  if (s < 60) return `${s.toFixed(1)}s`;
  const mins = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${mins}m ${rem}s`;
}

function formatShortTaskId(taskId) {
  const s = String(taskId || "").trim();
  return s.length > 8 ? s.slice(0, 8) : s;
}

function formatTaskModelShort(task) {
  if (!task || typeof task !== "object") return "默认模型";
  if (task.orchestrator && task.orchestrator.plannerLabel) {
    return `${shortModelName(task.orchestrator.plannerLabel)} → ${shortModelName(task.orchestrator.executorLabel || "-")}`;
  }
  if (task.model) return shortModelName(task.model);
  return "默认模型";
}

function taskElapsedSeconds(task, nowMs = Date.now()) {
  if (!task || typeof task !== "object") return 0;
  if (typeof task.duration_seconds === "number" && Number.isFinite(task.duration_seconds)) {
    return Math.max(0, task.duration_seconds);
  }
  const ref = task.started_at || task.created_at;
  const ms = ref ? Date.parse(ref) : NaN;
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, (nowMs - ms) / 1000);
}

function formatTaskTime(iso) {
  if (!iso) return "-";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "-";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function summarizeTaskFileChanges(task) {
  const files = Array.isArray(task?.file_changes) ? task.file_changes : [];
  if (files.length > 0) {
    let added = 0;
    let removed = 0;
    for (const fc of files) {
      added += Number(fc?.added || 0);
      removed += Number(fc?.removed || 0);
    }
    return {
      fileCount: files.length,
      added,
      removed,
      label: `${files.length} 文件 +${added} -${removed}`,
    };
  }
  const steps = Array.isArray(task?.recent_steps) ? task.recent_steps : [];
  let stepAdded = 0;
  let stepRemoved = 0;
  let mutCount = 0;
  for (const s of steps) {
    if (s && s.diff && (s.diff.added > 0 || s.diff.removed > 0 || s.diff.isNew || s.diff.isDeleted)) {
      mutCount += 1;
      stepAdded += Number(s.diff.added || 0);
      stepRemoved += Number(s.diff.removed || 0);
    }
  }
  if (mutCount > 0) {
    return {
      fileCount: 0,
      added: stepAdded,
      removed: stepRemoved,
      label: `${mutCount} 步变更 +${stepAdded} -${stepRemoved}`,
    };
  }
  return { fileCount: 0, added: 0, removed: 0, label: "无文件变更" };
}

function formatResetTime(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 86_400_000) return "满额可用";
  const diff = ms - Date.now();
  if (diff <= 0) return "即将刷新";
  const totalMin = Math.round(diff / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天${hours}小时后刷新`;
  if (hours > 0) return `${hours}小时${mins}分后刷新`;
  return `${Math.max(1, mins)}分钟后刷新`;
}

function formatQuotaSummaryLine(quota, modelFamily) {
  if (!quota || !quota.ok || !Array.isArray(quota.groups) || quota.groups.length === 0) return "";
  const fam = String(modelFamily || "").toLowerCase();
  const prefer3p = fam.includes("claude") || fam.includes("gpt");
  const grp = quota.groups.find((g) =>
    prefer3p ? /claude|gpt/i.test(g.name) : /gemini/i.test(g.name)
  ) || quota.groups[0];
  if (!grp || !Array.isArray(grp.buckets)) return "";
  const b5h = grp.buckets.find((b) => b.window === "5h");
  const bWk = grp.buckets.find((b) => b.window === "weekly");
  const parts = [];
  if (b5h) parts.push(`5h ${b5h.remainingPercent}%`);
  if (bWk) parts.push(`周 ${bWk.remainingPercent}%`);
  if (parts.length === 0) return "";
  const tag = /claude|gpt/i.test(grp.name) ? "Claude/GPT" : "Gemini";
  return `${tag} ${parts.join(" · ")}`;
}

function formatActivityLine(step) {
  if (!step || typeof step !== "object") return { verb: "", target: "", diffText: "", plain: "" };
  const verb = step.action_label || "";
  const target = step.target_label || step.tool_summary || step.tool_name || step.step_type || "";
  let diffText = "";
  if (step.diff && (step.diff.added > 0 || step.diff.removed > 0 || step.diff.isNew || step.diff.isDeleted)) {
    const bits = [];
    if (step.diff.added > 0 || step.diff.isNew) bits.push(`+${step.diff.added}`);
    if (step.diff.removed > 0 || step.diff.isDeleted) bits.push(`-${step.diff.removed}`);
    diffText = bits.join(" ");
  }
  const plain = [verb, target, diffText].filter(Boolean).join(" ");
  return { verb, target, diffText, plain };
}

function ActivityIcon({ kind }) {
  const common = { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.45", strokeLinecap: "round", strokeLinejoin: "round", className: "dsh-agy-act-icon", "aria-hidden": "true" };
  if (kind === "edit" || kind === "create") {
    return h("svg", common, h("path", { d: "M11.5 2.5L13.5 4.5L5.5 12.5H3.5V10.5L11.5 2.5Z" }));
  }
  if (kind === "delete") {
    return h("svg", common, h("path", { d: "M4 4L12 12M12 4L4 12" }));
  }
  if (kind === "search") {
    return h("svg", common, h("circle", { cx: "7", cy: "7", r: "4.2" }), h("path", { d: "M10.3 10.3L13.5 13.5" }));
  }
  if (kind === "command") {
    return h("svg", common, h("path", { d: "M3 4.5L6.5 8L3 11.5M8 11.5H13" }));
  }
  if (kind === "browser" || kind === "web") {
    return h("svg", common, h("circle", { cx: "8", cy: "8", r: "5.2" }), h("path", { d: "M2.8 8H13.2M8 2.8C9.6 4.6 9.6 11.4 8 13.2" }));
  }
  if (kind === "subagent") {
    return h("svg", common, h("circle", { cx: "5", cy: "5", r: "2" }), h("circle", { cx: "11.5", cy: "11", r: "2" }), h("path", { d: "M6.5 6.5L10 9.5" }));
  }
  if (kind === "question") {
    return h("svg", common, h("circle", { cx: "8", cy: "8", r: "5.5" }), h("path", { d: "M6.3 6.3a1.8 1.8 0 0 1 3.4.7c0 1.2-1.7 1.5-1.7 2.5M8 11.8v.2" }));
  }
  return h("svg", common, h("path", { d: "M4.5 2.5H10L12.5 5V13.5H4.5V2.5Z" }), h("path", { d: "M6.5 8H10.5M6.5 10.5H9.5" }));
}
