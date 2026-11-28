import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

function findChromiumBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
  ].filter(Boolean)
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return ''
}

function killBrowserTree(proc) {
  if (!proc || !proc.pid) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      return
    } catch { /* fallback below */ }
  }
  try {
    if (!proc.killed) proc.kill('SIGKILL')
  } catch { /* ignore */ }
}

function buildLayoutScenarioHtml(scenario) {
  const now = Date.now()
  const manyTasks = [
    {
      task_id: 'task-run-01-alpha',
      status: 'running',
      model: 'gemini-4-neon-xhigh',
      prompt_preview: 'Implement concurrent task switcher & responsive diff table',
      created_at: new Date(now - 24000).toISOString(),
      started_at: new Date(now - 24000).toISOString(),
      started_seq: 1,
      total_steps: 4,
      file_changes: [{ path: 'src/app.js', rel_path: 'src/app.js', name: 'app.js', kind: 'edit', added: 4, removed: 2 }],
      last_step: { action_label: 'Edited', target_label: 'src/app.js', diff: { added: 4, removed: 2 } },
      recent_steps: [
        { step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', activity_kind: 'analyze', action_label: 'Analyzed', target_label: 'src/app.js', detail: '40 lines' },
        { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', activity_kind: 'edit', action_label: 'Edited', target_label: 'src/app.js', diff: { added: 4, removed: 2, isNew: false, isDeleted: false }, has_diff: true },
      ],
    },
    {
      task_id: 'task-run-02-beta',
      status: 'running',
      model: 'claude-opus-4-7-max',
      prompt_preview: 'Audit security boundaries for module bridge',
      created_at: new Date(now - 15000).toISOString(),
      started_at: new Date(now - 15000).toISOString(),
      started_seq: 2,
      total_steps: 2,
      last_step: { action_label: 'Analyzed', target_label: 'lib/http-api.js' },
      recent_steps: [
        { step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', activity_kind: 'analyze', action_label: 'Analyzed', target_label: 'lib/http-api.js', detail: '160 lines' },
        { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', activity_kind: 'edit', action_label: 'Edited', target_label: 'lib/http-api.js', diff: { added: 3, removed: 1, isNew: false, isDeleted: false }, has_diff: true },
      ],
    },
    {
      task_id: 'task-run-03-gamma',
      status: 'running',
      model: 'gemini-4-hydrogen-high',
      prompt_preview: 'Build sidebar task log filters',
      created_at: new Date(now - 11000).toISOString(),
      started_at: new Date(now - 11000).toISOString(),
      started_seq: 3,
      total_steps: 1,
      recent_steps: [],
    },
    {
      task_id: 'task-run-04-delta',
      status: 'running',
      model: 'gemini-4-neon-high',
      prompt_preview: 'Refactor diff store persistence',
      created_at: new Date(now - 6000).toISOString(),
      started_at: new Date(now - 6000).toISOString(),
      started_seq: 4,
      total_steps: 1,
      recent_steps: [],
    },
    {
      task_id: 'task-q-05-epsilon',
      status: 'queued',
      queue_position: 1,
      queued_reason: 'concurrency_limit',
      model: 'gemini-4-neon-low',
      prompt_preview: 'Queued verification slice awaiting slot',
      created_at: new Date(now - 4000).toISOString(),
      total_steps: 0,
      recent_steps: [],
    },
    {
      task_id: 'task-q-06-zeta',
      status: 'queued',
      queue_position: 2,
      queued_reason: 'file_conflict',
      conflicting_files: ['src/app.js'],
      model: 'gemini-3.8-flash-low',
      prompt_preview: 'Queued edit on shared file src/app.js',
      created_at: new Date(now - 2000).toISOString(),
      total_steps: 0,
      recent_steps: [],
    },
  ]

  const completedHistoryTask = {
    task_id: 'task-done-00-hist',
    status: 'completed',
    model: 'gemini-4-neon-xhigh',
    workspace: 'G:/repo/demo',
    conversation_id: 'conv-demo-001',
    prompt_preview: 'Historical multi-step refactoring with step-level diffs',
    created_at: new Date(now - 120000).toISOString(),
    completed_at: new Date(now - 90000).toISOString(),
    duration_seconds: 30.2,
    total_steps: 3,
    usage: { total_tokens: 4200, input_tokens: 3000, output_tokens: 1200 },
    full_output_path: 'C:/Users/demo/.dsh/antigravity-mode/outputs/task-done-00-hist.md',
    file_changes: [{ path: 'G:/repo/demo/src/app.js', rel_path: 'src/app.js', name: 'app.js', kind: 'edit', added: 2, removed: 1 }],
    lifecycle_events: [
      { type: 'queued', at: new Date(now - 120000).toISOString() },
      { type: 'started', at: new Date(now - 119000).toISOString() },
      { type: 'finished', at: new Date(now - 90000).toISOString() },
    ],
    recent_steps: [
      { step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', activity_kind: 'analyze', action_label: 'Analyzed', target_label: 'src/app.js', detail: '20 lines' },
      { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', activity_kind: 'edit', action_label: 'Edited', target_label: 'src/app.js', diff: { added: 2, removed: 1, isNew: false, isDeleted: false }, has_diff: true },
      { step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'write_file', activity_kind: 'create', action_label: 'Created', target_label: 'src/extra.js', diff: { added: 2, removed: 0, isNew: true, isDeleted: false }, has_diff: true },
    ],
  }

  const statePayload = {
    ok: true,
    defaults: { modelFamily: 'gemini-4-neon', modelSlug: 'gemini-4-neon-xhigh', strictDelegation: false, maxConcurrentTasks: 4, purge: { enabled: false, level: 'L1' } },
    effective: { modelFamily: 'gemini-4-neon', modelSlug: 'gemini-4-neon-xhigh', strictDelegation: false, maxConcurrentTasks: 4, purge: { enabled: false, level: 'L1' } },
    families: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: [{ id: 'xhigh', label: 'XHigh', slug: 'gemini-4-neon-xhigh' }] }],
    quota: { ok: true, groups: [{ name: 'Gemini', buckets: [{ window: '5h', remainingPercent: 95 }] }] },
    purge: { enabled: false, level: 'L1' },
    concurrency: { limit: 4, running: 4, queued: 2 },
    activeTasks: manyTasks,
    activeTask: manyTasks[0],
  }

  const stepDiffPayload = {
    ok: true,
    found: true,
    task_id: 'task-done-00-hist',
    step_index: 2,
    step: {
      step_index: 2,
      path: 'G:/repo/demo/src/app.js',
      rel_path: 'src/app.js',
      name: 'app.js',
      kind: 'edit',
      added: 2,
      removed: 1,
      isNew: false,
      isDeleted: false,
      hunks: [
        {
          oldStart: 4,
          oldCount: 4,
          newStart: 4,
          newCount: 5,
          header: '@@ -4,4 +4,5 @@',
          lines: [
            { type: 'ctx', oldLine: 4, newLine: 4, text: 'export function runVeryLongIdentifierCheck(configurationOptions) {' },
            { type: 'del', oldLine: 5, newLine: null, text: '  const status = "legacy-old-value-placeholder"' },
            { type: 'add', oldLine: null, newLine: 5, text: '  const status = "updated-new-value-placeholder"' },
            { type: 'add', oldLine: null, newLine: 6, text: '  const verified = true' },
            { type: 'ctx', oldLine: 6, newLine: 7, text: '  return status' },
          ],
        },
      ],
    },
  }

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
:root {
  --dsw-alias-bg-base: #ffffff;
  --dsw-alias-bg-layer-2: #f8fafc;
  --dsw-alias-bg-layer-3: #ffffff;
  --dsw-alias-card-fill: #ffffff;
  --dsw-alias-label-primary: #0f172a;
  --dsw-alias-label-secondary: #475569;
  --dsw-alias-label-tertiary: #64748b;
  --dsw-alias-border-l2: rgba(15, 23, 42, 0.12);
  --dsw-alias-border-l3: rgba(15, 23, 42, 0.18);
  --dsw-radius-panel: 24px;
  --dsw-specific-input-major: #ffffff;
  --dsh-conversation-column-width: ${scenario.width}px;
  --dsh-composer-card-max-width: calc(clamp(320px, calc(${scenario.width}px - 32px), 920px));
  --dsh-composer-side-clearance: 16px;
}
body[data-ds-dark-theme] {
  --dsw-alias-bg-base: #13151a;
  --dsw-alias-bg-layer-2: #181a1f;
  --dsw-alias-bg-layer-3: #232730;
  --dsw-alias-card-fill: #1f2229;
  --dsw-alias-label-primary: #f1f5f9;
  --dsw-alias-label-secondary: #cbd5e1;
  --dsw-alias-label-tertiary: #94a3b8;
  --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
  --dsw-alias-border-l3: rgba(255, 255, 255, 0.18);
  --dsw-specific-input-major: #1b1e25;
}
html, body {
  margin: 0; padding: 0; width: 100%; height: 100%;
  overflow: hidden;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
}
#app { height: 100%; width: 100%; display: flex; flex-direction: column; min-width: 0; }
.ib-card {
  box-sizing: border-box;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance));
  max-width: var(--dsh-composer-card-max-width);
  margin: 6px auto 0;
  min-height: 76px;
  border-radius: 20px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-input-major);
  padding: 12px 16px;
}
</style>
</head>
<body ${scenario.dark ? 'data-ds-dark-theme=""' : ''}>
<div id="app"></div>
<script>
const STATE = ${JSON.stringify(statePayload)};
const ALL_TASKS = [...${JSON.stringify(manyTasks)}, ${JSON.stringify(completedHistoryTask)}];
const STEP_DIFF = ${JSON.stringify(stepDiffPayload)};
const OUTPUT_TEXT = "# Antigravity Task task-done-00-hist\\n\\n## 完整输出\\n\\nVerified multi-step refactoring completed cleanly.";

window.fetch = async (_url, init) => {
  const body = JSON.parse(init.body || '{}');
  let payload = { ok: true };
  if (body.op === 'state') payload = STATE;
  else if (body.op === 'listTasks') payload = { ok: true, tasks: ALL_TASKS };
  else if (body.op === 'getTask') {
    const hit = ALL_TASKS.find((t) => t.task_id === body.taskId) || ALL_TASKS[0];
    payload = { ok: true, task: hit };
  }
  else if (body.op === 'readStepDiff') payload = STEP_DIFF;
  else if (body.op === 'readOutput') payload = { ok: true, path: 'C:/tmp/out.md', content: OUTPUT_TEXT, totalChars: OUTPUT_TEXT.length };
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => JSON.stringify(payload),
  };
};
window.setInterval = () => 1;
window.clearInterval = () => {};

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'path', 'ellipse', 'circle', 'g', 'defs', 'linearGradient', 'stop', 'rect']);

function appendChildDom(parent, child, inSvg) {
  if (child === null || child === undefined || typeof child === 'boolean') return;
  if (Array.isArray(child)) {
    for (const item of child) appendChildDom(parent, item, inSvg);
    return;
  }
  if (typeof child === 'string' || typeof child === 'number') {
    parent.appendChild(document.createTextNode(String(child)));
    return;
  }
  parent.appendChild(renderVNode(child, inSvg));
}

function renderVNode(vnode, parentSvg = false) {
  if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return document.createComment('empty');
  if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
  if (Array.isArray(vnode)) {
    const frag = document.createDocumentFragment();
    for (const c of vnode) appendChildDom(frag, c, parentSvg);
    return frag;
  }
  if (typeof vnode.type === 'function') {
    return renderVNode(vnode.type(Object.assign({}, vnode.props, { children: vnode.children })), parentSvg);
  }
  const isSvg = parentSvg || SVG_TAGS.has(vnode.type);
  const el = isSvg ? document.createElementNS(SVG_NS, vnode.type) : document.createElement(vnode.type);
  const props = vnode.props || {};
  for (const [k, v] of Object.entries(props)) {
    if (k === 'children' || k === 'key' || k === 'ref' || v === undefined || v === null || v === false) continue;
    if (k === 'className') el.setAttribute('class', String(v));
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'disabled') { if (v) el.setAttribute('disabled', ''); }
    else if (k === 'value') el.value = String(v);
    else {
      const attr = k === 'stopColor' ? 'stop-color' : k === 'strokeWidth' ? 'stroke-width' : k === 'strokeOpacity' ? 'stroke-opacity' : k === 'strokeLinejoin' ? 'stroke-linejoin' : k === 'strokeLinecap' ? 'stroke-linecap' : k === 'tabIndex' ? 'tabindex' : k;
      el.setAttribute(attr, v === true ? '' : String(v));
    }
  }
  for (const child of (vnode.children || [])) appendChildDom(el, child, isSvg);
  return el;
}

const mountState = { hooks: [], effects: [], subs: [], hookIdx: 0, comp: null, props: null, container: null };
function rerender() {
  if (!mountState.comp || !mountState.container) return;
  mountState.hookIdx = 0;
  const vnode = mountState.comp(mountState.props);
  mountState.container.innerHTML = '';
  mountState.container.appendChild(renderVNode(vnode));
  for (const eff of mountState.effects) {
    if (eff && eff.pending) {
      eff.pending = false;
      eff.fn();
    }
  }
}

const reactDomShim = {
  createElement(type, props, ...children) { return { type, props: props || {}, children }; },
  useState(init) {
    const idx = mountState.hookIdx++;
    if (!(idx in mountState.hooks)) mountState.hooks[idx] = typeof init === 'function' ? init() : init;
    const set = (v) => {
      const next = typeof v === 'function' ? v(mountState.hooks[idx]) : v;
      if (Object.is(next, mountState.hooks[idx])) return;
      mountState.hooks[idx] = next;
      queueMicrotask(rerender);
    };
    return [mountState.hooks[idx], set];
  },
  useRef(init) {
    const idx = mountState.hookIdx++;
    if (!(idx in mountState.hooks)) mountState.hooks[idx] = { current: init };
    return mountState.hooks[idx];
  },
  useCallback(fn, deps) {
    const idx = mountState.hookIdx++;
    const prev = mountState.hooks[idx];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
    if (changed) mountState.hooks[idx] = { fn, deps };
    return mountState.hooks[idx].fn;
  },
  useEffect(fn, deps) {
    const idx = mountState.hookIdx++;
    const prev = mountState.effects[idx];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
    if (changed) mountState.effects[idx] = { fn, deps, pending: true };
  },
  useSyncExternalStore(sub, getSnap) {
    const idx = mountState.hookIdx++;
    if (!mountState.subs[idx]) mountState.subs[idx] = sub(rerender);
    return getSnap();
  },
};

let loadedEntry = null;
window.__ModuleLoader__ = { load(entry) { loadedEntry = entry; } };
</script>
<script src="/client.js"></script>
<script type="module">
const exports = loadedEntry.factory((id) => {
  if (id === 'react') return reactDomShim;
  if (id === 'react-dom') return { createPortal: (el) => el };
  throw new Error('Unexpected require: ' + id);
});
let dockEntry = null;
let tasksEntry = null;
exports.apply({
  sessions: {
    list: {
      subscribe: () => () => {},
      getSnapshot: () => ({ byId: { 'sess-ui-resp': { projectionValues: { agentPreset: 'antigravity' } } } }),
    },
  },
  layout: { selectPanel: () => {} },
  uiWorkspace: { startSession: () => {} },
  slots: {
    register(spec, comp) { return { spec, comp }; },
    inject(slotName, factory) {
      const res = factory();
      if (slotName === 'conversation.input.dock') dockEntry = res;
      if (slotName === 'main' && res && res.spec?.key === 'antigravity-tasks') tasksEntry = res;
    },
  },
});

const app = document.getElementById('app');
const mode = ${JSON.stringify(scenario.mode)};
const settle = async () => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    rerender();
    await new Promise((r) => requestAnimationFrame(r));
  }
};

if (mode === 'dock') {
  const wrap = document.createElement('div');
  wrap.style.padding = '12px 0';
  const dockSlot = document.createElement('div');
  const card = document.createElement('div');
  card.className = 'ib-card';
  card.textContent = '输入消息…';
  wrap.appendChild(dockSlot);
  wrap.appendChild(card);
  app.appendChild(wrap);
  mountState.comp = dockEntry.comp;
  mountState.props = dockEntry.spec.inject('sess-ui-resp');
  mountState.container = dockSlot;
  rerender();
  await settle();
  // Select first running task with steps (task-run-01-alpha) then click step 2 row to expand diff
  const t1Btn = document.querySelector('[data-task-switch="task-run-01-alpha"]');
  if (t1Btn) t1Btn.click();
  await settle();
  const diffRow = document.querySelector('[data-step-row="2"]');
  if (diffRow) diffRow.click();
  await settle();
} else {
  mountState.comp = tasksEntry.comp;
  mountState.props = tasksEntry.spec.inject();
  mountState.container = app;
  rerender();
  await settle();
  if (mode === 'tasks-detail') {
    const row = document.querySelector('[data-task-list-row="task-done-00-hist"]');
    if (row) row.click();
    await settle();
    const diffRow = document.querySelector('[data-step-row="2"]');
    if (diffRow) diffRow.click();
    await settle();
    const outBtn = document.querySelector('[data-open-output-file="true"]');
    if (outBtn) outBtn.click();
    await settle();
  }
}

const rect = (el) => {
  if (!el) return null;
  const b = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return {
    top: b.top, bottom: b.bottom, left: b.left, right: b.right,
    width: b.width, height: b.height,
    scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
    scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
    backgroundColor: cs.backgroundColor,
    color: cs.color,
    boxShadow: cs.boxShadow,
  };
};

const stepDiffEl = document.querySelector('[data-step-diff-panel="2"]');
const metrics = {
  id: ${JSON.stringify(scenario.id)},
  mode,
  viewportWidth: window.innerWidth,
  bodyBg: getComputedStyle(document.body).backgroundColor,
  bodyColor: getComputedStyle(document.body).color,
  dock: rect(document.querySelector('.dsh-agy-mode-dock')),
  dockMain: rect(document.querySelector('.dsh-agy-dock-main')),
  dockSwitcher: rect(document.querySelector('[data-agy-task-switcher="true"]')),
  taskTabs: rect(document.querySelector('.dsh-agy-task-tabs')),
  tabCount: document.querySelectorAll('[data-task-switch]').length,
  tasksPage: rect(document.querySelector('.dsh-agy-tasks-page')),
  toolbar: rect(document.querySelector('[data-tasks-toolbar="true"]')),
  taskRows: [...document.querySelectorAll('[data-task-list-row]')].map((el) => rect(el)),
  detailHeader: rect(document.querySelector('.dsh-agy-detail-header')),
  metaCells: [...document.querySelectorAll('.dsh-agy-meta-cell')].map((el) => rect(el)),
  stepDiff: rect(stepDiffEl),
  diffRenderer: stepDiffEl ? stepDiffEl.getAttribute('data-diff-renderer') : '',
  tableCount: document.querySelectorAll('table').length,
  stepToggleCount: document.querySelectorAll('[data-step-diff-toggle], .dsh-agy-step-toggle').length,
  addLine: rect(document.querySelector('[data-diff-line="add"]')),
  delLine: rect(document.querySelector('[data-diff-line="del"]')),
  ctxLine: rect(document.querySelector('[data-diff-line="ctx"]')),
  addGutter: rect(document.querySelector('[data-diff-line="add"] .dsh-agy-filediff-number')),
  delGutter: rect(document.querySelector('[data-diff-line="del"] .dsh-agy-filediff-number')),
  outputViewer: rect(document.querySelector('[data-output-file-viewer="true"]')),
};
window.parent.postMessage({ type: 'ui-resp-metrics', metrics }, '*');
</script>
</body>
</html>`
}

test('Concurrent task switcher, tasks log page, and step-level git diff render without clipping or overlap across widths and dark/light themes', { timeout: 30000 }, async (t) => {
  const browser = findChromiumBrowser()
  if (!browser) {
    t.skip('No local Chromium/Edge binary available for headless layout verification')
    return
  }

  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  const scenarios = [
    { id: 'dock-1280-light', mode: 'dock', width: 1280, height: 760, dark: false },
    { id: 'dock-480-light', mode: 'dock', width: 480, height: 760, dark: false },
    { id: 'dock-380-dark', mode: 'dock', width: 380, height: 760, dark: true },
    { id: 'tasks-list-1280-light', mode: 'tasks-list', width: 1280, height: 820, dark: false },
    { id: 'tasks-list-480-light', mode: 'tasks-list', width: 480, height: 820, dark: false },
    { id: 'tasks-list-380-dark', mode: 'tasks-list', width: 380, height: 820, dark: true },
    { id: 'tasks-detail-1280-light', mode: 'tasks-detail', width: 1280, height: 900, dark: false },
    { id: 'tasks-detail-480-light', mode: 'tasks-detail', width: 480, height: 900, dark: false },
    { id: 'tasks-detail-380-dark', mode: 'tasks-detail', width: 380, height: 900, dark: true },
  ]

  let resolveReport
  let rejectReport
  const reportPromise = new Promise((res, rej) => {
    resolveReport = res
    rejectReport = rej
  })

  const server = http.createServer((req, res) => {
    const urlPath = String(req.url || '/')
    if (urlPath === '/client.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(clientCode)
      return
    }
    if (urlPath === '/report' && req.method === 'POST') {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
        try { resolveReport(JSON.parse(body)) } catch (err) { rejectReport(err) }
      })
      return
    }
    const match = urlPath.match(/^\/frame\/([a-z0-9-]+)$/)
    if (match) {
      const sc = scenarios.find((s) => s.id === match[1])
      if (!sc) { res.writeHead(404); res.end('not found'); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(buildLayoutScenarioHtml(sc))
      return
    }
    const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script>
const expectedIds = ${JSON.stringify(scenarios.map((s) => s.id))};
const collected = new Map();
let sent = false;
window.addEventListener('message', (ev) => {
  if (ev.data && ev.data.type === 'ui-resp-metrics' && ev.data.metrics) {
    collected.set(ev.data.metrics.id, ev.data.metrics);
    if (!sent && collected.size >= expectedIds.length) {
      sent = true;
      fetch('/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(expectedIds.map((id) => collected.get(id))) });
    }
  }
});
</script>
${scenarios.map((s) => `<iframe src="/frame/${s.id}" style="width:${s.width}px;height:${s.height}px;border:0;display:block"></iframe>`).join('\n')}
</body></html>`
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-ui-resp-'))
  let proc = null
  let timeoutTimer = null

  try {
    const { port } = server.address()
    let stderr = ''
    const exitPromise = new Promise((resolveExit) => {
      proc = spawn(browser, [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${userDataDir}`,
        '--window-size=1400,960',
        `http://127.0.0.1:${port}/`,
      ], { stdio: ['ignore', 'ignore', 'pipe'] })
      proc.stderr.on('data', (d) => { stderr += d })
      proc.on('error', (err) => { rejectReport(err); resolveExit() })
      proc.on('close', () => resolveExit())
    })
    timeoutTimer = setTimeout(() => {
      rejectReport(new Error(`Timed out waiting for responsive layout report. stderr=${stderr}`))
    }, 20000)

    const results = await reportPromise
    clearTimeout(timeoutTimer)
    timeoutTimer = null
    killBrowserTree(proc)
    await exitPromise

    const byId = new Map(results.map((r) => [r.id, r]))

    for (const r of results) {
      if (r.mode === 'dock') {
        assert.ok(r.dock && r.dock.height >= 40, `${r.id}: dock not rendered`)
        assert.ok(r.dock.scrollWidth <= r.dock.clientWidth + 1, `${r.id}: dock overflowed horizontally (${r.dock.scrollWidth} > ${r.dock.clientWidth})`)
        assert.ok(r.dock.left >= -0.5 && r.dock.right <= r.viewportWidth + 1, `${r.id}: dock exceeded viewport`)
        assert.ok(r.dockMain.clientHeight <= 40, `${r.id}: main bar wrapped (${r.dockMain.clientHeight}px)`)
        assert.equal(r.tabCount, 6)
        assert.ok(r.dockSwitcher.scrollWidth <= r.dockSwitcher.clientWidth + 1, `${r.id}: switcher stretched beyond dock`)
        assert.ok(r.taskTabs.scrollWidth >= r.taskTabs.clientWidth, `${r.id}: tab container should contain horizontal scroll`)
        assert.ok(r.stepDiff && r.stepDiff.height > 40, `${r.id}: step diff should expand cleanly inside dock`)
        assert.ok(r.stepDiff.right <= r.dock.right + 1, `${r.id}: step diff overflowed dock`)
        assert.equal(r.tableCount, 0, `${r.id}: must not render self-drawn <table> diff`)
        assert.equal(r.stepToggleCount, 0, `${r.id}: must not render standalone diff toggle button`)
        assert.equal(r.diffRenderer, 'dsh-filediff')
        assert.match(r.addGutter.boxShadow, /3px/)
        assert.match(r.delGutter.boxShadow, /3px/)
        assert.notEqual(r.addLine.backgroundColor, r.delLine.backgroundColor)
        assert.notEqual(r.addLine.backgroundColor, r.ctxLine.backgroundColor)
      } else if (r.mode === 'tasks-list') {
        assert.ok(r.tasksPage.scrollWidth <= r.tasksPage.clientWidth + 1, `${r.id}: tasks list overflowed horizontally (${r.tasksPage.scrollWidth} > ${r.tasksPage.clientWidth})`)
        assert.ok(r.toolbar.right <= r.viewportWidth + 1, `${r.id}: toolbar overflowed viewport`)
        assert.equal(r.taskRows.length, 7)
        for (let i = 0; i < r.taskRows.length; i += 1) {
          const row = r.taskRows[i]
          assert.ok(row.left >= -0.5 && row.right <= r.viewportWidth + 1, `${r.id}: row ${i} exceeded viewport`)
          assert.ok(row.scrollWidth <= row.clientWidth + 1, `${r.id}: row ${i} overflowed horizontally`)
          if (i + 1 < r.taskRows.length) {
            assert.ok(row.bottom <= r.taskRows[i + 1].top + 0.5, `${r.id}: task rows overlapped vertically`)
          }
        }
      } else if (r.mode === 'tasks-detail') {
        assert.ok(r.tasksPage.scrollWidth <= r.tasksPage.clientWidth + 1, `${r.id}: tasks detail overflowed horizontally (${r.tasksPage.scrollWidth} > ${r.tasksPage.clientWidth})`)
        assert.ok(r.detailHeader.right <= r.viewportWidth + 1, `${r.id}: detail header overflowed`)
        assert.ok(r.metaCells.length >= 6)
        for (let i = 0; i < r.metaCells.length; i += 1) {
          const cell = r.metaCells[i]
          assert.ok(cell.right <= r.viewportWidth + 1, `${r.id}: meta cell ${i} overflowed viewport`)
        }
        assert.ok(r.stepDiff && r.stepDiff.height > 40, `${r.id}: detail step diff missing`)
        assert.ok(r.stepDiff.right <= r.viewportWidth + 1, `${r.id}: detail step diff exceeded viewport`)
        assert.equal(r.tableCount, 0, `${r.id}: must not render self-drawn <table> diff`)
        assert.equal(r.stepToggleCount, 0, `${r.id}: must not render standalone diff toggle button`)
        assert.equal(r.diffRenderer, 'dsh-filediff')
        assert.match(r.addGutter.boxShadow, /3px/)
        assert.match(r.delGutter.boxShadow, /3px/)
        assert.notEqual(r.addLine.backgroundColor, r.delLine.backgroundColor)
        assert.notEqual(r.addLine.backgroundColor, r.ctxLine.backgroundColor)
        assert.ok(r.outputViewer && r.outputViewer.right <= r.viewportWidth + 1, `${r.id}: output viewer exceeded viewport`)
      }
    }

    // Light vs Dark theme contrast assertions
    assert.notEqual(byId.get('dock-480-light').dock.backgroundColor, byId.get('dock-380-dark').dock.backgroundColor)
    assert.notEqual(byId.get('dock-480-light').dock.color, byId.get('dock-380-dark').dock.color)
    assert.notEqual(byId.get('tasks-detail-480-light').bodyBg, byId.get('tasks-detail-380-dark').bodyBg)
    assert.notEqual(byId.get('tasks-detail-480-light').addLine.backgroundColor, byId.get('tasks-detail-380-dark').addLine.backgroundColor)
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer)
    killBrowserTree(proc)
    server.close()
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') throw err
    }
  }
})
