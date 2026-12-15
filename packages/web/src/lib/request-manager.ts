import type { ArtifactsSyncWatermark } from './sync-watermarks.js'

export const FAILED_DOC_RETRY_COOLDOWN_MS = 30_000
export const isAbortError = (err: unknown): boolean => err !== null && typeof err === 'object' && (err as { name?: string }).name === 'AbortError'

export function parseConversationDetailKey(key: string): number | undefined {
  if (!key.startsWith('conversation:')) return undefined
  const raw = key.slice('conversation:'.length)
  if (!/^[1-9]\d*$/.test(raw)) return undefined
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export interface ControlledRequestContext { signal: AbortSignal; isStale: () => boolean; release: () => void }
export interface ControlledRequestOptions<T> { key: string; onStart?: () => void; onError?: (err: unknown) => void; exec: (ctx: ControlledRequestContext) => Promise<T | undefined> }
export interface ArtifactsInFlightMeta { active: boolean; watermark: ArtifactsSyncWatermark | undefined }

export class StoreRequestManager {
  sessionEpoch = 0
  readonly inFlight = new Map<string, Promise<unknown>>()
  readonly inFlightControllers = new Map<string, AbortController>()
  readonly requestEpochs = new Map<string, number>()
  readonly failedDocs = new Map<string, number>()
  failedDocRetryCooldownMs = FAILED_DOC_RETRY_COOLDOWN_MS
  readonly pluginEpoch = new Map<string, number>()
  readonly artifactsWatermarks = new Map<number, ArtifactsSyncWatermark>()
  readonly artifactsInFlight = new Map<number, ArtifactsInFlightMeta>()
  readonly dirtyArtifacts = new Set<number>()
  readonly prevVisibleConversationIds = new Set<number>()
  readonly loadingDetailIds = new Set<number>()
  onDetailLoadCleared?: (conversationId: number) => void
  assetGeneration = 0
  assetsController: AbortController | null = null
  readonly timers = new Set<ReturnType<typeof setTimeout>>()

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

  invalidatePluginDocRequests(pluginId: string): void {
    const prefix = `doc:${pluginId}/`
    this.pluginEpoch.set(pluginId, (this.pluginEpoch.get(pluginId) ?? 0) + 1)
    for (const k of [...this.failedDocs.keys()]) if (k.startsWith(prefix)) this.failedDocs.delete(k)
    for (const k of [...this.inFlight.keys()]) if (k.startsWith(prefix)) this.abortRequestKey(k)
  }

  private abortEveryKey(): void { for (const k of [...this.inFlight.keys()]) this.abortRequestKey(k) }

  abortRequestKey = (key: string): void => {
    this.requestEpochs.set(key, (this.requestEpochs.get(key) ?? 0) + 1)
    if (key.startsWith('artifacts:')) {
      const id = Number(key.slice(10))
      if (Number.isInteger(id)) { this.artifactsInFlight.delete(id); this.dirtyArtifacts.delete(id) }
    }
    const detailId = parseConversationDetailKey(key)
    const ctrl = this.inFlightControllers.get(key)
    if (ctrl) { this.inFlightControllers.delete(key); ctrl.abort() }
    this.inFlight.delete(key)
    if (detailId !== undefined) { this.loadingDetailIds.delete(detailId); this.onDetailLoadCleared?.(detailId) }
  }

  abortAllInFlight = (): void => { this.abortEveryKey(); this.assetsController?.abort(); this.assetsController = null }

  beginAssetRefresh(): { generation: number; controller: AbortController } {
    const generation = ++this.assetGeneration
    this.assetsController?.abort()
    const controller = new AbortController()
    this.assetsController = controller
    return { generation, controller }
  }

  finishAssetRefresh(controller: AbortController): void { if (this.assetsController === controller) this.assetsController = null }

  syncVisibleConversations(nextVisible: Set<number>): void {
    for (const id of this.prevVisibleConversationIds) {
      if (!nextVisible.has(id)) {
        this.abortRequestKey(`conversation:${id}`)
        this.abortRequestKey(`history:${id}`)
        this.abortRequestKey(`artifacts:${id}`)
      }
    }
    this.prevVisibleConversationIds.clear()
    for (const id of nextVisible) this.prevVisibleConversationIds.add(id)
  }

  runControlled<T>(opts: ControlledRequestOptions<T>): Promise<T | undefined> {
    const { key, onStart, onError, exec } = opts
    const existing = this.inFlight.get(key)
    if (existing) return existing as Promise<T | undefined>
    onStart?.()
    const detailId = parseConversationDetailKey(key)
    const epoch = this.sessionEpoch
    const reqEpoch = (this.requestEpochs.get(key) ?? 0) + 1
    this.requestEpochs.set(key, reqEpoch)
    const controller = new AbortController()
    this.inFlightControllers.set(key, controller)
    if (detailId !== undefined) this.loadingDetailIds.add(detailId)

    const isStale = (): boolean => this.sessionEpoch !== epoch || controller.signal.aborted || this.requestEpochs.get(key) !== reqEpoch
    let task!: Promise<T | undefined>
    const release = (): void => {
      const ownsCtrl = this.inFlightControllers.get(key) === controller
      const ownsTask = this.inFlight.get(key) === task
      if (ownsCtrl) this.inFlightControllers.delete(key)
      if (ownsTask) this.inFlight.delete(key)
      if (detailId !== undefined && (ownsTask || (ownsCtrl && !this.inFlight.has(key)))) this.loadingDetailIds.delete(detailId)
    }

    task = (async (): Promise<T | undefined> => {
      try {
        const value = await exec({ signal: controller.signal, isStale, release })
        const stale = isStale()
        release()
        if (detailId !== undefined && stale && !this.loadingDetailIds.has(detailId)) this.onDetailLoadCleared?.(detailId)
        return stale ? undefined : value
      } catch (error: unknown) {
        release()
        if (detailId !== undefined && !this.loadingDetailIds.has(detailId)) this.onDetailLoadCleared?.(detailId)
        if (isAbortError(error) || isStale()) return undefined
        onError?.(error)
        return undefined
      }
    })()
    this.inFlight.set(key, task)
    return task
  }

  resetOnSnapshot(): void { this.sessionEpoch++; this.abortEveryKey(); this.loadingDetailIds.clear(); this.failedDocs.clear() }
  resetOnLogout(): void {
    this.sessionEpoch++; this.abortAllInFlight(); this.inFlight.clear(); this.loadingDetailIds.clear(); this.failedDocs.clear()
    this.artifactsWatermarks.clear(); this.artifactsInFlight.clear(); this.dirtyArtifacts.clear(); this.prevVisibleConversationIds.clear(); this.assetGeneration++
  }
  dispose(): void {
    this.sessionEpoch++; this.abortAllInFlight(); this.loadingDetailIds.clear(); this.artifactsInFlight.clear(); this.dirtyArtifacts.clear()
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
  }
}
