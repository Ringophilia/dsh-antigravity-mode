import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAntigravityService } from '../lib/index.js'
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

const DELEGATED_DECISION_DOMAINS = [
  '验收',
  '发布',
  '命名',
  '技术判断',
  '品牌',
  '产品定位',
  '技术选型',
  '实现方案',
  '目录结构',
  '依赖选择',
]

function extractPresetSections(rawPatch) {
  if (existsSync(dshPkgPath)) {
    const req = createRequire(dshPkgPath)
    const yaml = req('js-yaml')
    const jsTag = new yaml.Type('!js', { kind: 'scalar', construct: (d) => ({ __jsExpr: d }) })
    const jsTagDouble = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (d) => ({ __jsExpr: d }) })
    const schema = yaml.DEFAULT_SCHEMA.extend([jsTag, jsTagDouble])
    const parsed = yaml.load(rawPatch.replaceAll('!!js ', '!js '), { schema })
    const insertBlock = parsed.find((x) => Array.isArray(x.insert))
    const preset = insertBlock.insert.find((x) => x.id === 'preset-antigravity')
    const persona = preset.config.plugins.find((p) => p.id === 'persona')
    const planningGroup = preset.config.plugins.find((p) => p.id === 'planning')
    const planMode = planningGroup.config.find((p) => p.id === 'plan-mode')
    return {
      description: preset.config.description,
      personaPrefix: persona.config.prefix,
      planSection: planMode.config.section,
    }
  }

  const descMatch = rawPatch.match(/^\s*description:\s*'([^']+)'/m)
  const prefixMatch = rawPatch.match(/prefix:\s*\|\r?\n([\s\S]*?)\r?\n\s*-\s*id:\s*agent-instructions/)
  const planMatch = rawPatch.match(/section:\s*\|\r?\n([\s\S]*?)\r?\n\s*-\s*id:\s*compaction/)
  return {
    description: descMatch ? descMatch[1] : '',
    personaPrefix: prefixMatch ? prefixMatch[1] : '',
    planSection: planMatch ? planMatch[1] : '',
  }
}

function mountPresetTools(service) {
  const registeredTools = new Map()
  const contexts = []
  const mockCtx = {
    tools: {
      register(tool) { registeredTools.set(tool.name, tool) },
      guard() { return () => {} },
    },
    systemPrompt: {
      context(entry) { contexts.push(entry); return () => {} },
    },
    get(key) {
      if (key === 'antigravityMode') return service
      if (key === 'systemPrompt') return this.systemPrompt
      return undefined
    },
  }
  applyPresetTools(mockCtx, { defineTool: (d) => d })
  return { registeredTools, contexts }
}

test('cordis.patch.yml preset persona and plan-mode inject executable decision-delegation rules', () => {
  const rawPatch = readFileSync(join(pluginRoot, 'cordis.patch.yml'), 'utf8')
  const { description, personaPrefix, planSection } = extractPresetSections(rawPatch)

  assert.ok(description.length > 0, 'preset description must be present')
  assert.ok(personaPrefix.length > 0, 'persona prefix must be present')
  assert.ok(planSection.length > 0, 'plan-mode section must be present')

  // Executable decision-delegation rule in persona prefix
  assert.match(personaPrefix, /做一个决定/)
  assert.match(personaPrefix, /执行一个已定的决定/)
  assert.match(personaPrefix, /交给 Antigravity/)
  assert.match(personaPrefix, /默认全部由 Antigravity 负责/)
  assert.match(personaPrefix, /不要自行拍板/)

  // All 10 open decision domains explicitly delegated in both description and persona prefix
  for (const domain of DELEGATED_DECISION_DOMAINS) {
    assert.ok(description.includes(domain), `preset description must mention "${domain}"`)
    assert.ok(personaPrefix.includes(domain), `persona prefix must delegate "${domain}" to Antigravity`)
  }

  // DeepSeek bounded intent-relay role without inventing acceptance frameworks or stacking requirements
  for (const [label, text] of [['description', description], ['personaPrefix', personaPrefix]]) {
    assert.match(text, /只转达用户意图/, `${label}: missing 只转达用户意图`)
    assert.match(text, /不要自行制定验收框架/, `${label}: missing 不要自行制定验收框架`)
    assert.match(text, /不要向 Antigravity 堆叠/, `${label}: missing 不要向 Antigravity 堆叠`)
    assert.match(text, /只读核验与结果归纳/, `${label}: missing 只读核验与结果归纳`)
    assert.equal(
      /结果验收官|目标\/约束\/验收\/禁止事项|目标、约束、验收标准、禁止事项/.test(text),
      false,
      `${label}: old acceptance-officer / self-authored-criteria wording must be removed`,
    )
  }

  // Plan mode explicitly leaves acceptance, release, naming, technical judgment, and open decisions to Antigravity
  assert.match(planSection, /Antigravity owns acceptance, release\/publishing, naming, and technical judgment/i)
  assert.match(planSection, /making a decision rather than executing an already-settled decision/i)
  assert.match(planSection, /leave that decision to Antigravity/i)
  assert.match(planSection, /do NOT invent acceptance frameworks/i)
  assert.match(planSection, /stack extra requirements onto Antigravity/i)
  assert.match(
    planSection,
    /acceptance criteria,\s*release strategy,\s*naming,\s*branding,\s*product positioning,\s*technical judgment,\s*technology\/dependency choices,\s*directory layouts,\s*or implementation designs/i,
  )
})

test('runtime system prompt context injects executable decision-delegation rule across all session configs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-ctx-'))
  let service = null
  try {
    const stateDir = join(dir, 'state')
    const workspace = join(dir, 'ws')
    mkdirSync(workspace, { recursive: true })
    service = createAntigravityService({ stateDir })

    const { contexts } = mountPresetTools(service)
    assert.equal(contexts.length, 1)
    assert.equal(contexts[0].name, 'antigravity:session-config')
    assert.equal(contexts[0].required, true)

    // Check across default (purge OFF, research ON), purge ON, delegateResearch OFF, and strictDelegation ON
    service.configStore.updateConfig({ scope: 'session', sessionId: 'sess-purge-on', patch: { purge: { enabled: true } } })
    service.configStore.updateConfig({ scope: 'session', sessionId: 'sess-research-off', patch: { delegateResearch: false } })
    service.configStore.updateConfig({ scope: 'session', sessionId: 'sess-strict-on', patch: { strictDelegation: true } })

    for (const sid of ['sess-default', 'sess-purge-on', 'sess-research-off', 'sess-strict-on']) {
      const injected = contexts[0].text({ scope: { session: { id: sid } } })
      assert.match(injected, /做一个决定/, `${sid}: missing 做一个决定`)
      assert.match(injected, /执行一个已定的决定/, `${sid}: missing 执行一个已定的决定`)
      assert.match(injected, /默认全部由 Antigravity 负责/, `${sid}: missing 默认全部由 Antigravity 负责`)
      assert.match(injected, /不要自行拍板/, `${sid}: missing 不要自行拍板`)
      for (const domain of DELEGATED_DECISION_DOMAINS) {
        assert.ok(injected.includes(domain), `${sid}: injected context must delegate "${domain}"`)
      }
      assert.match(injected, /只转达用户意图/, `${sid}: missing 只转达用户意图`)
      assert.match(injected, /不要自行制定验收框架/, `${sid}: missing 不要自行制定验收框架`)
      assert.match(injected, /不要向 Antigravity 堆叠/, `${sid}: missing 不要向 Antigravity 堆叠`)
      assert.match(injected, /只读核验与结果归纳/, `${sid}: missing 只读核验与结果归纳`)
      assert.equal(
        /结果验收官|目标\/约束\/验收\/禁止事项|仅写清目标、约束、验收标准/.test(injected),
        false,
        `${sid}: old acceptance-officer / self-authored-criteria wording must not appear`,
      )
    }
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('antigravity_run and antigravity_delegate tool schemas enforce decision delegation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-tools-'))
  let service = null
  try {
    service = createAntigravityService({ stateDir: join(dir, 'state') })
    const { registeredTools } = mountPresetTools(service)

    for (const toolName of ['antigravity_run', 'antigravity_delegate']) {
      const tool = registeredTools.get(toolName)
      assert.ok(tool, `Expected tool ${toolName}`)
      assert.match(tool.description, /Antigravity owns acceptance, release\/publishing, naming, and technical judgment/i)
      assert.match(tool.description, /do NOT invent acceptance frameworks/i)
      assert.match(tool.description, /stack extra requirements onto Antigravity/i)
      assert.match(tool.description, /making a decision/i)
      assert.match(tool.description, /already-settled decision/i)
      assert.match(tool.description, /delegate that decision to Antigravity instead of deciding locally/i)
      assert.match(tool.parameters.prompt.description, /do NOT invent acceptance frameworks/i)
      assert.match(tool.parameters.prompt.description, /stack extra requirements/i)
      assert.match(tool.parameters.prompt.description, /acceptance\/release\/naming\/branding\/positioning pre-decisions/i)
    }

    const delTool = registeredTools.get('antigravity_delegate')
    assert.match(delTool.parameters.acceptance.description, /do NOT invent acceptance frameworks/i)
    assert.match(delTool.parameters.acceptance.description, /Antigravity owns acceptance by default/i)
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})

test('preset persona and dynamic system prompt context compose consistently without conflicting directives', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-combined-prompt-'))
  let service = null
  try {
    service = createAntigravityService({ stateDir: join(dir, 'state') })
    const rawPatch = readFileSync(join(pluginRoot, 'cordis.patch.yml'), 'utf8')
    const { personaPrefix } = extractPresetSections(rawPatch)
    const { contexts } = mountPresetTools(service)

    assert.equal(contexts.length, 1)
    assert.equal(contexts[0].required, true)
    assert.equal(contexts[0].order, 130)
    assert.equal(contexts[0].interpolate, false)

    const runtimeSection = contexts[0].text({ scope: { session: { id: 'sess-combined' } } })
    const fullSystemPrompt = `${personaPrefix.trim()}\n\n${runtimeSection}`

    assert.match(fullSystemPrompt, /验收.*发布.*命名.*技术判断/)
    assert.match(fullSystemPrompt, /DeepSeek 只转达用户意图/)
    assert.match(fullSystemPrompt, /不要自行制定验收框架/)
    assert.match(fullSystemPrompt, /不要向 Antigravity 堆叠要求/)
    assert.equal(
      /结果验收官|目标\/约束\/验收\/禁止事项|目标、约束、验收标准、禁止事项/.test(fullSystemPrompt),
      false,
      'Combined system prompt must have zero legacy acceptance-officer or criteria-invention directives',
    )
  } finally {
    await service?.dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  }
})
