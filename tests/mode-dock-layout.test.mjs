import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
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

function loadHostConversationCss() {
  const dshRoot = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai')
    : ''
  const convPath = join(dshRoot, 'dsh-client-ui-conversation', 'src', 'client', 'skeleton', 'ConversationRoot.module.css')
  const heroPath = join(dshRoot, 'dsh-client-ui-conversation', 'src', 'client', 'skeleton', 'HeroShell.module.css')
  const inputPath = join(dshRoot, 'dsh-client-ui-conversation', 'src', 'client', 'skeleton', 'InputBar.module.css')
  if (existsSync(convPath) && existsSync(heroPath) && existsSync(inputPath)) {
    const convCss = readFileSync(convPath, 'utf8')
      .replace(/\.root\b/g, '.cr-root')
      .replace(/\.body\b/g, '.cr-body')
      .replace(/\.scrollBody\b/g, '.cr-scrollBody')
      .replace(/\.composerSeat\b/g, '.cr-composerSeat')
      .replace(/\.composerStack\b/g, '.cr-composerStack')
      .replace(/\.composerHero\b/g, '.cr-composerHero')
      .replace(/\.heroWorkspaceRow\b/g, '.cr-heroWorkspaceRow')
    const heroCss = readFileSync(heroPath, 'utf8')
      .replace(/\.root\b/g, '.hs-root')
      .replace(/\.stack\b/g, '.hs-stack')
      .replace(/\.headline\b/g, '.hs-headline')
    const inputCss = readFileSync(inputPath, 'utf8')
      .replace(/\.root\b/g, '.ib-root')
      .replace(/\.hero\b/g, '.ib-hero')
      .replace(/\.card\b/g, '.ib-card')
      .replace(/\.dock\b/g, '.ib-dock')
    return `${convCss}\n${heroCss}\n${inputCss}`
  }

  return `
.cr-root { position: relative; display: flex; flex-direction: column; height: 100%; min-width: 0; background: var(--dsw-alias-bg-base); }
.cr-root[data-phase='active'] { overflow: hidden; }
.cr-body {
  position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0;
  --dsh-chat-content-width: clamp(680px, calc(var(--dsh-conversation-column-width, 0px) * 0.64), 920px);
  --dsh-composer-card-max-width: calc(var(--dsh-chat-content-width) + 32px);
  --dsh-composer-side-clearance: 16px;
}
.cr-scrollBody { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; }
.cr-root[data-phase='hero'] .cr-scrollBody { justify-content: center; overflow-y: auto; }
.cr-composerSeat { display: flex; flex: none; flex-direction: column; }
.cr-root[data-phase='active'] .cr-composerSeat { position: sticky; bottom: 0; margin-top: auto; z-index: 9; will-change: transform; }
.cr-composerStack { --dsh-composer-stack-gap: 6px; display: flex; flex-direction: column; gap: var(--dsh-composer-stack-gap); }
.cr-composerHero { align-self: center; gap: 8px; padding-bottom: 32px; width: min(calc(var(--dsh-composer-card-max-width) + 2 * var(--dsh-composer-side-clearance)), 100%); z-index: 1; }
.cr-heroWorkspaceRow { display: flex; align-items: center; gap: 8px; min-width: 0; margin-top: 4px; padding: 0 16px 0 20px; }
.hs-root { display: flex; align-items: center; justify-content: center; height: 100%; min-width: 0; padding: 0 24px; }
.hs-stack { display: flex; flex-direction: column; align-items: stretch; gap: 12px; width: 100%; max-width: var(--dsh-composer-card-max-width); overflow: visible; }
.hs-headline { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; font-size: 26px; line-height: 32px; font-weight: 500; }
.ib-root { display: flex; flex-direction: column; align-items: center; padding: 0 var(--dsh-composer-side-clearance) 4px; }
.ib-hero { padding: 0 var(--dsh-composer-side-clearance); }
.ib-card { box-sizing: border-box; width: 100%; max-width: var(--dsh-composer-card-max-width); min-height: 112px; border-radius: var(--dsw-radius-panel); background: var(--dsw-specific-input-major); border: 1px solid var(--dsw-alias-border-l2); }
`
}

function buildScenarioFrameHtml(hostCss, clientCode, scenario) {
  const longModelSlug = 'orchestrator-gemini-4-neon-xhigh-claude-opus-4-7-max'
  const purgeCfg = scenario.purge || { enabled: true, level: 'L1' }
  const statePayload = {
    ok: true,
    defaults: { modelFamily: 'orchestrator', modelSlug: longModelSlug, strictDelegation: true, maxConcurrentTasks: 3, purge: purgeCfg },
    effective: { modelFamily: 'orchestrator', modelSlug: longModelSlug, strictDelegation: true, maxConcurrentTasks: 3, purge: purgeCfg },
    families: [
      {
        id: 'orchestrator',
        name: 'Orchestrator: Gemini 4 Neon (XHigh) → Claude Opus 4.7 Max',
        vendor: 'orchestrator',
        efforts: [],
      },
    ],
    quota: {
      ok: true,
      groups: [
        { name: 'Gemini', buckets: [{ window: '5h', remainingPercent: 100 }, { window: 'weekly', remainingPercent: 95 }] },
      ],
    },
    purge: purgeCfg,
    concurrency: { limit: 3, running: 2, queued: 1 },
    activeTasks: scenario.withSteps
      ? [
          {
            task_id: 't-run-1',
            status: 'running',
            created_at: new Date(Date.now() - 12000).toISOString(),
            total_steps: 4,
            last_step: { action_label: 'Analyzed', target_label: 'src/client/05-mode-dock.js' },
            recent_steps: [
              { step_index: 1, activity_kind: 'analyze', action_label: 'Analyzed', target_label: 'src/client/02-styles-core.js', detail: '411 lines' },
              { step_index: 2, activity_kind: 'edit', action_label: 'Edited', target_label: 'src/client/05-mode-dock.js', diff: { added: 15, removed: 6 } },
            ],
          },
          { task_id: 't-run-2', status: 'running', created_at: new Date(Date.now() - 8000).toISOString(), total_steps: 1 },
          { task_id: 't-q-3', status: 'queued', queue_position: 1, prompt_preview: 'Verify responsive layout' },
        ]
      : [
          {
            task_id: 't-run-1',
            status: 'running',
            created_at: new Date(Date.now() - 12000).toISOString(),
            total_steps: 4,
            last_step: { action_label: 'Analyzed', target_label: 'src/client/05-mode-dock.js' },
            recent_steps: [],
          },
          { task_id: 't-run-2', status: 'running', created_at: new Date(Date.now() - 8000).toISOString(), total_steps: 1 },
          { task_id: 't-q-3', status: 'queued', queue_position: 1, prompt_preview: 'Verify responsive layout' },
        ],
    activeTask: null,
  }
  statePayload.activeTask = statePayload.activeTasks[0]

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
  --dsw-elevation-soft: 0 2px 8px rgba(0, 0, 0, 0.08);
  --dsh-conversation-column-width: ${scenario.width}px;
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
html {
  ${scenario.zoom ? `zoom: ${scenario.zoom};` : ''}
}
html, body {
  margin: 0; padding: 0; width: 100%; height: 100%;
  overflow: hidden;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
}
#app { height: 100%; display: flex; flex-direction: column; }
${hostCss}
</style>
</head>
<body ${scenario.dark ? 'data-ds-dark-theme=""' : ''}>
<div id="app">
  <div class="cr-root" data-phase="${scenario.phase}">
    <div style="height:40px;flex:none"></div>
    <div class="cr-body" data-conversation-content="" data-content-phase="${scenario.phase}">
      <div class="cr-scrollBody">
        ${scenario.phase === 'active' ? '<div style="padding:20px;color:var(--dsw-alias-label-secondary)">Conversation transcript</div>' : ''}
        <div class="cr-composerSeat" data-composer-seat="">
          <div class="cr-composerStack ${scenario.phase === 'hero' ? 'cr-composerHero' : ''}">
            ${scenario.phase === 'hero'
              ? '<div class="hs-root"><div class="hs-stack"><div class="hs-headline">DeepSeek</div></div></div><div class="cr-heroWorkspaceRow"><span>dsh-plugin</span><span style="margin-left:auto">Antigravity 模式</span></div>'
              : ''}
            <div id="dock-slot" data-slot="conversation.input.dock" style="display:contents"></div>
            <div class="ib-root ${scenario.phase === 'hero' ? 'ib-hero' : ''}">
              <div class="ib-card" data-composer-card="">
                <div style="padding:12px 16px;color:var(--dsw-alias-label-tertiary);font-size:13px">输入消息…</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>
<script>
window.__SCENARIO_STATE__ = ${JSON.stringify(statePayload)};
let resolveFetchDone;
const fetchDone = new Promise((r) => { resolveFetchDone = r; });
window.fetch = async () => {
  queueMicrotask(resolveFetchDone);
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => JSON.stringify(window.__SCENARIO_STATE__),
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
    if (k === 'className') {
      el.setAttribute('class', String(v));
    } else if (k === 'style' && typeof v === 'object') {
      Object.assign(el.style, v);
    } else if (k.startsWith('on') && typeof v === 'function') {
      el.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === 'disabled') {
      if (v) el.setAttribute('disabled', '');
    } else {
      const attr = k === 'stopColor' ? 'stop-color' : k === 'strokeWidth' ? 'stroke-width' : k === 'strokeOpacity' ? 'stroke-opacity' : k === 'strokeLinejoin' ? 'stroke-linejoin' : k === 'strokeLinecap' ? 'stroke-linecap' : k === 'gradientUnits' ? 'gradientUnits' : k;
      el.setAttribute(attr, v === true ? '' : String(v));
    }
  }
  for (const child of (vnode.children || [])) appendChildDom(el, child, isSvg);
  return el;
}

const mountState = { hooks: [], effects: [], subs: [], hookIdx: 0, comp: null, props: null, container: null };
function rerenderDock() {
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
      queueMicrotask(rerenderDock);
    };
    return [mountState.hooks[idx], set];
  },
  useRef(init) {
    const idx = mountState.hookIdx++;
    if (!(idx in mountState.hooks)) mountState.hooks[idx] = { current: init };
    return mountState.hooks[idx];
  },
  useCallback(fn) { return fn; },
  useEffect(fn, deps) {
    const idx = mountState.hookIdx++;
    const prev = mountState.effects[idx];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
    if (changed) mountState.effects[idx] = { fn, deps, pending: true };
  },
  useSyncExternalStore(sub, getSnap) {
    const idx = mountState.hookIdx++;
    if (!mountState.subs[idx]) mountState.subs[idx] = sub(rerenderDock);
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
exports.apply({
  sessions: {
    list: {
      subscribe: () => () => {},
      getSnapshot: () => ({ byId: { 'sess-layout': { projectionValues: { agentPreset: 'antigravity' } } } }),
    },
  },
  layout: { selectPanel: () => {} },
  uiWorkspace: { startSession: () => {} },
  slots: {
    register(spec, comp) { return { spec, comp }; },
    inject(slotName, factory) {
      if (slotName === 'conversation.input.dock') dockEntry = factory();
    },
  },
});

mountState.comp = dockEntry.comp;
mountState.props = dockEntry.spec.inject('sess-layout');
mountState.container = document.getElementById('dock-slot');
rerenderDock();
await fetchDone;
await Promise.resolve();
await Promise.resolve();
rerenderDock();
await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

const q = (s) => document.querySelector(s);
const rect = (el) => {
  if (!el) return null;
  const b = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return {
    top: b.top, bottom: b.bottom, left: b.left, right: b.right,
    width: b.width, height: b.height,
    scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
    scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
    textOverflow: cs.textOverflow,
    backgroundColor: cs.backgroundColor,
    color: cs.color,
    display: cs.display,
    text: (el.textContent || '').trim(),
  };
};

const dockEl = q('.dsh-agy-mode-dock');
const levelBtns = [...document.querySelectorAll('[data-purge-level-btn]')].map((el) => rect(el));
const levelDisabled = [...document.querySelectorAll('[data-purge-level-btn]')].map((el) => Boolean(el.disabled));
const metrics = {
  id: ${JSON.stringify(scenario.id)},
  viewportWidth: window.innerWidth,
  dock: rect(dockEl),
  main: rect(q('.dsh-agy-dock-main')),
  dockLeft: rect(q('.dsh-agy-dock-left')),
  dockRight: rect(q('.dsh-agy-dock-right')),
  modelChip: rect(q('[data-agy-model-chip="true"]')),
  concurrency: rect(q('[data-agy-concurrency="true"]')),
  purgeToggle: rect(q('[data-purge-toggle="dock"]')),
  purgeLevels: levelBtns,
  purgeLevelsDisabled: levelDisabled,
  steps: rect(q('.dsh-agy-dock-steps')),
  wsRow: rect(q('.cr-heroWorkspaceRow')),
  card: rect(q('[data-composer-card]')),
};
window.__LAYOUT_METRICS__ = metrics;
window.__LAYOUT_READY__ = true;
if (window.parent && window.parent !== window) {
  window.parent.postMessage({ type: 'dock-metrics', metrics }, '*');
}
</script>
</body>
</html>`
}

test('AntigravityModeDock renders without clipping or overlap across widths, zoom, phases, steps, and themes', { timeout: 25000 }, async (t) => {
  const browser = findChromiumBrowser()
  if (!browser) {
    t.skip('No local Chromium/Edge binary available for headless layout verification')
    return
  }

  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  const hostCss = loadHostConversationCss()

  const scenarios = [
    { id: 'hero-wide-1280', width: 1280, height: 760, phase: 'hero', dark: false, zoom: null, withSteps: false },
    { id: 'hero-medium-768', width: 768, height: 760, phase: 'hero', dark: false, zoom: null, withSteps: false },
    { id: 'hero-narrow-480', width: 480, height: 760, phase: 'hero', dark: false, zoom: null, withSteps: false },
    { id: 'hero-ultra-narrow-380', width: 380, height: 760, phase: 'hero', dark: false, zoom: null, withSteps: false },
    { id: 'active-wide-1280', width: 1280, height: 760, phase: 'active', dark: false, zoom: null, withSteps: false },
    { id: 'active-narrow-480', width: 480, height: 760, phase: 'active', dark: false, zoom: null, withSteps: false },
    { id: 'hero-zoom-125', width: 960, height: 760, phase: 'hero', dark: false, zoom: 1.25, withSteps: false },
    { id: 'hero-zoom-150', width: 960, height: 760, phase: 'hero', dark: false, zoom: 1.5, withSteps: false },
    { id: 'hero-steps-768', width: 768, height: 760, phase: 'hero', dark: false, zoom: null, withSteps: true },
    { id: 'hero-dark-768', width: 768, height: 760, phase: 'hero', dark: true, zoom: null, withSteps: false },
    { id: 'hero-light-768', width: 768, height: 760, phase: 'hero', dark: false, zoom: null, withSteps: false },
    { id: 'hero-unredacted-768', width: 768, height: 760, phase: 'hero', dark: false, zoom: null, withSteps: false, purge: { enabled: false, level: 'L1' } },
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
        try {
          resolveReport(JSON.parse(body))
        } catch (err) {
          rejectReport(err)
        }
      })
      return
    }
    const frameMatch = urlPath.match(/^\/frame\/([a-z0-9-]+)$/)
    if (frameMatch) {
      const sc = scenarios.find((s) => s.id === frameMatch[1])
      if (!sc) { res.writeHead(404); res.end('not found'); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(buildScenarioFrameHtml(hostCss, clientCode, sc))
      return
    }
    const harnessHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script>
const expectedIds = ${JSON.stringify(scenarios.map((s) => s.id))};
const collected = new Map();
let sent = false;
function maybeReport() {
  if (sent || collected.size < expectedIds.length) return;
  sent = true;
  const results = expectedIds.map((id) => collected.get(id));
  fetch('/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(results) });
}
window.addEventListener('message', (ev) => {
  if (ev.data && ev.data.type === 'dock-metrics' && ev.data.metrics) {
    collected.set(ev.data.metrics.id, ev.data.metrics);
    maybeReport();
  }
});
</script>
${scenarios.map((s) => `<iframe id="f-${s.id}" src="/frame/${s.id}" style="width:${s.width}px;height:${s.height}px;border:0;display:block"></iframe>`).join('\n')}
</body></html>`
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(harnessHtml)
  })

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-chrome-layout-'))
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
        '--window-size=1400,900',
        `http://127.0.0.1:${port}/`,
      ], { stdio: ['ignore', 'ignore', 'pipe'] })
      proc.stderr.on('data', (d) => { stderr += d })
      proc.on('error', (err) => { rejectReport(err); resolveExit() })
      proc.on('close', () => resolveExit())
    })
    timeoutTimer = setTimeout(() => {
      rejectReport(new Error(`Timed out waiting for headless browser layout report. stderr=${stderr}`))
    }, 15000)

    const results = await reportPromise
    clearTimeout(timeoutTimer)
    timeoutTimer = null
    if (proc && !proc.killed) proc.kill()
    await exitPromise
    assert.equal(results.length, scenarios.length)

    const byId = new Map(results.map((r) => [r.id, r]))
    const scById = new Map(scenarios.map((s) => [s.id, s]))
    for (const r of results) {
      const zoom = scById.get(r.id)?.zoom || 1
      assert.equal(r.missing, undefined, `${r.id}: frame did not finish loading`)
      assert.ok(r.dock && r.dock.height >= 28, `${r.id}: dock clipped vertically (${r.dock?.height}px)`)
      assert.ok(r.dock.scrollHeight <= r.dock.clientHeight + 1, `${r.id}: dock vertical overflow (${r.dock.scrollHeight} > ${r.dock.clientHeight})`)
      assert.ok(r.dock.scrollWidth <= r.dock.clientWidth + 1, `${r.id}: dock horizontal overflow (${r.dock.scrollWidth} > ${r.dock.clientWidth})`)
      assert.ok(r.dock.left >= -0.5 && r.dock.right <= r.viewportWidth + 1, `${r.id}: dock exceeded viewport (${r.dock.left}..${r.dock.right} vs ${r.viewportWidth})`)

      if (r.wsRow) {
        assert.ok(r.dock.top >= r.wsRow.bottom - 0.5, `${r.id}: dock clipped/overlapped upper row (${r.dock.top} < ${r.wsRow.bottom})`)
      }
      assert.ok(r.dock.bottom <= r.card.top + 0.5, `${r.id}: dock overlapped input card (${r.dock.bottom} > ${r.card.top})`)

      assert.ok(r.main.clientHeight <= 40, `${r.id}: main bar CSS height wrapped (${r.main.clientHeight}px)`)
      assert.ok(r.main.height / zoom <= 42, `${r.id}: main bar wrapped instead of single row (${r.main.height}px at zoom ${zoom})`)
      assert.ok(r.dockLeft.scrollWidth <= r.dockLeft.clientWidth + 1, `${r.id}: left group overflowed (${r.dockLeft.scrollWidth} > ${r.dockLeft.clientWidth})`)
      assert.ok(r.dockLeft.right <= r.dockRight.left + 1, `${r.id}: left group overlapped right group (${r.dockLeft.right} > ${r.dockRight.left})`)
      assert.ok(r.modelChip.right <= r.dockLeft.right + 0.5, `${r.id}: model chip overflowed left group`)
      assert.ok(r.modelChip.right <= r.concurrency.left + 0.5, `${r.id}: model chip overlapped concurrency badge`)
      assert.ok(r.concurrency.left >= r.dockLeft.left - 0.5 && r.concurrency.right <= r.dockLeft.right + 0.5, `${r.id}: concurrency badge clipped by left group (${r.concurrency.right} > ${r.dockLeft.right})`)

      assert.equal(r.modelChip.textOverflow, 'ellipsis', `${r.id}: long model chip should use ellipsis`)
      assert.ok(r.purgeToggle.width >= 44 && r.purgeToggle.height >= 18, `${r.id}: purge toggle squeezed (${r.purgeToggle.width}x${r.purgeToggle.height})`)
      assert.ok(r.purgeToggle.scrollWidth <= r.purgeToggle.clientWidth + 1, `${r.id}: purge toggle text clipped`)
      assert.ok(r.purgeToggle.left >= r.dock.left && r.purgeToggle.right <= r.dock.right + 0.5, `${r.id}: purge toggle outside dock`)
      assert.equal(r.purgeLevels.length, 4)
      for (let i = 0; i < r.purgeLevels.length; i += 1) {
        const lv = r.purgeLevels[i]
        assert.ok(lv.width >= 16 && lv.height >= 16, `${r.id}: purge level button squeezed (${lv.width}x${lv.height})`)
        assert.ok(lv.right <= r.dock.right + 0.5, `${r.id}: purge level button outside dock`)
        if (i + 1 < r.purgeLevels.length) {
          assert.ok(lv.right <= r.purgeLevels[i + 1].left + 0.5, `${r.id}: purge level buttons overlap horizontally`)
        }
      }
      if (r.id === 'hero-narrow-480' || r.id === 'hero-ultra-narrow-380') {
        assert.ok(r.modelChip.clientWidth < r.modelChip.scrollWidth, `${r.id}: expected long model chip to truncate with ellipsis (${r.modelChip.clientWidth} vs ${r.modelChip.scrollWidth})`)
      }

      assert.ok(r.concurrency.width >= 40 && r.concurrency.height >= 16, `${r.id}: concurrency badge hidden/squeezed`)
      assert.ok(r.concurrency.scrollWidth <= r.concurrency.clientWidth + 1, `${r.id}: concurrency badge clipped`)
      assert.match(r.concurrency.text, /2\/3/)
      assert.match(r.concurrency.text, /排队 1/)
    }

    const stepsCase = byId.get('hero-steps-768')
    assert.ok(stepsCase.steps && stepsCase.steps.height >= 30, 'Expected expanded steps panel to render without clipping')
    assert.ok(stepsCase.dock.height > byId.get('hero-medium-768').dock.height + 25)
    assert.ok(stepsCase.dock.bottom <= stepsCase.card.top + 0.5)

    const lightCase = byId.get('hero-light-768')
    const darkCase = byId.get('hero-dark-768')
      assert.equal(lightCase.purgeLevelsDisabled.every((d) => !d), true)
    const unredactedCase = byId.get('hero-unredacted-768')
    assert.equal(unredactedCase.purgeToggle.text, '未脱敏')
    assert.equal(unredactedCase.purgeLevelsDisabled.every(Boolean), true)
    assert.notEqual(lightCase.dock.backgroundColor, darkCase.dock.backgroundColor, 'Expected distinct light/dark dock backgrounds')
    assert.notEqual(lightCase.dock.color, darkCase.dock.color, 'Expected distinct light/dark dock text colors')
    assert.notEqual(lightCase.dock.backgroundColor, 'rgba(0, 0, 0, 0)')
    assert.notEqual(darkCase.dock.backgroundColor, 'rgba(0, 0, 0, 0)')
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (proc && !proc.killed) proc.kill()
    server.close()
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
