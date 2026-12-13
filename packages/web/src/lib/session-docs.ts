/**
 * 插件会话级文档（sessionDoc）单流多路复用订阅通道：
 *
 * 与全局 ctx.doc 不同，sessionDoc 绝不进全局 /api/events 广播与首帧快照；
 * 浏览器内所有活跃的 `(pluginId, docName, conversationId)` 订阅经过短防抖
 * （默认 50ms，可通过 `sessionDocTimings.subscribeDebounceMs` 注入）聚合成
 * 单条共享 SSE 连接 `GET /api/session-docs/events?sub=...&sub=...`（使用
 * `@helmx/protocol/browser` 的 `encodeSessionDocSubParam`）：
 * - ref-count：首个订阅者触发建流（初始值由首帧 `action: 'snapshot'` 下发），
 *   订阅集合不变时不重建流，活跃集合归零时立即关闭流并清缓存；
 * - 鉴权：与全局 `/api/events` 同源——出站请求携带 `Authorization: Bearer`（token 经
 *   api.ts `getStoredToken` 读取），401 用 `captureAuthTokenSnapshot` / `isCurrentAuthSnapshot`
 *   区分 token 轮换后的旧纪元响应（重连）与当前身份失效（`helmx:unauthorized`）；
 * - 连接代际：全局 `generation` + 流 `connEpoch`，abort / retry / 重连 /
 *   集合变更 / reset 均推进代际，旧连接迟到帧或迟到响应一律丢弃；
 * - 多路隔离与帧序：按 `(pluginId, name, conversationId)` 独立维护 `lastSeq`
 *   水位与状态；`snapshot` 重置该 tuple 的 `lastSeq` 基线，`updated` / `deleted`
 *   按 `seq` 单调递增（迟到旧帧丢弃），`deleted` 携带初始值（reset 语义）；
 * - 空闲看门狗：`readSseChunkWithDeadline(..., 30_000)` 对齐内核 15s keepalive，
 *   防止半开僵尸流；断流按有界指数退避重连，401 发 `helmx:unauthorized`，
 *   非重试 4xx 置错停止自动重试（可经 `retrySessionDoc` 显式重试）；
 * - evict（插件停用/会话删除）：向仍挂载订阅者显式报错，保留错误至退订。
 */
import {
  encodeSessionDocSubParam,
  type PublicPluginSessionDoc,
  type SessionDocMultiplexFrame,
} from '@helmx/protocol/browser'
import { captureAuthTokenSnapshot, isCurrentAuthSnapshot, notifyUnauthorizedResponse } from './api.js'
import { readSseChunkWithDeadline, SseParser } from './live-state.js'
import { isStructurallyEqual } from './structural-equal.js'

export interface SessionDocKey {
  pluginId: string
  docName: string
  conversationId: number
}

type TerminationKind = 'plugin_disabled' | 'conversation_deleted' | 'invalid_key'

const keyString = (key: SessionDocKey): string => `${key.pluginId}\u0000${key.docName}\u0000${key.conversationId}`

/** 单个 (pluginId, docName, conversationId) 元组的共享订阅状态。 */
interface EntryState {
  key: SessionDocKey
  /** 活跃可见订阅者数（useSyncExternalStore 订阅）。 */
  refs: number
  /** 保活窗口留存租约数（KeepAliveBoundary 隐藏期间保持快照缓存与 MRU 入流资格）。 */
  retains: number
  /** 最近一次被活跃订阅/访问的单调序号（超上限时按 MRU 裁剪隐藏保活项）。 */
  lastActiveSeq: number
  /** 条目是否仍存活（teardown 后为 false，迟到写入一律丢弃）。 */
  alive: boolean
  /** 缓存值；deleted 帧按协议携带 value=initial（reset 语义），照常暴露。 */
  value?: unknown
  hasValue: boolean
  /** 已收到 deleted:true。 */
  deleted: boolean
  /** 当前连接内该 tuple 最新已应用帧的 seq；每次收到 snapshot 重置。 */
  lastSeq: number
  connected: boolean
  error?: string
  /** 非重试 4xx 标记（停止自动重试，直到显式 retrySessionDoc 或插件重新启用）。 */
  permanentError?: boolean
  /** 终态原因（插件停用/会话删除/非法订阅键）：置位后不自动重连；仅 plugin_disabled 在插件恢复 active 时可恢复。 */
  terminated?: { kind: TerminationKind; message: string }
  /** getSnapshot 缓存（引用稳定，值未变时复用）。 */
  snapshot?: { value?: unknown; hasValue: boolean; deleted: boolean; error?: string; connected: boolean }
}

interface ListenerEntry {
  listener: () => void
  entry: EntryState
}

/** 共享多路复用 SSE 流状态。 */
interface MultiplexStreamState {
  activeSignature: string
  streamKeys: Set<string>
  connEpoch: number
  controller?: AbortController
  retry: number
  retryTimer?: ReturnType<typeof setTimeout>
  debounceTimer?: ReturnType<typeof setTimeout>
  debounceMicrotaskPending: boolean
  haltedSignature?: string
}

const entries = new Map<string, EntryState>()
const listeners = new Set<ListenerEntry>()
/** 全局代际：登出清理时 ++，所有在途请求携带旧代际结果直接丢弃。 */
let generation = 0
/** 单调活跃访问序号，供多路复用流达到上限时按 MRU 保留隐藏窗口订阅。 */
let activeTouchSeq = 0

const hasHolders = (entry: EntryState): boolean => entry.refs > 0 || entry.retains > 0

const stream: MultiplexStreamState = {
  activeSignature: '',
  streamKeys: new Set(),
  connEpoch: 0,
  retry: 0,
  debounceMicrotaskPending: false,
}

/** 会话文档 SSE 时序参数（集中定义；对象引用共享，测试请使用 patchSessionDocTimings/resetSessionDocTimings）。 */
export const sessionDocTimings = {
  reconnectBaseMs: 1_000,
  reconnectCapMs: 15_000,
  /** 订阅集合变更聚合防抖延迟（毫秒）；为 0 时以微任务合并同批挂载，测试无慢 sleep。 */
  subscribeDebounceMs: 50,
  /** 多路复用 SSE 空闲看门狗阈值（毫秒），对齐内核 15s keepalive。 */
  idleTimeoutMs: 30_000,
  /** 单条多路复用 SSE 允许携带的最大 `?sub=` 数量，对齐 hub-http 的 MAX_SESSION_DOC_MULTIPLEX_SUBS。 */
  maxMultiplexSubs: 64,
}

const DEFAULT_SESSION_DOC_TIMINGS = { ...sessionDocTimings }

/** 临时覆盖会话文档 SSE 时序参数（供测试缩短防抖/超时等待）。 */
export function patchSessionDocTimings(patch: Partial<typeof sessionDocTimings>): void {
  Object.assign(sessionDocTimings, patch)
}

/** 恢复会话文档 SSE 默认时序参数。 */
export function resetSessionDocTimings(): void {
  Object.assign(sessionDocTimings, DEFAULT_SESSION_DOC_TIMINGS)
}

function notify(entry: EntryState): void {
  for (const item of [...listeners]) {
    if (item.entry === entry) item.listener()
  }
}

function newEntry(key: SessionDocKey): EntryState {
  return {
    key,
    refs: 0,
    retains: 0,
    lastActiveSeq: 0,
    alive: true,
    hasValue: false,
    deleted: false,
    lastSeq: -1,
    connected: false,
  }
}

/** 边界校验文档形状或目标不匹配抛显式错误（诚实性纪律，不静默吞帧）。 */
function assertSessionDocShape(doc: unknown, expected: SessionDocKey): PublicPluginSessionDoc {
  if (doc === null || typeof doc !== 'object') throw new Error('Invalid conversation document frame format')
  const d = doc as Record<string, unknown>
  if (
    typeof d['pluginId'] !== 'string' ||
    typeof d['name'] !== 'string' ||
    !Number.isSafeInteger(d['conversationId']) ||
    d['conversationId'] !== expected.conversationId
  ) {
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

/** 写入文档状态；delete 帧 value=initial（reset 语义）照常落值。值与状态均未变时保留原引用并返回 false。 */
function applyDoc(entry: EntryState, doc: PublicPluginSessionDoc): boolean {
  const nextDeleted = doc.deleted === true
  const sameValue = entry.hasValue && isStructurallyEqual(entry.value, doc.value)
  const changed =
    entry.error !== undefined ||
    entry.permanentError !== undefined ||
    entry.deleted !== nextDeleted ||
    !entry.hasValue ||
    !sameValue
  entry.error = undefined
  entry.permanentError = undefined
  entry.deleted = nextDeleted
  if (!sameValue) entry.value = doc.value
  entry.hasValue = true
  return changed
}

async function responseErrorMessage(res: Response): Promise<string> {
  let message = `HTTP ${res.status}`
  try {
    const body = (await res.json()) as { error?: { message?: string } }
    if (body?.error?.message) message = body.error.message
  } catch { /* Non-JSON error body keeps the status code description */ }
  return message
}

interface SubscribedEntryItem {
  id: string
  entry: EntryState
  param: string
}

function collectActiveSubscriptions(): SubscribedEntryItem[] {
  const visibleItems: SubscribedEntryItem[] = []
  const retainedItems: SubscribedEntryItem[] = []
  for (const [id, entry] of [...entries.entries()]) {
    if (!entry.alive || !hasHolders(entry) || entry.terminated !== undefined || entry.permanentError === true) {
      continue
    }
    try {
      const param = encodeSessionDocSubParam({
        pluginId: entry.key.pluginId,
        name: entry.key.docName,
        conversationId: entry.key.conversationId,
      })
      const item: SubscribedEntryItem = { id, entry, param }
      if (entry.refs > 0) visibleItems.push(item)
      else retainedItems.push(item)
    } catch (err) {
      terminateEntry(entry, 'invalid_key', err instanceof Error ? err.message : String(err))
    }
  }
  const cap = Math.max(1, sessionDocTimings.maxMultiplexSubs)
  let selected: SubscribedEntryItem[]
  if (visibleItems.length >= cap) {
    selected = visibleItems
  } else if (visibleItems.length + retainedItems.length <= cap) {
    selected = [...visibleItems, ...retainedItems]
  } else {
    retainedItems.sort((a, b) => b.entry.lastActiveSeq - a.entry.lastActiveSeq)
    selected = [...visibleItems, ...retainedItems.slice(0, cap - visibleItems.length)]
  }
  selected.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return selected
}

function abortMultiplexStream(): void {
  if (stream.debounceTimer !== undefined) {
    clearTimeout(stream.debounceTimer)
    stream.debounceTimer = undefined
  }
  stream.debounceMicrotaskPending = false
  if (stream.retryTimer !== undefined) {
    clearTimeout(stream.retryTimer)
    stream.retryTimer = undefined
  }
  stream.controller?.abort()
  stream.controller = undefined
  stream.connEpoch++
  stream.activeSignature = ''
  stream.streamKeys = new Set()
  stream.haltedSignature = undefined
  stream.retry = 0
}

function scheduleStreamSync(): void {
  if (stream.debounceTimer !== undefined) {
    clearTimeout(stream.debounceTimer)
    stream.debounceTimer = undefined
  }
  const gen = generation
  if (sessionDocTimings.subscribeDebounceMs <= 0) {
    if (stream.debounceMicrotaskPending) return
    stream.debounceMicrotaskPending = true
    queueMicrotask(() => {
      stream.debounceMicrotaskPending = false
      if (gen === generation) syncMultiplexStream(gen)
    })
    return
  }
  stream.debounceTimer = setTimeout(() => {
    stream.debounceTimer = undefined
    if (gen === generation) syncMultiplexStream(gen)
  }, sessionDocTimings.subscribeDebounceMs)
}

function syncMultiplexStream(gen: number): void {
  if (gen !== generation) return
  const items = collectActiveSubscriptions()
  if (items.length === 0) {
    abortMultiplexStream()
    return
  }
  const signature = items.map((item) => item.param).join('\0')
  if (
    signature === stream.activeSignature &&
    (stream.controller !== undefined || stream.retryTimer !== undefined || stream.haltedSignature === signature)
  ) {
    return
  }
  if (stream.retryTimer !== undefined) {
    clearTimeout(stream.retryTimer)
    stream.retryTimer = undefined
  }
  stream.haltedSignature = undefined
  stream.retry = 0
  stream.controller?.abort()
  stream.controller = undefined
  stream.connEpoch++
  const nextStreamKeys = new Set(items.map((item) => item.id))
  for (const prevId of stream.streamKeys) {
    if (!nextStreamKeys.has(prevId)) {
      const dropped = entries.get(prevId)
      if (dropped !== undefined && dropped.alive) {
        dropped.connected = false
        dropped.lastSeq = -1
      }
    }
  }
  stream.activeSignature = signature
  stream.streamKeys = nextStreamKeys
  connectMultiplexStream(items, signature, gen)
}

function buildMultiplexUrl(items: readonly SubscribedEntryItem[]): string {
  const params = new URLSearchParams()
  for (const item of items) params.append('sub', item.param)
  return `/api/session-docs/events?${params.toString()}`
}

function entryLabel(key: SessionDocKey): string {
  return `${key.pluginId}/${key.docName}#${key.conversationId}`
}

function markEntryUnavailable(entry: EntryState, msg: string, permanent: boolean): void {
  if (!entry.alive || !hasHolders(entry) || entry.terminated !== undefined) return
  entry.error = `Conversation document subscription unavailable (${entryLabel(entry.key)}): ${msg}`
  entry.connected = false
  if (permanent) entry.permanentError = true
  notify(entry)
}

function handleUnauthorizedStream(items: readonly SubscribedEntryItem[], signature: string): void {
  stream.haltedSignature = signature
  for (const item of items) {
    if (!item.entry.alive || !hasHolders(item.entry) || item.entry.terminated !== undefined) continue
    if (item.entry.connected) {
      item.entry.connected = false
      notify(item.entry)
    }
  }
  notifyUnauthorizedResponse({ status: 401 })
}

type ProbeSubsetResult =
  | { kind: 'ok' }
  | { kind: 'aborted' }
  | { kind: 'unauthorized' }
  | { kind: 'transient'; message: string }
  | { kind: 'permanent'; message: string }

type BisectOutcome =
  | { outcome: 'done'; badCount: number }
  | { outcome: 'aborted' }
  | { outcome: 'unauthorized' }
  | { outcome: 'transient'; message: string }

async function probeMultiplexSubset(
  subset: readonly SubscribedEntryItem[],
  signal: AbortSignal,
  isStreamActive: () => boolean,
): Promise<ProbeSubsetResult> {
  if (!isStreamActive()) return { kind: 'aborted' }
  const auth = captureAuthTokenSnapshot()
  let res: Response
  try {
    res = await fetch(buildMultiplexUrl(subset), {
      headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {},
      signal,
    })
  } catch (error) {
    if (signal.aborted || !isStreamActive()) return { kind: 'aborted' }
    return { kind: 'transient', message: error instanceof Error ? error.message : String(error) }
  }
  if (!isStreamActive()) {
    void res.body?.cancel().catch(() => {})
    return { kind: 'aborted' }
  }
  if (res.status === 401) {
    void res.body?.cancel().catch(() => {})
    if (!isCurrentAuthSnapshot(auth)) return { kind: 'transient', message: 'Auth token changed; reconnecting' }
    return { kind: 'unauthorized' }
  }
  if (res.status >= 400 && res.status < 500 && res.status !== 429) {
    const message = await responseErrorMessage(res)
    if (!isStreamActive()) return { kind: 'aborted' }
    return { kind: 'permanent', message }
  }
  if (!res.ok || !res.body) {
    const message = await responseErrorMessage(res)
    if (!isStreamActive()) return { kind: 'aborted' }
    return { kind: 'transient', message }
  }
  await res.body.cancel().catch(() => {})
  if (!isStreamActive()) return { kind: 'aborted' }
  return { kind: 'ok' }
}

/**
 * Divide-and-conquer isolation for a failed multi-target 4xx multiplex request:
 * narrows down only the offending subscription(s) so valid subscriptions stay
 * healthy and immediately reconnect without the invalid tuple(s).
 */
async function isolateMultiplexPermanentErrors(
  items: readonly SubscribedEntryItem[],
  signal: AbortSignal,
  isStreamActive: () => boolean,
): Promise<BisectOutcome> {
  const bisect = async (subset: readonly SubscribedEntryItem[]): Promise<BisectOutcome> => {
    const probe = await probeMultiplexSubset(subset, signal, isStreamActive)
    if (probe.kind === 'ok') return { outcome: 'done', badCount: 0 }
    if (probe.kind === 'aborted') return { outcome: 'aborted' }
    if (probe.kind === 'unauthorized') return { outcome: 'unauthorized' }
    if (probe.kind === 'transient') return { outcome: 'transient', message: probe.message }
    if (subset.length === 1) {
      markEntryUnavailable(subset[0]!.entry, probe.message, true)
      return { outcome: 'done', badCount: 1 }
    }
    const mid = Math.floor(subset.length / 2)
    const left = await bisect(subset.slice(0, mid))
    if (left.outcome !== 'done') return left
    const right = await bisect(subset.slice(mid))
    if (right.outcome !== 'done') return right
    return { outcome: 'done', badCount: left.badCount + right.badCount }
  }

  const mid = Math.floor(items.length / 2)
  const left = await bisect(items.slice(0, mid))
  if (left.outcome !== 'done') return left
  const right = await bisect(items.slice(mid))
  if (right.outcome !== 'done') return right
  return { outcome: 'done', badCount: left.badCount + right.badCount }
}

function connectMultiplexStream(
  items: SubscribedEntryItem[],
  signature: string,
  gen: number,
  allowProbe = true,
): void {
  if (gen !== generation || stream.activeSignature !== signature || items.length === 0) return
  const myConn = stream.connEpoch
  const controller = new AbortController()
  stream.controller = controller

  const url = buildMultiplexUrl(items)
  const streamLabel = items.map((item) => entryLabel(item.entry.key)).join(', ')

  const isStreamActive = (): boolean =>
    gen === generation &&
    stream.connEpoch === myConn &&
    stream.activeSignature === signature &&
    !controller.signal.aborted

  const reportStreamError = (message: string): void => {
    for (const item of items) {
      if (!item.entry.alive || !hasHolders(item.entry) || item.entry.terminated !== undefined) continue
      item.entry.error = message
      notify(item.entry)
    }
  }

  const run = async (): Promise<void> => {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    // Node fetch 语义：signal abort 不一定传递到底层流 cancel，
    // 显式监听并 cancel reader；仅当仍是当前流 controller 时才置空，防止误清新连接。
    const onAbort = (): void => {
      if (stream.controller === controller) stream.controller = undefined
      void reader?.cancel().catch(() => {})
    }
    controller.signal.addEventListener('abort', onAbort, { once: true })

    try {
      const auth = captureAuthTokenSnapshot()
      const res = await fetch(url, {
        headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {},
        signal: controller.signal,
      })
      if (!isStreamActive()) {
        void res.body?.cancel().catch(() => {})
        return
      }
      if (res.status === 401) {
        void res.body?.cancel().catch(() => {})
        if (isCurrentAuthSnapshot(auth)) {
          handleUnauthorizedStream(items, signature)
          return
        }
        throw new Error('Auth token changed; reconnecting')
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        const msg = await responseErrorMessage(res)
        if (!isStreamActive()) return
        if (items.length === 1) {
          stream.haltedSignature = signature
          markEntryUnavailable(items[0]!.entry, msg, true)
          return
        }
        if (allowProbe) {
          const isolated = await isolateMultiplexPermanentErrors(items, controller.signal, isStreamActive)
          if (isolated.outcome === 'aborted') return
          if (isolated.outcome === 'unauthorized') {
            handleUnauthorizedStream(items, signature)
            return
          }
          if (isolated.outcome === 'transient') {
            throw new Error(isolated.message)
          }
          if (isolated.badCount > 0) {
            syncMultiplexStream(gen)
            return
          }
          // Every subset probed healthy (race or batch-level limit): retry full batch once without re-probing.
          stream.connEpoch++
          connectMultiplexStream(items, signature, gen, false)
          return
        }
        stream.haltedSignature = signature
        for (const item of items) {
          markEntryUnavailable(item.entry, msg, false)
        }
        return
      }
      if (!res.ok || !res.body) throw new Error(await responseErrorMessage(res))

      const pendingSnapshots = new Set<string>()
      for (const item of items) {
        if (!item.entry.alive || !hasHolders(item.entry) || item.entry.terminated !== undefined) continue
        pendingSnapshots.add(item.id)
        const changed = item.entry.error !== undefined || !item.entry.connected
        item.entry.error = undefined
        item.entry.permanentError = undefined
        item.entry.connected = true
        if (changed) notify(item.entry)
      }

      const parser = new SseParser((message) => {
        if (!isStreamActive()) return
        let payload: unknown
        try {
          payload = JSON.parse(message.data)
        } catch {
          reportStreamError(`Conversation document subscription stream invalid (${streamLabel})`)
          return
        }
        const frame = payload as Partial<SessionDocMultiplexFrame> | null
        if (
          frame === null ||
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
        const tupleKey: SessionDocKey = {
          pluginId: frame.pluginId,
          docName: frame.name,
          conversationId: frame.conversationId as number,
        }
        const tupleId = keyString(tupleKey)
        if (!stream.streamKeys.has(tupleId)) {
          reportStreamError(`Conversation document frame target mismatch: ${frame.pluginId}/${frame.name}#${frame.conversationId}`)
          return
        }
        const entry = entries.get(tupleId)
        if (entry === undefined || !entry.alive || !hasHolders(entry) || entry.terminated !== undefined) {
          return
        }
        const label = `${entry.key.pluginId}/${entry.key.docName}#${entry.key.conversationId}`
        let doc: PublicPluginSessionDoc
        try {
          doc = assertSessionDocShape(frame.doc, entry.key)
        } catch (err) {
          entry.error = `Conversation document frame invalid (${label}): ${err instanceof Error ? err.message : String(err)}`
          notify(entry)
          return
        }
        if (frame.action === 'snapshot') {
          // 重连/建流对齐：仅当本批所有订阅元组均收齐有效 snapshot 后才清零退避计数，防止半截流锁死在最小退避间隔。
          pendingSnapshots.delete(tupleId)
          if (pendingSnapshots.size === 0) stream.retry = 0
          entry.lastSeq = frame.seq as number
          if (applyDoc(entry, doc)) notify(entry)
          return
        }
        // updated / deleted：按 tuple 隔离单调递增（迟到旧帧 <= lastSeq 静默丢弃）。
        if ((frame.seq as number) <= entry.lastSeq) return
        entry.lastSeq = frame.seq as number
        if (applyDoc(entry, frame.action === 'deleted' ? { ...doc, deleted: true } : doc)) {
          notify(entry)
        }
      })

      reader = res.body.getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const read = await readSseChunkWithDeadline(reader, sessionDocTimings.idleTimeoutMs, controller.signal)
        if (read.kind === 'idle') {
          throw new Error('Subscription stream idle timeout; reconnecting')
        }
        if (read.chunk.done) break
        parser.push(decoder.decode(read.chunk.value, { stream: true }))
        if (!isStreamActive()) return
      }
      throw new Error('Subscription stream closed')
    } catch (error) {
      if (controller.signal.aborted || !isStreamActive()) return
      const errMsg = error instanceof Error ? error.message : String(error)
      for (const item of items) {
        if (!item.entry.alive || !hasHolders(item.entry) || item.entry.terminated !== undefined) continue
        const label = `${item.entry.key.pluginId}/${item.entry.key.docName}#${item.entry.key.conversationId}`
        item.entry.error = `Conversation document subscription interrupted (${label}): ${errMsg}`
        item.entry.connected = false
        notify(item.entry)
      }
      if (stream.controller === controller) stream.controller = undefined
      controller.abort()
      scheduleStreamReconnect(signature, gen)
    } finally {
      controller.signal.removeEventListener('abort', onAbort)
      if (reader !== undefined) {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
      if (stream.controller === controller) stream.controller = undefined
    }
  }
  void run()
}

function scheduleStreamReconnect(signature: string, gen: number): void {
  if (gen !== generation || stream.activeSignature !== signature || stream.retryTimer !== undefined) return
  const delay = Math.min(
    sessionDocTimings.reconnectBaseMs * 2 ** Math.min(stream.retry++, 4),
    sessionDocTimings.reconnectCapMs,
  )
  stream.retryTimer = setTimeout(() => {
    stream.retryTimer = undefined
    if (gen !== generation || stream.activeSignature !== signature) return
    const items = collectActiveSubscriptions()
    if (items.length === 0) {
      abortMultiplexStream()
      return
    }
    const nextSignature = items.map((item) => item.param).join('\0')
    if (nextSignature !== signature) {
      syncMultiplexStream(gen)
      return
    }
    stream.connEpoch++
    stream.streamKeys = new Set(items.map((item) => item.id))
    connectMultiplexStream(items, signature, gen)
  }, delay)
}

/**
 * 订阅一个 (pluginId, docName, conversationId) 元组；返回退订函数。
 * 同批/短窗口内的订阅聚合到同一条 `/api/session-docs/events` 多路复用流；
 * 当且仅当活跃订阅（refs）与保活租约（retains）全部归零时关闭流并清缓存。
 */
export function subscribeSessionDoc(key: SessionDocKey, listener: () => void): () => void {
  const id = keyString(key)
  let entry = entries.get(id)
  if (entry === undefined) {
    entry = newEntry(key)
    entries.set(id, entry)
  }
  const item: ListenerEntry = { listener, entry }
  listeners.add(item)
  const hadHolders = hasHolders(entry)
  entry.refs++
  entry.lastActiveSeq = ++activeTouchSeq
  const needsSync = (!hadHolders || (entry.refs === 1 && !stream.streamKeys.has(id))) && entry.terminated === undefined
  if (needsSync) {
    stream.haltedSignature = undefined
    try {
      encodeSessionDocSubParam({
        pluginId: key.pluginId,
        name: key.docName,
        conversationId: key.conversationId,
      })
      scheduleStreamSync()
    } catch (err) {
      terminateEntry(entry, 'invalid_key', err instanceof Error ? err.message : String(err))
    }
  }
  let unsubscribed = false
  return () => {
    if (unsubscribed) return
    unsubscribed = true
    listeners.delete(item)
    // 条目可能已被 reset 全局移除：不再重复扣减 refs（防负数）或二次 teardown。
    if (entries.get(id) !== entry) return
    entry.refs = Math.max(0, entry.refs - 1)
    if (!hasHolders(entry)) {
      teardownEntry(entry)
      scheduleStreamSync()
      return
    }
    entry.lastActiveSeq = ++activeTouchSeq
  }
}

/**
 * 为保活边界（KeepAliveBoundary）登记一个 sessionDoc 租约；返回幂等释放函数。
 * 隐藏期间（refs 归零但 retains > 0）保留快照缓存并在单流上限内维持 MRU SSE 订阅；
 * 仅当活跃订阅与保活租约全部释放后才清理条目与缓存。
 */
export function retainSessionDoc(key: SessionDocKey): () => void {
  const id = keyString(key)
  let entry = entries.get(id)
  if (entry === undefined) {
    entry = newEntry(key)
    entries.set(id, entry)
  }
  const hadHolders = hasHolders(entry)
  entry.retains++
  entry.lastActiveSeq = ++activeTouchSeq
  if (!hadHolders && entry.terminated === undefined) {
    stream.haltedSignature = undefined
    try {
      encodeSessionDocSubParam({
        pluginId: key.pluginId,
        name: key.docName,
        conversationId: key.conversationId,
      })
      scheduleStreamSync()
    } catch (err) {
      terminateEntry(entry, 'invalid_key', err instanceof Error ? err.message : String(err))
    }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    if (entries.get(id) !== entry) return
    entry.retains = Math.max(0, entry.retains - 1)
    if (!hasHolders(entry)) {
      teardownEntry(entry)
      scheduleStreamSync()
    }
  }
}

/** 卸载归零：清缓存与条目，若该条目曾属于当前共享流则使 activeSignature 失效以便重订触发建流。 */
function teardownEntry(entry: EntryState): void {
  const id = keyString(entry.key)
  entry.alive = false
  entry.refs = 0
  entry.retains = 0
  entry.lastActiveSeq = 0
  entry.connected = false
  entry.error = undefined
  entry.permanentError = undefined
  entry.value = undefined
  entry.hasValue = false
  entry.deleted = false
  entry.lastSeq = -1
  entry.terminated = undefined
  entry.snapshot = undefined
  entries.delete(id)
  if (stream.streamKeys.has(id)) {
    stream.activeSignature = ''
    stream.haltedSignature = undefined
  }
}

/** 终止一个条目：显式报错给仍挂载的订阅者（保留至全部退订与保活释放），不自动重连；仅 plugin_disabled 在插件重新启用时恢复。 */
function terminateEntry(entry: EntryState, kind: TerminationKind, message: string): void {
  if (!hasHolders(entry)) {
    teardownEntry(entry)
    return
  }
  const id = keyString(entry.key)
  entry.connected = false
  entry.permanentError = undefined
  entry.terminated = { kind, message }
  entry.error = message
  entry.value = undefined
  entry.hasValue = false
  entry.deleted = false
  entry.snapshot = undefined
  if (stream.streamKeys.has(id)) {
    stream.activeSignature = ''
    stream.haltedSignature = undefined
  }
  notify(entry)
}

/** 全局中止（登出）：立即中止共享流、清全部条目并推进代际，在途请求结果全部作废。 */
export function resetSessionDocSubscriptions(): void {
  generation++
  activeTouchSeq = 0
  abortMultiplexStream()
  for (const entry of [...entries.values()]) teardownEntry(entry)
}

/** 插件停用/卸载：向仍挂载的订阅者显式报错，中止其全部订阅且不再重连（不覆盖会话删除/非法键终态）。 */
export function evictSessionDocSubscriptions(pluginId: string): void {
  let changed = false
  for (const entry of [...entries.values()]) {
    if (entry.key.pluginId !== pluginId) continue
    if (entry.terminated !== undefined && entry.terminated.kind !== 'plugin_disabled') continue
    terminateEntry(entry, 'plugin_disabled', `Plugin ${pluginId} disabled; conversation document subscription aborted`)
    changed = true
  }
  if (changed) {
    if (collectActiveSubscriptions().length === 0) abortMultiplexStream()
    else scheduleStreamSync()
  }
}

/** 插件重新启用/恢复 active：恢复仍挂载且因插件停用（及可选非重试 4xx）暂停的订阅并重同步共享流；绝不复活已删除会话或非法键。 */
export function restoreSessionDocSubscriptions(
  pluginId: string,
  opts?: { includePermanentErrors?: boolean },
): void {
  const includePermanentErrors = opts?.includePermanentErrors !== false
  let changed = false
  for (const entry of [...entries.values()]) {
    if (entry.key.pluginId !== pluginId || !entry.alive || !hasHolders(entry)) continue
    const recoverableDisabled = entry.terminated?.kind === 'plugin_disabled'
    const recoverablePermanent = includePermanentErrors && entry.terminated === undefined && entry.permanentError === true
    if (!recoverableDisabled && !recoverablePermanent) continue
    entry.terminated = undefined
    entry.permanentError = undefined
    entry.error = undefined
    entry.deleted = false
    entry.lastSeq = -1
    entry.snapshot = undefined
    notify(entry)
    changed = true
  }
  if (changed) {
    stream.activeSignature = ''
    stream.haltedSignature = undefined
    scheduleStreamSync()
  }
}

/** 会话删除：显式报错并中止该会话全部订阅缓存（优先级高于插件停用终态）。 */
export function evictSessionDocsOfConversation(conversationId: number): void {
  let changed = false
  for (const entry of [...entries.values()]) {
    if (entry.key.conversationId === conversationId) {
      if (entry.terminated?.kind === 'invalid_key') continue
      terminateEntry(
        entry,
        'conversation_deleted',
        `Conversation ${conversationId} deleted; conversation document subscription aborted`,
      )
      changed = true
    }
  }
  if (changed) {
    if (collectActiveSubscriptions().length === 0) abortMultiplexStream()
    else scheduleStreamSync()
  }
}

/** 读取一个元组当前状态（useSyncExternalStore 快照源；未订阅返回空态）。 */
export function getSessionDocState(
  key: SessionDocKey,
): { value?: unknown; hasValue: boolean; deleted: boolean; error?: string; connected: boolean } {
  const entry = entries.get(keyString(key))
  if (entry === undefined) return EMPTY_STATE
  // useSyncExternalStore 要求快照引用稳定：值未变化时复用上次返回对象
  if (entry.snapshot !== undefined && snapshotUnchanged(entry.snapshot, entry)) return entry.snapshot
  const snapshot = {
    value: entry.value,
    hasValue: entry.hasValue,
    deleted: entry.deleted,
    error: entry.error,
    connected: entry.connected,
  }
  entry.snapshot = snapshot
  return snapshot
}

const EMPTY_STATE = { hasValue: false, deleted: false, connected: false } as const

function snapshotUnchanged(
  snapshot: { value?: unknown; hasValue: boolean; deleted: boolean; error?: string; connected: boolean },
  entry: EntryState,
): boolean {
  return (
    snapshot.hasValue === entry.hasValue &&
    snapshot.deleted === entry.deleted &&
    snapshot.error === entry.error &&
    snapshot.connected === entry.connected &&
    snapshot.value === entry.value
  )
}

/** 订阅者显式重试：清除错误态并立即重建共享流（旧连接因代际推进全部作废）。 */
export function retrySessionDoc(key: SessionDocKey): void {
  const entry = entries.get(keyString(key))
  if (entry === undefined || !hasHolders(entry) || entry.terminated !== undefined) return
  entry.error = undefined
  entry.permanentError = undefined
  notify(entry)
  abortMultiplexStream()
  syncMultiplexStream(generation)
}
