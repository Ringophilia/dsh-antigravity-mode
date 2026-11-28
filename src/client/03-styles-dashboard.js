const DASHBOARD_CSS = `
/* Native Antigravity-styled Tool Progress Card */
.dsh-agy-card {
  position: relative; border: 1px solid var(--agy-border); border-left: 3px solid var(--agy-accent);
  border-radius: 10px; background: var(--agy-surface-card); overflow: hidden; margin: 4px 0; font-size: 12.5px;
}
.dsh-agy-card[data-status="running"] {
  border-color: var(--agy-accent-border); border-left-color: var(--agy-cyan);
}
.dsh-agy-card[data-status="queued"] {
  border-color: rgba(217, 119, 6, 0.35); border-left-color: var(--agy-amber);
}
.dsh-agy-card[data-status="completed"] { border-left-color: var(--agy-emerald); }
.dsh-agy-card[data-status="failed"] { border-left-color: var(--agy-red); }
.dsh-agy-card[data-status="running"]::after {
  content: ""; display: block; height: 2px; width: 100%;
  background: var(--agy-spectral); background-size: 200% 100%;
  animation: dsh-agy-flow 1.8s linear infinite;
}
.dsh-agy-card-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 8px 11px; cursor: pointer; user-select: none;
}
.dsh-agy-card-head:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.06)); }
.dsh-agy-card-left { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1; }
.dsh-agy-card-title { font-weight: 600; color: var(--agy-text); white-space: nowrap; }
.dsh-agy-card-summary {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--agy-text-dim); font-size: 12px;
}
.dsh-agy-card-right {
  display: flex; align-items: center; gap: 7px; flex: none; font-size: 11px;
  color: var(--agy-text-dim); font-variant-numeric: tabular-nums;
}
.dsh-agy-card-body {
  border-top: 1px solid var(--agy-border); padding: 9px 11px; display: flex; flex-direction: column; gap: 8px;
}
.dsh-agy-step-list {
  display: flex; flex-direction: column; gap: 4px; font-size: 11.5px;
  font-family: var(--dsw-font-mono, ui-monospace, monospace);
}
.dsh-agy-step-row { display: flex; align-items: baseline; gap: 7px; color: var(--agy-text-muted); }
.dsh-agy-step-state {
  font-size: 10px; padding: 0 5px; border-radius: 4px; font-weight: 600;
  background: var(--agy-accent-soft); color: var(--agy-accent); flex: none;
}
.dsh-agy-step-state.done { background: rgba(16, 185, 129, 0.14); color: var(--agy-emerald); }
.dsh-agy-step-state.err { background: rgba(220, 38, 38, 0.14); color: var(--agy-red); }
.dsh-agy-feed {
  border-top: 1px solid var(--agy-border); padding: 7px 11px;
  display: flex; flex-direction: column; gap: 3px;
}
.dsh-agy-act-row {
  display: flex; align-items: center; gap: 7px; min-height: 22px; font-size: 12px;
  color: var(--agy-text-muted); font-variant-numeric: tabular-nums;
}
.dsh-agy-act-icon { flex: none; color: var(--agy-text-dim); }
.dsh-agy-act-verb { flex: none; font-weight: 500; color: var(--agy-text-dim); }
.dsh-agy-act-target {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--agy-text); font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 11.5px;
}
.dsh-agy-file-btn {
  min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  padding: 0; margin: 0; border: none; background: transparent; cursor: pointer; text-align: left;
  color: var(--agy-text); font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 11.5px;
  text-decoration: underline dotted var(--agy-border-strong); text-underline-offset: 3px;
}
.dsh-agy-file-btn:hover { color: var(--agy-accent); text-decoration-color: var(--agy-accent); }
.dsh-agy-diff-stat {
  display: inline-flex; align-items: center; gap: 4px; flex: none;
  font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 11px; font-weight: 600;
}
.dsh-agy-diff-add { color: var(--agy-file-diff-added-marker); }
.dsh-agy-diff-del { color: var(--agy-file-diff-deleted-marker); }
.dsh-agy-act-detail {
  margin-left: auto; flex: none; font-size: 11px; color: var(--agy-text-dim);
  max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-agy-changes-bar {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  padding: 6px 11px; border-top: 1px solid var(--agy-border);
  background: color-mix(in srgb, var(--agy-surface) 75%, transparent); font-size: 11.5px;
}
.dsh-agy-change-chip {
  display: inline-flex; align-items: center; gap: 5px; padding: 1px 7px; border-radius: 6px;
  border: 1px solid var(--agy-border); background: var(--agy-surface-card);
  color: var(--agy-text); font-family: var(--dsw-font-mono, ui-monospace, monospace);
  font-size: 11px; cursor: pointer;
}
.dsh-agy-change-chip:hover { border-color: var(--agy-accent-border); color: var(--agy-accent); }
.dsh-agy-change-chip.selected {
  border-color: var(--agy-accent-border); background: var(--agy-accent-soft); color: var(--agy-accent); font-weight: 600;
}
.dsh-agy-live-card {
  position: relative; border-color: var(--agy-accent-border); border-left: 3px solid var(--agy-cyan);
  overflow: hidden;
}
.dsh-agy-live-card::before {
  content: ""; position: absolute; top: 0; left: 0; right: 0; height: 2px;
  background: var(--agy-spectral); background-size: 200% 100%;
  animation: dsh-agy-flow 1.8s linear infinite;
}
.dsh-agy-pre {
  margin: 0; padding: 9px 10px; border-radius: 8px; max-height: 300px; overflow: auto;
  white-space: pre-wrap; word-break: break-word; border: 1px solid var(--agy-border);
  background: var(--agy-surface); font-family: var(--dsw-font-mono, ui-monospace, monospace);
  font-size: 11.5px; line-height: 1.55; color: var(--agy-text);
}

/* Antigravity Control Center (Sidebar Main Page) */
.dsh-agy-page {
  height: 100%; overflow-y: auto; padding: 20px 28px 40px; box-sizing: border-box;
  color: var(--agy-text); background-image: var(--agy-wash); background-repeat: no-repeat;
}
.dsh-agy-wrap { max-width: 980px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
.dsh-agy-hero {
  position: relative; display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;
  padding: 16px 18px; border-radius: 14px; border: 1px solid var(--agy-border);
  background: var(--agy-surface-card); overflow: hidden;
}
.dsh-agy-hero::before {
  content: ""; position: absolute; top: 0; left: 0; right: 0; height: 2px;
  background: var(--agy-spectral); background-size: 200% 100%;
  animation: dsh-agy-flow 8s linear infinite;
}
.dsh-agy-hero-id { display: flex; align-items: center; gap: 12px; }
.dsh-agy-hero-icon {
  width: 38px; height: 38px; border-radius: 10px; display: flex; align-items: center; justify-content: center;
  background: var(--agy-accent-soft); border: 1px solid var(--agy-accent-border);
}
.dsh-agy-page-title { margin: 0; font-size: 18px; font-weight: 600; line-height: 24px; }
.dsh-agy-page-sub {
  margin: 3px 0 0; font-size: 12px; color: var(--agy-text-dim);
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-variant-numeric: tabular-nums;
}
.dsh-agy-primary-btn {
  border: none; border-radius: 8px; padding: 7px 13px; font-size: 12.5px; font-weight: 500; cursor: pointer;
  background: var(--agy-accent); color: #ffffff;
}
.dsh-agy-primary-btn:hover:not(:disabled) { opacity: 0.92; }

.dsh-agy-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 13px; }
.dsh-agy-kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; min-width: 0; }
.dsh-agy-usage-scope { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.dsh-agy-usage-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; min-width: 0;
}
.dsh-agy-usage-legend {
  padding: 8px 11px; border-radius: 9px; border: 1px solid var(--agy-border);
  background: var(--agy-surface); font-size: 11.5px; line-height: 1.5; color: var(--agy-text-dim);
}
.dsh-agy-usage-detail {
  padding: 8px 11px; border-radius: 9px; border: 1px solid var(--agy-border);
  background: var(--agy-surface); display: flex; flex-direction: column; gap: 4px;
  min-width: 0; max-width: 100%; box-sizing: border-box; font-variant-numeric: tabular-nums;
}
.dsh-agy-usage-detail-row {
  display: flex; align-items: center; gap: 7px; flex-wrap: wrap; min-width: 0;
}
.dsh-agy-usage-formula { font-size: 12px; font-weight: 600; color: var(--agy-text); }
.dsh-agy-stat-badges { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-top: 2px; }
.dsh-agy-badge.warn { background: color-mix(in srgb, var(--agy-amber) 15%, transparent); color: var(--agy-amber); }
.dsh-agy-badge.partial { background: color-mix(in srgb, var(--agy-cyan) 14%, transparent); color: var(--agy-cyan); }
.dsh-agy-task-tok { font-size: 11px; color: var(--agy-text-dim); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dsh-agy-panel-card {
  border: 1px solid var(--agy-border); border-radius: 13px; background: var(--agy-surface-card);
  padding: 15px 16px; display: flex; flex-direction: column; gap: 12px;
}
.dsh-agy-panel-card h3 { margin: 0; font-size: 13.5px; font-weight: 600; color: var(--agy-text); }
.dsh-agy-quota-card {
  display: flex; align-items: center; gap: 14px; padding: 13px 15px; border-radius: 12px;
  border: 1px solid var(--agy-border); background: var(--agy-surface-card);
}
.dsh-agy-ring-wrap { position: relative; width: 54px; height: 54px; flex: none; }
.dsh-agy-ring-label {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums;
}
.dsh-agy-quota-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 7px; }
.dsh-agy-bar-track { height: 6px; border-radius: 999px; background: var(--agy-border); overflow: hidden; }
.dsh-agy-bar-fill { height: 100%; border-radius: 999px; background: var(--agy-accent); transition: width 0.25s ease; }
.dsh-agy-bar-fill.ok { background: var(--agy-emerald); }
.dsh-agy-bar-fill.warn { background: var(--agy-amber); }
.dsh-agy-bar-fill.low { background: var(--agy-red); }
.dsh-agy-stat-box {
  padding: 11px 13px; border-radius: 11px; background: var(--agy-surface-card);
  border: 1px solid var(--agy-border); display: flex; flex-direction: column; gap: 3px;
  font-variant-numeric: tabular-nums;
}
.dsh-agy-stat-val { font-size: 18px; font-weight: 600; color: var(--agy-text); }
.dsh-agy-stat-k { font-size: 11px; color: var(--agy-text-dim); }
.dsh-agy-tabs {
  display: inline-flex; gap: 4px; padding: 3px; border-radius: 9px;
  background: var(--agy-surface); border: 1px solid var(--agy-border); align-self: flex-start;
}
.dsh-agy-tab {
  border: none; background: transparent; color: var(--agy-text-muted); border-radius: 6px;
  padding: 5px 12px; font-size: 12px; font-weight: 500; cursor: pointer; font-variant-numeric: tabular-nums;
}
.dsh-agy-tab.active { background: var(--agy-surface-elevated); color: var(--agy-text); box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
.dsh-agy-model-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(195px, 1fr)); gap: 8px; }
.dsh-agy-model-tile {
  display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 9px 11px;
  border-radius: 9px; border: 1px solid var(--agy-border); background: var(--agy-surface);
  color: inherit; cursor: pointer; text-align: left;
}
.dsh-agy-model-tile:hover { border-color: var(--agy-accent-border); }
.dsh-agy-model-tile.selected { border-color: var(--agy-accent-border); background: var(--agy-accent-soft); }
.dsh-agy-task-item {
  border: 1px solid var(--agy-border); border-radius: 10px; background: var(--agy-surface);
  padding: 9px 12px; display: flex; flex-direction: column; gap: 7px;
}
.dsh-agy-task-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; }
@media (prefers-reduced-motion: reduce) {
  .dsh-agy-card[data-status="running"]::after, .dsh-agy-hero::before { animation: none !important; }
}
`;
