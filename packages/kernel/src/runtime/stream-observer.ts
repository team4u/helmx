import type { AssistantMessage, AssistantMessageEvent, Models } from '@earendil-works/pi-ai'
import type { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import type { ConversationLiveModelIdentity, ConversationStreamBlockType, ConversationStreamEvent } from '@helmx/protocol'
import type { ObservedLiveGeneration } from './entries.js'
import {
  captureModelError, captureModelResult, captureModelText, getModelContentProtection, ModelContentProtectionError,
  openProtectedModelStream, protectModelStream, type HarnessModelProtection,
} from './model-content-protection.js'
import { normalizeModelQuotaError } from './models.js'

export interface ModelStreamRequestMeta { readonly conversationId: number; readonly taskId: number; readonly attempt: number }
export interface ModelStreamObserverOptions {
  readonly emit: (event: ConversationStreamEvent) => void
  readonly now?: () => number
  readonly onError?: (error: unknown) => void
  readonly onGenerationModelStarted?: (conversationId: number, observed: ObservedLiveGeneration) => void
}
interface ActiveStreamEntry { readonly token: symbol; readonly observed: ObservedLiveGeneration; readonly detachAbort?: () => void }

const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
const posOutputOf = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)

export function countDeltaChars(text: string): { chars: number; cjkChars: number } {
  const chars = text.length
  let cjkChars = 0
  for (let i = 0; i < chars; i += 1) {
    const c = text.charCodeAt(i)
    if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xffef)) {
      cjkChars += 1
    }
  }
  return { chars, cjkChars }
}

const BLOCK_EVENTS: Partial<Record<AssistantMessageEvent['type'], readonly ['block_start' | 'delta' | 'block_end', ConversationStreamBlockType]>> = {
  text_start: ['block_start', 'text'], thinking_start: ['block_start', 'thinking'], toolcall_start: ['block_start', 'toolCall'],
  text_delta: ['delta', 'text'], thinking_delta: ['delta', 'thinking'], toolcall_delta: ['delta', 'toolCall'],
  text_end: ['block_end', 'text'], thinking_end: ['block_end', 'thinking'], toolcall_end: ['block_end', 'toolCall'],
}

function normalizeModelIdentity(provider: unknown, modelId: unknown, thinking: unknown): ConversationLiveModelIdentity | undefined {
  const p = typeof provider === 'string' ? provider.trim() : ''
  const m = typeof modelId === 'string' ? modelId.trim() : ''
  if (!p || !m) return undefined
  const t = typeof thinking === 'string' && thinking.trim() && thinking.trim().toLowerCase() !== 'off' ? thinking.trim() : undefined
  return { provider: p, model: m, ...(t !== undefined ? { thinkingLevel: t } : {}) }
}

export class ModelStreamObserver {
  private readonly pending = new WeakMap<AbortSignal, ModelStreamRequestMeta>()
  private readonly activeGenerations = new Map<number, ActiveStreamEntry>()
  private readonly now: () => number

  constructor(private readonly options: ModelStreamObserverOptions) {
    this.now = options.now ?? Date.now
  }

  activeGenerationOf(conversationId: number): ObservedLiveGeneration | undefined {
    return this.activeGenerations.get(conversationId)?.observed
  }

  activeGenerationModelOf(conversationId: number, taskId: number, attempt: number): ConversationLiveModelIdentity | undefined {
    const obs = this.activeGenerations.get(conversationId)?.observed
    return obs && obs.taskId === taskId && obs.attempt === attempt ? obs.model : undefined
  }

  clearConversation(conversationId: number): void {
    const existing = this.activeGenerations.get(conversationId)
    if (!existing) return
    existing.detachAbort?.()
    this.activeGenerations.delete(conversationId)
  }

  registerRequest(signal: AbortSignal | undefined, meta: ModelStreamRequestMeta): void {
    if (signal && isPosInt(meta.conversationId) && isPosInt(meta.taskId) && isPosInt(meta.attempt)) {
      this.pending.set(signal, meta)
    }
  }

  consumeRequest(signal: AbortSignal | undefined): ModelStreamRequestMeta | undefined {
    if (!signal) return undefined
    const meta = this.pending.get(signal)
    if (meta !== undefined) this.pending.delete(signal)
    return meta
  }

  observeStream(
    meta: ModelStreamRequestMeta, signal: AbortSignal | undefined,
    open: () => AssistantMessageEventStream, startedModel?: ConversationLiveModelIdentity,
  ): AssistantMessageEventStream {
    this.safeEmit({ type: 'conversation.stream', kind: 'request_start', ...meta, at: this.now() })
    let raw: AssistantMessageEventStream
    try { raw = open() } catch (error) {
      this.safeEmit({ type: 'conversation.stream', kind: 'response_end', ...meta, stopReason: signal?.aborted ? 'aborted' : 'error', at: this.now() })
      throw error
    }

    const token = Symbol('observed-stream')
    const clearActive = (): void => {
      const cur = this.activeGenerations.get(meta.conversationId)
      if (cur?.token !== token) return
      cur.detachAbort?.()
      this.activeGenerations.delete(meta.conversationId)
    }

    const normalized = startedModel ? normalizeModelIdentity(startedModel.provider, startedModel.model, startedModel.thinkingLevel) : undefined
    if (normalized && !signal?.aborted) {
      this.activeGenerations.get(meta.conversationId)?.detachAbort?.()
      const observed: ObservedLiveGeneration = { taskId: meta.taskId, attempt: meta.attempt, model: normalized }
      let detachAbort: (() => void) | undefined
      if (signal) {
        signal.addEventListener('abort', clearActive, { once: true })
        detachAbort = () => signal.removeEventListener('abort', clearActive)
      }
      this.activeGenerations.set(meta.conversationId, { token, observed, detachAbort })
      try { this.options.onGenerationModelStarted?.(meta.conversationId, observed) } catch (err) { this.options.onError?.(err) }
    }

    return new Proxy(raw, {
      get: (target, prop) => {
        if (prop === Symbol.asyncIterator) return () => this.iterateStream(target, meta, signal, clearActive)
        const v = Reflect.get(target, prop, target)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
  }

  private async *iterateStream(
    target: AssistantMessageEventStream, meta: ModelStreamRequestMeta, signal: AbortSignal | undefined, clearActive: () => void,
  ): AsyncGenerator<AssistantMessageEvent> {
    let ended = false
    const emitEnd = (stopReason: string, usage: AssistantMessage['usage'] | undefined, at: number): void => {
      if (ended) return
      ended = true
      clearActive()
      const usageOutput = posOutputOf(usage?.output)
      const reasoning = usage?.reasoning
      this.safeEmit({
        type: 'conversation.stream', kind: 'response_end', ...meta,
        stopReason: stopReason || 'stop', at,
        ...(usageOutput !== undefined ? { usageOutput } : {}),
        ...(reasoning !== undefined && Number.isSafeInteger(reasoning) && reasoning >= 0 &&
            usageOutput !== undefined && reasoning <= usageOutput ? { usageReasoning: reasoning } : {}),
      })
    }
    try {
      for await (const event of target) {
        this.handleStreamEvent(meta, event, emitEnd)
        yield event
      }
    } finally {
      clearActive()
      if (!ended) emitEnd(signal?.aborted ? 'aborted' : 'error', undefined, this.now())
    }
  }

  private handleStreamEvent(
    meta: ModelStreamRequestMeta, event: AssistantMessageEvent,
    emitEnd: (stopReason: string, usage: AssistantMessage['usage'] | undefined, at: number) => void,
  ): void {
    try {
      const at = this.now()
      if (event.type === 'start') return
      if (event.type === 'done') { emitEnd(event.reason || 'stop', event.message.usage, at); return }
      if (event.type === 'error') { emitEnd(event.reason || 'error', event.error.usage, at); return }
      const mapped = BLOCK_EVENTS[event.type]
      if (!mapped) return
      const [kind, blockType] = mapped
      const usageOutput = posOutputOf(event.partial?.usage?.output)
      if (kind === 'block_start') {
        const block = event.type === 'toolcall_start' ? event.partial?.content?.[event.contentIndex] : undefined
        const counts = block?.type === 'toolCall' && typeof block.name === 'string' && block.name ? countDeltaChars(block.name) : undefined
        this.safeEmit({ type: 'conversation.stream', kind, ...meta, blockType, ...(counts ? counts : {}), ...(usageOutput !== undefined ? { usageOutput } : {}), at })
      } else if (kind === 'delta') {
        const counts = countDeltaChars('delta' in event && typeof event.delta === 'string' ? event.delta : '')
        this.safeEmit({ type: 'conversation.stream', kind, ...meta, blockType, ...counts, ...(usageOutput !== undefined ? { usageOutput } : {}), at })
      } else {
        this.safeEmit({ type: 'conversation.stream', kind, ...meta, blockType, ...(usageOutput !== undefined ? { usageOutput } : {}), at })
      }
    } catch (error) {
      this.options.onError?.(error)
    }
  }

  private safeEmit(event: ConversationStreamEvent): void {
    try { this.options.emit(event) } catch (error) { this.options.onError?.(error) }
  }
}

export function wrapModelsForStreamObservation(
  base: Models, getObserver: () => ModelStreamObserver | undefined, redactError: (text: string) => string,
  cache?: WeakMap<Models, Models>, content?: HarnessModelProtection,
): Models {
  const cached = cache?.get(base)
  if (cached) return cached
  const prepareResult = (result: AssistantMessage): AssistantMessage => {
    const message = normalizeModelQuotaError(result)
    if (message.errorMessage === undefined) return message
    const errorMessage = redactError(message.errorMessage)
    return errorMessage === message.errorMessage ? message : { ...message, errorMessage }
  }
  const wrapped = new Proxy(base, {
    get(target, prop) {
      if (prop === 'streamSimple') {
        return (model: Parameters<Models['streamSimple']>[0], context: Parameters<Models['streamSimple']>[1], options?: Parameters<Models['streamSimple']>[2]) => {
          const observer = getObserver(), meta = observer?.consumeRequest(options?.signal)
          const observe = (open: () => AssistantMessageEventStream) => observer && meta
            ? observer.observeStream(meta, options?.signal, open, normalizeModelIdentity(model.provider, model.id, options?.reasoning))
            : open()
          const protection = getModelContentProtection(content?.get)
          if (protection && content) {
            return protectModelStream(async () => {
              const scope = await content.resolveScope(options, meta).catch(() => { throw new ModelContentProtectionError() })
              const capture = captureModelText(protection, scope.conversationId, redactError)
              try {
                const stream = await openProtectedModelStream(target, model, context, options, protection, scope, redactError)
                return { stream: observe(() => stream), capture }
              } catch (error) {
                throw captureModelError(error, capture)
              }
            }, model, options?.signal, normalizeModelQuotaError)
          }
          const stream = observe(() => target.streamSimple(model, context, options))
          return new Proxy(stream, {
            get(events, key) {
              if (key === 'result') return () => events.result().then(prepareResult)
              const value = Reflect.get(events, key, events)
              return typeof value === 'function' ? value.bind(events) : value
            },
          })
        }
      }
      if (prop === 'completeSimple') return (...args: Parameters<Models['completeSimple']>) => target.completeSimple(...args).then(prepareResult)
      if (prop === 'fetchDeferred') return async (...args: Parameters<Models['fetchDeferred']>) => {
        const protection = getModelContentProtection(content?.get)
        if (!protection || !content) return target.fetchDeferred(...args).then(prepareResult)
        const scope = await content.resolveScope(args[2]).catch(() => { throw new ModelContentProtectionError() })
        const capture = captureModelText(protection, scope.conversationId, redactError)
        try {
          return captureModelResult(normalizeModelQuotaError(await target.fetchDeferred(...args)), capture)
        } catch (error) {
          throw captureModelError(error, capture)
        }
      }
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  cache?.set(base, wrapped)
  return wrapped
}
