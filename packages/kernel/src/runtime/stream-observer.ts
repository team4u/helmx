/**
 * ModelStreamObserver: content-free raw model stream instrumentation at the `Models.streamSimple`
 * boundary (mechanism only, zero rate calculation or persistence).
 *
 * Correlation: `GenerationTask.beforeRequest` registers `(context.abortSignal -> { conversationId,
 * taskId, attempt })` right before `runtime.models.streamSimple(...)` runs with `options.signal ===
 * context.abortSignal`. Compaction (`completeSimple`) and unregistered callers never hit
 * `beforeRequest`, so `consumeRequest` returns `undefined` and passes the raw stream through.
 */
import type { AssistantMessageEvent, Models } from '@earendil-works/pi-ai'
import type { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import type {
  ConversationLiveModelIdentity,
  ConversationStreamBlockType,
  ConversationStreamEvent,
} from '@helmx/protocol'
import type { ObservedLiveGeneration } from './entries.js'

export interface ModelStreamRequestMeta {
  readonly conversationId: number
  readonly taskId: number
  readonly attempt: number
}

export interface ModelStreamObserverOptions {
  readonly emit: (event: ConversationStreamEvent) => void
  readonly now?: () => number
  readonly onError?: (error: unknown) => void
  /** Invoked synchronously right after a registered `streamSimple` call opens with a valid started model identity. */
  readonly onGenerationModelStarted?: (conversationId: number, observed: ObservedLiveGeneration) => void
}

const isPositiveSafeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

const positiveOutputOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

function isCjkOrFullwidthCode(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xffef)
  )
}

/** O(n) UTF-16 & CJK/fullwidth character scan (zero regex allocation, never leaks text content). */
export function countDeltaChars(text: string): { chars: number; cjkChars: number } {
  const chars = text.length
  if (chars === 0) return { chars: 0, cjkChars: 0 }
  let cjkChars = 0
  for (let i = 0; i < chars; i += 1) {
    if (isCjkOrFullwidthCode(text.charCodeAt(i))) cjkChars += 1
  }
  return { chars, cjkChars }
}

const START_BLOCK_TYPES: Partial<Record<AssistantMessageEvent['type'], ConversationStreamBlockType>> = {
  text_start: 'text',
  thinking_start: 'thinking',
  toolcall_start: 'toolCall',
}

const DELTA_BLOCK_TYPES: Partial<Record<AssistantMessageEvent['type'], ConversationStreamBlockType>> = {
  text_delta: 'text',
  thinking_delta: 'thinking',
  toolcall_delta: 'toolCall',
}

const END_BLOCK_TYPES: Partial<Record<AssistantMessageEvent['type'], ConversationStreamBlockType>> = {
  text_end: 'text',
  thinking_end: 'thinking',
  toolcall_end: 'toolCall',
}

interface ActiveStreamEntry {
  readonly token: symbol
  readonly observed: ObservedLiveGeneration
  readonly detachAbort?: () => void
}

function normalizeStartedModel(
  model: ConversationLiveModelIdentity | undefined,
): ConversationLiveModelIdentity | undefined {
  if (model === undefined) return undefined
  const provider = typeof model.provider === 'string' ? model.provider.trim() : ''
  const modelId = typeof model.model === 'string' ? model.model.trim() : ''
  if (provider === '' || modelId === '') return undefined
  const rawThinking = model.thinkingLevel
  const thinkingLevel =
    typeof rawThinking === 'string' &&
    rawThinking.trim() !== '' &&
    rawThinking.trim().toLowerCase() !== 'off'
      ? rawThinking.trim()
      : undefined
  return {
    provider,
    model: modelId,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  }
}

function startedModelFromStreamCall(
  model: Parameters<Models['streamSimple']>[0],
  options?: Parameters<Models['streamSimple']>[2],
): ConversationLiveModelIdentity | undefined {
  const provider = typeof model?.provider === 'string' ? model.provider.trim() : ''
  const modelId = typeof model?.id === 'string' ? model.id.trim() : ''
  if (provider === '' || modelId === '') return undefined
  const rawReasoning = options?.reasoning
  const thinkingLevel =
    typeof rawReasoning === 'string' &&
    rawReasoning.trim() !== '' &&
    rawReasoning.trim().toLowerCase() !== 'off'
      ? rawReasoning.trim()
      : undefined
  return {
    provider,
    model: modelId,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  }
}

export class ModelStreamObserver {
  private readonly pending = new WeakMap<AbortSignal, ModelStreamRequestMeta>()
  private readonly activeGenerations = new Map<number, ActiveStreamEntry>()
  private readonly emit: (event: ConversationStreamEvent) => void
  private readonly now: () => number
  private readonly onError?: (error: unknown) => void
  private readonly onGenerationModelStarted?: (conversationId: number, observed: ObservedLiveGeneration) => void

  constructor(options: ModelStreamObserverOptions) {
    this.emit = options.emit
    this.now = options.now ?? Date.now
    this.onError = options.onError
    this.onGenerationModelStarted = options.onGenerationModelStarted
  }

  /** Active observed `streamSimple` generation model for `conversationId`, if any. */
  activeGenerationOf(conversationId: number): ObservedLiveGeneration | undefined {
    return this.activeGenerations.get(conversationId)?.observed
  }

  /** Active observed `streamSimple` model identity matching exact `(conversationId, taskId, attempt)`. */
  activeGenerationModelOf(
    conversationId: number,
    taskId: number,
    attempt: number,
  ): ConversationLiveModelIdentity | undefined {
    const observed = this.activeGenerations.get(conversationId)?.observed
    if (observed === undefined || observed.taskId !== taskId || observed.attempt !== attempt) {
      return undefined
    }
    return observed.model
  }

  /** Forget any active observed generation model for `conversationId` (called on `stopObserving`). */
  clearConversation(conversationId: number): void {
    const existing = this.activeGenerations.get(conversationId)
    if (existing === undefined) return
    existing.detachAbort?.()
    this.activeGenerations.delete(conversationId)
  }

  /** Register per-request correlation keyed by the request's `AbortSignal`. */
  registerRequest(signal: AbortSignal | undefined, meta: ModelStreamRequestMeta): void {
    if (signal === undefined) return
    if (
      !isPositiveSafeInt(meta.conversationId) ||
      !isPositiveSafeInt(meta.taskId) ||
      !isPositiveSafeInt(meta.attempt)
    ) {
      return
    }
    this.pending.set(signal, meta)
  }

  /** Consume registered metadata once when `Models.streamSimple` starts. */
  consumeRequest(signal: AbortSignal | undefined): ModelStreamRequestMeta | undefined {
    if (signal === undefined) return undefined
    const meta = this.pending.get(signal)
    if (meta !== undefined) this.pending.delete(signal)
    return meta
  }

  /** Observe one `streamSimple` call, emitting content-free `conversation.stream` facts without altering yielded events. */
  observeStream(
    meta: ModelStreamRequestMeta,
    signal: AbortSignal | undefined,
    open: () => AssistantMessageEventStream,
    startedModel?: ConversationLiveModelIdentity,
  ): AssistantMessageEventStream {
    this.safeEmit({
      type: 'conversation.stream',
      kind: 'request_start',
      conversationId: meta.conversationId,
      taskId: meta.taskId,
      attempt: meta.attempt,
      at: this.now(),
    })

    let raw: AssistantMessageEventStream
    try {
      raw = open()
    } catch (error) {
      this.safeEmit({
        type: 'conversation.stream',
        kind: 'response_end',
        conversationId: meta.conversationId,
        taskId: meta.taskId,
        attempt: meta.attempt,
        stopReason: signal?.aborted ? 'aborted' : 'error',
        at: this.now(),
      })
      throw error
    }

    const token = Symbol('observed-stream')
    const clearActive = (): void => {
      const current = this.activeGenerations.get(meta.conversationId)
      if (current?.token !== token) return
      current.detachAbort?.()
      this.activeGenerations.delete(meta.conversationId)
    }

    const normalizedModel = normalizeStartedModel(startedModel)
    if (normalizedModel !== undefined && !signal?.aborted) {
      const prev = this.activeGenerations.get(meta.conversationId)
      prev?.detachAbort?.()
      const observed: ObservedLiveGeneration = {
        taskId: meta.taskId,
        attempt: meta.attempt,
        model: normalizedModel,
      }
      let detachAbort: (() => void) | undefined
      if (signal !== undefined) {
        const onAbort = (): void => {
          clearActive()
        }
        signal.addEventListener('abort', onAbort, { once: true })
        detachAbort = () => {
          signal.removeEventListener('abort', onAbort)
        }
      }
      this.activeGenerations.set(meta.conversationId, { token, observed, detachAbort })
      this.safeNotifyModelStarted(meta.conversationId, observed)
    }

    return new Proxy(raw, {
      get: (target, prop) => {
        if (prop === Symbol.asyncIterator) {
          return () => this.iterateStream(target, meta, signal, clearActive)
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  private async *iterateStream(
    target: AssistantMessageEventStream,
    meta: ModelStreamRequestMeta,
    signal: AbortSignal | undefined,
    clearActive: () => void,
  ): AsyncGenerator<AssistantMessageEvent> {
    let ended = false
    const emitEnd = (stopReason: string, usageOutput: number | undefined, at: number): void => {
      if (ended) return
      ended = true
      clearActive()
      this.safeEmit({
        type: 'conversation.stream',
        kind: 'response_end',
        conversationId: meta.conversationId,
        taskId: meta.taskId,
        attempt: meta.attempt,
        stopReason: stopReason !== '' ? stopReason : 'stop',
        ...(usageOutput !== undefined ? { usageOutput } : {}),
        at,
      })
    }

    try {
      for await (const event of target) {
        this.handleStreamEvent(meta, event, emitEnd)
        yield event
      }
    } finally {
      clearActive()
      if (!ended) {
        emitEnd(signal?.aborted ? 'aborted' : 'error', undefined, this.now())
      }
    }
  }

  private handleStreamEvent(
    meta: ModelStreamRequestMeta,
    event: AssistantMessageEvent,
    emitEnd: (stopReason: string, usageOutput: number | undefined, at: number) => void,
  ): void {
    try {
      const at = this.now()
      if (event.type === 'start') return

      if (event.type === 'done') {
        const stopReason = event.reason || 'stop'
        emitEnd(stopReason, positiveOutputOf(event.message.usage?.output), at)
        return
      }
      if (event.type === 'error') {
        const stopReason = event.reason || 'error'
        emitEnd(stopReason, positiveOutputOf(event.error.usage?.output), at)
        return
      }

      const usageOutput = positiveOutputOf(event.partial?.usage?.output)

      const startType = START_BLOCK_TYPES[event.type]
      if (startType !== undefined) {
        let counts: { chars: number; cjkChars: number } | undefined
        if (event.type === 'toolcall_start') {
          const block = event.partial?.content?.[event.contentIndex]
          if (block?.type === 'toolCall' && typeof block.name === 'string' && block.name.length > 0) {
            counts = countDeltaChars(block.name)
          }
        }
        this.safeEmit({
          type: 'conversation.stream',
          kind: 'block_start',
          conversationId: meta.conversationId,
          taskId: meta.taskId,
          attempt: meta.attempt,
          blockType: startType,
          ...(counts !== undefined ? { chars: counts.chars, cjkChars: counts.cjkChars } : {}),
          ...(usageOutput !== undefined ? { usageOutput } : {}),
          at,
        })
        return
      }

      const deltaType = DELTA_BLOCK_TYPES[event.type]
      if (deltaType !== undefined) {
        const deltaText = 'delta' in event && typeof event.delta === 'string' ? event.delta : ''
        const counts = countDeltaChars(deltaText)
        this.safeEmit({
          type: 'conversation.stream',
          kind: 'delta',
          conversationId: meta.conversationId,
          taskId: meta.taskId,
          attempt: meta.attempt,
          blockType: deltaType,
          chars: counts.chars,
          cjkChars: counts.cjkChars,
          ...(usageOutput !== undefined ? { usageOutput } : {}),
          at,
        })
        return
      }

      const endType = END_BLOCK_TYPES[event.type]
      if (endType !== undefined) {
        this.safeEmit({
          type: 'conversation.stream',
          kind: 'block_end',
          conversationId: meta.conversationId,
          taskId: meta.taskId,
          attempt: meta.attempt,
          blockType: endType,
          ...(usageOutput !== undefined ? { usageOutput } : {}),
          at,
        })
      }
    } catch (error) {
      this.onError?.(error)
    }
  }

  private safeEmit(event: ConversationStreamEvent): void {
    try {
      this.emit(event)
    } catch (error) {
      this.onError?.(error)
    }
  }

  private safeNotifyModelStarted(conversationId: number, observed: ObservedLiveGeneration): void {
    if (this.onGenerationModelStarted === undefined) return
    try {
      this.onGenerationModelStarted(conversationId, observed)
    } catch (error) {
      this.onError?.(error)
    }
  }
}

/**
 * Wrap a `Models` instance so registered `streamSimple` calls emit content-free stream facts
 * via `ModelStreamObserver`; unregistered calls (`completeSimple` compaction, tests) pass through untouched.
 */
export function wrapModelsForStreamObservation(
  base: Models,
  getObserver: () => ModelStreamObserver | undefined,
  cache?: WeakMap<Models, Models>,
): Models {
  const cached = cache?.get(base)
  if (cached !== undefined) return cached

  const wrapped = new Proxy(base, {
    get(target, prop) {
      if (prop === 'streamSimple') {
        return (
          model: Parameters<Models['streamSimple']>[0],
          context: Parameters<Models['streamSimple']>[1],
          options?: Parameters<Models['streamSimple']>[2],
        ): AssistantMessageEventStream => {
          const observer = getObserver()
          const meta = observer?.consumeRequest(options?.signal)
          if (observer === undefined || meta === undefined) {
            return target.streamSimple(model, context, options)
          }
          return observer.observeStream(
            meta,
            options?.signal,
            () => target.streamSimple(model, context, options),
            startedModelFromStreamCall(model, options),
          )
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  cache?.set(base, wrapped)
  return wrapped
}
