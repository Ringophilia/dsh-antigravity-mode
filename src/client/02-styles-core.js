const STYLE_TAG_ID = "dsh-antigravity-mode/styles.css";

const CORE_CSS = `
:root {
  --agy-accent: #2563eb;
  --agy-accent-soft: rgba(37, 99, 235, 0.11);
  --agy-accent-border: rgba(37, 99, 235, 0.36);
  --agy-cyan: #0ea5e9;
  --agy-emerald: #10b981;
  --agy-amber: #d97706;
  --agy-red: #dc2626;
  --agy-spectral: linear-gradient(90deg, #4285f4 0%, #6366f1 35%, #38bdf8 70%, #34d399 100%);
  --agy-surface: var(--dsw-alias-bg-layer-2, #f8fafc);
  --agy-surface-card: var(--dsw-alias-card-fill, #ffffff);
  --agy-surface-elevated: var(--dsw-alias-bg-layer-3, #ffffff);
  --agy-border: var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.1));
  --agy-border-strong: var(--dsw-alias-border-l3, rgba(15, 23, 42, 0.16));
  --agy-text: var(--dsw-alias-label-primary, #0f172a);
  --agy-text-muted: var(--dsw-alias-label-secondary, #475569);
  --agy-text-dim: var(--dsw-alias-label-tertiary, #64748b);
  --agy-wash: radial-gradient(ellipse 68% 120px at 50% 0%, rgba(66, 133, 244, 0.08), transparent 72%);
  --agy-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(15, 23, 42, 0.12));
  --agy-file-diff-surface: var(--dsw-alias-markdown-code-block, rgb(249, 250, 251));
  --agy-file-diff-banner: var(--dsw-alias-markdown-code-block-banner, rgb(249, 250, 251));
  --agy-file-diff-border: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.08));
  --agy-file-diff-divider: var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12));
  --agy-file-diff-added-bg: var(--dsw-alias-file-diff-added-bg, rgb(230, 244, 231));
  --agy-file-diff-added-gutter: var(--dsw-alias-file-diff-added-gutter, rgb(237, 247, 237));
  --agy-file-diff-added-marker: var(--dsw-alias-file-diff-added-marker, rgb(1, 162, 65));
  --agy-file-diff-deleted-bg: var(--dsw-alias-file-diff-deleted-bg, rgb(252, 230, 226));
  --agy-file-diff-deleted-gutter: var(--dsw-alias-file-diff-deleted-gutter, rgb(253, 236, 233));
  --agy-file-diff-deleted-marker: var(--dsw-alias-file-diff-deleted-marker, rgb(186, 39, 35));
}
body[data-ds-dark-theme] {
  --agy-accent: #60a5fa;
  --agy-accent-soft: rgba(96, 165, 250, 0.14);
  --agy-accent-border: rgba(96, 165, 250, 0.42);
  --agy-cyan: #38bdf8;
  --agy-emerald: #34d399;
  --agy-amber: #fbbf24;
  --agy-red: #f87171;
  --agy-surface: var(--dsw-alias-bg-layer-2, #181a1f);
  --agy-surface-card: var(--dsw-alias-card-fill, #1f2229);
  --agy-surface-elevated: var(--dsw-alias-bg-layer-3, #232730);
  --agy-border: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.1));
  --agy-border-strong: var(--dsw-alias-border-l3, rgba(255, 255, 255, 0.16));
  --agy-text: var(--dsw-alias-label-primary, #f1f5f9);
  --agy-text-muted: var(--dsw-alias-label-secondary, #cbd5e1);
  --agy-text-dim: var(--dsw-alias-label-tertiary, #94a3b8);
  --agy-wash: radial-gradient(ellipse 70% 130px at 50% 0%, rgba(66, 133, 244, 0.12), transparent 74%);
  --agy-shadow: var(--dsw-elevation-prominent, 0 16px 40px rgba(0, 0, 0, 0.45));
  --agy-file-diff-surface: var(--dsw-alias-markdown-code-block, rgb(27, 27, 28));
  --agy-file-diff-banner: var(--dsw-alias-markdown-code-block-banner, rgb(44, 44, 46));
  --agy-file-diff-border: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.1));
  --agy-file-diff-divider: var(--dsw-alias-border-l3, rgba(255, 255, 255, 0.14));
  --agy-file-diff-added-bg: var(--dsw-alias-file-diff-added-bg, rgb(31, 49, 36));
  --agy-file-diff-added-gutter: var(--dsw-alias-file-diff-added-gutter, rgb(19, 32, 22));
  --agy-file-diff-added-marker: var(--dsw-alias-file-diff-added-marker, rgb(65, 201, 119));
  --agy-file-diff-deleted-bg: var(--dsw-alias-file-diff-deleted-bg, rgb(60, 31, 27));
  --agy-file-diff-deleted-gutter: var(--dsw-alias-file-diff-deleted-gutter, rgb(40, 19, 14));
  --agy-file-diff-deleted-marker: var(--dsw-alias-file-diff-deleted-marker, rgb(250, 66, 62));
}

@keyframes dsh-agy-flow {
  0% { background-position: 0% 50%; }
  100% { background-position: 200% 50%; }
}
@keyframes dsh-agy-orbit {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(360deg); }
}
@keyframes dsh-agy-breathe {
  0%, 100% { box-shadow: 0 0 0 1px rgba(66, 133, 244, 0.35), 0 6px 22px -6px rgba(56, 189, 248, 0.22); }
  50% { box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.65), 0 8px 28px -4px rgba(99, 102, 241, 0.34); }
}
@keyframes dsh-agy-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.8); }
}

.dsh-agy-emblem { flex: none; display: inline-block; }
.dsh-agy-emblem.spin .dsh-agy-orbit-ring {
  transform-origin: 10px 11px;
  animation: dsh-agy-orbit 3.6s linear infinite;
}

/* Conversation Antigravity Atmosphere (scoped strictly via :has(.dsh-agy-mode-dock)) */
[data-conversation-content]:has(.dsh-agy-mode-dock) {
  position: relative;
  background-image: var(--agy-wash);
  background-repeat: no-repeat;
}
[data-conversation-content]:has(.dsh-agy-mode-dock)::before {
  content: "";
  position: absolute;
  top: 0; left: 0; right: 0;
  height: 2px;
  z-index: 4;
  pointer-events: none;
  background: var(--agy-spectral);
  background-size: 200% 100%;
  opacity: 0.72;
  animation: dsh-agy-flow 7.5s linear infinite;
}
[data-conversation-content]:has(.dsh-agy-mode-dock[data-busy="true"])::before {
  height: 2.5px;
  opacity: 1;
  animation-duration: 2.1s;
}
[data-composer-seat]:has(.dsh-agy-mode-dock) [data-composer-card] {
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--agy-accent) 26%, transparent), 0 6px 20px -8px rgba(37, 99, 235, 0.16);
  transition: box-shadow 0.22s ease;
}
[data-composer-seat]:has(.dsh-agy-mode-dock[data-busy="true"]) [data-composer-card] {
  animation: dsh-agy-breathe 2.4s ease-in-out infinite;
}

/* Composer Mode Dock */
.dsh-agy-mode-dock {
  position: relative;
  z-index: 1;
  box-sizing: border-box;
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 0px));
  max-width: var(--dsh-composer-card-max-width, 100%);
  min-width: 0;
  height: auto;
  max-height: none;
  margin: 0 auto;
  padding: 6px 10px;
  border-radius: 10px;
  border: 1px solid var(--agy-border);
  background: color-mix(in srgb, var(--agy-surface-card) 92%, var(--agy-accent-soft));
  font-size: 12px;
  line-height: 18px;
  color: var(--agy-text-muted);
  font-variant-numeric: tabular-nums;
  container-type: inline-size;
}
.dsh-agy-mode-dock::before {
  content: "";
  position: absolute;
  top: 0;
  left: 6px;
  right: 6px;
  height: 2px;
  border-radius: 999px;
  pointer-events: none;
  background: var(--agy-spectral);
  background-size: 200% 100%;
  opacity: 0.65;
  animation: dsh-agy-flow 8s linear infinite;
}
.dsh-agy-mode-dock[data-busy="true"]::before { opacity: 1; animation-duration: 2s; }
.dsh-agy-dock-main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: nowrap;
  min-width: 0;
  width: 100%;
}
.dsh-agy-dock-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  flex-wrap: nowrap;
  overflow: hidden;
}
.dsh-agy-dock-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  flex-wrap: nowrap;
}
.dsh-agy-dock-right button { flex: none; white-space: nowrap; }
.dsh-agy-purge-bar { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.dsh-agy-purge-toggle {
  flex: none;
  min-width: 46px;
  height: 22px; padding: 0 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
  cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 4px; line-height: 18px;
  border: 1px solid transparent; white-space: nowrap;
}
.dsh-agy-purge-toggle.on {
  background: color-mix(in srgb, var(--agy-emerald) 14%, transparent);
  border-color: color-mix(in srgb, var(--agy-emerald) 42%, transparent);
  color: var(--agy-emerald);
}
.dsh-agy-purge-toggle.off {
  background: var(--agy-surface);
  border-color: var(--agy-border-strong);
  color: var(--agy-text-muted);
  font-weight: 600;
}
.dsh-agy-purge-toggle:disabled { opacity: 0.6; cursor: not-allowed; }
.dsh-agy-purge-levels {
  display: inline-flex; align-items: center; flex: none; border: 1px solid var(--agy-border);
  border-radius: 6px; overflow: hidden; background: var(--agy-surface);
}
.dsh-agy-purge-levels.disabled { opacity: 0.5; }
.dsh-agy-purge-lvl {
  flex: none; white-space: nowrap;
  border: none; background: transparent; color: var(--agy-text-dim); padding: 2px 6px;
  font-size: 10.5px; font-weight: 600; cursor: pointer; line-height: 16px;
}
.dsh-agy-purge-lvl:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.1)); color: var(--agy-text); }
.dsh-agy-purge-lvl:disabled,
.dsh-agy-pill:disabled { opacity: 0.45; cursor: not-allowed; }
.dsh-agy-purge-lvl.selected { background: var(--agy-accent-soft); color: var(--agy-accent); }
.dsh-agy-purge-levels.disabled .dsh-agy-purge-lvl.selected,
.dsh-agy-pills.disabled .dsh-agy-pill.selected {
  background: transparent; border-color: var(--agy-border); color: var(--agy-text-dim); font-weight: 500;
}
.dsh-agy-dock-brand { flex: none; font-weight: 600; color: var(--agy-text); white-space: nowrap; }
.dsh-agy-dock-chip {
  padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 500;
  background: var(--agy-accent-soft); color: var(--agy-accent); white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis;
}
.dsh-agy-dock-model {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-agy-dock-concurrency { flex: none; white-space: nowrap; }
.dsh-agy-dock-concurrency.idle {
  background: var(--agy-surface);
  border: 1px solid var(--agy-border);
  color: var(--agy-text-muted);
}
.dsh-agy-dock-concurrency.busy {
  background: color-mix(in srgb, var(--agy-emerald) 14%, transparent);
  color: var(--agy-emerald);
}
.dsh-agy-dock-chip.warn {
  background: color-mix(in srgb, var(--agy-amber) 15%, transparent);
  color: var(--agy-amber);
}
.dsh-agy-dock-strict { flex: none; white-space: nowrap; }
.dsh-agy-dock-ticker {
  flex: 1 1 60px;
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--agy-text); font-size: 11.5px;
}
.dsh-agy-dock-meta {
  flex: none;
  white-space: nowrap;
  font-size: 11.5px;
  color: var(--agy-text-dim);
}
.dsh-agy-dock-steps {
  width: 100%; padding-top: 5px;
  border-top: 1px dashed var(--agy-border); display: flex; flex-direction: column; gap: 2px; min-width: 0;
}
.dsh-agy-dock-switcher {
  display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0; max-width: 100%;
  box-sizing: border-box; padding-top: 5px; border-top: 1px dashed var(--agy-border); overflow: hidden;
}
.dsh-agy-task-tabs {
  display: flex; align-items: center; gap: 5px; flex: 1 1 auto; min-width: 0;
  overflow-x: auto; overflow-y: hidden; scrollbar-width: thin; padding-bottom: 1px;
}
.dsh-agy-task-tab {
  flex: none; white-space: nowrap; display: inline-flex; align-items: center; gap: 5px;
  height: 24px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--agy-border);
  background: var(--agy-surface); color: var(--agy-text-muted); font-size: 11px; line-height: 16px;
  cursor: pointer; font-variant-numeric: tabular-nums;
}
.dsh-agy-task-tab:hover { border-color: var(--agy-accent-border); color: var(--agy-text); }
.dsh-agy-task-tab.selected {
  border-color: var(--agy-accent-border); background: var(--agy-accent-soft);
  color: var(--agy-text); font-weight: 600;
}
.dsh-agy-task-tab[data-status="queued"] {
  border-color: color-mix(in srgb, var(--agy-amber) 36%, var(--agy-border));
}
.dsh-agy-task-tab[data-status="queued"].selected {
  border-color: var(--agy-amber);
  background: color-mix(in srgb, var(--agy-amber) 14%, var(--agy-surface));
}
.dsh-agy-task-tab-model {
  max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-agy-task-tab-meta { color: var(--agy-text-dim); font-size: 10.5px; }
.dsh-agy-task-tab-id {
  font-family: var(--dsw-font-mono, ui-monospace, monospace);
  font-size: 10.5px; color: var(--agy-text-dim);
}
.dsh-agy-dock-switcher-actions {
  display: inline-flex; align-items: center; gap: 4px; flex: none;
}
.dsh-agy-dock-switcher-actions button { flex: none; white-space: nowrap; }
.dsh-agy-dock-switcher-summary {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 11px; color: var(--agy-text-muted);
}
.dsh-agy-dock-file-wrap {
  width: 100%; min-width: 0; border-top: 1px dashed var(--agy-border); padding-top: 4px;
  display: flex; flex-direction: column; gap: 4px;
}
@container (max-width: 780px) {
  .dsh-agy-dock-quota { display: none; }
}
@container (max-width: 680px) {
  .dsh-agy-dock-ticker,
  .dsh-agy-dock-last-steps { display: none; }
}
@container (max-width: 580px) {
  .dsh-agy-dock-brand,
  .dsh-agy-dock-strict { display: none; }
  .dsh-agy-dock-model { max-width: 160px; }
}
@container (max-width: 480px) {
  .dsh-agy-mode-dock { padding: 5px 8px; }
  .dsh-agy-dock-main,
  .dsh-agy-dock-left,
  .dsh-agy-dock-right { gap: 5px; }
  .dsh-agy-dock-elapsed,
  .dsh-agy-dock-console { display: none; }
  .dsh-agy-dock-model { max-width: 110px; }
  .dsh-agy-dock-chip { padding: 1px 5px; font-size: 10.5px; }
  .dsh-agy-purge-toggle { padding: 0 6px; font-size: 10.5px; }
  .dsh-agy-purge-lvl { padding: 2px 4px; font-size: 10px; }
  .dsh-agy-task-tab { height: 22px; padding: 0 6px; font-size: 10.5px; gap: 4px; }
  .dsh-agy-task-tab-model { max-width: 82px; }
  .dsh-agy-dock-switcher-actions .dsh-agy-mini-btn { padding: 1px 6px; font-size: 10px; line-height: 16px; }
}
@container (max-width: 440px) {
  .dsh-agy-mode-dock { padding: 5px 7px; }
  .dsh-agy-dock-main,
  .dsh-agy-dock-left,
  .dsh-agy-dock-right { gap: 4px; }
  .dsh-agy-purge-bar { gap: 3px; }
  .dsh-agy-dock-chip { padding: 1px 5px; font-size: 10px; }
  .dsh-agy-purge-toggle { height: 20px; padding: 0 5px; font-size: 10px; line-height: 16px; }
  .dsh-agy-purge-lvl { padding: 1px 4px; font-size: 9.5px; line-height: 16px; }
  .dsh-agy-dock-right .dsh-agy-mini-btn { padding: 1px 6px; font-size: 10px; line-height: 16px; }
}
@container (max-width: 270px) {
  .dsh-agy-dock-left .dsh-agy-emblem,
  .dsh-agy-dock-model { display: none; }
}

/* Trigger & Popover */
.dsh-agy-root { position: relative; display: inline-flex; align-items: center; min-width: 0; }
.dsh-agy-trigger {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; max-width: 310px; padding: 0 9px;
  border: 1px solid transparent; border-radius: var(--dsw-radius-sm, 7px); background: transparent;
  color: var(--agy-text-muted); font-size: 12.5px; font-weight: 500; line-height: 20px;
  cursor: pointer; white-space: nowrap; transition: background 0.15s ease, border-color 0.15s ease;
}
.dsh-agy-trigger:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.1)); color: var(--agy-text); }
.dsh-agy-trigger[aria-expanded="true"] {
  background: var(--agy-accent-soft); border-color: var(--agy-accent-border); color: var(--agy-text);
}
.dsh-agy-trigger-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.dsh-agy-badge {
  flex: none; padding: 0 6px; border-radius: 999px; font-size: 10.5px; line-height: 17px; font-weight: 600;
  background: var(--agy-accent-soft); color: var(--agy-accent);
}
.dsh-agy-badge.purge-on { background: rgba(16, 185, 129, 0.14); color: var(--agy-emerald); }
.dsh-agy-badge.purge-off { background: var(--agy-surface); border: 1px solid var(--agy-border-strong); color: var(--agy-text-muted); }
.dsh-agy-badge.danger { background: rgba(220, 38, 38, 0.16); color: var(--agy-red); font-weight: 700; }
.dsh-agy-purge-hint {
  padding: 6px 9px; border-radius: 7px; font-size: 11.5px;
  background: var(--agy-surface); border: 1px solid var(--agy-border); color: var(--agy-text-muted);
}
.dsh-agy-purge-warn {
  padding: 6px 9px; border-radius: 7px; font-size: 11.5px; font-weight: 600;
  background: rgba(220, 38, 38, 0.12); border: 1px solid rgba(220, 38, 38, 0.36); color: var(--agy-red);
}
.dsh-agy-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--agy-accent); }
.dsh-agy-dot.busy { background: var(--agy-emerald); animation: dsh-agy-pulse 1.2s ease-in-out infinite; }
.dsh-agy-dot.queued { background: var(--agy-amber); }
.dsh-agy-dot.err { background: var(--agy-red); }
.dsh-agy-popover {
  position: fixed; z-index: 1200; width: min(390px, calc(100vw - 24px)); max-height: min(560px, calc(100dvh - 80px));
  display: flex; flex-direction: column; gap: 11px; padding: 13px; border-radius: 13px;
  border: 1px solid var(--agy-border-strong); background: var(--agy-surface-elevated);
  color: var(--agy-text); box-shadow: var(--agy-shadow); box-sizing: border-box; overflow-y: auto; font-size: 12.5px;
}
.dsh-agy-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dsh-agy-title { display: inline-flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 600; }
.dsh-agy-head-actions { display: inline-flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.dsh-agy-mini-btn {
  border: 1px solid var(--agy-border); background: transparent; color: var(--agy-text-muted);
  border-radius: 6px; padding: 2px 8px; font-size: 11px; line-height: 18px; cursor: pointer;
  font-variant-numeric: tabular-nums;
}
.dsh-agy-mini-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.1)); color: var(--agy-text); }
.dsh-agy-mini-btn.active { border-color: var(--agy-accent-border); background: var(--agy-accent-soft); color: var(--agy-accent); font-weight: 600; }
.dsh-agy-mini-btn.danger { border-color: rgba(220,38,38,.36); color: var(--agy-red); }
.dsh-agy-section { display: flex; flex-direction: column; gap: 6px; }
.dsh-agy-label { font-size: 11px; font-weight: 600; color: var(--agy-text-dim); letter-spacing: 0.01em; }
.dsh-agy-search, .dsh-agy-input {
  width: 100%; box-sizing: border-box; padding: 6px 9px; border-radius: 8px;
  border: 1px solid var(--agy-border); background: var(--agy-surface); color: inherit; font-size: 12px; outline: none;
}
.dsh-agy-search:focus, .dsh-agy-input:focus { border-color: var(--agy-accent-border); }
.dsh-agy-model-list { max-height: 162px; overflow-y: auto; display: flex; flex-direction: column; gap: 3px; padding-right: 2px; }
.dsh-agy-model-item {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%;
  border: 1px solid transparent; border-radius: 8px; padding: 6px 9px; background: transparent;
  color: inherit; text-align: left; font-size: 12.5px; cursor: pointer;
}
.dsh-agy-model-item:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.08)); }
.dsh-agy-model-item.selected {
  border-color: var(--agy-accent-border); background: var(--agy-accent-soft);
  color: var(--agy-accent); font-weight: 600;
}
.dsh-agy-pills { display: flex; flex-wrap: wrap; gap: 5px; }
.dsh-agy-pill {
  border: 1px solid var(--agy-border); background: transparent; color: var(--agy-text-muted);
  border-radius: 7px; padding: 4px 9px; font-size: 11.5px; cursor: pointer;
}
.dsh-agy-pill:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.08)); color: var(--agy-text); }
.dsh-agy-pill.selected {
  border-color: var(--agy-accent-border); background: var(--agy-accent-soft);
  color: var(--agy-accent); font-weight: 600;
}
.dsh-agy-toggle-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 10px; border-radius: 9px; background: var(--agy-surface); border: 1px solid var(--agy-border);
}
.dsh-agy-toggle-copy { display: flex; flex-direction: column; gap: 2px; }
.dsh-agy-toggle-sub { font-size: 11px; color: var(--agy-text-dim); }
.dsh-agy-switch {
  position: relative; width: 34px; height: 19px; flex: none; border: none; border-radius: 999px;
  background: var(--agy-border-strong); cursor: pointer; transition: background 0.16s ease; padding: 0;
}
.dsh-agy-switch::after {
  content: ""; position: absolute; top: 2px; left: 2px; width: 15px; height: 15px;
  border-radius: 50%; background: #ffffff; box-shadow: 0 1px 3px rgba(0,0,0,0.25); transition: transform 0.16s ease;
}
.dsh-agy-switch[aria-checked="true"] { background: var(--agy-accent); }
.dsh-agy-switch[aria-checked="true"]::after { transform: translateX(15px); }
.dsh-agy-quota-strip {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 9px;
  border-radius: 8px; font-size: 11px; color: var(--agy-text-muted); font-variant-numeric: tabular-nums;
  background: var(--agy-surface); border: 1px solid var(--agy-border);
}
.dsh-agy-foot {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 7px;
  border-top: 1px solid var(--agy-border); font-size: 11px; color: var(--agy-text-dim); flex-wrap: wrap;
}
.dsh-agy-err {
  padding: 6px 9px; border-radius: 7px; font-size: 11.5px;
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(220,38,38,.1)); color: var(--agy-red);
}
.dsh-agy-orch-box {
  display: flex; flex-direction: column; gap: 8px; padding: 10px 11px; border-radius: 10px;
  background: var(--agy-surface); border: 1px solid var(--agy-border);
}
.dsh-agy-orch-box.compact { padding: 8px 9px; gap: 7px; }
.dsh-agy-orch-row { display: flex; flex-direction: column; gap: 5px; }
.dsh-agy-orch-row + .dsh-agy-orch-row { padding-top: 7px; border-top: 1px dashed var(--agy-border); }
.dsh-agy-orch-row-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dsh-agy-role-tag {
  flex: none; padding: 1px 6px; border-radius: 5px; font-size: 10px; font-weight: 700;
  letter-spacing: 0.02em; background: var(--agy-accent-soft); color: var(--agy-accent);
}
.dsh-agy-role-tag.executor { background: rgba(16, 185, 129, 0.14); color: var(--agy-emerald); }
.dsh-agy-select {
  margin-left: auto; min-width: 135px; max-width: 195px; padding: 3px 7px; border-radius: 7px;
  border: 1px solid var(--agy-border); background: var(--agy-surface-card); color: var(--agy-text);
  font-size: 11.5px; outline: none; cursor: pointer;
}
.dsh-agy-select:focus { border-color: var(--agy-accent-border); }
.dsh-agy-orch-note { font-size: 10.5px; color: var(--agy-text-dim); padding-top: 2px; }
.dsh-agy-dock-question-hint {
  display: flex; align-items: center; gap: 6px; padding: 4px 9px; border-radius: 7px; font-size: 11.5px;
  background: color-mix(in srgb, var(--agy-amber) 12%, var(--agy-surface));
  border: 1px solid color-mix(in srgb, var(--agy-amber) 36%, transparent);
  color: var(--agy-text);
}
.dsh-agy-question-card {
  display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--agy-amber) 42%, var(--agy-border));
  background: color-mix(in srgb, var(--agy-amber) 6%, var(--agy-surface-card));
}
.dsh-agy-question-card.compact { padding: 9px 11px; gap: 6px; border-radius: 8px; }
.dsh-agy-q-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.dsh-agy-q-title-wrap { display: flex; align-items: center; gap: 7px; min-width: 0; }
.dsh-agy-q-title { font-size: 12.5px; font-weight: 600; color: var(--agy-text); }
.dsh-agy-q-prompt { font-size: 13px; font-weight: 500; color: var(--agy-text); line-height: 1.45; white-space: pre-wrap; }
.dsh-agy-q-options { display: flex; flex-direction: column; gap: 5px; }
.dsh-agy-q-opt {
  display: flex; align-items: flex-start; gap: 8px; width: 100%; padding: 7px 10px; border-radius: 8px;
  border: 1px solid var(--agy-border); background: var(--agy-surface); color: var(--agy-text);
  text-align: left; font-size: 12.5px; cursor: pointer;
}
.dsh-agy-q-opt:hover:not(:disabled) { border-color: var(--agy-accent-border); background: var(--agy-surface-card); }
.dsh-agy-q-opt.selected {
  border-color: var(--agy-accent-border); background: var(--agy-accent-soft); color: var(--agy-text); font-weight: 600;
}
.dsh-agy-q-opt-mark {
  flex: none; min-width: 18px; text-align: center; font-size: 11px; font-weight: 600; color: var(--agy-text-dim); padding-top: 1px;
}
.dsh-agy-q-opt.selected .dsh-agy-q-opt-mark { color: var(--agy-accent); }
.dsh-agy-q-opt-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-agy-q-opt-label { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dsh-agy-q-input {
  width: 100%; box-sizing: border-box; padding: 7px 9px; border-radius: 8px; resize: vertical;
  border: 1px solid var(--agy-border); background: var(--agy-surface); color: var(--agy-text);
  font-size: 12.5px; line-height: 1.45; font-family: inherit; outline: none;
}
.dsh-agy-q-input:focus { border-color: var(--agy-accent-border); }
.dsh-agy-q-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
@media (prefers-reduced-motion: reduce) {
  .dsh-agy-emblem.spin .dsh-agy-orbit-ring,
  [data-conversation-content]:has(.dsh-agy-mode-dock)::before,
  [data-composer-seat]:has(.dsh-agy-mode-dock[data-busy="true"]) [data-composer-card],
  .dsh-agy-mode-dock::before, .dsh-agy-dot.busy { animation: none !important; }
}
`;
