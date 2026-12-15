/**
 * Model configuration parsing, validation, and single-source defaults normalization helpers.
 */
import type {
  ModelCatalog,
  ModelExecutionMode,
  ModelTierCatalogEntry,
  ModelTierSpec,
  ModelTurnTraceSource,
} from '@helmx/protocol'
import { HelmxError, MODEL_TIER_PREFIX } from '@helmx/protocol'
import { parseModelRef, THINKING_LEVELS } from './models.js'

const MODEL_REF_RE = /^[^/\s]+\/[^\s]+$/
const VALID_LEVELS_TEXT = [...THINKING_LEVELS].join(' | ')

export const parseModelRefOrThrow = parseModelRef

export function assertModelsStoreHealthy(result: { errors: ReadonlyMap<string, Error> }): void {
  for (const [providerId, err] of result.errors) {
    if (err instanceof HelmxError && err.code === 'models_store_corrupted') {
      throw new HelmxError('models_store_corrupted', `models-store.json is corrupted (discovered while reading ${providerId}): ${err.message}`, 500)
    }
  }
}

export function parseDisabledModelsConfig(raw: unknown): Record<string, string[]> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HelmxError('config_corrupt', 'config.json.disabledModels must be an object (providerId -> modelId[])', 500)
  }
  const result: Record<string, string[]> = {}
  for (const [providerId, ids] of Object.entries(raw as Record<string, unknown>)) {
    if (!providerId) throw new HelmxError('config_corrupt', `config.json.disabledModels key must be a non-empty provider ID: ${String(providerId)}`, 500)
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && id !== '')) {
      throw new HelmxError('config_corrupt', `config.json.disabledModels['${providerId}'] must be an array of non-empty strings`, 500)
    }
    result[providerId] = [...ids]
  }
  return result
}

export function parseModelThinkingLevelsConfig(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HelmxError('config_corrupt', 'config.json.modelThinkingLevels must be an object (model reference -> thinking level)', 500)
  }
  const result: Record<string, string> = {}
  for (const [ref, level] of Object.entries(raw as Record<string, unknown>)) {
    if (!MODEL_REF_RE.test(ref)) throw new HelmxError('config_corrupt', `config.json.modelThinkingLevels key must be a 'provider/model' reference: ${ref}`, 500)
    if (typeof level !== 'string' || level.trim() === '') {
      throw new HelmxError('config_corrupt', `config.json.modelThinkingLevels['${ref}'] must be a non-empty thinking level`, 500)
    }
    result[ref] = level
  }
  return result
}

export function assertConfigThinkingLevel(level: string, field: string): void {
  if (!THINKING_LEVELS.has(level)) {
    throw new HelmxError('config_corrupt', `Invalid ${field} (valid values: ${VALID_LEVELS_TEXT})`, 500)
  }
}

export function assertInputThinkingLevel(level: string, label: string): void {
  if (!THINKING_LEVELS.has(level)) {
    throw new HelmxError('validation_error', `Invalid ${label} '${level}'; valid values: ${VALID_LEVELS_TEXT}`, 400)
  }
}

function assertConcreteModelKey(model: string, label: string): { provider: string; modelId: string } {
  if (!MODEL_REF_RE.test(model)) throw new HelmxError('validation_error', `${label} key must be a 'provider/model' reference: ${model}`, 400)
  const parsed = parseModelRef(model)
  if (parsed.provider === MODEL_TIER_PREFIX) {
    throw new HelmxError('validation_error', `${label} applies to concrete models only (configure thinkingLevel directly on tier '${model}')`, 400)
  }
  return parsed
}

export function validateModelThinkingLevels(
  levels: Record<string, string>,
  assertModelEnabled: (providerId: string, modelId: string) => void,
): Record<string, string> {
  if (levels === null || typeof levels !== 'object' || Array.isArray(levels)) {
    throw new HelmxError('validation_error', 'modelThinkingLevels must be an object mapping model references to thinking levels', 400)
  }
  const validated: Record<string, string> = {}
  for (const [model, rawLevel] of Object.entries(levels)) {
    const parsed = assertConcreteModelKey(model, 'modelThinkingLevels')
    if (typeof rawLevel !== 'string' || rawLevel.trim() === '') {
      throw new HelmxError('validation_error', `modelThinkingLevels['${model}'] must be a non-empty thinking level`, 400)
    }
    const level = rawLevel.trim()
    assertInputThinkingLevel(level, 'thinkingLevel')
    assertModelEnabled(parsed.provider, parsed.modelId)
    validated[model] = level
  }
  return validated
}

export function validateModelThinkingUpdate(
  update: { model: string; level: string },
  assertModelEnabled: (providerId: string, modelId: string) => void,
): { model: string; level: string } {
  const parsed = assertConcreteModelKey(update.model, 'modelThinking')
  const level = update.level.trim()
  if (level !== '') {
    assertInputThinkingLevel(level, 'thinkingLevel')
    assertModelEnabled(parsed.provider, parsed.modelId)
  }
  return { model: update.model, level }
}

export function buildModelTierCatalogEntries(
  catalog: ModelCatalog,
  tiers: Record<string, ModelTierSpec>,
  isModelDisabled: (providerId: string, modelId: string) => boolean,
  executionModeOf?: (providerId: string) => ModelExecutionMode | undefined,
  turnTraceOf?: (providerId: string) => ModelTurnTraceSource | undefined,
): ModelTierCatalogEntry[] {
  const modelMap = new Map(catalog.models.map((m) => [`${m.provider}/${m.modelId}`, m]))
  return Object.entries(tiers).map(([id, spec]) => {
    const slash = spec.model.indexOf('/')
    const primaryTarget = slash > 0 && slash < spec.model.length - 1 ? { provider: spec.model.slice(0, slash), modelId: spec.model.slice(slash + 1) } : undefined
    const primaryDisabled = primaryTarget !== undefined && isModelDisabled(primaryTarget.provider, primaryTarget.modelId)
    const entry = modelMap.get(spec.model)
    const thinkingLevels = catalog.thinkingLevels[spec.model]
    const executionMode = entry?.executionMode ?? (primaryTarget ? executionModeOf?.(primaryTarget.provider) : undefined)
    const turnTrace = entry?.turnTrace ?? (primaryTarget ? turnTraceOf?.(primaryTarget.provider) : undefined)
    return {
      id,
      model: spec.model,
      ...(spec.thinkingLevel ? { thinkingLevel: spec.thinkingLevel } : {}),
      ...(spec.description ? { description: spec.description } : {}),
      available: entry?.available === true && !primaryDisabled,
      ...(primaryDisabled ? { disabled: true } : {}),
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      ...(executionMode === 'agent_turn' ? { executionMode } : {}),
      ...(entry?.defaultNodeId !== undefined ? { defaultNodeId: entry.defaultNodeId } : {}),
      ...(entry?.defaultCwd !== undefined ? { defaultCwd: entry.defaultCwd } : {}),
      ...(turnTrace !== undefined ? { turnTrace } : {}),
    }
  })
}

export interface ModelDefaultsSnapshot {
  readonly defaultModel: string
  readonly defaultThinkingLevel: string
  readonly modelThinkingLevels: Record<string, string>
  readonly defaultCompactionModel: string
  readonly defaultCompactionThinkingLevel: string
}

export interface ModelDefaultsPatch {
  readonly model?: string
  readonly thinkingLevel?: string
  readonly compactionModel?: string
  readonly compactionThinkingLevel?: string
  readonly modelThinking?: string
  readonly modelThinkingLevel?: string
  readonly modelThinkingLevels?: Record<string, string>
}

export interface ModelDefaultsPort {
  listModels(): Promise<ModelCatalog>
  setDefaultModel(
    modelRef?: string,
    thinkingLevel?: string,
    compactionModelRef?: string,
    compactionThinkingLevel?: string,
    modelThinkingLevels?: Record<string, string>,
    modelThinkingUpdate?: { model: string; level: string },
  ): Promise<void>
}

export function modelDefaultsFromCatalog(
  catalog: Pick<ModelCatalog, 'defaultModel' | 'defaultThinkingLevel' | 'modelThinkingLevels' | 'defaultCompactionModel' | 'defaultCompactionThinkingLevel'>,
): ModelDefaultsSnapshot {
  return {
    defaultModel: catalog.defaultModel ?? '',
    defaultThinkingLevel: catalog.defaultThinkingLevel ?? '',
    modelThinkingLevels: catalog.modelThinkingLevels ?? {},
    defaultCompactionModel: catalog.defaultCompactionModel ?? '',
    defaultCompactionThinkingLevel: catalog.defaultCompactionThinkingLevel ?? '',
  }
}

export async function getModelDefaults(models: Pick<ModelDefaultsPort, 'listModels'>): Promise<ModelDefaultsSnapshot> {
  return modelDefaultsFromCatalog(await models.listModels())
}

export async function updateModelDefaults(models: ModelDefaultsPort, input: ModelDefaultsPatch): Promise<ModelDefaultsSnapshot> {
  const hasModelThinking = input.modelThinking !== undefined || input.modelThinkingLevel !== undefined
  if (hasModelThinking && (input.modelThinking === undefined || input.modelThinkingLevel === undefined)) {
    throw new HelmxError('validation_error', 'models default body: modelThinking and modelThinkingLevel must be set together', 400)
  }
  const hasRegular = input.model !== undefined || input.thinkingLevel !== undefined || input.compactionModel !== undefined || input.compactionThinkingLevel !== undefined
  const hasBulk = input.modelThinkingLevels !== undefined
  if (hasBulk && hasModelThinking) {
    throw new HelmxError('validation_error', 'models default body: modelThinkingLevels cannot be combined with a modelThinking pair', 400)
  }
  if (!hasRegular && !hasBulk && !hasModelThinking) {
    throw new HelmxError('validation_error', 'models default body requires at least one updatable field', 400)
  }
  await models.setDefaultModel(
    input.model,
    input.thinkingLevel,
    input.compactionModel,
    input.compactionThinkingLevel,
    input.modelThinkingLevels,
    hasModelThinking ? { model: input.modelThinking!, level: input.modelThinkingLevel! } : undefined,
  )
  return getModelDefaults(models)
}

export function normalizeModelRefreshInput(input: {
  readonly provider?: string
  readonly providers?: readonly string[]
  readonly force?: boolean
}): { providers?: string[]; force?: boolean } {
  const providers = [...(input.provider !== undefined ? [input.provider] : []), ...(input.providers ?? [])]
  return {
    ...(providers.length > 0 || input.providers !== undefined ? { providers } : {}),
    ...(input.force !== undefined ? { force: input.force } : {}),
  }
}
