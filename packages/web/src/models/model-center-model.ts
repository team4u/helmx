import { formatModelShortName, type ModelProviderSummary, type ProviderConfig } from '@helmx/protocol/browser'
import type { GuidedStepItem } from '../centers/CenterPrimitives.js'
import type { ModelDescriptor } from '../lib/api.js'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { formatTokens } from '../lib/format.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'

export interface ProviderModelItem {
  id: string
  name: string
  tags?: string[]
  enabled: boolean
  description?: string
}

export interface ProviderItem {
  id: string
  name: string
  type?: string
  configured: boolean
  modelsCount: number
  description?: string
  baseUrl?: string
  dynamic?: boolean
  pluginId?: string
  custom?: boolean
  protocol?: 'openai' | 'anthropic'
  gatewayModels?: string[]
  authMethods?: Array<{ type: 'api_key' | 'oauth'; label: string }>
  models?: ProviderModelItem[]
}

export type ProviderFilterTab = 'all' | 'configured'
export interface FilterProvidersOptions { query?: string; statusTab?: ProviderFilterTab }
export type ProviderDraftField = 'customId' | 'baseUrl' | 'customModelsText' | 'apiKey'
export interface ProviderDraftValidation {
  fieldErrors: Partial<Record<ProviderDraftField, string>>
  firstError: string | null
}
export interface ProviderDefaultCandidate { id: string; label: string }

const CUSTOM_GATEWAY_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function parseCustomModelIds(raw: string): string[] {
  const seen = new Set<string>()
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim()
    if (trimmed !== '') seen.add(trimmed)
  }
  return Array.from(seen)
}

export function validateProviderDrawerDraft(
  input: {
    isNewCustom: boolean
    isCustom: boolean
    providerId?: string
    customId: string
    baseUrl: string
    customModelsText: string
    apiKey: string
    existingIds?: ReadonlyArray<string>
  },
  t: WebMessageTranslator,
): ProviderDraftValidation {
  const fieldErrors: Partial<Record<ProviderDraftField, string>> = {}
  if (input.isNewCustom || input.isCustom) {
    const id = (input.isNewCustom ? input.customId : input.providerId ?? '').trim().toLowerCase()
    if (input.isNewCustom) {
      if (!id) fieldErrors.customId = t('models.errors.customGatewayIdRequired')
      else if (id === 'new' || id === 'defaults' || !CUSTOM_GATEWAY_ID_RE.test(id)) fieldErrors.customId = t('models.errors.customGatewayIdInvalid')
      else if (input.existingIds?.some((e) => e.toLowerCase() === id)) fieldErrors.customId = t('models.errors.customGatewayIdDuplicate', { id })
    }
    const baseUrl = input.baseUrl.trim()
    if (!baseUrl) fieldErrors.baseUrl = t('models.errors.customGatewayEndpointEmpty')
    else if (!/^https?:\/\/\S+$/i.test(baseUrl)) fieldErrors.baseUrl = t('models.errors.customGatewayUrlInvalid')
    if (parseCustomModelIds(input.customModelsText).length === 0) fieldErrors.customModelsText = t('models.errors.customGatewayModelsRequired')
  }
  if (input.apiKey !== '' && input.apiKey.trim() === '') fieldErrors.apiKey = t('models.errors.apiKeyWhitespaceOnly')
  return {
    fieldErrors,
    firstError: fieldErrors.customId ?? fieldErrors.baseUrl ?? fieldErrors.customModelsText ?? fieldErrors.apiKey ?? null,
  }
}

export const validateCustomGatewayInput = (
  input: { id: string; baseUrl: string; modelsText: string; isNew: boolean; existingIds?: ReadonlyArray<string> },
  t: WebMessageTranslator,
): string | null =>
  validateProviderDrawerDraft(
    {
      isNewCustom: input.isNew, isCustom: true, providerId: input.id, customId: input.id,
      baseUrl: input.baseUrl, customModelsText: input.modelsText, apiKey: '', existingIds: input.existingIds,
    },
    t,
  ).firstError

export function isProviderFilterEligible(
  provider: ProviderItem | null | undefined,
  catalogModels: ReadonlyArray<ModelDescriptor> = [],
): boolean {
  if (!provider) return false
  if (provider.dynamic || provider.custom || provider.pluginId || provider.configured) return true
  const key = provider.id.toLowerCase()
  return catalogModels.some((m) => m.provider.toLowerCase() === key)
}

export const buildProviderFilterTabs = (t: WebMessageTranslator): Array<{ key: ProviderFilterTab; label: string }> => [
  { key: 'all', label: t('common.all') },
  { key: 'configured', label: t('models.configured') },
]

type PresetModelSeed = readonly [id: string, name: string, tags: ReadonlyArray<WebMessageKey | `=${string}`>]
type PresetProviderSeed = readonly [id: string, name: string, descKey: WebMessageKey, models: ReadonlyArray<PresetModelSeed>, baseUrl?: string, dynamic?: boolean]

const PRESET_PROVIDERS: ReadonlyArray<PresetProviderSeed> = [
  ['anthropic', 'Anthropic', 'models.preset.anthropic.description', [
    ['claude-3-7-sonnet', 'Claude 3.7 Sonnet', ['models.tag.hybridReasoning', 'models.tag.code', '=200K']],
    ['claude-3-5-sonnet', 'Claude 3.5 Sonnet', ['models.tag.generalFoundation', 'models.tag.code', '=200K']],
    ['claude-3-5-haiku', 'Claude 3.5 Haiku', ['models.tag.fastResponse', 'models.tag.lightweight']],
  ]],
  ['openai', 'OpenAI', 'models.preset.openai.description', [
    ['gpt-4o', 'GPT-4o', ['models.tag.multimodal', 'models.tag.highIntelligence', '=128K']],
    ['gpt-4o-mini', 'GPT-4o Mini', ['models.tag.greatValue', 'models.tag.fast']],
    ['o1', 'o1', ['models.tag.deepReasoning', 'models.tag.mathLogic']],
    ['o3-mini', 'o3-mini', ['models.tag.lightweightReasoning', '=STEM']],
  ]],
  ['deepseek', 'DeepSeek', 'models.preset.deepseek.description', [
    ['deepseek-reasoner', 'DeepSeek R1', ['models.tag.deepThinking', 'models.tag.reinforcementLearning', '=64K']],
    ['deepseek-chat', 'DeepSeek V3', ['models.tag.generalConversation', 'models.tag.greatValue', '=64K']],
  ]],
  ['gemini', 'Google Gemini', 'models.preset.gemini.description', [
    ['gemini-2.5-pro', 'Gemini 2.5 Pro', ['models.tag.veryLongContext', '=2M']],
    ['gemini-2.5-flash', 'Gemini 2.5 Flash', ['models.tag.lowLatency', 'models.tag.multimodal']],
    ['gemini-2.0-flash', 'Gemini 2.0 Flash', ['models.tag.fastResponse']],
  ]],
  ['ollama', 'Ollama', 'models.preset.ollama.description', [], 'http://127.0.0.1:11434', true],
  ['openrouter', 'OpenRouter', 'models.preset.openrouter.description', [], 'https://openrouter.ai/api/v1', true],
  ['mistral', 'Mistral AI', 'models.preset.mistral.description', [
    ['mistral-large-latest', 'Mistral Large', ['models.tag.flagshipFoundation', '=128K']],
    ['codestral-latest', 'Codestral', ['models.tag.codeGeneration', '=32K']],
    ['ministral-8b-latest', 'Ministral 8B', ['models.tag.edgeFast']],
  ]],
  ['groq', 'Groq', 'models.preset.groq.description', [
    ['llama-3.3-70b-versatile', 'Llama 3.3 70B Versatile', ['models.tag.ultraLowLatency', '=LPU']],
    ['deepseek-r1-distill-llama-70b', 'DeepSeek R1 Distill 70B', ['models.tag.fastInference']],
  ]],
]

export const buildDefaultProviders = (t: WebMessageTranslator): ProviderItem[] =>
  PRESET_PROVIDERS.map(([id, name, descKey, models, baseUrl, dynamic]) => ({
    id, name, configured: false, modelsCount: models.length,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(dynamic !== undefined ? { dynamic } : {}),
    description: t(descKey),
    models: models.map(([mid, mname, tags]) => ({
      id: mid, name: mname,
      tags: tags.map((tag) => (tag.startsWith('=') ? tag.slice(1) : t(tag as WebMessageKey))),
      enabled: true,
    })),
  }))

export function buildProviderCategoryCounts(providers: ProviderItem[]): Record<ProviderFilterTab, number> {
  return { all: providers.length, configured: providers.filter((p) => p.configured).length }
}

export const sortProvidersConfiguredFirst = (providers: ProviderItem[]): ProviderItem[] =>
  [...providers].sort((a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name))

export function summarizeCardModels(provider: ProviderItem, maxPreview = 3): { previewNames: string[]; remainingCount: number } {
  const available = (provider.models ?? []).filter((m) => m.enabled !== false)
  const previewNames = available.slice(0, maxPreview).map((m) => formatModelShortName(m.name || m.id))
  return { previewNames, remainingCount: Math.max(0, available.length - previewNames.length) }
}

export function filterProviders(providers: ProviderItem[], options: FilterProvidersOptions): ProviderItem[] {
  const query = options.query ?? ''
  const statusTab = options.statusTab ?? 'all'
  return providers.filter((p) => {
    if (statusTab === 'configured' && !p.configured) return false
    return matchesNormalizedQuery(query, [p.id, p.name, p.description]) ||
      Boolean(p.models?.some((m) => matchesNormalizedQuery(query, [m.id, m.name, ...(m.tags ?? [])])))
  })
}

export function buildMergedProviders(
  baseProviders: ProviderItem[],
  credentials: Array<{ id: string; configured?: boolean }> | undefined,
  gateways: ProviderConfig[] | undefined,
  catalogModels: ModelDescriptor[] | undefined,
  catalog: ModelProviderSummary[] | undefined,
  t: WebMessageTranslator,
): ProviderItem[] {
  const configuredIds = new Set((credentials ?? []).filter((c) => Boolean(c.configured)).map((c) => c.id.toLowerCase()))
  const modelsByProvider = new Map<string, ModelDescriptor[]>()
  for (const m of catalogModels ?? []) {
    const list = modelsByProvider.get(m.provider)
    if (list) list.push(m)
    else modelsByProvider.set(m.provider, [m])
  }
  const providerMap = new Map<string, ProviderItem>(baseProviders.map((b) => [b.id.toLowerCase(), { ...b }]))

  for (const cat of catalog ?? []) {
    const key = cat.id.toLowerCase()
    const existing = providerMap.get(key)
    if (existing) {
      existing.name = existing.name || cat.name || cat.id
      existing.baseUrl = cat.baseUrl || existing.baseUrl
      existing.dynamic = Boolean(cat.dynamic || existing.dynamic)
      existing.pluginId = cat.pluginId || existing.pluginId
      existing.authMethods = cat.authMethods ?? existing.authMethods
      if (cat.modelCount && cat.modelCount > existing.modelsCount) existing.modelsCount = cat.modelCount
    } else {
      providerMap.set(key, {
        id: cat.id, name: cat.name || cat.id, configured: false, modelsCount: cat.modelCount ?? 0,
        baseUrl: cat.baseUrl, dynamic: Boolean(cat.dynamic), pluginId: cat.pluginId, authMethods: cat.authMethods,
        description: cat.dynamic ? t('models.catalog.dynamicDescription') : t('models.catalog.providerDescription', { name: cat.name || cat.id }),
      })
    }
  }

  for (const gw of gateways ?? []) {
    const key = gw.id.toLowerCase()
    const existing = providerMap.get(key)
    const fallbackModels: ProviderModelItem[] = (gw.models ?? []).map((id) => ({ id, name: id, enabled: true }))
    if (existing) {
      existing.name = gw.label || existing.name || gw.id
      existing.baseUrl = gw.baseUrl || existing.baseUrl
      existing.custom = true
      existing.protocol = gw.protocol
      existing.gatewayModels = [...(gw.models ?? [])]
      if (gw.enabled) existing.configured = true
      if (!existing.models?.length) { existing.models = fallbackModels; existing.modelsCount = fallbackModels.length }
    } else {
      providerMap.set(key, {
        id: gw.id, name: gw.label || gw.id, configured: Boolean(gw.enabled), modelsCount: fallbackModels.length,
        baseUrl: gw.baseUrl, custom: true, protocol: gw.protocol, gatewayModels: [...(gw.models ?? [])],
        models: fallbackModels, description: t('models.gatewayDynamicDescription'),
      })
    }
  }

  for (const [key, p] of providerMap) {
    const remoteModels = modelsByProvider.get(key)
    p.configured = Boolean(p.configured || configuredIds.has(key) || remoteModels?.some((m) => m.available))
    if (remoteModels?.length) {
      p.modelsCount = remoteModels.length
      p.models = remoteModels.map((m) => {
        const tags: string[] = []
        if (m.thinkingLevels && m.thinkingLevels.length > 1) tags.push(t('models.tag.thinking'))
        if (typeof m.contextWindow === 'number' && m.contextWindow > 0) tags.push(t('models.tag.context', { size: formatTokens(m.contextWindow) }))
        return { id: m.modelId, name: m.label || m.modelId, enabled: m.disabled !== true, tags: tags.length ? tags : undefined }
      })
    }
  }
  return sortProvidersConfiguredFirst(Array.from(providerMap.values()))
}

const REMEDIATION_RULES: ReadonlyArray<[RegExp, WebMessageKey]> = [
  [/model_provider_not_configured|is not configured/, 'models.remediation.notConfigured'],
  [/model_provider_static|does not support dynamic refresh/, 'models.remediation.staticRefresh'],
  [/\b(401|403)\b|unauthorized|api key/, 'models.remediation.auth'],
  [/econnrefused|fetch failed|timeout|enotfound|network/, 'models.remediation.endpoint'],
  [/\b409\b|conflict/, 'models.remediation.conflict'],
]

export function resolveModelErrorRemediation(message: string, t: WebMessageTranslator): string | undefined {
  const lower = message.toLowerCase()
  const hit = REMEDIATION_RULES.find(([re]) => re.test(lower))
  return hit ? t(hit[1]) : undefined
}

export function resolveKnownModelProviderId(
  modelRef: string | undefined,
  catalogModels: ReadonlyArray<ModelDescriptor>,
  modelTiers: ReadonlyArray<{ id: string; model: string }> = [],
): string | undefined {
  const ref = modelRef?.trim() ?? ''
  if (!ref) return undefined
  const resolvedRef = ref.startsWith('tier/') ? modelTiers.find((tier) => tier.id === ref.slice(5))?.model : ref
  return resolvedRef ? catalogModels.find((m) => m.id.toLowerCase() === resolvedRef.toLowerCase())?.provider : undefined
}

export function listProviderDefaultCandidates(
  provider: ProviderItem | null | undefined,
  draftModels: ReadonlyArray<ProviderModelItem>,
  catalogModels: ReadonlyArray<ModelDescriptor>,
): ProviderDefaultCandidate[] {
  if (!provider) return []
  const key = provider.id.toLowerCase()
  const enabledDraftIds = new Set(draftModels.filter((m) => m.enabled).map((m) => m.id))
  const seen = new Set<string>()
  const out: ProviderDefaultCandidate[] = []
  for (const m of catalogModels) {
    if (m.provider.toLowerCase() !== key || !m.available || m.disabled === true) continue
    if (draftModels.length > 0 && !enabledDraftIds.has(m.modelId)) continue
    if (seen.has(m.id)) continue
    seen.add(m.id)
    out.push({ id: m.id, label: m.label && m.label !== m.modelId ? `${m.label} (${m.modelId})` : m.modelId })
  }
  return out
}

export function buildProviderSetupSteps(
  input: { hasSelectedProvider: boolean; providerConfigured: boolean; hasModelsSynced: boolean; hasDefaultModel: boolean },
  t: WebMessageTranslator,
): GuidedStepItem[] {
  const defs: ReadonlyArray<[string, WebMessageKey, boolean]> = [
    ['provider', 'models.guide.stepProvider', input.hasSelectedProvider || input.providerConfigured],
    ['connection', 'models.guide.stepConnection', input.providerConfigured],
    ['models', 'models.guide.stepModels', input.providerConfigured && input.hasModelsSynced],
    ['default', 'models.guide.stepDefault', input.hasDefaultModel],
  ]
  const firstPending = defs.findIndex(([, , done]) => !done)
  return defs.map(([id, key, done], idx) => ({
    id,
    label: t(key),
    status: done ? 'done' : idx === firstPending ? 'current' : 'pending',
    ...(idx === firstPending ? { badge: t('models.guide.currentBadge') } : {}),
  }))
}
