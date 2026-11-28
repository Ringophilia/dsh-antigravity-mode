const TASKS_CSS = `
/* Activity feed items */
.dsh-agy-act-item {
  display: flex; flex-direction: column; gap: 4px; min-width: 0;
}
.dsh-agy-act-row { min-width: 0; flex-wrap: nowrap; }

/* Dedicated Task Log & Timeline Page */
.dsh-agy-tasks-page {
  height: 100%; overflow-y: auto; overflow-x: hidden; padding: 18px 24px 36px;
  box-sizing: border-box; color: var(--agy-text); background-image: var(--agy-wash);
  background-repeat: no-repeat; container-type: inline-size;
}
.dsh-agy-tasks-wrap {
  max-width: 1020px; margin: 0 auto; display: flex; flex-direction: column;
  gap: 14px; min-width: 0;
}
.dsh-agy-tasks-head {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding: 13px 16px; border-radius: 10px; border: 1px solid var(--agy-border);
  background: var(--agy-surface-card); min-width: 0;
}
.dsh-agy-tasks-head-left { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1 1 220px; }
.dsh-agy-tasks-title { margin: 0; font-size: 16px; font-weight: 600; line-height: 22px; color: var(--agy-text); }
.dsh-agy-tasks-sub {
  font-size: 11.5px; color: var(--agy-text-dim); font-variant-numeric: tabular-nums;
  margin-top: 2px;
}
.dsh-agy-tasks-toolbar {
  display: flex; flex-direction: column; gap: 9px; padding: 11px 13px; border-radius: 10px;
  border: 1px solid var(--agy-border); background: var(--agy-surface-card); min-width: 0;
}
.dsh-agy-tasks-search-row {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0;
}
.dsh-agy-tasks-search-wrap {
  position: relative; display: flex; align-items: center; flex: 1 1 220px; min-width: 0; gap: 6px;
}
.dsh-agy-tasks-filters {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; min-width: 0;
}
.dsh-agy-filter-group {
  display: flex; align-items: center; gap: 4px; flex-wrap: wrap; min-width: 0;
}
.dsh-agy-task-list {
  display: flex; flex-direction: column; gap: 8px; min-width: 0;
}
.dsh-agy-task-list-row {
  display: flex; flex-direction: column; gap: 6px; padding: 10px 13px; border-radius: 9px;
  border: 1px solid var(--agy-border); background: var(--agy-surface-card);
  cursor: pointer; min-width: 0; transition: border-color 0.15s ease, background 0.15s ease;
}
.dsh-agy-task-list-row:hover {
  border-color: var(--agy-accent-border);
  background: color-mix(in srgb, var(--agy-surface-card) 94%, var(--agy-accent-soft));
}
.dsh-agy-task-list-row[data-status="running"] { border-left: 3px solid var(--agy-cyan); }
.dsh-agy-task-list-row[data-status="queued"] { border-left: 3px solid var(--agy-amber); }
.dsh-agy-task-list-row[data-status="completed"] { border-left: 3px solid var(--agy-emerald); }
.dsh-agy-task-list-row[data-status="partial"] { border-left: 3px solid var(--agy-amber); }
.dsh-agy-task-list-row[data-status="failed"] { border-left: 3px solid var(--agy-red); }
.dsh-agy-task-row-top {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; flex-wrap: wrap;
}
.dsh-agy-task-row-main {
  display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1 1 240px; overflow: hidden;
}
.dsh-agy-task-id-mono {
  flex: none; font-family: var(--dsw-font-mono, ui-monospace, monospace);
  font-size: 11.5px; font-weight: 600; color: var(--agy-text);
}
.dsh-agy-task-summary-text {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 12.5px; color: var(--agy-text-muted);
}
.dsh-agy-task-row-meta {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap; flex: 0 1 auto;
  font-size: 11px; color: var(--agy-text-dim); font-variant-numeric: tabular-nums;
}
.dsh-agy-status-pill {
  flex: none; padding: 1px 7px; border-radius: 5px; font-size: 10.5px; font-weight: 600;
  background: var(--agy-surface); border: 1px solid var(--agy-border); color: var(--agy-text-muted);
}
.dsh-agy-status-pill.running {
  background: color-mix(in srgb, var(--agy-cyan) 14%, transparent);
  border-color: color-mix(in srgb, var(--agy-cyan) 42%, transparent);
  color: var(--agy-cyan);
}
.dsh-agy-status-pill.queued,
.dsh-agy-status-pill.waiting {
  background: color-mix(in srgb, var(--agy-amber) 14%, transparent);
  border-color: color-mix(in srgb, var(--agy-amber) 42%, transparent);
  color: var(--agy-amber);
}
.dsh-agy-status-pill.completed {
  background: color-mix(in srgb, var(--agy-emerald) 14%, transparent);
  border-color: color-mix(in srgb, var(--agy-emerald) 40%, transparent);
  color: var(--agy-emerald);
}
.dsh-agy-status-pill.failed {
  background: color-mix(in srgb, var(--agy-red) 14%, transparent);
  border-color: color-mix(in srgb, var(--agy-red) 40%, transparent);
  color: var(--agy-red);
}
.dsh-agy-status-pill.partial {
  background: color-mix(in srgb, var(--agy-amber) 14%, transparent);
  border-color: color-mix(in srgb, var(--agy-amber) 42%, transparent);
  color: var(--agy-amber);
}

/* Detail View */
.dsh-agy-detail-header {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding: 11px 14px; border-radius: 10px; border: 1px solid var(--agy-border);
  background: var(--agy-surface-card); min-width: 0;
}
.dsh-agy-detail-title-group {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; flex: 1 1 240px;
}
.dsh-agy-queue-banner {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  padding: 9px 12px; border-radius: 9px; font-size: 12px; font-weight: 500;
  background: color-mix(in srgb, var(--agy-amber) 12%, var(--agy-surface-card));
  border: 1px solid color-mix(in srgb, var(--agy-amber) 42%, transparent);
  color: var(--agy-text);
}
.dsh-agy-meta-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(145px, 1fr)); gap: 8px; min-width: 0;
}
.dsh-agy-meta-cell {
  padding: 8px 11px; border-radius: 8px; border: 1px solid var(--agy-border);
  background: var(--agy-surface-card); display: flex; flex-direction: column; gap: 2px;
  min-width: 0; font-variant-numeric: tabular-nums;
}
.dsh-agy-meta-k { font-size: 10.5px; color: var(--agy-text-dim); }
.dsh-agy-meta-v {
  font-size: 12.5px; font-weight: 600; color: var(--agy-text);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-agy-lifecycle-strip {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  padding: 7px 10px; border-radius: 8px; background: var(--agy-surface);
  border: 1px solid var(--agy-border); font-size: 11px; color: var(--agy-text-muted);
  font-variant-numeric: tabular-nums;
}
.dsh-agy-lifecycle-chip {
  padding: 1px 6px; border-radius: 5px; background: var(--agy-surface-card);
  border: 1px solid var(--agy-border);
}
.dsh-agy-output-viewer {
  border: 1px solid var(--agy-border-strong); border-radius: 10px;
  background: var(--agy-surface-card); overflow: hidden; min-width: 0;
}
.dsh-agy-output-viewer .dsh-agy-pre {
  border: none; border-radius: 0; max-height: 460px;
}

@container (max-width: 640px) {
  .dsh-agy-tasks-page { padding: 12px 14px 28px; }
  .dsh-agy-act-detail { display: none; }
}
@container (max-width: 480px) {
  .dsh-agy-tasks-page { padding: 10px 10px 24px; }
  .dsh-agy-tasks-head, .dsh-agy-detail-header, .dsh-agy-panel-card { padding: 10px 11px; }
  .dsh-agy-meta-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
`;
