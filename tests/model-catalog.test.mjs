import test from 'node:test'
import assert from 'node:assert/strict'
import { buildAgyArgs } from '../lib/agy-process.js'
import { groupModelFamilies, parseModelsOutput, resolveCliModelAndEffort } from '../lib/model-catalog.js'

const SAMPLE_MODELS = `
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-4-carbon-medium\tGemini 4 Carbon (Medium)
gemini-4-carbon-high\tGemini 4 Carbon (High)
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
gpt-oss-120b-medium\tGPT-OSS 120B (Medium)
`

test('parses and groups real agy models into families with ordered efforts', () => {
  const parsed = parseModelsOutput(SAMPLE_MODELS)
  assert.equal(parsed.length, 12)

  const families = groupModelFamilies(parsed)
  const neon = families.find((f) => f.id === 'gemini-4-neon')
  assert.ok(neon)
  assert.equal(neon.name, 'Gemini 4 Neon')
  assert.equal(neon.supportsEffort, true)
  assert.deepEqual(
    neon.efforts.map((e) => e.id),
    ['low', 'medium', 'high', 'xhigh'],
  )
  assert.equal(neon.efforts[1].displayLabel, 'Gemini 4 Neon (Medium)')
  assert.equal(neon.defaultEffort, 'high')

  const orch = families.find((f) => f.id === 'gemini-pro-orchestrator-neon')
  assert.ok(orch)
  assert.equal(orch.name, 'Orchestrator (Neon)')
  assert.equal(orch.supportsEffort, false)
  assert.equal(orch.standaloneSlug, 'gemini-pro-orchestrator-neon')
  assert.equal(orch.efforts.length, 0)
})

test('resolves family + effort and Orchestrator planner/executor settings accurately', () => {
  const families = groupModelFamilies(parseModelsOutput(SAMPLE_MODELS))

  const r1 = resolveCliModelAndEffort({ modelFamily: 'gemini-4-neon', effort: 'xhigh' }, families)
  assert.deepEqual(r1, { model: 'gemini-4-neon-xhigh', effort: undefined })

  const r2 = resolveCliModelAndEffort({
    modelFamily: 'gemini-pro-orchestrator-neon',
    modelSlug: 'gemini-pro-orchestrator-neon',
    effort: 'xhigh',
  }, families)
  assert.deepEqual(r2, { model: 'gemini-pro-orchestrator-neon', effort: undefined })

  const r3 = resolveCliModelAndEffort({ modelSlug: 'gemini-4-neon-high', effort: 'xhigh' }, families)
  assert.deepEqual(r3, { model: 'gemini-4-neon-xhigh', effort: undefined })

  const r4 = resolveCliModelAndEffort({ modelFamily: 'auto', effort: 'medium' }, families)
  assert.deepEqual(r4, { model: undefined, effort: 'medium' })

  const r5 = resolveCliModelAndEffort({
    modelFamily: 'gemini-pro-orchestrator-neon',
    modelSlug: 'gemini-pro-orchestrator-neon',
    effort: 'xhigh',
    orchestratorPlanner: 'gemini-4-neon-xhigh',
    orchestratorExecutor: 'gemini-4-hydrogen-high',
  }, families)
  assert.deepEqual(r5, {
    model: 'gemini-pro-orchestrator-neon',
    effort: undefined,
    settings: {
      orchestrator: {
        planner: 'Gemini 4 Neon (XHigh)',
        executor: 'Gemini 4 Hydrogen (High)',
      },
    },
    orchestrator: {
      plannerSlug: 'gemini-4-neon-xhigh',
      plannerLabel: 'Gemini 4 Neon (XHigh)',
      executorSlug: 'gemini-4-hydrogen-high',
      executorLabel: 'Gemini 4 Hydrogen (High)',
    },
  })

  const r6 = resolveCliModelAndEffort({
    modelFamily: 'gemini-pro-orchestrator-neon',
    orchestratorPlanner: 'Claude Opus 5.5 (High)',
  }, families)
  assert.deepEqual(r6.settings, {
    orchestrator: {
      planner: 'Claude Opus 5.5 (High)',
      executor: 'Gemini 4 Hydrogen (High)',
    },
  })
})

test('orchestrator resolution supports CLI version slug differences, display labels, and cold-cache fallback', () => {
  const renamedCatalog = groupModelFamilies(parseModelsOutput(`
Fetching available models...
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
orchestrator-neon\tOrchestrator (Neon)
gemini-pro-orchestrator\tOrchestrator (Carbon)
gemini-pro-orchestrator-argon\tOrchestrator (Argon)
`))

  // Progress line is ignored by parseModelsOutput
  assert.equal(renamedCatalog.some((f) => /fetching/i.test(f.id)), false)

  // Stale config slug `gemini-pro-orchestrator-neon` compatibly resolves to live `orchestrator-neon`
  const rRenamed = resolveCliModelAndEffort({
    modelFamily: 'gemini-pro-orchestrator-neon',
    modelSlug: 'gemini-pro-orchestrator-neon',
    effort: 'xhigh',
    orchestratorPlanner: 'gemini-4-neon-xhigh',
    orchestratorExecutor: 'gemini-4-hydrogen-high',
  }, renamedCatalog)
  assert.equal(rRenamed.model, 'orchestrator-neon')
  assert.equal(rRenamed.effort, undefined)
  assert.deepEqual(rRenamed.settings, {
    orchestrator: {
      planner: 'Gemini 4 Neon (XHigh)',
      executor: 'Gemini 4 Hydrogen (High)',
    },
  })

  // Display label selection maps cleanly to live CLI slug without effort
  const rDisplay = resolveCliModelAndEffort({
    modelSlug: 'Orchestrator (Neon)',
    effort: 'high',
  }, renamedCatalog)
  assert.equal(rDisplay.model, 'orchestrator-neon')
  assert.equal(rDisplay.effort, undefined)

  // Carbon and Argon tiers resolve compatibly
  const rCarbon = resolveCliModelAndEffort({ modelFamily: 'Orchestrator (Carbon)', effort: 'high' }, renamedCatalog)
  assert.equal(rCarbon.model, 'gemini-pro-orchestrator')
  assert.equal(rCarbon.effort, undefined)

  // Cold empty catalog still preserves planner/executor display labels instead of dropping settings
  const rCold = resolveCliModelAndEffort({
    modelFamily: 'gemini-pro-orchestrator-neon',
    modelSlug: 'gemini-pro-orchestrator-neon',
    effort: 'xhigh',
    orchestratorPlanner: 'gemini-4-neon-xhigh',
    orchestratorExecutor: 'gemini-4-hydrogen-high',
  }, [])
  assert.equal(rCold.model, 'gemini-pro-orchestrator-neon')
  assert.equal(rCold.effort, undefined)
  assert.deepEqual(rCold.settings, {
    orchestrator: {
      planner: 'Gemini 4 Neon (XHigh)',
      executor: 'Gemini 4 Hydrogen (High)',
    },
  })
})

test('buildAgyArgs never emits empty --effort or --effort for orchestrator/standalone models', () => {
  const orchWithEffort = buildAgyArgs({
    model: 'gemini-pro-orchestrator-neon',
    effort: 'xhigh',
    settings: { orchestrator: { planner: 'Gemini 4 Neon (XHigh)', executor: 'Gemini 4 Hydrogen (High)' } },
  })
  assert.equal(orchWithEffort.includes('--effort'), false)
  assert.equal(orchWithEffort[orchWithEffort.indexOf('--model') + 1], 'gemini-pro-orchestrator-neon')
  assert.ok(orchWithEffort.includes('--settings'))

  const orchWithEmptyEffort = buildAgyArgs({
    model: 'Orchestrator (Neon)',
    effort: '   ',
  })
  assert.equal(orchWithEmptyEffort.includes('--effort'), false)

  const autoWithEmptyEffort = buildAgyArgs({
    model: '',
    effort: '  ',
  })
  assert.equal(autoWithEmptyEffort.includes('--effort'), false)

  const autoWithDefaultEffort = buildAgyArgs({
    model: '',
    effort: 'default',
  })
  assert.equal(autoWithDefaultEffort.includes('--effort'), false)

  const autoWithValidEffort = buildAgyArgs({
    model: '',
    effort: ' high ',
  })
  assert.equal(autoWithValidEffort[autoWithValidEffort.indexOf('--effort') + 1], 'high')
})
