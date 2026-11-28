import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply as applyPresetTools } from '../lib/preset-tools.js'

const pluginRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const dshPkgPath = join(
  process.env.LOCALAPPDATA || '',
  'Programs',
  'DeepSeek Harness',
  'resources',
  'app',
  'dsh',
  'package.json',
)

test('cordis.patch.yml and package.json client inject validate against real DSH host packages', (t) => {
  if (!existsSync(dshPkgPath)) {
    t.skip('DeepSeek Harness Desktop is not installed at standard path')
    return
  }
  const req = createRequire(dshPkgPath)
  const dshRoot = dirname(dshPkgPath)
  const yaml = req('js-yaml')
  const { defineTool } = req('@deepseek-ai/dsh-tools')
  assert.equal(typeof defineTool, 'function')

  // Verify every dsh.client.inject dependency exists in real DSH node_modules
  const pluginPkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))
  for (const dep of pluginPkg.dsh?.client?.inject || []) {
    const depPkg = join(dshRoot, 'node_modules', ...dep.split('/'), 'package.json')
    assert.ok(existsSync(depPkg), `Missing DSH client inject package: ${dep}`)
  }

  const rawPatch = readFileSync(join(pluginRoot, 'cordis.patch.yml'), 'utf8')
  const jsTag = new yaml.Type('!js', { kind: 'scalar', construct: (d) => ({ __jsExpr: d }) })
  const jsTagDouble = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (d) => ({ __jsExpr: d }) })
  const schema = yaml.DEFAULT_SCHEMA.extend([jsTag, jsTagDouble])
  const parsed = yaml.load(rawPatch.replaceAll('!!js ', '!js '), { schema })

  assert.ok(Array.isArray(parsed))
  const insertBlock = parsed.find((x) => Array.isArray(x.insert))
  assert.ok(insertBlock)

  const hostEntry = insertBlock.insert.find((x) => x.id === 'dsh-antigravity-mode')
  assert.equal(hostEntry.name, 'dsh-antigravity-mode')

  const presetEntry = insertBlock.insert.find((x) => x.id === 'preset-antigravity')
  assert.equal(presetEntry.name, '@deepseek-ai/dsh-agent-preset')
  assert.equal(presetEntry.config.id, 'antigravity')

  const resolveRows = (rows) => {
    for (const row of rows) {
      assert.equal(typeof row.name, 'string')
      if (row.group === true && Array.isArray(row.config)) {
        resolveRows(row.config)
        continue
      }
      if (row.name === 'dsh-antigravity-mode/tools') {
        const pluginReq = createRequire(join(pluginRoot, 'package.json'))
        assert.ok(pluginReq.resolve('dsh-antigravity-mode/tools'))
      } else {
        assert.ok(req.resolve(row.name), `Missing DSH package: ${row.name}`)
      }
      if (row.name === '@deepseek-ai/dsh-plan-mode') {
        assert.equal(typeof row.config?.section, 'string')
        assert.ok(row.config.section.trim().length > 0)
      }
    }
  }
  resolveRows(presetEntry.config.plugins)

  const registered = []
  const fakeCtx = {
    tools: {
      register(tool) { registered.push(tool) },
      guard() { return () => {} },
    },
    get() { return undefined },
  }
  applyPresetTools(fakeCtx, { defineTool })
  assert.equal(registered.length, 8)
})

test('client.js registers selector, 5 toolviews, sidebar icon, and dashboard cleanly in __ModuleLoader__', () => {
  const clientCode = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  let loadedEntry = null
  const windowStub = {
    __ModuleLoader__: {
      load(entry) { loadedEntry = entry },
    },
  }
  const fn = new Function('window', clientCode)
  fn(windowStub)

  assert.ok(loadedEntry)
  assert.equal(loadedEntry.id, 'dsh-antigravity-mode')

  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_sub, snap) => snap(),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useRef: (v) => ({ current: v }),
    useCallback: (f) => f,
    useEffect: () => {},
  }
  const exports = loadedEntry.factory((id) => {
    if (id === 'react') return reactStub
    if (id === 'react-dom') return { createPortal: (el) => el }
    throw new Error(`Unexpected client require: ${id}`)
  })

  assert.equal(exports.name, 'dsh-antigravity-mode')
  assert.deepEqual(exports.inject, ['slots', 'sessions'])

  const injections = []
  const mockCtx = {
    sessions: {
      list: {
        subscribe: () => () => {},
        getSnapshot: () => ({ byId: { 'sess-1': { projectionValues: { agentPreset: 'antigravity' } } } }),
      },
    },
    layout: { selectPanel: () => {} },
    uiWorkspace: { startSession: () => {} },
    slots: {
      register(spec, comp) { return { spec, comp } },
      inject(slotName, factory) {
        const res = factory()
        if (res && typeof res[Symbol.iterator] === 'function') {
          for (const entry of res) injections.push({ slotName, entry })
        } else {
          injections.push({ slotName, entry: res })
        }
      },
    },
  }
  exports.apply(mockCtx)

  const bySlot = new Map()
  for (const item of injections) {
    if (!bySlot.has(item.slotName)) bySlot.set(item.slotName, [])
    bySlot.get(item.slotName).push(item.entry)
  }

  assert.equal(bySlot.get('conversation.input.right')?.length, 1)
  const selectorEntry = bySlot.get('conversation.input.right')[0]
  assert.equal(selectorEntry.spec.id, 'dsh-antigravity-selector')
  const selectorTree = selectorEntry.comp(selectorEntry.spec.inject('sess-1'))
  assert.ok(selectorTree)

  assert.equal(bySlot.get('conversation.input.dock')?.length, 1)
  const dockEntry = bySlot.get('conversation.input.dock')[0]
  assert.equal(dockEntry.spec.id, 'dsh-antigravity-mode-dock')
  const activeDockTree = dockEntry.comp(dockEntry.spec.inject('sess-1'))
  assert.ok(activeDockTree)
  const inactiveDockTree = dockEntry.comp(dockEntry.spec.inject('sess-nonexistent'))
  assert.equal(inactiveDockTree, null)

  const toolviews = bySlot.get('tool.call.toolview') || []
  assert.deepEqual(
    toolviews.map((e) => e.spec.key).sort(),
    ['antigravity_cancel', 'antigravity_continue', 'antigravity_models', 'antigravity_run', 'antigravity_status'],
  )
  const ToolCard = toolviews[0].comp
  const prepTree = ToolCard({
    toolName: 'antigravity_run',
    phase: 'preparing',
    block: { args: { prompt: 'Run audit' } },
    ...toolviews[0].spec.inject('sess-1'),
  })
  assert.ok(prepTree)
  const resTree = ToolCard({
    toolName: 'antigravity_run',
    phase: 'result',
    block: {
      kind: 'result',
      call: { args: { prompt: 'Run audit' } },
      content: [{
        type: 'text',
        text: JSON.stringify({
          task_id: 't1',
          status: 'completed',
          model: 'gemini-4-neon-high',
          duration_seconds: 1.2,
          usage: { total_tokens: 300 },
          full_output_path: 'C:/tmp/t1.md',
          file_changes: [
            { path: 'C:/repo/demo.js', rel_path: 'demo.js', name: 'demo.js', kind: 'edit', added: 3, removed: 2, edits: 1 },
          ],
          recent_steps: [
            {
              step_index: 1,
              state: 'DONE',
              step_type: 'tool',
              tool_name: 'read_file',
              activity_kind: 'analyze',
              action_label: 'Analyzed',
              target_path: 'C:/repo/demo.js',
              target_label: 'demo.js',
              detail: '4 lines',
              duration_seconds: 0.05,
            },
            {
              step_index: 2,
              state: 'DONE',
              step_type: 'tool',
              tool_name: 'edit_file',
              activity_kind: 'edit',
              action_label: 'Edited',
              target_path: 'C:/repo/demo.js',
              target_label: 'demo.js',
              diff: { added: 3, removed: 2, isNew: false, isDeleted: false },
              duration_seconds: 0.04,
            },
          ],
        }),
      }],
    },
    openFile: () => {},
    ...toolviews[0].spec.inject('sess-1'),
  })
  assert.ok(resTree)

  const sidebarEntries = bySlot.get('sidebar.panellist') || []
  assert.equal(sidebarEntries.length, 2)
  assert.equal(sidebarEntries[0].spec.id, 'antigravity')
  assert.equal(sidebarEntries[0].spec.label(), 'Antigravity')
  assert.ok(sidebarEntries[0].comp({ size: 16 }))
  assert.equal(sidebarEntries[1].spec.id, 'antigravity-tasks')
  assert.equal(sidebarEntries[1].spec.label(), 'Antigravity 任务')
  assert.ok(sidebarEntries[1].comp({ size: 16 }))

  const mainEntries = bySlot.get('main') || []
  assert.equal(mainEntries.length, 2)
  assert.equal(mainEntries[0].spec.key, 'antigravity')
  assert.ok(mainEntries[0].comp(mainEntries[0].spec.inject()))
  assert.equal(mainEntries[1].spec.key, 'antigravity-tasks')
  assert.ok(mainEntries[1].comp(mainEntries[1].spec.inject()))
})
