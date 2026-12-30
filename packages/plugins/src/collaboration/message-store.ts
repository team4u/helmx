import { createHash, randomUUID } from 'node:crypto'
import { errorMessageOf, HelmxError, pickDefinedFields, type ConversationInit, type HelmxPluginContext, type PluginKvHandle, type ResourceDelegation } from '@helmx/protocol'
import type { ExecutionSource, WorktreeOrigin } from '../contracts.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import type { Message, MessageReceipt, SendInput } from './message-contracts.js'

export const keyOf = (...fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32)
export function *entries<T>(store: PluginKvHandle<T>, prefix?: string) {
  let cursor: string | undefined
  do {
    const page = store.list({ prefix, cursor, limit: 500 })
    yield* page.items
    cursor = page.nextCursor
  } while (cursor)
}
export function assertSameRequest(previous: { fingerprint: string }, fingerprint: string) {
  if (previous.fingerprint !== fingerprint) throw new HelmxError('request_id_conflict', 'That requestId already identifies a different message', 409)
}
export const conflict = (reason: string) => new HelmxError('message_conflict', reason, 409)
export function diagnostic(ctx: HelmxPluginContext, error: unknown) {
  return ctx.host.redact(error instanceof HelmxError ? `${error.code}: ${error.message}` : errorMessageOf(error)).slice(0, 500)
}

export type Envelope = Omit<Message, 'waiting' | 'replyMessageId' | 'executions'> & {
  delegation: ResourceDelegation
  // A correction placed before admission makes this reply historical only.
  supersededAtAdmission?: true
  report?: { model: string; thinkingLevel: string; durationMs?: number }
  fingerprint: string
  source?: ExecutionSource
  sourceSubmissionId?: number
  userRequested?: true
  parentMessageId?: string
  endedAt?: number
  replyVersion?: number
  environment?: { profileId: string; nodeId: string; cwd: string; worktreeOrigin?: WorktreeOrigin; model?: string; thinkingLevel?: string }
  creation?: { projectDefaults: string }
  // Kept only until admission. Binary parts must be resupplied if staging was interrupted.
  options?: Partial<SendInput>
  needsFiles?: true
  attachmentNames?: string[]
}
export type Draft = Omit<Envelope, 'targetConversationId' | 'targetScope'>
type ReservationDraft = Draft & Pick<Envelope, 'targetScope'>
export function route(row: MessageReceipt) {
  const { messageId, rootMessageId, sourceConversationId, targetConversationId, intent, replyTo } = row
  return { messageId, rootMessageId, sourceConversationId, targetConversationId, intent, ...(replyTo && { replyTo }) }
}
export function receipt(row: Envelope): MessageReceipt {
  const { requireReply, delivery, createdAt } = row
  return { ...route(row), requireReply, delivery, createdAt, sourceScope: row.sourceScope, targetScope: row.targetScope, ...pickDefinedFields(row, 'sourceEntryId', 'sentByConversationId',
    'inputId', 'submissionId', 'error', 'replyConversationId', 'replyScope', 'handoffVersion', 'stoppedWaiting', 'worktreeId') }
}
export const isReply = (row: Envelope) => row.intent === 'result' || row.intent === 'blocked'
export const chronological = (a: Envelope, b: Envelope) => a.createdAt - b.createdAt || b.messageId.localeCompare(a.messageId)
export type MessageStore = ReturnType<typeof createMessageStore>
export function createMessageStore(ctx: HelmxPluginContext, changed: () => void) {
  type Reservation = { draft: ReservationDraft; tag: string; init: ConversationInit }
  const kv = ctx.kv<Envelope | Reservation>('messages')
  const records = new Map<string, Envelope>()
  const byReply = new Map<string, Set<string>>()
  const participants = new Map<number, Set<string>>()
  const routes = new Map<string, number[]>()
  function unindex(row: Envelope) {
    for (const id of routes.get(row.messageId) ?? []) {
      const keys = participants.get(id)!
      keys.delete(row.messageId)
      if (!keys.size) participants.delete(id)
    }
    routes.delete(row.messageId)
  }
  let last = 0
  const nextTime = () => last = Math.max(Date.now(), last + 1)
  function index(row: Envelope) {
    last = Math.max(last, row.createdAt)
    records.set(row.messageId, row)
    function add<K>(map: Map<K, Set<string>>, key: K) {
      if (!map.has(key)) map.set(key, new Set())
      map.get(key)!.add(row.messageId)
    }
    if (row.replyTo && isReply(row)) add(byReply, row.replyTo)
    const ids = [...new Set([row.sourceConversationId, row.targetConversationId, row.replyConversationId ?? row.sourceConversationId])]
    const prior = routes.get(row.messageId)
    if (!prior || prior.length !== ids.length || ids.some((id, n) => id !== prior[n])) {
      unindex(row)
      for (const id of ids) add(participants, id)
      routes.set(row.messageId, ids)
    }
  }
  const related = (id: number) => Array.from(participants.get(id) ?? [], key => records.get(key)!)
  const incoming = (id: number) => related(id).filter(row => row.targetConversationId === id)
  const replies = (row: Envelope) => Array.from(byReply.get(row.messageId) ?? [], key => records.get(key)!).sort(chronological)
  const activeDelivery = (row: Envelope) => row.delivery === 'pending' || row.delivery === 'queued' || row.delivery === 'delivered'
  const answer = (row: Envelope) => replies(row).findLast(r => activeDelivery(r) &&
    r.targetConversationId === row.replyConversationId && r.replyVersion === row.handoffVersion)
  // A queued correction can still be withdrawn. Release the prior wait only after placement.
  const corrections = (row: Envelope) => incoming(row.targetConversationId).filter(r => r.intent === 'append' && r.requireReply &&
    r.rootMessageId === row.rootMessageId && r.createdAt > row.createdAt)
  const superseded = (row: Envelope, placedOnly = false) => corrections(row).some(r => placedOnly ? r.delivery === 'delivered' : activeDelivery(r))
  const awaitingReply = (row: Envelope) => row.requireReply && !row.stoppedWaiting && activeDelivery(row) && answer(row)?.delivery !== 'delivered'
  const waiting = (row: Envelope) => awaitingReply(row) && !!row.replyConversationId && !!getConversationOrUndefined(ctx.host, row.replyConversationId) && !superseded(row, true)
  function resolve(id: string) {
    const row = records.get(id)
    if (!row) throw new HelmxError('not_found', 'Message not found', 404)
    return row
  }
  async function save(...rows: Envelope[]) {
    for (const row of rows) kv.set(row.messageId, row)
    await kv.flush()
    for (const row of rows) index(row)
    changed()
  }
  // There is no createConversation request key. Recover its exact peer via a unique tag.
  function restore(reservation: Reservation) {
    ctx.host.withDelegation(reservation.draft.delegation, () => restorePeer(reservation))
  }
  function restorePeer({ draft, init, tag }: Reservation) {
    const peers: number[] = []
    ctx.host.visitConversations({ tag, level: 'top', ownedBy: 'human', requireComplete: true, visit(c) {
      if (c.tags.includes(tag)) peers.push(c.id)
    } })
    if (peers.length > 1) throw conflict(`Multiple peers reserved for ${draft.messageId}`)
    const peer = peers[0] && ctx.host.getConversation(peers[0])
    if (!peer) { kv.delete(draft.messageId); return }
    const row = { ...draft, targetConversationId: peer.id, environment: { profileId: init.profileId ?? peer.profileId, nodeId: init.nodeId ?? peer.nodeId ?? 'local', cwd: init.cwd ?? peer.cwd, ...(init.model && { model: peer.model }) } }
    kv.set(row.messageId, row)
    index(row)
  }
  async function reserve(draft: ReservationDraft, init: ConversationInit, check: () => void) {
    const reservation = { draft, init, tag: `collaboration-${randomUUID()}` }
    kv.set(draft.messageId, reservation)
    await kv.flush()
    try {
      check()
      return await ctx.host.createConversation({ ...init, tags: [reservation.tag] })
    } catch (error) { restore(reservation); await kv.flush(); throw error }
  }
  async function prepare() {
    records.clear()
    byReply.clear()
    participants.clear()
    routes.clear()
    for (const { value } of entries(kv)) {
      if ('draft' in value) restore(value)
      else index(value)
    }
    await kv.flush()
  }
  async function remove(rows: Envelope[]) {
    if (!rows.length) return
    for (const row of rows) {
      kv.delete(row.messageId)
      records.delete(row.messageId)
      if (row.replyTo) byReply.get(row.replyTo)?.delete(row.messageId)
      unindex(row)
      byReply.delete(row.messageId)
    }
    await kv.flush()
    changed()
  }
  return { records, related, hasParticipant: (id: number) => participants.has(id), incoming, replies, answer, awaitingReply, waiting, corrections, superseded, resolve, save, reserve, prepare, remove, nextTime }
}
