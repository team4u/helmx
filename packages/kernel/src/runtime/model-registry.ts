/**
 * ModelRegistry: manages `Models` instances, runtime providers (conflict checks + in-flight refcount),
 * `helmx.model-tiers` capability subscriptions/resolution, dynamic refreshes, and global defaults.
 */
import type { ModelsStore } from '@earendil-works/pi-ai'
import type { Models, Provider } from '@earendil-works/pi-ai/models'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import type { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import type { CompactionPolicy, CompactionSettings } from '@earendil-works/pi-durable'
import {
  errorMessageOf,
  HelmxError,
  MODEL_TIERS_CAPABILITY_ID,
  MODEL_TIER_PREFIX,
  isValidModelTierId,
  type ModelCatalog,
  type ModelExecutionMode,
  type ModelProviderTestResult,
  type ModelProvidersRefreshResult,
  type ModelTierSpec,
  type ModelTiersCapability,
  type ModelTurnTraceSource,
  type PluginProviderOptions,
  type ProvidedCapability,
} from '@helmx/protocol'
import type { ModelDefaultsStore, ModelSource } from '../platform-ports.js'
import { normalizePluginProviderOptions, stampProviderTurnTrace } from '../plugins/plugin-providers.js'
import type { SecretStash } from '../services/index.js'
import { createDiagnosticEmitter, type KernelDiagnosticEmitter } from './diagnostics.js'
import {
  assertConfigThinkingLevel,
  assertInputThinkingLevel,
  assertModelsStoreHealthy,
  buildModelTierCatalogEntries,
  parseDisabledModelsConfig,
  parseModelRefOrThrow,
  parseModelThinkingLevelsConfig,
  validateModelThinkingLevels,
  validateModelThinkingUpdate,
  type ModelDefaultsSnapshot,
} from './model-config-helpers.js'
import { probeProviderConnection } from './model-connection-test.js'
import { buildModels, knownContextWindowOf, listModelCatalog, listModelProviders, type ResolvedModelRef } from './models.js'

export type { ModelDefaultsSnapshot, ResolvedModelRef }

const builtinProviderIds = new Set(builtinProviders().map((p) => p.id))

export interface ModelTiersCapabilityHost {
  consumeCapability<T>(capabilityId: string): ReadonlyArray<ProvidedCapability<T>>
  onCapabilityChanged(capabilityId: string, listener: () => void): () => void
}

export interface ModelRegistryOptions {
  readonly modelSource: ModelSource
  readonly defaultsStore: ModelDefaultsStore
  readonly stash: SecretStash
  readonly modelsStore: ModelsStore
  readonly setModels: (m: Models) => void
  readonly externalModels: boolean
  readonly events: { publish(type: 'models.changed', payload: { providers: string[] }): void }
  readonly pluginHost: () => { assertProviderAvailable(pluginId: string): void; requiresHostTools(id: number): boolean } | undefined
  readonly resolveTurnConversationId: (signal?: AbortSignal) => number | undefined
  readonly alignAllConversations: () => Promise<void>
  readonly isClosed?: () => boolean
  readonly assertWritable?: () => void
  readonly emitDiagnostic?: KernelDiagnosticEmitter
  readonly probeFetch?: typeof fetch
}

interface RuntimeProviderEntry {
  provider: Provider
  owner?: string
  options?: PluginProviderOptions
  turnTrace?: ModelTurnTraceSource
}

function updateThinkingLevels(
  config: Record<string, unknown>, levels?: Record<string, string>, update?: { model: string; level: string },
) {
  const next = levels ? { ...levels } : parseModelThinkingLevelsConfig(config.modelThinkingLevels)
  if (update) {
    if (update.level === '') delete next[update.model]
    else next[update.model] = update.level
  }
  if (Object.keys(next).length === 0) delete config.modelThinkingLevels
  else config.modelThinkingLevels = next
  return next
}

export class ModelRegistry {
  private readonly options: ModelRegistryOptions
  private readonly isClosed: () => boolean
  private readonly assertWritable: () => void
  private readonly emitDiagnostic: KernelDiagnosticEmitter

  private readonly runtimeEntries = new Map<string, RuntimeProviderEntry>()
  private readonly runtimeUsage = new Map<string, number>()
  private readonly retiringProviders = new Set<string>()
  private boundCapabilityHost: ModelTiersCapabilityHost | undefined
  private readonly tierSubscriptions = new Map<ModelTiersCapability, () => void>()
  private releaseTierListener: (() => void) | undefined

  private modelsChain: Promise<unknown> = Promise.resolve()
  private modelsRefreshAbort: AbortController | undefined
  private modelsGeneration = 0
  private alignmentEpochValue = 0
  private compactionCache?: { epoch: number; settings: CompactionSettings }
  readonly apiKeyCache: Record<string, string> = {}
  private modelsCurrent: Models
  defaultModel: string | undefined
  defaultThinkingLevel: string | undefined
  modelThinkingLevels: Record<string, string> = {}
  defaultCompactionModel: string | undefined
  defaultCompactionThinkingLevel: string | undefined
  modelPlaceholder = 'unconfigured'
  private disabledModels: Record<string, string[]> = {}

  constructor(
    options: ModelRegistryOptions,
    initialModels: Models,
    defaults: { model?: string; thinkingLevel?: string; compactionModel?: string; compactionThinkingLevel?: string },
  ) {
    this.options = { ...options }
    this.isClosed = options.isClosed ?? (() => false)
    this.assertWritable = options.assertWritable ?? (() => {})
    this.emitDiagnostic = options.emitDiagnostic ?? createDiagnosticEmitter({ redact: (t) => options.stash.redact(t) })
    this.modelsCurrent = initialModels
    this.defaultModel = defaults.model
    this.defaultThinkingLevel = defaults.thinkingLevel
    this.defaultCompactionModel = defaults.compactionModel
    this.defaultCompactionThinkingLevel = defaults.compactionThinkingLevel
  }

  get models(): Models { return this.modelsCurrent }
  get alignmentEpoch(): number { return this.alignmentEpochValue }
  get refreshAbortController(): AbortController | undefined { return this.modelsRefreshAbort }

  private enqueueModelsChange<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.modelsChain.then(fn, fn)
    this.modelsChain = run.then(() => undefined, () => undefined)
    return run
  }

  bindPluginHost(host: ModelTiersCapabilityHost): void {
    this.unbindTiers()
    this.boundCapabilityHost = host
    this.releaseTierListener = host.onCapabilityChanged(MODEL_TIERS_CAPABILITY_ID, () => this.syncTiers(true))
    this.syncTiers(false)
  }

  private unbindTiers(): void {
    const release = this.releaseTierListener
    this.releaseTierListener = undefined
    release?.()
    for (const unsub of [...this.tierSubscriptions.values()]) {
      try { unsub() } catch { /* ignore */ }
    }
    this.tierSubscriptions.clear()
    this.boundCapabilityHost = undefined
  }

  async dispose(): Promise<void> {
    this.unbindTiers()
    await this.modelsChain
  }

  async alignConversations(): Promise<void> {
    await this.options.alignAllConversations()
  }

  private readTierProviders(): readonly ProvidedCapability<ModelTiersCapability>[] {
    if (!this.boundCapabilityHost) return []
    try {
      return this.boundCapabilityHost
        .consumeCapability<ModelTiersCapability>(MODEL_TIERS_CAPABILITY_ID)
        .filter((e) => e.impl !== null && typeof e.impl === 'object' && typeof e.impl.getTiers === 'function')
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'plugin_host_disposed') return []
      throw err
    }
  }

  private syncTiers(emitOnDelta: boolean): void {
    const providers = this.readTierProviders()
    const activeImpls = new Set(providers.map((e) => e.impl))
    let changed = false
    for (const [impl, unsub] of [...this.tierSubscriptions.entries()]) {
      if (activeImpls.has(impl)) continue
      this.tierSubscriptions.delete(impl)
      changed = true
      try { unsub() } catch { /* ignore */ }
    }
    const warnAlign = (source: string, message: string) => (error: unknown) => {
      if (!this.isClosed()) this.emitDiagnostic({ level: 'warn', source, message, error })
    }
    for (const { impl } of providers) {
      if (this.tierSubscriptions.has(impl)) continue
      changed = true
      const unsub = typeof impl.onChanged === 'function'
        ? impl.onChanged(() =>
            Promise.resolve()
              .then(async () => {
                this.indexTiers()
                this.alignmentEpochValue += 1
                this.options.events.publish('models.changed', { providers: [] })
                await this.options.alignAllConversations()
              })
              .catch(warnAlign('models.tier_changed', 'failed to align conversations after model tier source change')),
          )
        : undefined
      this.tierSubscriptions.set(impl, typeof unsub === 'function' ? unsub : () => {})
    }
    if (changed) {
      this.alignmentEpochValue += 1
      this.options.events.publish('models.changed', { providers: [] })
      if (emitOnDelta) {
        void this.options.alignAllConversations().catch(warnAlign('models.tier_align', 'failed to align conversations after tier capability change'))
      }
    }
  }

  // Each plugin supplies a live catalog. Check conflicts and resolve against the same snapshot.
  private indexTiers() {
    const index = new Map<string, { pluginId: string; tiers: Record<string, ModelTierSpec> }>()
    for (const { pluginId, impl } of this.readTierProviders()) {
      const tiers = impl.getTiers()
      if (!tiers || typeof tiers !== 'object') continue
      const source = { pluginId, tiers }
      for (const id of Object.keys(tiers)) {
        if (!isValidModelTierId(id)) continue
        const owner = index.get(id)?.pluginId
        if (owner !== undefined) {
          throw new HelmxError('model_tier_conflict', `Model tier '${MODEL_TIER_PREFIX}/${id}' is already registered by plugin '${owner}'`, 409, { tierId: id, owner })
        }
        index.set(id, source)
      }
    }
    return index
  }

  getRegisteredTiers(): Record<string, ModelTierSpec> {
    const result: Record<string, ModelTierSpec> = {}
    for (const [id, source] of this.indexTiers()) {
      const spec = source.tiers[id]
      if (!spec || typeof spec !== 'object' || typeof spec.model !== 'string') continue
      result[id] = {
        model: spec.model,
        ...(typeof spec.thinkingLevel === 'string' && spec.thinkingLevel !== '' ? { thinkingLevel: spec.thinkingLevel } : {}),
        ...(typeof spec.description === 'string' && spec.description !== '' ? { description: spec.description } : {}),
      }
    }
    return result
  }

  resolveModelRef(ref: string): ResolvedModelRef {
    const parsed = parseModelRefOrThrow(ref)
    const attachMeta = (provider: string, modelId: string, extra?: Partial<ResolvedModelRef>): ResolvedModelRef => {
      const executionMode = this.executionModeOf(provider)
      const turnTrace = this.turnTraceOf(provider)
      return {
        provider,
        modelId,
        canonicalRef: `${provider}/${modelId}`,
        ...extra,
        ...(executionMode === 'agent_turn' ? { executionMode } : {}),
        ...(turnTrace !== undefined ? { turnTrace } : {}),
      }
    }
    if (parsed.provider !== MODEL_TIER_PREFIX) return attachMeta(parsed.provider, parsed.modelId)
    const tier = this.indexTiers().get(parsed.modelId)?.tiers[parsed.modelId]
    if (!tier || typeof tier !== 'object' || typeof tier.model !== 'string') throw new HelmxError('model_tier_not_found', `Model tier '${ref}' is not registered`, 404, { tierId: parsed.modelId, ref })
    const target = parseModelRefOrThrow(tier.model)
    if (target.provider === MODEL_TIER_PREFIX) {
      throw new HelmxError('validation_error', `Model tier '${ref}' cannot target another model tier '${tier.model}'`, 400, { tierId: parsed.modelId, target: tier.model })
    }
    return attachMeta(target.provider, target.modelId, {
      tierId: parsed.modelId,
      ...(typeof tier.thinkingLevel === 'string' && tier.thinkingLevel ? { tierThinkingLevel: tier.thinkingLevel } : {}),
    })
  }

  assertConversationModelAllowed(conversationId: number, provider: string): void {
    if (this.executionModeOf(provider) !== 'agent_turn' || !this.options.pluginHost()?.requiresHostTools(conversationId)) return
    throw new HelmxError('conversation_model_unsupported',
      `Conversation #${conversationId} requires host-managed tools. Select an LLM instead of an external agent_turn provider '${provider}'.`,
      409, { conversationId, provider })
  }

  executionModeOf(providerId: string): ModelExecutionMode {
    return this.runtimeEntries.get(providerId)?.options?.executionMode ?? 'llm'
  }

  turnTraceOf(providerId: string): ModelTurnTraceSource | undefined {
    return this.runtimeEntries.get(providerId)?.turnTrace
  }

  statelessCompletionErrorCodeOf(providerId: string): string {
    return this.runtimeEntries.get(providerId)?.options?.statelessCompletionErrorCode ?? 'stateless_completion_unsupported'
  }

  listAutoCompactionDisabledModelRefs(): string[] {
    const refs: string[] = []
    for (const [id, entry] of this.runtimeEntries) {
      if (entry.options?.disableAutoCompaction !== true) continue
      for (const m of this.modelsCurrent.getModels(id)) refs.push(`${id}/${m.id}`)
    }
    return refs
  }

  compactionSettings(): CompactionSettings {
    // Harness reads settings on every task phase. Rebuild only when the catalog changes.
    if (this.compactionCache?.epoch === this.alignmentEpoch) return this.compactionCache.settings
    const modelOverrides: Record<string, Partial<CompactionPolicy>> = {}
    for (const model of this.modelsCurrent.getModels()) {
      // The reserve only decides when compaction starts; PI sizes summary output from the model limit itself.
      // Keep native thresholds on smaller windows.
      if ((knownContextWindowOf(model) ?? 0) >= 500_000) {
        modelOverrides[`${model.provider}/${model.id}`] = { reserveTokens: 32_768 }
      }
    }
    for (const ref of this.listAutoCompactionDisabledModelRefs()) modelOverrides[ref] = { ...modelOverrides[ref], enabled: false }
    const settings = { modelOverrides }
    this.compactionCache = { epoch: this.alignmentEpoch, settings }
    return settings
  }

  async listModels(): Promise<ModelCatalog> {
    const executionModeOf = (p: string) => this.executionModeOf(p)
    const turnTraceOf = (p: string) => this.turnTraceOf(p)
    const catalog = await listModelCatalog(this.modelsCurrent, {
      model: this.defaultModel,
      thinkingLevel: this.defaultThinkingLevel,
      modelThinkingLevels: this.modelThinkingLevels,
      compactionModel: this.defaultCompactionModel,
      compactionThinkingLevel: this.defaultCompactionThinkingLevel,
      disabledModels: this.disabledModels,
      executionModeOf,
      turnTraceOf,
    })
    const tiers = this.getRegisteredTiers()
    if (Object.keys(tiers).length > 0) {
      catalog.modelTiers = buildModelTierCatalogEntries(catalog, tiers, (p, m) => this.isModelDisabled(p, m), executionModeOf, turnTraceOf)
    }
    return catalog
  }

  listModelProviders() {
    const owners = new Map<string, string>()
    for (const [id, entry] of this.runtimeEntries) if (entry.owner) owners.set(id, entry.owner)
    return listModelProviders(this.modelsCurrent, owners)
  }

  async loadDefaultsFromConfig(): Promise<void> {
    const raw: Record<string, unknown> = await this.options.defaultsStore.get()
    const readModel = (key: string): string | undefined => {
      const val = raw[key]
      if (val === undefined || val === '') return undefined
      if (typeof val !== 'string' || !/^[^/\s]+\/[^\s]+$/.test(val)) {
        throw new HelmxError('config_corrupt', `config.json.${key} must be a string in provider/model format`, 500)
      }
      return val
    }
    const readLevel = (key: string): string | undefined => {
      const val = raw[key] as string | undefined | null
      if (val === undefined || val === '') return undefined
      assertConfigThinkingLevel(val as string, `config.json.${key}`)
      return val as string
    }
    if (this.defaultModel === undefined) this.defaultModel = readModel('model')
    if (this.defaultThinkingLevel === undefined) this.defaultThinkingLevel = readLevel('thinkingLevel')
    if (this.defaultCompactionModel === undefined) this.defaultCompactionModel = readModel('compactionModel')
    if (this.defaultCompactionThinkingLevel === undefined) this.defaultCompactionThinkingLevel = readLevel('compactionThinkingLevel')
    this.modelThinkingLevels = parseModelThinkingLevelsConfig(raw['modelThinkingLevels'])
    for (const [ref, level] of Object.entries(this.modelThinkingLevels)) {
      assertConfigThinkingLevel(level, `config.json.modelThinkingLevels['${ref}']`)
    }
    this.disabledModels = parseDisabledModelsConfig(raw['disabledModels'])
    this.modelPlaceholder = this.defaultModel ?? 'unconfigured'
    this.alignmentEpochValue += 1
  }

  async setDefaultModel(
    model?: string,
    thinkingLevel?: string,
    compactionModel?: string,
    compactionThinkingLevel?: string,
    modelThinkingLevels?: Record<string, string>,
    modelThinkingUpdate?: { model: string; level: string },
  ): Promise<void> {
    this.assertWritable()
    const checkEnabled = (p: string, m: string) => this.assertModelEnabled(p, m)
    const trimmed = model?.trim()
    if (trimmed) {
      const ref = this.resolveModelRef(trimmed)
      checkEnabled(ref.tierId !== undefined ? MODEL_TIER_PREFIX : ref.provider, ref.tierId ?? ref.modelId)
    }
    const trimmedCompaction = compactionModel?.trim()
    if (trimmedCompaction) {
      const ref = this.resolveModelRef(trimmedCompaction)
      if (ref.executionMode === 'agent_turn') {
        throw new HelmxError(
          'compaction_model_unsupported',
          `Model '${trimmedCompaction}' (${ref.canonicalRef}) uses executionMode 'agent_turn' and cannot be configured as compactionModel`,
          400,
          { model: trimmedCompaction, canonicalRef: ref.canonicalRef, executionMode: ref.executionMode },
        )
      }
      checkEnabled(ref.provider, ref.modelId)
    }
    const normLevel = (raw?: string): string | undefined => {
      if (raw === undefined) return undefined
      const t = raw.trim()
      if (t !== '') assertInputThinkingLevel(t, 'thinkingLevel')
      return t
    }
    const patch = {
      model: trimmed,
      thinkingLevel: normLevel(thinkingLevel),
      compactionModel: trimmedCompaction,
      compactionThinkingLevel: normLevel(compactionThinkingLevel),
    }
    const nextMap = modelThinkingLevels !== undefined ? validateModelThinkingLevels(modelThinkingLevels, checkEnabled) : undefined
    const nextUpdate = modelThinkingUpdate !== undefined ? validateModelThinkingUpdate(modelThinkingUpdate, checkEnabled) : undefined
    const updatedLevels = nextMap !== undefined || nextUpdate !== undefined
    let resolvedLevels: Record<string, string> | undefined

    await this.options.defaultsStore.updateBy((current) => {
      const next = { ...current }
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue
        if (value === '') delete next[key]
        else next[key] = value
      }
      if (updatedLevels) resolvedLevels = updateThinkingLevels(next, nextMap, nextUpdate)
      return next
    })
    if (trimmed !== undefined) this.defaultModel = trimmed || undefined
    if (patch.thinkingLevel !== undefined) this.defaultThinkingLevel = patch.thinkingLevel || undefined
    if (trimmedCompaction !== undefined) this.defaultCompactionModel = trimmedCompaction || undefined
    if (patch.compactionThinkingLevel !== undefined) this.defaultCompactionThinkingLevel = patch.compactionThinkingLevel || undefined
    if (resolvedLevels !== undefined) this.modelThinkingLevels = resolvedLevels
    this.modelPlaceholder = this.defaultModel ?? 'unconfigured'
    this.alignmentEpochValue += 1
    if (trimmed !== undefined || thinkingLevel !== undefined || updatedLevels) await this.options.alignAllConversations()
  }

  parseModelRefOrThrow(ref: string): { provider: string; modelId: string } {
    return parseModelRefOrThrow(ref)
  }

  modelThinkingLevelOf(ref: { provider: string; modelId: string }): string | undefined {
    return this.modelThinkingLevels[`${ref.provider}/${ref.modelId}`]
  }

  async setModelThinkingDefault(model: string, level: string): Promise<void> {
    this.assertWritable()
    const trimmedModel = model.trim()
    if (!trimmedModel) throw new HelmxError('validation_error', 'Per-model thinking default requires a model reference', 400)
    const ref = parseModelRefOrThrow(trimmedModel)
    if (ref.provider === MODEL_TIER_PREFIX) {
      throw new HelmxError('validation_error', `Per-model thinking defaults apply to concrete models only (configure thinkingLevel directly on tier '${trimmedModel}')`, 400)
    }
    const trimmedLevel = level.trim()
    if (trimmedLevel) {
      assertInputThinkingLevel(trimmedLevel, 'thinking level')
      this.assertModelEnabled(ref.provider, ref.modelId)
    }
    const next = await this.options.defaultsStore.updateBy((current) => {
      const merged: Record<string, unknown> = { ...current }
      updateThinkingLevels(merged, undefined, { model: trimmedModel, level: trimmedLevel })
      return merged
    })
    this.modelThinkingLevels = parseModelThinkingLevelsConfig(next['modelThinkingLevels'])
    this.alignmentEpochValue += 1
    await this.options.alignAllConversations()
  }

  isModelDisabled(providerId: string, modelId: string): boolean {
    return this.disabledModels[providerId]?.includes(modelId) === true
  }

  assertModelEnabled(providerId: string, modelId: string): void {
    const target = providerId === MODEL_TIER_PREFIX ? this.resolveModelRef(`${MODEL_TIER_PREFIX}/${modelId}`) : { provider: providerId, modelId }
    if (this.isModelDisabled(target.provider, target.modelId)) {
      throw new HelmxError(
        'model_disabled',
        `Model ${target.provider}/${target.modelId} is disabled; re-enable it in Settings -> Models or via 'helmx models filter' before selecting it`,
        409,
        { provider: target.provider, modelId: target.modelId },
      )
    }
  }

  async setDisabledModels(provider: string | undefined, modelIds: string[]): Promise<ModelCatalog> {
    this.assertWritable()
    if (provider === MODEL_TIER_PREFIX) {
      throw new HelmxError('validation_error', `Provider '${MODEL_TIER_PREFIX}' is reserved for model tiers and cannot be filtered via disabledModels (disable the underlying concrete model or edit the tier)`, 400)
    }
    if (!provider && modelIds.length > 0) {
      throw new HelmxError('validation_error', 'Clearing disabled models without specifying a provider requires an empty disabledModels array', 400)
    }
    const unique = new Set<string>()
    for (const id of modelIds) {
      if (typeof id !== 'string' || !id) throw new HelmxError('validation_error', `Model ID must be a non-empty string: ${String(id)}`, 400)
      unique.add(id)
    }
    const next = await this.options.defaultsStore.updateBy((current) => {
      const merged: Record<string, unknown> = { ...current }
      if (!provider) delete merged['disabledModels']
      else {
        const existing = parseDisabledModelsConfig(merged['disabledModels'])
        if (unique.size === 0) delete existing[provider]
        else existing[provider] = [...unique]
        if (Object.keys(existing).length === 0) delete merged['disabledModels']
        else merged['disabledModels'] = existing
      }
      return merged
    })
    this.disabledModels = parseDisabledModelsConfig(next['disabledModels'])
    this.options.events.publish('models.changed', { providers: provider ? [provider] : [] })
    return this.listModels()
  }

  async reloadModels(): Promise<void> {
    this.assertWritable()
    await this.enqueueModelsChange(() => this.rebuildModelsLocked())
  }

  private async rebuildModelsLocked(): Promise<void> {
    if (this.options.externalModels) return
    const providerConfigs = await this.options.modelSource.listProviderConfigs()
    const nextKeys = await this.options.modelSource.listApiKeys()
    const collision = providerConfigs.find((c) => this.runtimeEntries.has(c.id))
    if (collision) throw new HelmxError('runtime_provider_conflict', `Gateway '${collision.id}' conflicts with a plugin-registered provider`, 409)
    const models = buildModels({
      providers: providerConfigs,
      apiKeys: () => nextKeys,
      modelsStore: this.options.modelsStore,
      extraProviders: [...this.runtimeEntries.values()].map((e) => e.provider),
    })
    assertModelsStoreHealthy(await models.refresh({ allowNetwork: false }))
    for (const id of Object.keys(this.apiKeyCache)) delete this.apiKeyCache[id]
    Object.assign(this.apiKeyCache, nextKeys)
    this.modelsGeneration += 1
    this.alignmentEpochValue += 1
    this.modelsCurrent = models
    this.options.setModels(this.modelsCurrent)
    this.options.events.publish('models.changed', { providers: [] })
  }

  private acquireRuntimeProviders(ids: readonly string[], expected?: Provider): () => void {
    for (const id of ids) {
      if (this.retiringProviders.has(id)) {
        throw new HelmxError('runtime_provider_retiring', `Provider '${id}' is currently retiring (plugin disabling); rejecting new model request`, 409, { providers: [id] })
      }
    }
    for (const id of ids) {
      const entry = this.runtimeEntries.get(id)
      // Authentication can yield after the SDK has retained a wrapper from an older catalog.
      if (expected && entry?.provider !== expected) {
        throw new HelmxError('runtime_provider_retired', `Provider instance '${id}' is no longer registered`, 409, { provider: id })
      }
      if (entry?.owner !== undefined) this.options.pluginHost()?.assertProviderAvailable(entry.owner)
    }
    for (const id of ids) this.runtimeUsage.set(id, (this.runtimeUsage.get(id) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      for (const id of ids) {
        const rem = (this.runtimeUsage.get(id) ?? 0) - 1
        if (rem <= 0) this.runtimeUsage.delete(id)
        else this.runtimeUsage.set(id, rem)
      }
    }
  }

  private wrapRuntimeProvider(provider: Provider): Provider {
    const acquire = () => this.acquireRuntimeProviders([wrapped.id], wrapped)
    const counted = (signal: AbortSignal | undefined, open: () => AssistantMessageEventStream): AssistantMessageEventStream => {
      const release = acquire()
      try {
        // The lease pins this instance and its execution mode until the stream settles.
        const id = this.options.resolveTurnConversationId(signal)
        if (id !== undefined) this.assertConversationModelAllowed(id, wrapped.id)
        const stream = open()
        void stream.result().then(release, release)
        return stream
      } catch (err) {
        release()
        throw err
      }
    }
    const wrapped: Provider = {
      ...provider,
      get baseUrl() { return provider.baseUrl },
      stream: (m, c, o) => counted(o?.signal, () => provider.stream(m, c, o)),
      streamSimple: (m, c, o) => counted(o?.signal, () => provider.streamSimple(m, c, o)),
    }
    if (typeof provider.refreshModels === 'function') {
      const base = provider.refreshModels.bind(provider)
      wrapped.refreshModels = async (ctx) => {
        const release = acquire()
        try { return await base(ctx) } finally { release() }
      }
    }
    return wrapped
  }

  async registerRuntimeProvider(provider: Provider, pluginId?: string, options?: PluginProviderOptions): Promise<() => Promise<void>> {
    this.assertWritable()
    if (this.options.externalModels) {
      throw new HelmxError('runtime_provider_unsupported', 'Runtime provider registration is unsupported when Models is externally injected (caller owns model set)', 400)
    }
    if (typeof provider?.id !== 'string' || !provider.id) {
      throw new HelmxError('validation_error', `Runtime provider ID must be a non-empty string: ${String(provider?.id)}`, 400)
    }
    const normalizedOptions = normalizePluginProviderOptions(pluginId !== undefined ? `Plugin ${pluginId}` : 'Runtime', provider.id, options)
    const turnTrace = stampProviderTurnTrace(pluginId, provider.id, normalizedOptions?.turnTrace)
    const registered = await this.enqueueModelsChange(async () => {
      const id = provider.id
      if (id === MODEL_TIER_PREFIX) throw new HelmxError('runtime_provider_conflict', `Provider ID '${MODEL_TIER_PREFIX}' is reserved for model tiers; cannot register a provider with this ID`, 409)
      const existing = this.runtimeEntries.get(id)
      if (existing) {
        throw new HelmxError('runtime_provider_conflict', `Provider ID '${id}' is already registered at runtime${existing.owner ? ` (plugin ${existing.owner})` : ''}; cannot override`, 409)
      }
      const cfg = await this.options.modelSource.getProviderConfig(id)
      if (cfg) throw new HelmxError('runtime_provider_conflict', `Provider ID '${id}' conflicts with a custom gateway in providers.json (enabled: ${String(cfg.enabled)})`, 409)
      if (builtinProviderIds.has(id)) throw new HelmxError('runtime_provider_conflict', `Provider ID '${id}' conflicts with a built-in PI provider; cannot override`, 409)

      const wrapped = this.wrapRuntimeProvider(provider)
      this.runtimeEntries.set(id, {
        provider: wrapped,
        ...(pluginId !== undefined ? { owner: pluginId } : {}),
        ...(normalizedOptions !== undefined ? { options: Object.freeze({ ...normalizedOptions }) } : {}),
        ...(turnTrace !== undefined ? { turnTrace } : {}),
      })
      try {
        await this.rebuildModelsLocked()
      } catch (err) {
        this.runtimeEntries.delete(id)
        throw err
      }
      return wrapped
    })
    let disposed = false
    let disposing: Promise<void> | undefined
    return () => {
      if (disposed) return Promise.resolve()
      return (disposing ??= this.unregisterRuntimeProvider(registered).then(() => { disposed = true }).finally(() => { disposing = undefined }))
    }
  }

  private async unregisterRuntimeProvider(provider: Provider): Promise<void> {
    if (this.options.externalModels) return
    await this.enqueueModelsChange(async () => {
      const entry = this.runtimeEntries.get(provider.id)
      if (entry?.provider !== provider) return
      if ((this.runtimeUsage.get(provider.id) ?? 0) > 0) {
        throw new HelmxError('plugin_has_live_tasks', `Provider '${provider.id}' still has requests in flight`, 409, { providers: [provider.id] })
      }
      this.retiringProviders.add(provider.id)
      this.runtimeEntries.delete(provider.id)
      try {
        await this.rebuildModelsLocked()
      } catch (err) {
        this.runtimeEntries.set(provider.id, entry)
        throw err
      } finally {
        this.retiringProviders.delete(provider.id)
      }
    })
  }

  async refreshModels(options?: { providers?: string[]; allowNetwork?: boolean; force?: boolean }): Promise<ModelProvidersRefreshResult> {
    if (this.isClosed()) throw new HelmxError('runtime_closing', 'Kernel is closing; cannot refresh model catalog', 409)
    this.assertWritable()
    return this.enqueueModelsChange(async () => {
      if (this.isClosed()) throw new HelmxError('runtime_closing', 'Kernel is closing; cannot refresh model catalog', 409)
      this.assertWritable()
      if (this.options.externalModels) {
        throw new HelmxError('runtime_provider_unsupported', 'Dynamic catalog refresh is unsupported when Models is externally injected (caller owns model set)', 400)
      }
      const instanceAtStart = this.modelsCurrent
      const generationAtStart = this.modelsGeneration
      const targets = options?.providers?.length ? options.providers.filter((id) => this.runtimeEntries.has(id)) : [...this.runtimeEntries.keys()]
      const release = this.acquireRuntimeProviders(targets)
      const controller = new AbortController()
      this.modelsRefreshAbort = controller
      let result: { aborted: boolean; errors: ReadonlyMap<string, Error> }
      try {
        for (const id of options?.providers ?? []) {
          const p = instanceAtStart.getProvider(id)
          if (!p) throw new HelmxError('model_provider_not_found', `Provider '${id}' is not registered`, 404)
          if (!p.refreshModels) throw new HelmxError('model_provider_static', `Provider '${id}' uses a static model catalog and does not support dynamic refresh`, 400)
        }
        result = await instanceAtStart.refresh({
          signal: controller.signal,
          allowNetwork: options?.allowNetwork ?? true,
          force: options?.force ?? true,
          ...(options?.providers?.length ? { providers: options.providers } : {}),
        })
      } finally {
        if (this.modelsRefreshAbort === controller) this.modelsRefreshAbort = undefined
        release()
      }
      assertModelsStoreHealthy(result)
      const errors: Record<string, string> = {}
      for (const [id, err] of result.errors) errors[id] = this.options.stash.redact(errorMessageOf(err))
      const stale = instanceAtStart !== this.modelsCurrent || generationAtStart !== this.modelsGeneration
      if (!stale) {
        this.alignmentEpochValue += 1
        this.options.events.publish('models.changed', { providers: options?.providers ? [...options.providers] : [] })
      }
      return {
        providers: options?.providers ? [...options.providers] : [],
        aborted: result.aborted || stale,
        errors,
        models: (await this.listModels()).models,
        providerCatalog: this.listModelProviders(),
      }
    })
  }

  async testProviderConnection(providerId: string): Promise<ModelProviderTestResult> {
    if (this.isClosed()) throw new HelmxError('runtime_closing', 'Kernel is closing; cannot test provider connection', 409)
    const cleanId = providerId.trim()
    if (!cleanId) throw new HelmxError('validation_error', 'provider must be a non-empty string', 400)
    return probeProviderConnection({
      providerId: cleanId,
      models: this.modelsCurrent,
      customConfig: await this.options.modelSource.getProviderConfig(cleanId),
      isRuntimeProvider: this.runtimeEntries.has(cleanId),
      stash: this.options.stash,
      ...(this.options.probeFetch !== undefined ? { fetchImpl: this.options.probeFetch } : {}),
    })
  }

  abortRefresh(reason: Error): void {
    this.modelsRefreshAbort?.abort(reason)
  }

  assertRuntimeProvidersIdle(pluginId: string): void {
    const busy: string[] = []
    for (const [id, entry] of this.runtimeEntries) {
      if (entry.owner === pluginId && (this.runtimeUsage.get(id) ?? 0) > 0) busy.push(id)
    }
    if (busy.length > 0) {
      throw new HelmxError('plugin_has_live_tasks', `Plugin '${pluginId}' still has in-flight model requests on runtime providers: ${busy.join(', ')}`, 409, { providers: busy })
    }
  }
}
