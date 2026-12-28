/**
 * Model gateway: built-in pi-ai providers + `providers.json` compatibility gateway,
 * catalog projection, thinking-level clamping, and compaction model routing.
 */
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import {
  clampThinkingLevel as clampToModelLevels,
  createModels,
  createProvider,
  getSupportedThinkingLevels,
  type Api,
  type ApiKeyAuth,
  type AssistantMessage,
  type Model,
  type ModelInputModality,
  type ModelThinkingLevel,
  type Models,
  type ModelsStore,
  type Provider,
} from '@earendil-works/pi-ai'
import type { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import {
  compileLiteralRedactor,
  errorMessageOf,
  omitUndefined,
  redactJsonValue,
  HelmxError,
  isModelQuotaExhausted,
  type ModelCatalog,
  type ModelCatalogEntry,
  type ModelExecutionMode,
  type ModelProviderSummary,
  type ModelTurnTraceSource,
  type ProviderConfig,
} from '@helmx/protocol'
import { REDACTED_MARKER } from '../services/secret-stash.js'
import { estimateTokens } from './context-usage.js'
import type { KernelDiagnosticEmitter } from './diagnostics.js'
import {
  captureModelError, captureModelText, completeProtectedModel, getModelContentProtection, ModelContentProtectionError,
  type HarnessModelProtection,
} from './model-content-protection.js'

export type { ModelCatalog, ModelCatalogEntry }

interface ModelGatewayOptions {
  providers: ProviderConfig[]
  apiKeys: () => Record<string, string>
  readApiKeys?: () => Promise<Record<string, string>>
  modelsStore?: ModelsStore
  extraProviders?: Provider[]
}

export interface HelmxModelSourceMeta {
  helmxContextWindowKnown?: boolean
  helmxDefaultNodeId?: string
  helmxDefaultCwd?: string
}

export interface ModelRefParts {
  provider: string
  modelId: string
}

export interface ResolvedModelRef extends ModelRefParts {
  canonicalRef: string
  tierId?: string
  tierThinkingLevel?: string
  executionMode?: ModelExecutionMode
  turnTrace?: ModelTurnTraceSource
}

export interface CompactionModelResolution {
  model: string | undefined
  thinkingLevel?: string | undefined
  resolveModelRef?: (ref: string) => { provider: string; modelId: string; tierThinkingLevel?: string; executionMode?: ModelExecutionMode }
  modelThinkingLevel?: (providerId: string, modelId: string) => string | undefined
  isDisabled: (providerId: string, modelId: string) => boolean
  emitDiagnostic?: KernelDiagnosticEmitter
}

export const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

const COMPAT_MODEL_DEFAULTS = {
  contextWindow: 128_000,
  maxTokens: 8_192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as const

export function knownContextWindowOf(model: Model<Api> | undefined): number | undefined {
  if (!model || (model as Model<Api> & HelmxModelSourceMeta).helmxContextWindowKnown === false) return undefined
  return Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : undefined
}

function compatModel(id: string, config: ProviderConfig): Model<'openai-completions'> | Model<'anthropic-messages'> {
  const shared = {
    id,
    name: id,
    provider: config.id,
    baseUrl: config.baseUrl,
    input: ['text'] as ModelInputModality[],
    ...COMPAT_MODEL_DEFAULTS,
    helmxContextWindowKnown: false,
    reasoning: false,
  }
  return config.protocol === 'anthropic'
    ? { ...shared, api: 'anthropic-messages' }
    : { ...shared, api: 'openai-completions' }
}

function withInjectedKey(
  provider: Provider, injectedKey: string | undefined, readApiKeys: ModelGatewayOptions['readApiKeys'], injectedSource?: string,
): Provider {
  const base = provider.auth.apiKey
  if (!injectedKey || !base) return provider
  const inject = (input: Parameters<ApiKeyAuth['resolve']>[0]) => ({
    ...input,
    credential: { ...input.credential, type: 'api_key' as const, key: input.credential?.key ?? injectedKey },
  })
  const matcher = compileLiteralRedactor([injectedKey], /\[REDACTED\]/)
  const redact = (text: string) => matcher.replace(text, () => REDACTED_MARKER)
  const safeOperation = async <T>(run: () => Promise<T>): Promise<T> => {
    try { return await run() } catch (error) {
      if (error instanceof HelmxError) throw new HelmxError(error.code, redact(error.message), error.status)
      throw captureModelError(error, redact)
    }
  }
  const resolveInjected: ApiKeyAuth['resolve'] = (input) => safeOperation(async () => {
    const result = await base.resolve(inject(input))
    return result && input.credential?.key == null && injectedSource !== undefined
      ? { ...result, source: injectedSource }
      : result
  })
  const resolve: ApiKeyAuth['resolve'] = async (input) => {
    if (input.credential?.key == null && readApiKeys) {
      const keys = await readApiKeys()
      input.signal.throwIfAborted()
      // A retained SDK catalog must never authenticate with a replaced or deleted key.
      if (!Object.hasOwn(keys, provider.id) || keys[provider.id] !== injectedKey) {
        throw new HelmxError('provider_key_changed', `Saved API key for provider '${provider.id}' changed. Reload the model catalog.`, 409)
      }
    }
    return resolveInjected(input)
  }
  const check: NonNullable<ApiKeyAuth['check']> = async (input) => {
    // Availability is a catalog snapshot. Only request authentication can use the saved key.
    if (base.check) return safeOperation(() => base.check!(inject(input)))
    const result = await resolveInjected(input)
    return result && { type: 'api_key', source: result.source }
  }
  const safeErrorResult = <T extends { errorMessage?: string }>(message: T): T => {
    const errorMessage = message.errorMessage === undefined ? undefined : redact(message.errorMessage)
    return errorMessage === message.errorMessage ? message : { ...message, errorMessage }
  }
  const safeStream = (open: () => AssistantMessageEventStream) => {
    // Keep sanitizing this key even when a concurrent reload removes its global registration.
    try { return mapModelStream(open(), (message) => redactModelDiagnostics(message, redact), redact) } catch (error) {
      throw captureModelError(error, redact)
    }
  }
  return {
    ...provider,
    get baseUrl() { return provider.baseUrl },
    auth: {
      ...provider.auth,
      apiKey: { ...base, check, resolve },
    },
    stream: (model, context, options) => safeStream(() => provider.stream(model, context, options)),
    streamSimple: (model, context, options) => safeStream(() => provider.streamSimple(model, context, options)),
    ...(provider.fetchDeferred ? { fetchDeferred: (model, handle, options) => safeStream(() => provider.fetchDeferred!(model, handle, options)) } : {}),
    ...(provider.cancelDeferred ? { cancelDeferred: (model, handle, options) => safeOperation(() => provider.cancelDeferred!(model, handle, options)) } : {}),
    ...(provider.refreshModels ? { refreshModels: (ctx) => safeOperation(() => provider.refreshModels!(ctx)) } : {}),
    ...(provider.generateImages ? { generateImages: (model, context, options) => safeOperation(() => provider.generateImages!(model, context, options)).then(safeErrorResult) } : {}),
    ...(provider.classify ? { classify: (model, context, options) => safeOperation(() => provider.classify!(model, context, options)).then(safeErrorResult) } : {}),
  }
}

export function redactModelDiagnostics(message: AssistantMessage, redact: (text: string) => string): AssistantMessage {
  if (message.errorMessage === undefined && message.rawStopReason === undefined && message.diagnostics === undefined) return message
  return {
    ...message,
    ...(message.errorMessage === undefined ? {} : { errorMessage: redact(message.errorMessage) }),
    ...(message.rawStopReason === undefined ? {} : { rawStopReason: redact(message.rawStopReason) }),
    ...(message.diagnostics === undefined ? {} : {
      diagnostics: redactJsonValue(message.diagnostics, redact, { stripUndefined: 'plain' }) as NonNullable<AssistantMessage['diagnostics']>,
    }),
  }
}

export function mapModelStream(
  stream: AssistantMessageEventStream, prepare: (message: AssistantMessage) => AssistantMessage, redact: (text: string) => string,
): AssistantMessageEventStream {
  return new Proxy(stream, {
    get(target, key) {
      if (key === 'result') return () => target.result().then(prepare, (error) => { throw captureModelError(error, redact) })
      if (key === Symbol.asyncIterator) return async function* () {
        try {
          for await (const event of target) {
            if (event.type === 'error') yield { ...event, error: prepare(event.error) }
            else if (event.type === 'done') yield { ...event, message: prepare(event.message) }
            else yield { ...event, partial: prepare(event.partial) }
          }
        } catch (error) { throw captureModelError(error, redact) }
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export function buildModels(options: ModelGatewayOptions): Models {
  const models = createModels(options.modelsStore ? { modelsStore: options.modelsStore } : undefined)
  const keys = options.apiKeys()
  const setProvider = (provider: Provider, injectedSource?: string) => models.setProvider(withInjectedKey(
    provider, Object.hasOwn(keys, provider.id) ? keys[provider.id] : undefined, options.readApiKeys, injectedSource,
  ))
  for (const provider of [...builtinProviders(), ...(options.extraProviders ?? [])]) setProvider(provider)
  for (const config of options.providers) {
    if (!config.enabled) continue
    setProvider(
      createProvider({
        id: config.id,
        name: config.label ?? config.id,
        baseUrl: config.baseUrl,
        auth: {
          apiKey: {
            name: `${config.id} API key`,
            resolve: async ({ credential, signal }) => {
              signal.throwIfAborted()
              return credential?.key ? { auth: { apiKey: credential.key }, source: 'stored credential' } : undefined
            },
          },
        },
        models: config.models.map((m) => compatModel(m, config)),
        api: config.protocol === 'anthropic' ? anthropicMessagesApi() : openAICompletionsApi(),
      }),
      'helmx providers.json credentials',
    )
  }
  return models
}

export function listModelProviders(models: Models, providerOwners?: ReadonlyMap<string, string>): ModelProviderSummary[] {
  return models
    .getProviders()
    .map((p) => ({
      id: p.id,
      name: p.name,
      modelCount: models.getModels(p.id).length,
      authMethods: [
        ...(p.auth.apiKey ? [{ type: 'api_key' as const, label: p.auth.apiKey.name }] : []),
        ...(p.auth.oauth ? [{ type: 'oauth' as const, label: p.auth.oauth.loginLabel ?? p.auth.oauth.name }] : []),
      ],
      ...(typeof p.refreshModels === 'function' ? { dynamic: true } : {}),
      ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
      ...(providerOwners?.get(p.id) ? { pluginId: providerOwners.get(p.id) } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

export function parseModelRef(ref: string): ModelRefParts {
  const slash = ref.indexOf('/')
  if (slash <= 0 || slash >= ref.length - 1) {
    throw new HelmxError('validation_error', `Model reference must be in 'provider/model' format: ${ref}`)
  }
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) }
}

const thinkingLevelsCache = new WeakMap<object, readonly string[]>()
const nonBlank = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

export async function listModelCatalog(
  models: Models,
  defaults?: {
    model?: string
    thinkingLevel?: string
    modelThinkingLevels?: Readonly<Record<string, string>>
    compactionModel?: string
    compactionThinkingLevel?: string
    disabledModels?: Readonly<Record<string, readonly string[]>>
    executionModeOf?: (providerId: string) => ModelExecutionMode | undefined
    turnTraceOf?: (providerId: string) => ModelTurnTraceSource | undefined
  },
): Promise<ModelCatalog> {
  const entries: ModelCatalogEntry[] = []
  const thinkingLevels: Record<string, string[]> = {}
  const providers = models.getProviders()
  const authResults = await Promise.all(providers.map((p) => models.checkAuth(p.id)))
  for (let i = 0; i < providers.length; i += 1) {
    const provider = providers[i]!
    const available = authResults[i] !== undefined
    const disabled = defaults?.disabledModels?.[provider.id]
    const executionMode = defaults?.executionModeOf?.(provider.id)
    const turnTrace = defaults?.turnTraceOf?.(provider.id)
    for (const model of models.getModels(provider.id)) {
      const label = nonBlank(model.name)
      const contextWindow = knownContextWindowOf(model)
      const meta = model as Model<Api> & HelmxModelSourceMeta
      const defaultNodeId = nonBlank(meta.helmxDefaultNodeId)
      const defaultCwd = nonBlank(meta.helmxDefaultCwd)
      entries.push({
        provider: provider.id,
        modelId: model.id,
        ...(label && label !== model.id ? { label } : {}),
        available,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(disabled?.includes(model.id) ? { disabled: true } : {}),
        ...(executionMode === 'agent_turn' ? { executionMode } : {}),
        ...omitUndefined({ defaultNodeId, defaultCwd, turnTrace }),
      })
      let levels = thinkingLevelsCache.get(model)
      if (!levels) thinkingLevelsCache.set(model, (levels = [...getSupportedThinkingLevels(model)]))
      thinkingLevels[`${provider.id}/${model.id}`] = [...levels]
    }
  }
  return {
    models: entries,
    thinkingLevels,
    ...(defaults?.model ? { defaultModel: defaults.model } : {}),
    ...(defaults?.thinkingLevel ? { defaultThinkingLevel: defaults.thinkingLevel } : {}),
    ...(defaults?.modelThinkingLevels && Object.keys(defaults.modelThinkingLevels).length > 0
      ? { modelThinkingLevels: { ...defaults.modelThinkingLevels } }
      : {}),
    ...(defaults?.compactionModel ? { defaultCompactionModel: defaults.compactionModel } : {}),
    ...(defaults?.compactionThinkingLevel ? { defaultCompactionThinkingLevel: defaults.compactionThinkingLevel } : {}),
  }
}

export function requireModelRef(ref: string | undefined, resolve: (raw: string) => ModelRefParts & { tierThinkingLevel?: string } = parseModelRef) {
  if (!ref || ref.trim() === '') {
    throw new HelmxError('model_not_configured', 'No model configured: configure one in providers.json / Profile or set HELMX_MODEL', 503)
  }
  return resolve(ref)
}

export function resolveClampedThinkingLevel(options: {
  candidates: readonly (string | undefined)[]
  models?: Models
  modelRef?: ModelRefParts
}): string | undefined {
  const inherited = options.candidates.find((c) => c !== undefined && c !== '')
  return options.models ? clampThinkingLevelForModel(options.models, options.modelRef, inherited) : inherited
}

export function clampThinkingLevelForModel(
  models: Models,
  modelRef: ModelRefParts | undefined,
  level: string | undefined,
): string | undefined {
  if (!modelRef || !level) return level
  const model = models.getModel(modelRef.provider, modelRef.modelId)
  if (!model || (model.reasoning !== true && model.thinkingLevelMap === undefined)) return level
  if (getSupportedThinkingLevels(model).includes(level as ModelThinkingLevel) || level === 'off') return level
  return clampToModelLevels(model, level as ModelThinkingLevel)
}

const COMPACTION_SYSTEM_PROMPT_PREFIX = 'You are a context summarization assistant.'

function isCompactionSummarizationCall(
  context: Parameters<Models['completeSimple']>[1],
  options: Parameters<Models['completeSimple']>[2],
): boolean {
  if (options?.cacheRetention !== 'none' || !Array.isArray(context.messages) || context.messages.length !== 2) return false
  const [sys, user] = context.messages
  return sys?.role === 'system' && typeof sys.content === 'string' && sys.content.startsWith(COMPACTION_SYSTEM_PROMPT_PREFIX) && user?.role === 'user'
}

const compactionError = (fallback: Model<Api>, provider: string, model: string, errorMessage: string): AssistantMessage => ({
  role: 'assistant',
  content: [],
  api: fallback.api,
  provider,
  model,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: 'error',
  errorMessage,
  timestamp: Date.now(),
})

export function normalizeModelQuotaError(message: AssistantMessage): AssistantMessage {
  const error = message.errorMessage
  return message.stopReason === 'error' && error !== undefined && !/\binsufficient_quota\b/i.test(error) && isModelQuotaExhausted(error)
    ? { ...message, errorMessage: `[insufficient_quota] ${error}` } : message
}

function isCompactionFallbackEligible(message: AssistantMessage): boolean {
  if (message.stopReason !== 'error') return false
  if (isModelQuotaExhausted(message.errorMessage)) return true
  // Let the request retry policy honor transient throttling on the selected model.
  return isRetryableAssistantError(message) && !/\b429\b|rate.?limit|too many requests/i.test(message.errorMessage ?? '')
}

function compactionOptions(options: Parameters<Models['completeSimple']>[2], model: Model<Api>, thinkingLevel: string | undefined) {
  const next = { ...options }
  if (model.maxTokens > 0 && next.maxTokens !== undefined) next.maxTokens = Math.min(next.maxTokens, model.maxTokens)
  if (thinkingLevel !== undefined) {
    const clamped = clampToModelLevels(model, thinkingLevel as ModelThinkingLevel)
    if (clamped === 'off') delete next.reasoning
    else next.reasoning = clamped
  }
  return options === undefined && Object.keys(next).length === 0 ? undefined : next
}

export function wrapModelsForCompaction(
  base: Models,
  resolveCompaction: () => CompactionModelResolution,
  cache?: WeakMap<Models, Models>,
  content?: HarnessModelProtection & { redact(text: string): string },
): Models {
  const cached = cache?.get(base)
  if (cached) return cached
  const wrapped = new Proxy(base, {
    get(target, prop) {
      if (prop === 'completeSimple') {
        return async (
          model: Model<Api>,
          context: Parameters<Models['completeSimple']>[1],
          options?: Parameters<Models['completeSimple']>[2],
        ): Promise<AssistantMessage> => {
          const protection = getModelContentProtection(content?.get)
          const scope = protection && content
            ? await content.resolveScope(options).catch(() => { throw new ModelContentProtectionError() })
            : undefined
          const complete = (destination: Model<Api>, requestOptions: Parameters<Models['completeSimple']>[2]) =>
            protection && content && scope
              ? completeProtectedModel(target, destination, context, requestOptions, protection, scope, content.redact, normalizeModelQuotaError)
              : target.completeSimple(destination, context, requestOptions)
          const configurationError = (provider: string, modelId: string, message: string) => compactionError(model, provider, modelId,
            protection && content && scope ? captureModelText(protection, scope.conversationId, content.redact)(message) : message)
          if (!isCompactionSummarizationCall(context, options)) return complete(model, options)
          const { model: compactionRef, thinkingLevel: compactionThinking, resolveModelRef, modelThinkingLevel, isDisabled, emitDiagnostic } = resolveCompaction()
          if (!compactionRef && !compactionThinking) return normalizeModelQuotaError(await complete(model, options))
          let targetModel = model
          let tierThinking: string | undefined
          let perModelDefault: string | undefined
          if (compactionRef) {
            let ref: ModelRefParts
            let executionMode: ModelExecutionMode | undefined
            try {
              if (resolveModelRef) {
                const resolved = resolveModelRef(compactionRef)
                ref = { provider: resolved.provider, modelId: resolved.modelId }
                tierThinking = resolved.tierThinkingLevel
                executionMode = resolved.executionMode
              } else {
                ref = parseModelRef(compactionRef)
              }
            } catch (err) {
              return configurationError(model.provider, model.id, errorMessageOf(err))
            }
            if (executionMode === 'agent_turn') {
              return configurationError(ref.provider, ref.modelId, `Compaction model ${ref.provider}/${ref.modelId} uses executionMode 'agent_turn' and does not support stateless summarization`)
            }
            if (isDisabled(ref.provider, ref.modelId)) {
              return configurationError(ref.provider, ref.modelId, `Compaction model ${ref.provider}/${ref.modelId} is disabled`)
            }
            const resolved = target.getModel(ref.provider, ref.modelId)
            if (!resolved) {
              return configurationError(ref.provider, ref.modelId, `Compaction model ${ref.provider}/${ref.modelId} is not available`)
            }
            targetModel = resolved
            if (compactionThinking === undefined) perModelDefault = modelThinkingLevel?.(ref.provider, ref.modelId)
          }
          const primaryOptions = compactionOptions(options, targetModel, compactionThinking ?? tierThinking ?? perModelDefault ?? options?.reasoning)
          const primary = normalizeModelQuotaError(await complete(targetModel, primaryOptions))
          if (!compactionRef || targetModel.provider !== model.provider || targetModel.id === model.id || options?.signal?.aborted ||
            isDisabled(model.provider, model.id) || !isCompactionFallbackEligible(primary)) return primary
          try {
            if (resolveModelRef?.(`${model.provider}/${model.id}`).executionMode === 'agent_turn') return primary
          } catch { return primary }

          const fallbackOptions = compactionOptions(options, model, compactionThinking ?? options?.reasoning)
          const from = `${targetModel.provider}/${targetModel.id}`, to = `${model.provider}/${model.id}`
          if (context.messages.reduce((total, message) => total + estimateTokens(message), 0) + (fallbackOptions?.maxTokens ?? 0) >= model.contextWindow) {
            emitDiagnostic?.({ level: 'warn', source: 'models.compaction', message: `Skipped compaction fallback from ${from} to ${to}: estimated request exceeds the context window`, error: primary.errorMessage })
            return primary
          }
          emitDiagnostic?.({ level: 'warn', source: 'models.compaction', message: `Compaction on ${from} failed. Trying the session model ${to} once`, error: primary.errorMessage })
          const fallback = await complete(model, fallbackOptions).catch((error: unknown) => {
            if (error instanceof ModelContentProtectionError) throw error
            // Active protection already captured thrown provider errors at dispatch.
            return compactionError(model, model.provider, model.id, errorMessageOf(error))
          })
          if (options?.signal?.aborted || fallback.stopReason === 'aborted') return fallback
          if (fallback.stopReason === 'stop' && fallback.content.some((block) => block.type === 'text' && block.text.trim() !== '') &&
            fallback.content.every((block) => block.type !== 'toolCall')) {
            emitDiagnostic?.({ level: 'info', source: 'models.compaction', message: `Compaction on the session model ${to} succeeded` })
            return fallback
          }
          emitDiagnostic?.({ level: 'error', source: 'models.compaction', message: `Compaction on the session model ${to} ended with ${fallback.stopReason}`, error: fallback.errorMessage })
          if (fallback.stopReason !== 'error') return fallback
          // The detailed provider failure is in diagnostics. This terminal result prevents retrying both requests again.
          const quota = isModelQuotaExhausted(primary.errorMessage) || isModelQuotaExhausted(fallback.errorMessage)
          return { ...fallback, errorMessage: `${quota ? '[insufficient_quota] ' : ''}Context summarization failed on both models. See compaction diagnostics for details.` }
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  cache?.set(base, wrapped)
  return wrapped
}
