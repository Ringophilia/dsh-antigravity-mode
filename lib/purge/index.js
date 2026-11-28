/**
 * Public surface of the purge pipeline (`dsh-antigravity-mode` internal module).
 */
export { PurgeVault, openPurgeVault, scopeKey, VAULT_VERSION } from './vault.js'
export { PurgePipeline } from './pipeline.js'
export {
  PURGE_DEFAULTS,
  PURGE_LEVELS,
  mergePurgeConfig,
  sanitizePurgeConfig,
} from './config.js'
export { redactText, redactAttachmentsBlock, summarizeTokens } from './redact.js'
export { findResidualPlaceholders, hasPlaceholders, rehydrateDeep, rehydrateText } from './rehydrate.js'
export { ALL_CATS, CATEGORIES, detectEntities, levelAtLeast, normalizeGlossary } from './lexicon.js'
export { classifyRefusal, planRetry } from './refusal.js'
export { INTENT_RULES, neutralizeIntent, stripNarration } from './intent.js'
export { buildPrompt, planUnits, splitGoal } from './planner.js'
export { assessSensitiveIntent } from './sensitivity.js'
export { buildMirror, collectChanges, loadBaseline, removeMirror, writeBack } from './mirror.js'
export { chooseRoute, routeFromRawModels } from './router.js'
export { RunStore, newRunId } from './store.js'
