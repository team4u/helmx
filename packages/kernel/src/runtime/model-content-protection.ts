import {
  createModels, ModelsError, type Api, type AssistantMessage, type Context, type JsonObject,
  type ImageContent, type Message, type Model, type Models, type TextContent, type ThinkingContent, type ToolCall,
} from '@earendil-works/pi-ai'
import { resolveAzureBaseUrl } from '@earendil-works/pi-ai/api/azure-openai-config'
import { createAssistantMessageEventStream, type AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { assertJsonSafe, ContentProtectionRejection, errorMessageOf, HelmxError, type ContentProtection, type ContentRequestScope } from '@helmx/protocol'

type TextTransform = (text: string, field?: string) => string
export type ModelTaskScope = Pick<ContentRequestScope, 'conversationId' | 'taskId' | 'attempt'>
type RequestOptions = Parameters<Models['streamSimple']>[2]
export interface HarnessModelProtection {
  get(): ContentProtection | undefined
  resolveScope(options: RequestOptions, observed?: ModelTaskScope): Promise<ModelTaskScope>
}

// Protection callbacks may report the very content that failed validation. Keep the failure safe at its source.
export class ModelContentProtectionError extends HelmxError {
  constructor(rejection?: ContentProtectionRejection) {
    super(rejection?.code ?? 'content_protection_failed', rejection?.message ?? 'Model content protection rejected the operation', rejection?.status ?? 502)
  }
}

function guardProtection<T>(run: () => T): T {
  try { return run() } catch (error) {
    throw new ModelContentProtectionError(error instanceof ContentProtectionRejection ? error : undefined)
  }
}

export function getModelContentProtection(get: (() => ContentProtection | undefined) | undefined): ContentProtection | undefined {
  return guardProtection(() => get?.())
}

export function captureModelText(protection: ContentProtection, conversationId: number | undefined, redact: TextTransform): TextTransform {
  return (text, field) => guardProtection(() => projection(() => protection.capture(conversationId, redact(text), field)))
}

function projection(run: () => string): string {
  const text = run()
  if (typeof text !== 'string') throw new ModelContentProtectionError()
  return text
}

function mapJsonObject(object: JsonObject, transform: TextTransform): JsonObject {
  return assertJsonSafe(object, {
    requirePlainObject: true, redact: text => transform(text),
    redactValue: (text, _, key) => transform(text, key),
  }) as JsonObject
}

type Block = TextContent | ImageContent | ThinkingContent | ToolCall

function mapBlocks<T extends Block>(blocks: T[], transform: TextTransform): T[] {
  const mapped: Block[] = []
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    if (block.type === 'toolCall') mapped.push(mapToolCall(block, transform))
    else if (block.type === 'image') mapped.push({ ...block })
    else if (block.type === 'text' || block.type === 'thinking') {
      // Providers can split a single visible string across several terminal content blocks.
      const start = i
      let text = block.type === 'text' ? block.text : block.thinking
      while (blocks[i + 1]?.type === block.type) {
        const part = blocks[++i]!
        if (part.type === 'text') text += part.text
        else if (part.type === 'thinking') text += part.thinking
      }
      const safe = transform(text)
      for (let index = start; index <= i; index++) {
        const part = blocks[index]!
        // Retain the protocol's block order and signatures, including on a cross-block replacement.
        const value = i !== start && safe === text ? undefined : (index === start ? safe : '')
        if (part.type === 'text') mapped.push({ ...part, text: value ?? transform(part.text) })
        else if (part.type === 'thinking') mapped.push({ ...part, thinking: value ?? transform(part.thinking) })
      }
    } else throw new ModelContentProtectionError()
  }
  return mapped as T[]
}

function mapToolCall(block: ToolCall, transform: TextTransform): ToolCall {
  return {
    ...block,
    arguments: mapJsonObject(block.arguments, transform),
    ...(block.argumentsError === undefined ? {} : { argumentsError: transform(block.argumentsError) }),
  }
}

function mapAssistant(message: AssistantMessage, transform: TextTransform): AssistantMessage {
  return {
    ...message,
    content: mapBlocks(message.content, transform),
    ...(message.errorMessage === undefined ? {} : { errorMessage: transform(message.errorMessage) }),
    ...(message.rawStopReason === undefined ? {} : { rawStopReason: transform(message.rawStopReason) }),
    ...(message.diagnostics === undefined ? {} : {
      diagnostics: message.diagnostics.map((diagnostic) => ({
        ...diagnostic,
        ...(diagnostic.details === undefined ? {} : { details: mapJsonObject(diagnostic.details, transform) }),
        ...(diagnostic.error === undefined ? {} : {
          error: {
            ...diagnostic.error,
            ...(diagnostic.error.name === undefined ? {} : { name: transform(diagnostic.error.name) }),
            ...(diagnostic.error.message === undefined ? {} : { message: transform(diagnostic.error.message) }),
            ...(diagnostic.error.stack === undefined ? {} : { stack: transform(diagnostic.error.stack) }),
            ...(typeof diagnostic.error.code === 'string' ? { code: transform(diagnostic.error.code) } : {}),
          },
        }),
      })),
    }),
  }
}

function mapMessage(message: Message, transform: TextTransform): Message {
  switch (message.role) {
    case 'assistant': return mapAssistant(message, transform)
    case 'system': return {
      ...message,
      content: typeof message.content === 'string' ? transform(message.content) : mapBlocks(message.content, transform),
      ...(message.sections === undefined ? {} : {
        sections: Object.fromEntries(Object.entries(message.sections).map(([id, text]) => [id, text === null ? null : transform(text)])),
      }),
    }
    case 'user': return {
      ...message,
      content: typeof message.content === 'string' ? transform(message.content) : mapBlocks(message.content, transform),
    }
    case 'toolResult': return { ...message, content: mapBlocks(message.content, transform) }
    default: throw new ModelContentProtectionError()
  }
}

function projectRequest(context: Context, protection: ContentProtection, scope: ContentRequestScope, redact: TextTransform): Context {
  return guardProtection(() => {
    const request = protection.request(scope)
    const transform = (text: string, field?: string) => projection(() => request.project(redact(text), field))
    try {
      return {
        ...context,
        ...(context.systemPrompt === undefined ? {} : { systemPrompt: transform(context.systemPrompt) }),
        messages: context.messages.map((message) => mapMessage(message, transform)),
      }
    } finally {
      request.finish()
    }
  })
}

export function captureModelResult(message: AssistantMessage, capture: TextTransform): AssistantMessage {
  // An interrupted provider can return a truncated last value that never completes a match.
  const incomplete = message.stopReason === 'error' || message.stopReason === 'aborted' || message.stopReason === 'pending'
  return guardProtection(() => mapAssistant(incomplete ? { ...message, content: [] } : message, capture))
}

export function captureModelError(error: unknown, capture: TextTransform): Error {
  return guardProtection(() => {
    if (error instanceof ModelContentProtectionError) return error
    const message = capture(errorMessageOf(error))
    if (error instanceof ModelsError) return new ModelsError(error.code, message)
    const safe = new Error(message)
    if (error instanceof Error) safe.name = capture(error.name)
    return safe
  })
}

/** Use the auth resolution that determined the protected endpoint for this very dispatch. */
export async function openProtectedModelStream(
  base: Models, model: Model<Api>, context: Context, options: RequestOptions,
  protection: ContentProtection, scope: ModelTaskScope, redact: TextTransform,
): Promise<AssistantMessageEventStream> {
  const provider = base.getProvider(model.provider)
  if (!provider) throw new ModelsError('provider', `Unknown model provider: ${model.provider}`)
  const auth = await base.getAuth(model, { apiKey: options?.apiKey, env: options?.env, signal: options?.signal })
  if (!auth) throw new ModelsError('auth', `Provider is not configured: ${model.provider}`)
  options?.signal?.throwIfAborted()
  const modelUrl = auth.auth.baseUrl || model.baseUrl
  const azure = model.provider === 'azure' || model.api === 'azure-openai-responses'
  const azureBaseUrl = azure
    ? resolveAzureBaseUrl({ baseUrl: modelUrl }, { ...options, env: { ...auth.env, ...options?.env } })
    : undefined
  // A regional SDK can resolve its endpoint after model dispatch. A catalog template or region default is not its URL.
  const sdkEndpoint = (model.api === 'bedrock-converse-stream' && /^https?:\/\/bedrock-runtime(?:-fips)?\.[\w-]+\.amazonaws\.com(?:\.cn)?(?:[/:]|$)/i.test(modelUrl))
    || (model.api === 'google-vertex' && modelUrl.includes('{location}'))
  const baseUrl = azureBaseUrl ?? (sdkEndpoint ? undefined : modelUrl)
  const projected = projectRequest(context, protection, { ...scope, provider: model.provider, ...(baseUrl ? { baseUrl } : {}) }, redact)
  options?.signal?.throwIfAborted()

  // Reuse pi-ai's request assembly and provider adapter with the already resolved authentication.
  const dispatch = createModels()
  const resolvedAuth = azureBaseUrl === undefined ? auth : { ...auth, auth: { ...auth.auth, baseUrl: azureBaseUrl } }
  dispatch.setProvider({
    id: provider.id, name: provider.name,
    auth: { apiKey: { name: 'Resolved authentication', resolve: async () => resolvedAuth } },
    getModels: provider.getModels.bind(provider),
    stream: provider.stream.bind(provider),
    streamSimple: provider.streamSimple.bind(provider),
  })
  const requestOptions = azureBaseUrl === undefined ? options : {
    ...options, azureBaseUrl, env: { ...options?.env, AZURE_OPENAI_BASE_URL: azureBaseUrl },
  }
  return dispatch.streamSimple(model, projected, requestOptions)
}

export async function completeProtectedModel(
  base: Models, model: Model<Api>, context: Context, options: RequestOptions,
  protection: ContentProtection, scope: ModelTaskScope, redact: TextTransform,
  prepare: (message: AssistantMessage) => AssistantMessage = (message) => message,
): Promise<AssistantMessage> {
  const capture = captureModelText(protection, scope.conversationId, redact)
  try {
    const stream = await openProtectedModelStream(base, model, context, options, protection, scope, redact)
    return captureModelResult(prepare(await stream.result()), capture)
  } catch (error) {
    throw captureModelError(error, capture)
  }
}

function streamFailure(model: Model<Api>, signal: AbortSignal | undefined, error: Error): AssistantMessage {
  return {
    role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: signal?.aborted ? 'aborted' : 'error', errorMessage: error.message, timestamp: Date.now(),
    diagnostics: [{ type: 'request_error', timestamp: Date.now(), error: {
      name: error.name, message: error.message,
      ...(error instanceof ModelsError || error instanceof ModelContentProtectionError ? { code: error.code } : {}),
    } }],
  }
}

export function protectModelStream(
  open: () => Promise<{ stream: AssistantMessageEventStream; capture: TextTransform }>,
  model: Model<Api>, signal: AbortSignal | undefined, prepare: (message: AssistantMessage) => AssistantMessage,
): AssistantMessageEventStream {
  const safe = createAssistantMessageEventStream()
  // Partial snapshots are mutable and pi-durable independently replays tool argument deltas. Release only the
  // captured terminal message, so neither a prefix of a match nor a raw delta can reach a partial commit.
  void (async () => {
    let message: AssistantMessage
    try {
      const { stream, capture } = await open()
      try {
        for await (const _ of stream) { /* drain the provider and feed the content-free stream observer */ }
        message = captureModelResult(prepare(await stream.result()), capture)
      } catch (error) {
        throw captureModelError(error, capture)
      }
    } catch (error) {
      // Only projection failures or errors reduced to captured text may reach this point.
      message = streamFailure(model, signal, error instanceof Error ? error : new ModelContentProtectionError())
    }
    switch (message.stopReason) {
      case 'aborted': case 'error': safe.push({ type: 'error', reason: message.stopReason, error: message }); break
      case 'stop': case 'length': case 'toolUse': case 'deferred': safe.push({ type: 'done', reason: message.stopReason, message }); break
    }
    safe.end(message)
  })()
  return safe
}
