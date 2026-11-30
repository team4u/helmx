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
import type { ConversationStreamBlockType, ConversationStreamEvent } from '@helmx/protocol'

export interface ModelStreamRequestMeta {
  readonly conversationId: number
  readonly taskId: number
  readonly attempt: number
}

export interface ModelStreamObserverOptions {
  readonly emit: (event: ConversationStreamEvent) => void
  readonly now?: () => number
  readonly onError?: (error: unknown) => void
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

export class ModelStreamObserver {
  private readonly pending = new WeakMap<AbortSignal, ModelStreamRequestMeta>()
  private readonly emit: (event: ConversationStreamEvent) => void
  private readonly now: () => number
  private readonly onError?: (error: unknown) => void

  constructor(options: ModelStreamObserverOptions) {
    this.emit = options.emit
    this.now = options.now ?? Date.now
    this.onError = options.onError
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

    return new Proxy(raw, {
      get: (target, prop) => {
        if (prop === Symbol.asyncIterator) {
          return () => this.iterateStream(target, meta, signal)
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
  ): AsyncGenerator<AssistantMessageEvent> {
    let ended = false
    const emitEnd = (stopReason: string, usageOutput: number | undefined, at: number): void => {
      if (ended) return
      ended = true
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
          return observer.observeStream(meta, options?.signal, () => target.streamSimple(model, context, options))
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  cache?.set(base, wrapped)
  return wrapped
}
