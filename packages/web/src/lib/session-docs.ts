/**
 * 插件会话级文档（sessionDoc）单流多路复用订阅通道（`/api/session-docs/events?sub=...`）。
 * 复用 `readResilientSseStream` 传输层，保留防抖聚合、MRU 上限裁剪、4xx 二分隔离、代际丢弃与 evict/restore 语义。
 */
import {
  encodeSessionDocSubParam,
  sameJsonValue,
  type PublicPluginSessionDoc,
  type SessionDocMultiplexFrame,
} from '@helmx/protocol/browser'
import { captureAuthTokenSnapshot, isCurrentAuthSnapshot, notifyUnauthorizedResponse } from './api.js'
import type { PluginChanges } from './live-state.js'
import { readResilientSseStream } from './sse-stream.js'

export interface SessionDocKey {
  pluginId: string
  docName: string
  conversationId: number
}

type TerminationKind = 'plugin_disabled' | 'conversation_deleted' | 'invalid_key'
type EntrySnapshot = { value?: unknown; hasValue: boolean; deleted: boolean; error?: string; connected: boolean }

interface EntryState extends EntrySnapshot {
  key: SessionDocKey
  listeners: Set<{ listener: () => void }>
  retains: number
  lastActiveSeq: number
  lastSeq: number
  permanentError?: boolean
  terminated?: { kind: TerminationKind; message: string }
  snapshot?: EntrySnapshot
}

interface SubscribedEntryItem {
  id: string
  entry: EntryState
  param: string
}

const entries = new Map<string, EntryState>()
let generation = 0
let activeTouchSeq = 0

const keyString = (key: SessionDocKey): string => `${key.pluginId}\u0000${key.docName}\u0000${key.conversationId}`
const entryLabel = (key: SessionDocKey): string => `${key.pluginId}/${key.docName}#${key.conversationId}`
const hasHolders = (e: EntryState): boolean => e.listeners.size > 0 || e.retains > 0
const isLiveHeld = (e: EntryState): boolean => hasHolders(e) && e.terminated === undefined

const stream = {
  activeSignature: '',
  streamKeys: new Set<string>(),
  connEpoch: 0,
  controller: undefined as AbortController | undefined,
  retry: 0,
  retryTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  debounceTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  debounceMicrotaskPending: false,
  haltedSignature: undefined as string | undefined,
}

export const sessionDocTimings = {
  reconnectBaseMs: 1_000,
  reconnectCapMs: 15_000,
  subscribeDebounceMs: 50,
  idleTimeoutMs: 30_000,
  maxMultiplexSubs: 64,
}
const DEFAULT_SESSION_DOC_TIMINGS = { ...sessionDocTimings }

export const patchSessionDocTimings = (patch: Partial<typeof sessionDocTimings>): void => { Object.assign(sessionDocTimings, patch) }
export const resetSessionDocTimings = (): void => { Object.assign(sessionDocTimings, DEFAULT_SESSION_DOC_TIMINGS) }

function notify(entry: EntryState): void {
  for (const item of [...entry.listeners]) item.listener()
}

function getOrCreateEntry(key: SessionDocKey): { id: string; entry: EntryState } {
  const id = keyString(key)
  let entry = entries.get(id)
  if (!entry) {
    entry = { key, listeners: new Set(), retains: 0, lastActiveSeq: 0, hasValue: false, deleted: false, lastSeq: -1, connected: false }
    entries.set(id, entry)
  }
  return { id, entry }
}

function assertSessionDocShape(doc: unknown, expected: SessionDocKey): PublicPluginSessionDoc {
  if (!doc || typeof doc !== 'object') throw new Error('Invalid conversation document frame format')
  const d = doc as Record<string, unknown>
  if (typeof d['pluginId'] !== 'string' || typeof d['name'] !== 'string' || !Number.isSafeInteger(d['conversationId']) || d['conversationId'] !== expected.conversationId) {
    throw new Error('Invalid conversation document frame format')
  }
  if (d['pluginId'] !== expected.pluginId || d['name'] !== expected.docName) {
    throw new Error(`Conversation document frame target mismatch: ${String(d['pluginId'])}/${String(d['name'])}`)
  }
  if (!('value' in d)) throw new Error('Conversation document frame missing the value field')
  if ('deleted' in d && d['deleted'] !== undefined && typeof d['deleted'] !== 'boolean') {
    throw new Error('Invalid conversation document frame format')
  }
  return d as unknown as PublicPluginSessionDoc
}

function applyDoc(entry: EntryState, doc: PublicPluginSessionDoc): boolean {
  const nextDeleted = doc.deleted === true
  const sameValue = entry.hasValue && sameJsonValue(entry.value, doc.value)
  const changed = entry.error !== undefined || entry.permanentError !== undefined || entry.deleted !== nextDeleted || !entry.hasValue || !sameValue
  entry.error = undefined
  entry.permanentError = undefined
  entry.deleted = nextDeleted
  if (!sameValue) entry.value = doc.value
  entry.hasValue = true
  return changed
}

async function responseErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string } }
    if (body?.error?.message) return body.error.message
  } catch { /* non-JSON body */ }
  return `HTTP ${res.status}`
}

function buildMultiplexUrl(items: readonly SubscribedEntryItem[]): string {
  const params = new URLSearchParams()
  for (const item of items) params.append('sub', item.param)
  return `/api/session-docs/events?${params.toString()}`
}

function collectActiveSubscriptions(): SubscribedEntryItem[] {
  const visible: SubscribedEntryItem[] = []
  const retained: SubscribedEntryItem[] = []
  for (const [id, entry] of [...entries.entries()]) {
    if (!isLiveHeld(entry) || entry.permanentError === true) continue
    try {
      const param = encodeSessionDocSubParam({ pluginId: entry.key.pluginId, name: entry.key.docName, conversationId: entry.key.conversationId })
      ;(entry.listeners.size > 0 ? visible : retained).push({ id, entry, param })
    } catch (err) {
      terminateEntry(entry, 'invalid_key', err instanceof Error ? err.message : String(err))
    }
  }
  const cap = Math.max(1, sessionDocTimings.maxMultiplexSubs)
  let selected: SubscribedEntryItem[]
  if (visible.length >= cap) selected = visible
  else if (visible.length + retained.length <= cap) selected = [...visible, ...retained]
  else {
    retained.sort((a, b) => b.entry.lastActiveSeq - a.entry.lastActiveSeq)
    selected = [...visible, ...retained.slice(0, cap - visible.length)]
  }
  return selected.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function clearStreamTimers(): void {
  if (stream.debounceTimer !== undefined) { clearTimeout(stream.debounceTimer); stream.debounceTimer = undefined }
  if (stream.retryTimer !== undefined) { clearTimeout(stream.retryTimer); stream.retryTimer = undefined }
}

function replaceStreamKeys(nextKeys: Set<string>): void {
  const previousKeys = stream.streamKeys
  stream.streamKeys = nextKeys
  const disconnected: EntryState[] = []
  for (const id of previousKeys) {
    const entry = entries.get(id)
    if (!entry?.connected) continue
    entry.connected = false
    disconnected.push(entry)
  }
  for (const entry of disconnected) notify(entry)
}

function abortMultiplexStream(): void {
  clearStreamTimers()
  stream.debounceMicrotaskPending = false
  stream.controller?.abort()
  stream.controller = undefined
  stream.connEpoch++
  stream.activeSignature = ''
  stream.haltedSignature = undefined
  stream.retry = 0
  replaceStreamKeys(new Set())
}

function scheduleStreamSync(): void {
  if (stream.debounceTimer !== undefined) { clearTimeout(stream.debounceTimer); stream.debounceTimer = undefined }
  const gen = generation
  if (sessionDocTimings.subscribeDebounceMs <= 0) {
    if (stream.debounceMicrotaskPending) return
    stream.debounceMicrotaskPending = true
    queueMicrotask(() => { stream.debounceMicrotaskPending = false; if (gen === generation) syncMultiplexStream(gen) })
    return
  }
  stream.debounceTimer = setTimeout(() => { stream.debounceTimer = undefined; if (gen === generation) syncMultiplexStream(gen) }, sessionDocTimings.subscribeDebounceMs)
}

function syncMultiplexStream(gen: number): void {
  if (gen !== generation) return
  const items = collectActiveSubscriptions()
  if (items.length === 0) { abortMultiplexStream(); return }
  const signature = items.map((i) => i.param).join('\0')
  if (signature === stream.activeSignature && (stream.controller || stream.retryTimer || stream.haltedSignature === signature)) return
  if (stream.retryTimer !== undefined) { clearTimeout(stream.retryTimer); stream.retryTimer = undefined }
  stream.haltedSignature = undefined
  stream.retry = 0
  stream.controller?.abort()
  stream.controller = undefined
  stream.connEpoch++
  stream.activeSignature = signature
  replaceStreamKeys(new Set(items.map((i) => i.id)))
  connectMultiplexStream(items, signature, gen)
}

function markEntryUnavailable(entry: EntryState, msg: string, permanent: boolean): void {
  if (!isLiveHeld(entry)) return
  entry.error = `Conversation document subscription unavailable (${entryLabel(entry.key)}): ${msg}`
  entry.connected = false
  if (permanent) {
    entry.permanentError = true
    entry.value = undefined
    entry.hasValue = false
    entry.deleted = false
  }
  notify(entry)
}

function handleUnauthorizedStream(items: readonly SubscribedEntryItem[], signature: string): void {
  stream.haltedSignature = signature
  for (const { entry } of items) {
    if (!isLiveHeld(entry)) continue
    Object.assign(entry, { connected: false, value: undefined, hasValue: false, deleted: false })
    notify(entry)
  }
  notifyUnauthorizedResponse({ status: 401 })
}

type ProbeResult =
  | { kind: 'ok' | 'aborted' | 'unauthorized' }
  | { kind: 'transient' | 'permanent'; message: string }
type BisectOutcome =
  | { outcome: 'done'; badCount: number }
  | { outcome: 'aborted' | 'unauthorized' }
  | { outcome: 'transient'; message: string }

async function probeSubset(subset: readonly SubscribedEntryItem[], signal: AbortSignal, isActive: () => boolean): Promise<ProbeResult> {
  if (!isActive()) return { kind: 'aborted' }
  const auth = captureAuthTokenSnapshot()
  let res: Response
  try {
    res = await fetch(buildMultiplexUrl(subset), { headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {}, signal })
  } catch (err) {
    if (signal.aborted || !isActive()) return { kind: 'aborted' }
    return { kind: 'transient', message: err instanceof Error ? err.message : String(err) }
  }
  if (!isActive()) { void res.body?.cancel().catch(() => {}); return { kind: 'aborted' } }
  if (res.status === 401) {
    void res.body?.cancel().catch(() => {})
    return isCurrentAuthSnapshot(auth) ? { kind: 'unauthorized' } : { kind: 'transient', message: 'Auth token changed; reconnecting' }
  }
  if (res.status >= 400 && res.status < 500 && res.status !== 429) {
    const message = await responseErrorMessage(res)
    return isActive() ? { kind: 'permanent', message } : { kind: 'aborted' }
  }
  if (!res.ok || !res.body) {
    const message = await responseErrorMessage(res)
    return isActive() ? { kind: 'transient', message } : { kind: 'aborted' }
  }
  await res.body.cancel().catch(() => {})
  return isActive() ? { kind: 'ok' } : { kind: 'aborted' }
}

async function isolatePermanentErrors(items: readonly SubscribedEntryItem[], signal: AbortSignal, isActive: () => boolean): Promise<BisectOutcome> {
  const split = async (list: readonly SubscribedEntryItem[]): Promise<BisectOutcome> => {
    const mid = Math.floor(list.length / 2)
    const left = await bisect(list.slice(0, mid))
    if (left.outcome !== 'done') return left
    const right = await bisect(list.slice(mid))
    return right.outcome !== 'done' ? right : { outcome: 'done', badCount: left.badCount + right.badCount }
  }
  const bisect = async (subset: readonly SubscribedEntryItem[]): Promise<BisectOutcome> => {
    const probe = await probeSubset(subset, signal, isActive)
    if (probe.kind === 'ok') return { outcome: 'done', badCount: 0 }
    if (probe.kind === 'aborted' || probe.kind === 'unauthorized') return { outcome: probe.kind }
    if (probe.kind === 'transient') return { outcome: 'transient', message: probe.message }
    if (probe.kind === 'permanent' && subset.length === 1) { markEntryUnavailable(subset[0]!.entry, probe.message, true); return { outcome: 'done', badCount: 1 } }
    return split(subset)
  }
  return split(items)
}

function connectMultiplexStream(items: SubscribedEntryItem[], signature: string, gen: number, allowProbe = true): void {
  if (gen !== generation || stream.activeSignature !== signature || items.length === 0) return
  const myConn = stream.connEpoch
  const controller = new AbortController()
  stream.controller = controller
  const streamLabel = items.map((i) => entryLabel(i.entry.key)).join(', ')
  const isStreamActive = (): boolean =>
    gen === generation && stream.connEpoch === myConn && stream.activeSignature === signature && !controller.signal.aborted

  const reportStreamError = (msg: string): void => {
    for (const item of items) if (isLiveHeld(item.entry)) { item.entry.error = msg; notify(item.entry) }
  }

  const pendingSnapshots = new Set<string>()
  const run = async (): Promise<void> => {
    const onAbort = (): void => { if (stream.controller === controller) stream.controller = undefined }
    controller.signal.addEventListener('abort', onAbort, { once: true })
    try {
      await readResilientSseStream({
        url: buildMultiplexUrl(items),
        signal: controller.signal,
        idleTimeoutMs: sessionDocTimings.idleTimeoutMs,
        idleErrorMessage: 'Subscription stream idle timeout; reconnecting',
        closedErrorMessage: 'Subscription stream closed',
        isActive: isStreamActive,
        onUnauthorized: () => handleUnauthorizedStream(items, signature),
        onResponse: async (res) => {
          if (res.status >= 400 && res.status < 500 && res.status !== 429) {
            const msg = await responseErrorMessage(res)
            if (!isStreamActive()) return 'handled'
            if (items.length === 1) {
              stream.haltedSignature = signature
              markEntryUnavailable(items[0]!.entry, msg, true)
              return 'handled'
            }
            if (allowProbe) {
              const isolated = await isolatePermanentErrors(items, controller.signal, isStreamActive)
              if (isolated.outcome === 'aborted') return 'handled'
              if (isolated.outcome === 'unauthorized') { handleUnauthorizedStream(items, signature); return 'handled' }
              if (isolated.outcome === 'transient') throw new Error(isolated.message)
              if (isolated.outcome === 'done' && isolated.badCount > 0) { syncMultiplexStream(gen); return 'handled' }
              stream.connEpoch++
              connectMultiplexStream(items, signature, gen, false)
              return 'handled'
            }
            stream.haltedSignature = signature
            for (const item of items) markEntryUnavailable(item.entry, msg, false)
            return 'handled'
          }
          if (!res.ok || !res.body) throw new Error(await responseErrorMessage(res))
          return 'continue'
        },
        onOpen: () => {
          for (const item of items) {
            if (!isLiveHeld(item.entry)) continue
            pendingSnapshots.add(item.id)
          }
        },
        onMessage: (message) => {
          if (!isStreamActive()) return
          let payload: unknown
          try { payload = JSON.parse(message.data) } catch {
            reportStreamError(`Conversation document subscription stream invalid (${streamLabel})`)
            return
          }
          const frame = payload as Partial<SessionDocMultiplexFrame> | null
          if (
            !frame ||
            typeof frame !== 'object' ||
            (frame.action !== 'snapshot' && frame.action !== 'updated' && frame.action !== 'deleted') ||
            typeof frame.pluginId !== 'string' ||
            typeof frame.name !== 'string' ||
            !Number.isSafeInteger(frame.conversationId) ||
            !Number.isSafeInteger(frame.seq) ||
            (frame.seq as number) < 0 ||
            !('doc' in frame)
          ) {
            reportStreamError(`Conversation document subscription frame invalid (${streamLabel})`)
            return
          }
          const tupleId = keyString({ pluginId: frame.pluginId, docName: frame.name, conversationId: frame.conversationId as number })
          if (!stream.streamKeys.has(tupleId)) {
            reportStreamError(`Conversation document frame target mismatch: ${frame.pluginId}/${frame.name}#${frame.conversationId}`)
            return
          }
          const entry = entries.get(tupleId)
          if (!entry || !isLiveHeld(entry)) return
          let doc: PublicPluginSessionDoc
          try { doc = assertSessionDocShape(frame.doc, entry.key) } catch (err) {
            entry.error = `Conversation document frame invalid (${entryLabel(entry.key)}): ${err instanceof Error ? err.message : String(err)}`
            notify(entry)
            return
          }
          // Every valid frame carries the full document. An update or delete can establish the new epoch after an invalid snapshot.
          const firstInEpoch = pendingSnapshots.delete(tupleId)
          if (!firstInEpoch && frame.action !== 'snapshot' && (frame.seq as number) <= entry.lastSeq) return
          if (firstInEpoch && pendingSnapshots.size === 0) stream.retry = 0
          const wasConnected = entry.connected
          entry.connected = true
          entry.lastSeq = frame.seq as number
          if (applyDoc(entry, frame.action === 'deleted' ? { ...doc, deleted: true } : doc) || !wasConnected) notify(entry)
        },
      })
    } catch (error) {
      if (controller.signal.aborted || !isStreamActive()) return
      const errMsg = error instanceof Error ? error.message : String(error)
      for (const item of items) {
        if (!isLiveHeld(item.entry)) continue
        item.entry.error = `Conversation document subscription interrupted (${entryLabel(item.entry.key)}): ${errMsg}`
        item.entry.connected = false
        notify(item.entry)
      }
      if (stream.controller === controller) stream.controller = undefined
      controller.abort()
      scheduleStreamReconnect(signature, gen)
    } finally {
      controller.signal.removeEventListener('abort', onAbort)
      if (stream.controller === controller) stream.controller = undefined
    }
  }
  void run()
}

function scheduleStreamReconnect(signature: string, gen: number): void {
  if (gen !== generation || stream.activeSignature !== signature || stream.retryTimer !== undefined) return
  const delay = Math.min(sessionDocTimings.reconnectBaseMs * 2 ** Math.min(stream.retry++, 4), sessionDocTimings.reconnectCapMs)
  stream.retryTimer = setTimeout(() => {
    stream.retryTimer = undefined
    if (gen !== generation || stream.activeSignature !== signature) return
    const items = collectActiveSubscriptions()
    if (items.length === 0) { abortMultiplexStream(); return }
    const nextSignature = items.map((i) => i.param).join('\0')
    if (nextSignature !== signature) { syncMultiplexStream(gen); return }
    stream.connEpoch++
    replaceStreamKeys(new Set(items.map((i) => i.id)))
    connectMultiplexStream(items, signature, gen)
  }, delay)
}

function ensureKeySynced(entry: EntryState): void {
  stream.haltedSignature = undefined
  try {
    encodeSessionDocSubParam({ pluginId: entry.key.pluginId, name: entry.key.docName, conversationId: entry.key.conversationId })
    scheduleStreamSync()
  } catch (err) {
    terminateEntry(entry, 'invalid_key', err instanceof Error ? err.message : String(err))
  }
}

function holdSessionDoc(key: SessionDocKey, subscription?: { listener: () => void }): () => void {
  const { id, entry } = getOrCreateEntry(key)
  const first = !hasHolders(entry)
  if (subscription) entry.listeners.add(subscription)
  else entry.retains++
  entry.lastActiveSeq = ++activeTouchSeq
  // Becoming visible can promote a retained document past the multiplex limit.
  const promoted = subscription && entry.listeners.size === 1 && !stream.streamKeys.has(id)
  if ((first || promoted) && entry.terminated === undefined) ensureKeySynced(entry)
  let done = false
  return () => {
    if (done || entries.get(id) !== entry) return
    done = true
    if (subscription) entry.listeners.delete(subscription)
    else entry.retains--
    if (!hasHolders(entry)) {
      teardownEntry(entry)
      scheduleStreamSync()
    } else if (subscription) entry.lastActiveSeq = ++activeTouchSeq
  }
}

export function subscribeSessionDoc(key: SessionDocKey, listener: () => void): () => void {
  return holdSessionDoc(key, { listener })
}

export function retainSessionDoc(key: SessionDocKey): () => void {
  return holdSessionDoc(key)
}

function teardownEntry(entry: EntryState): void {
  const id = keyString(entry.key)
  entry.listeners.clear()
  Object.assign(entry, {
    retains: 0, lastActiveSeq: 0, connected: false,
    error: undefined, permanentError: undefined, value: undefined,
    hasValue: false, deleted: false, lastSeq: -1, terminated: undefined, snapshot: undefined,
  })
  entries.delete(id)
  if (stream.streamKeys.has(id)) { stream.activeSignature = ''; stream.haltedSignature = undefined }
}

function terminateEntry(entry: EntryState, kind: TerminationKind, message: string): void {
  if (!hasHolders(entry)) { teardownEntry(entry); return }
  const id = keyString(entry.key)
  Object.assign(entry, {
    connected: false, permanentError: undefined, terminated: { kind, message },
    error: message, value: undefined, hasValue: false, deleted: false, snapshot: undefined,
  })
  if (stream.streamKeys.has(id)) { stream.activeSignature = ''; stream.haltedSignature = undefined }
  notify(entry)
}

export function resetSessionDocSubscriptions(): void {
  generation++
  activeTouchSeq = 0
  for (const entry of [...entries.values()]) teardownEntry(entry)
  abortMultiplexStream()
}

// A full catalog change must visit each subscription once. A deleted conversation takes
// precedence even when its plugin is re-enabled in the very same snapshot.
export function reconcileSessionDocs(
  changes: Partial<PluginChanges>, deleted?: { has(id: number): boolean },
): void {
  let changed = false
  for (const entry of [...entries.values()]) {
    const { pluginId, conversationId } = entry.key
    const reason = entry.terminated?.kind
    if (reason === 'invalid_key') continue
    if (deleted?.has(conversationId)) {
      terminateEntry(entry, 'conversation_deleted', `Conversation ${conversationId} deleted; conversation document subscription aborted`)
    } else if (reason !== 'conversation_deleted' && changes.inactivePluginIds?.has(pluginId)) {
      terminateEntry(entry, 'plugin_disabled', `Plugin ${pluginId} disabled; conversation document subscription aborted`)
    } else {
      if (!changes.activePluginIds?.has(pluginId) || !hasHolders(entry)) continue
      if (reason !== 'plugin_disabled' && !(reason === undefined && entry.permanentError && changes.invalidatedDocPluginIds?.has(pluginId))) continue
      Object.assign(entry, { terminated: undefined, permanentError: undefined, error: undefined, deleted: false, lastSeq: -1, snapshot: undefined })
      stream.activeSignature = ''
      stream.haltedSignature = undefined
      notify(entry)
    }
    changed = true
  }
  if (!changed) return
  if (collectActiveSubscriptions().length === 0) abortMultiplexStream()
  else scheduleStreamSync()
}

export const evictSessionDocSubscriptions = (pluginId: string): void =>
  reconcileSessionDocs({ inactivePluginIds: new Set([pluginId]) })

export const evictSessionDocsOfConversation = (conversationId: number): void =>
  reconcileSessionDocs({}, new Set([conversationId]))

export function restoreSessionDocSubscriptions(pluginId: string): void {
  const activePluginIds = new Set([pluginId])
  reconcileSessionDocs({ activePluginIds, invalidatedDocPluginIds: activePluginIds })
}

const EMPTY_STATE: EntrySnapshot = { hasValue: false, deleted: false, connected: false }

export function getSessionDocState(key: SessionDocKey): EntrySnapshot {
  const entry = entries.get(keyString(key))
  if (!entry) return EMPTY_STATE
  const prev = entry.snapshot
  if (prev && prev.hasValue === entry.hasValue && prev.deleted === entry.deleted && prev.error === entry.error && prev.connected === entry.connected && prev.value === entry.value) {
    return prev
  }
  entry.snapshot = { value: entry.value, hasValue: entry.hasValue, deleted: entry.deleted, error: entry.error, connected: entry.connected }
  return entry.snapshot
}

export function retrySessionDoc(key: SessionDocKey): void {
  const entry = entries.get(keyString(key))
  if (!entry || !hasHolders(entry) || entry.terminated !== undefined) return
  entry.permanentError = undefined
  abortMultiplexStream()
  syncMultiplexStream(generation)
}
