const DIFF_CSS = `
/* Clickable mutation step rows (row click toggles diff; no standalone button) */
.dsh-agy-act-row-expandable {
  width: 100%;
  box-sizing: border-box;
  margin: 0;
  padding: 2px 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.14s ease;
}
.dsh-agy-act-row-expandable:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.09));
}
.dsh-agy-act-row-expandable[aria-expanded="true"],
.dsh-agy-act-row-expandable.open {
  background: color-mix(in srgb, var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1)) 80%, var(--agy-accent-soft));
}
.dsh-agy-act-row-expandable:focus-visible {
  outline: var(--dsw-focus-ring-width, 1.5px) solid var(--dsw-focus-ring-color, var(--agy-accent));
  outline-offset: 1px;
}
.dsh-agy-act-chevron {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  margin-left: 2px;
  color: var(--dsw-alias-label-tertiary, var(--agy-text-dim));
  transition: transform 0.14s ease, color 0.14s ease;
}
.dsh-agy-act-row-expandable[aria-expanded="true"] .dsh-agy-act-chevron,
.dsh-agy-act-row-expandable.open .dsh-agy-act-chevron {
  transform: rotate(90deg);
  color: var(--dsw-alias-label-primary, var(--agy-text));
}

/* Shared header/badge/empty helpers (also used by output file viewer) */
.dsh-agy-diff-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 11px;
  border-bottom: 0.5px solid var(--agy-file-diff-divider);
  background: var(--agy-file-diff-banner);
}
.dsh-agy-diff-kind-badge {
  flex: none;
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 10.5px;
  font-weight: 600;
  background: var(--agy-accent-soft);
  color: var(--agy-accent);
}
.dsh-agy-diff-kind-badge.create {
  background: color-mix(in srgb, var(--agy-file-diff-added-marker) 16%, transparent);
  color: var(--agy-file-diff-added-marker);
}
.dsh-agy-diff-kind-badge.delete {
  background: color-mix(in srgb, var(--agy-file-diff-deleted-marker) 16%, transparent);
  color: var(--agy-file-diff-deleted-marker);
}
.dsh-agy-diff-empty {
  padding: 10px 14px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, var(--agy-text-dim));
}

/* Native DSH FileDiff layout, line numbers, context, and +/- gutter colors */
.dsh-agy-step-diff-wrap {
  margin: 2px 0 4px 16px;
  min-width: 0;
  max-width: calc(100% - 16px);
  box-sizing: border-box;
}
.dsh-agy-filediff-root {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border: 0.5px solid var(--agy-file-diff-border);
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--agy-file-diff-surface);
  color: var(--dsw-alias-label-primary, var(--agy-text));
}
.dsh-agy-filediff-header {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  box-sizing: border-box;
  min-height: 32px;
  padding: 4px 10px;
  border-bottom: 0.5px solid var(--agy-file-diff-divider);
  background: var(--agy-file-diff-banner);
  min-width: 0;
}
.dsh-agy-filediff-status {
  display: flex;
  gap: 12px;
  align-items: center;
  margin: 0;
  padding: 12px 16px;
  font: var(--dsw-font-xs-13, 12.5px/18px inherit);
  color: var(--dsw-alias-label-secondary, var(--agy-text-muted));
}
.dsh-agy-filediff-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  max-height: 360px;
  max-width: 100%;
  overflow: auto;
  padding: 6px 0 12px;
  font: var(--dsw-font-markdown-code-block, 11px/19px var(--ds-font-family-code, 'SF Mono', 'JetBrains Mono', 'Fira Code', Consolas, ui-monospace, monospace));
  font-variant-numeric: tabular-nums;
  text-autospace: no-autospace;
}
.dsh-agy-filediff-body[data-review-view='unified']:not([data-review-wrap]) {
  display: grid;
  grid-template-columns: minmax(max-content, 100%);
  align-content: start;
}
.dsh-agy-filediff-note {
  margin: 0;
  padding: 4px 16px 8px;
  font: var(--dsw-font-xs-13, 12px/18px inherit);
  color: var(--dsw-alias-label-tertiary, var(--agy-text-dim));
}
.dsh-agy-filediff-hunk {
  margin-bottom: 8px;
}
.dsh-agy-filediff-hunk:last-child {
  margin-bottom: 0;
}
.dsh-agy-filediff-hunk-header {
  padding: 4px 16px;
  color: var(--dsw-alias-label-tertiary, var(--agy-text-dim));
  white-space: pre;
}
.dsh-agy-filediff-line {
  display: grid;
  grid-template-columns: 3.5em 3.5em 1.2em minmax(0, 1fr);
  box-sizing: border-box;
  min-height: 22px;
  line-height: 22px;
  white-space: pre;
}
.dsh-agy-filediff-number {
  padding-right: 8px;
  color: var(--dsw-alias-label-tertiary, var(--agy-text-dim));
  text-align: right;
  user-select: none;
}
.dsh-agy-filediff-sign {
  text-align: center;
  user-select: none;
}
.dsh-agy-filediff-text {
  padding-right: 16px;
  min-width: 0;
}
.dsh-agy-filediff-body[data-review-wrap] .dsh-agy-filediff-line {
  white-space: pre-wrap;
}
.dsh-agy-filediff-body[data-review-wrap] .dsh-agy-filediff-text {
  overflow-wrap: anywhere;
}
.dsh-agy-filediff-add {
  --diff-gutter-fill: var(--agy-file-diff-added-gutter);
  --diff-marker: var(--agy-file-diff-added-marker);
  background: var(--agy-file-diff-added-bg);
}
.dsh-agy-filediff-del {
  --diff-gutter-fill: var(--agy-file-diff-deleted-gutter);
  --diff-marker: var(--agy-file-diff-deleted-marker);
  background: var(--agy-file-diff-deleted-bg);
}
.dsh-agy-filediff-add .dsh-agy-filediff-number,
.dsh-agy-filediff-del .dsh-agy-filediff-number {
  background: var(--diff-gutter-fill);
  color: var(--diff-marker);
}
.dsh-agy-filediff-add .dsh-agy-filediff-number:first-child,
.dsh-agy-filediff-del .dsh-agy-filediff-number:first-child {
  box-shadow: inset 3px 0 0 var(--diff-marker);
}
.dsh-agy-filediff-add .dsh-agy-filediff-sign,
.dsh-agy-filediff-del .dsh-agy-filediff-sign {
  color: var(--diff-marker);
}
.dsh-agy-filediff-context .dsh-agy-filediff-text {
  color: var(--dsw-alias-label-secondary, var(--agy-text-muted));
}

@container (max-width: 640px) {
  .dsh-agy-step-diff-wrap {
    margin-left: 4px;
    max-width: calc(100% - 4px);
  }
}
@container (max-width: 480px) {
  .dsh-agy-filediff-header {
    padding: 4px 8px;
  }
  .dsh-agy-filediff-line {
    grid-template-columns: 2.6em 2.6em 1.1em minmax(0, 1fr);
  }
  .dsh-agy-filediff-number {
    padding-right: 6px;
  }
  .dsh-agy-filediff-hunk-header {
    padding: 3px 10px;
  }
}
`;

function ensureStylesInjected() {
  if (typeof document === "undefined") return;
  let tag = document.querySelector('style[data-plugin-css="' + STYLE_TAG_ID + '"]');
  if (!tag) {
    tag = document.createElement("style");
    tag.dataset.plugin = "dsh-antigravity-mode";
    tag.dataset.pluginCss = STYLE_TAG_ID;
    document.head.appendChild(tag);
  }
  const fullCss = CORE_CSS + "\n" + DASHBOARD_CSS + "\n" + TASKS_CSS + "\n" + DIFF_CSS;
  if (tag.textContent !== fullCss) tag.textContent = fullCss;
}
