const name = "dsh-antigravity-mode";
const inject = ["slots", "sessions"];

const TOOL_CARD_NAMES = [
  "antigravity_run",
  "antigravity_continue",
  "antigravity_status",
  "antigravity_cancel",
  "antigravity_models",
];

function apply(ctx) {
  ensureStylesInjected();

  const selectMainPanel = (panelId) => {
    try {
      const layout = ctx.layout || (typeof ctx.get === "function" ? ctx.get("layout") : null);
      if (layout && typeof layout.selectPanel === "function") {
        layout.selectPanel(panelId);
        return;
      }
      if (layout && layout.actions && typeof layout.actions.selectPanel === "function") {
        layout.actions.selectPanel(panelId);
      }
    } catch { /* ignore */ }
  };

  const openDashboard = () => selectMainPanel("antigravity");

  const openTasksPage = (taskId = "") => {
    if (taskId) agyStateBus.setPendingTaskId(String(taskId));
    selectMainPanel("antigravity-tasks");
  };

  const openLocalPath = async (filePath) => {
    try {
      const remote = ctx.remote || (typeof ctx.get === "function" ? ctx.get("remote") : null);
      if (remote && remote.session && typeof remote.session.openWorkspacePath === "function") {
        return await remote.session.openWorkspacePath({ path: filePath, action: "open" });
      }
    } catch { /* ignore */ }
    return { ok: false };
  };

  const openNewAntigravitySession = () => {
    try {
      const uiWs = ctx.uiWorkspace || (typeof ctx.get === "function" ? ctx.get("uiWorkspace") : null);
      if (uiWs && typeof uiWs.startSession === "function") {
        uiWs.startSession(void 0, { clearPreviousDraft: false, agentPreset: "antigravity" });
      }
      selectMainPanel(null);
    } catch { /* ignore */ }
  };

  ctx.slots.inject("conversation.input.right", () =>
    ctx.slots.register(
      {
        name: "conversation.input.right",
        id: "dsh-antigravity-selector",
        order: 5,
        inject: (sessionId) => ({
          sessionId,
          sessions: ctx.sessions,
          openDashboard,
        }),
      },
      AntigravitySelector
    )
  );

  ctx.slots.inject("conversation.input.dock", () =>
    ctx.slots.register(
      {
        name: "conversation.input.dock",
        id: "dsh-antigravity-mode-dock",
        order: 5,
        inject: (sessionId) => ({
          sessionId,
          sessions: ctx.sessions,
          openDashboard,
          openTasksPage,
        }),
      },
      AntigravityModeDock
    )
  );

  ctx.slots.inject("tool.call.toolview", function* () {
    for (const toolKey of TOOL_CARD_NAMES) {
      yield ctx.slots.register(
        {
          name: "tool.call.toolview",
          key: toolKey,
          inject: (sessionId) => ({ sessionId }),
        },
        AntigravityToolCard
      );
    }
  });

  ctx.slots.inject("sidebar.panellist", () =>
    ctx.slots.register(
      {
        name: "sidebar.panellist",
        id: "antigravity",
        order: 15,
        label: () => "Antigravity",
      },
      AntigravitySidebarIcon
    )
  );

  ctx.slots.inject("sidebar.panellist", () =>
    ctx.slots.register(
      {
        name: "sidebar.panellist",
        id: "antigravity-tasks",
        order: 16,
        label: () => "Antigravity 任务",
      },
      AntigravityTasksSidebarIcon
    )
  );

  ctx.slots.inject("main", () =>
    ctx.slots.register(
      {
        name: "main",
        key: "antigravity",
        inject: () => ({ openNewAntigravitySession, openTasksPage, sessions: ctx.sessions }),
      },
      AntigravityDashboard
    )
  );

  ctx.slots.inject("main", () =>
    ctx.slots.register(
      {
        name: "main",
        key: "antigravity-tasks",
        inject: () => ({ openLocalPath, sessions: ctx.sessions }),
      },
      AntigravityTasksPage
    )
  );
}
