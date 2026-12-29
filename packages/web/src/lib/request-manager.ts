import { parseCanonicalId } from '@helmx/protocol/browser'
import type { ConversationWatermark } from './sync-watermarks.js'
import type { SseCursor } from './live-state.js'

export const FAILED_DOC_RETRY_COOLDOWN_MS = 30_000
export const isAbortError = (err: unknown): boolean => err !== null && typeof err === 'object' && (err as { name?: string }).name === 'AbortError'

function parseConversationDetailKey(key: string): number | undefined {
  if (key.startsWith('history:')) return parseCanonicalId(key.slice('history:'.length))
  if (!key.startsWith('conversation:')) return undefined
  return parseCanonicalId(key.slice('conversation:'.length))
}

export interface ControlledRequestContext { signal: AbortSignal; isStale: () => boolean; release: () => void }
export interface ControlledRequestOptions<T> {
  key: string
  onStart?: () => void
  onJoin?: () => void
  onError?: (err: unknown) => void
  onSettled?: () => void
  exec: (ctx: ControlledRequestContext) => Promise<T | undefined>
}
interface PendingRequest {
  controller: AbortController
  task?: Promise<unknown>
  readers: number
  onJoin?: () => void
}

export class StoreRequestManager {
  sessionEpoch = 0
  private resetting = false
  private readonly pending = new Map<string, PendingRequest>()
  private readonly failedDocs = new Map<string, number>()
  failedDocRetryCooldownMs = FAILED_DOC_RETRY_COOLDOWN_MS
  readonly artifactsWatermarks = new Map<number, ConversationWatermark>()
  private readonly prevVisibleConversationIds = new Set<number>()
  readonly loadingDetailIds = { has: (id: number) => this.inFlight(`conversation:${id}`) !== undefined || this.inFlight(`history:${id}`) !== undefined }
  onDetailLoadCleared?: (conversationId: number) => void
  onSessionReset?: (scope: 'snapshot' | 'logout', snapshot?: SseCursor) => void
  private assetsController?: AbortController
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()

  delay = (fn: () => void, ms: number): void => {
    const timer = setTimeout(() => { this.timers.delete(timer); fn() }, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.timers.add(timer)
  }

  markDocFailed(key: string, now = Date.now()): void { this.failedDocs.set(key, now) }
  clearDocFailure(key: string): void { this.failedDocs.delete(key) }
  isDocFailureSuppressed(key: string, now = Date.now()): boolean {
    const at = this.failedDocs.get(key)
    if (at === undefined) return false
    if (now - at >= this.failedDocRetryCooldownMs) { this.failedDocs.delete(key); return false }
    return true
  }

  acceptPluginDoc(key: string): void {
    // A newer live value supersedes both the response and any late failure of the same read.
    this.clearDocFailure(key)
    this.abortRequestKey(key)
  }

  invalidatePluginDocRequests(pluginId: string): void {
    const prefix = `doc:${pluginId}/`
    for (const k of [...this.failedDocs.keys()]) if (k.startsWith(prefix)) this.failedDocs.delete(k)
    for (const k of [...this.pending.keys()]) if (k.startsWith(prefix)) this.abortRequestKey(k)
  }

  inFlight(key: string) { return this.pending.get(key)?.task }

  abortRequestKey(key: string): void {
    const current = this.pending.get(key)
    this.pending.delete(key)
    if (current?.task) current.controller.abort()
    const id = parseConversationDetailKey(key)
    if (id !== undefined && !this.loadingDetailIds.has(id)) this.onDetailLoadCleared?.(id)
  }

  beginAssetRefresh(): AbortController | undefined {
    if (this.resetting) return
    const previous = this.assetsController
    const current = this.assetsController = new AbortController()
    previous?.abort()
    return current
  }

  finishAssetRefresh(controller: AbortController): void {
    if (this.assetsController === controller) this.assetsController = undefined
  }

  abortConversation(id: number): string[] {
    const keys = [`conversation:${id}`, `history:${id}`, `artifacts:${id}`]
    for (const key of keys) this.abortRequestKey(key)
    return keys
  }

  forgetConversation(id: number): void {
    this.artifactsWatermarks.delete(id)
    this.prevVisibleConversationIds.delete(id)
  }

  syncVisibleConversations(nextVisible: Set<number>): void {
    for (const id of this.prevVisibleConversationIds) {
      if (!nextVisible.has(id)) this.abortConversation(id)
    }
    this.prevVisibleConversationIds.clear()
    for (const id of nextVisible) this.prevVisibleConversationIds.add(id)
  }

  // Distinct views can share an in-flight read without owning each other's cancellation.
  async read<T>(key: string, signal: AbortSignal, fetch: (shared: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    if (this.resetting) throw new DOMException('Session reset', 'AbortError')
    let request = this.pending.get(key)
    if (!request) {
      const controller = new AbortController()
      request = { controller, readers: 0 }
      this.pending.set(key, request)
      request.task = fetch(controller.signal).finally(() => {
        if (this.pending.get(key) === request) this.pending.delete(key)
      })
    }
    request.readers++
    const release = () => {
      if (--request.readers === 0 && this.pending.get(key) === request) this.abortRequestKey(key)
    }
    signal.addEventListener('abort', release, { once: true })
    try {
      const result = await request.task
      signal.throwIfAborted()
      request.controller.signal.throwIfAborted()
      return result as T
    } finally { signal.removeEventListener('abort', release) }
  }

  runControlled<T>({ key, onStart, onJoin, onError, onSettled, exec }: ControlledRequestOptions<T>): Promise<T | undefined> {
    if (this.resetting) return Promise.resolve(undefined)
    const existing = this.pending.get(key)
    if (existing?.task) {
      const task = existing.task
      existing.onJoin?.()
      return task as Promise<T | undefined>
    }
    const request: PendingRequest = { controller: new AbortController(), readers: 0, onJoin }
    const { signal } = request.controller
    const isStale = () => this.pending.get(key) !== request
    // A detail merge may open another page synchronously. Keep ownership until settlement,
    // but let that new read replace us as soon as the caller releases the slot.
    const release = () => { request.task = undefined }
    const run = async () => {
      try {
        onStart?.()
        if (isStale()) return
        const value = await exec({ signal, isStale, release })
        return isStale() ? undefined : value
      } catch (error) {
        release()
        const id = parseConversationDetailKey(key)
        if (id !== undefined && !this.loadingDetailIds.has(id)) this.onDetailLoadCleared?.(id)
        if (!isAbortError(error) && !isStale()) onError?.(error)
        return undefined
      } finally {
        if (!isStale()) {
          this.pending.delete(key)
          onSettled?.()
        }
      }
    }
    // Publish the promise before calling any hook, including a reentrant onStart.
    let start!: () => void
    const task = new Promise<T | undefined>(resolve => { start = () => resolve(run()) })
    request.task = task
    this.pending.set(key, request)
    start()
    return task
  }

  resetOnSnapshot(snapshot?: SseCursor): void { this.reset('snapshot', snapshot) }
  resetOnLogout(): void { this.reset('logout') }

  private reset(scope: 'snapshot' | 'logout', snapshot?: SseCursor): void {
    // Abort listeners run synchronously. A retry here would belong to the outgoing session.
    const outer = this.resetting
    this.resetting = true
    this.sessionEpoch++
    try {
      for (const key of [...this.pending.keys()]) this.abortRequestKey(key)
      if (scope === 'logout') {
        this.assetsController?.abort()
        this.assetsController = undefined
        this.artifactsWatermarks.clear()
        this.prevVisibleConversationIds.clear()
      }
      this.failedDocs.clear()
      this.onSessionReset?.(scope, snapshot)
    } finally {
      this.resetting = outer
    }
  }

  dispose(): void {
    this.resetOnLogout()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }
}
