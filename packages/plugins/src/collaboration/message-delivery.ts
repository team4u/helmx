import { HelmxError, omitUndefined, type ConversationSubmissionInfo, type ConversationSummary, type HelmxPluginContext } from '@helmx/protocol'
import { guard, guardMessage, guardParticipant } from './access.js'
import { isAwaitingAnswer } from '../conversation-state.js'
import { compactOneLine } from '../search-utils.js'
import type { MessageDirectory } from './message-scope.js'
import { conflict, diagnostic, isReply, keyOf, route, type Envelope, type MessageStore } from './message-store.js'
import { assertAvailable, assertOnline, deliverToPeer, scopeChanged } from './message-target.js'

export const inputKey = (row: Envelope) => `collaboration:message:${row.messageId}`
const review = 'Quiet review. Check requirements and evidence with builtin:collaboration.messages. Correct privately with append. For a verified result, give one user-facing final answer directly. Keep private work out of that answer. For a concrete user decision on a blocker use builtin:collaboration.publish_reply with messageIds and needsUser=true. Never repeat an existing ask or quote internal reports.'
const update = 'Use this report for the current request. Verify the latest requirements and evidence with builtin:collaboration.messages. Keep internal details private. Never repeat an existing ask.'
function body(row: Envelope, replyGuidance: string) {
  const actor = row.sentByConversationId ? `#${row.sentByConversationId} on behalf of #${row.sourceConversationId}` : `#${row.sourceConversationId}`
  const guidance = row.requireReply ? `Reply via collaboration_send with replyTo=${row.messageId}, intent=result and verified evidence, or intent=blocked for a concrete obstacle.` : 'No reply required.'
  return `[${row.intent} from ${actor}, message ${row.messageId}${row.replyTo ? ` re ${row.replyTo}` : ''}]\n${row.text}\n\n${isReply(row) ? replyGuidance : guidance}`
}

export type Delivery = ReturnType<typeof createDelivery>
export function createDelivery(ctx: HelmxPluginContext, store: MessageStore, directory: MessageDirectory) {
  const { host } = ctx
  function guardDelivery(row: Envelope) {
    const check = guardMessage(ctx, row, 'send')
    const source = guardParticipant(ctx, row.sourceConversationId, row.sourceScope, 'send')
    const target = guard(ctx, [row.targetConversationId, 'send'], [row.targetConversationId, 'run'])
    const anchor = row.replyTo && guardMessage(ctx, store.resolve(row.replyTo))
    return () => { check(); source(); target(); if (anchor) anchor() }
  }
  const lookup = (row: Envelope) => host.withDelegation(row.delegation, async () => {
    if (!row.inputId || !directory.get(row.targetConversationId)) return
    const read = guardMessage(ctx, row)
    const result = await host.getConversationSubmission(row.targetConversationId, row.inputId)
    read()
    return result
  })
  async function confirm(row: Envelope, sub?: ConversationSubmissionInfo) {
    const submission = sub ?? await lookup(row)
    if (!submission) return false
    host.withDelegation(row.delegation, () => guardMessage(ctx, row))
    const delivery = submission.unplaced ? 'withdrawn' : submission.status === 'queued' ? 'queued' : 'delivered'
    const ended = !submission.unplaced && (submission.status === 'done' || submission.status === 'unanswered')
    if (row.delivery === delivery && (!ended || row.endedAt) && !row.error) return true
    row.delivery = delivery
    row.submissionId = submission.id
    if (ended) row.endedAt ??= Date.now()
    delete row.error
    delete row.options
    delete row.creation
    await store.save(row)
    return true
  }
  async function supersededAtAdmission(owner: Envelope) {
    for (const append of store.corrections(owner)) {
      // Placement notifications can still be queued behind this write, or the original receipt lookup failed.
      if (append.inputId && (append.delivery === 'queued' || append.delivery === 'failed')) await confirm(append)
      if (append.delivery === 'delivered') return true
    }
    return false
  }
  async function submit(rows: Envelope[], check: () => void, steerReply = false) {
    const row = rows[0]!
    const guards = rows.map(item => {
      const verify = host.withDelegation(item.delegation, () => guardDelivery(item))
      return () => host.withDelegation(item.delegation, verify)
    })
    const id = row.targetConversationId
    const quiet = isReply(row) && !steerReply
    const target = host.getConversation(id)
    assertOnline(ctx, target.nodeId ?? 'local')
    const batch = rows.length > 1
    const messageIds = rows.map(r => r.messageId)
    const requestId = batch ? `collaboration:batch:${keyOf(id, messageIds)}` : inputKey(row)
    const meta = batch ? { renderer: 'collaboration:batch', messageIds } : {
      renderer: 'collaboration:message', ...route(row), requireReply: row.requireReply,
      ...(!isReply(row) && { summary: compactOneLine(row.title ?? row.text, 120) }),
    }
    const guidance = steerReply ? update : review
    const text = batch ? `${guidance}\n${JSON.stringify(rows.map(r => ({ ...route(r), text: compactOneLine(r.text, 300) })))}` : body(row, guidance)
    // Keep the decision with this admission attempt, even if its receipt is recovered after another append.
    // A retry without a receipt gets a fresh decision. Readers still require confirmed placement.
    for (const item of rows) {
      if (item.intent !== 'result') continue
      const owner = store.resolve(item.replyTo!)
      if (await supersededAtAdmission(owner)) item.supersededAtAdmission = true
      else delete item.supersededAtAdmission
    }
    for (const item of rows) {
      item.inputId = requestId
      item.delivery = 'pending'
      delete item.error
    }
    // The exact batch membership must survive a crash between admission and the receipt read.
    await store.save(...rows)
    const checkCommit = (): undefined => {
      check()
      for (const verify of guards) verify()
    }
    checkCommit()
    try {
      await deliverToPeer(host, target, text, {
        ...omitUndefined({ attachments: row.attachments, references: row.references, model: row.options?.nextTurnModel, thinkingLevel: row.options?.nextTurnThinkingLevel }),
        requestId, meta, ...(quiet ? { quiet: true, whenBusy: 'reject' as const } : { quietCompletion: true, whenBusy: row.options?.whenBusy }),
        ...(!row.creation && { preserveTitle: true }), assertBeforeCommit: checkCommit,
      })
    } catch (error) {
      const admitted = await lookup(row)
      if (!admitted) throw error
      for (const item of rows) await confirm(item, admitted)
      return
    }
    const sub = await lookup(row)
    if (!sub) throw conflict(`Missing receipt for ${requestId}`)
    for (const item of rows) await confirm(item, sub)
  }
  function currentRequest(row: Envelope) {
    const request = store.resolve(row.replyTo!)
    if (request.replyConversationId === row.targetConversationId && request.handoffVersion === row.replyVersion &&
        !request.stoppedWaiting && store.answer(request) === row) return request
  }
  function canSteer(request: Envelope, target: ConversationSummary) {
    return target.status === 'working' && !target.quiet && request.sourceConversationId === target.id &&
      request.handoffVersion === 0 && request.sourceSubmissionId !== undefined &&
      target.runSubmissionIds?.includes(request.sourceSubmissionId) && !store.superseded(request)
  }
  async function flush(id: number) {
    const pending: Envelope[] = []
    // Select a single audience for the entire batch, even if a receipt lookup spans a turn boundary.
    const target = directory.get(id)
    const steer = target?.status === 'working'
    for (const row of store.incoming(id)) {
      if (!isReply(row) || row.delivery !== 'pending' || row.needsFiles || row.options?.attachments?.length && !row.attachments) continue
      try {
        host.withDelegation(row.delegation, () => guardMessage(ctx, row))
        if (row.inputId && await confirm(row)) continue
        const request = currentRequest(row)
        if (!request) { row.delivery = 'stored'; await store.save(row); continue }
        // Copies and references belong to this recipient. A new recipient needs a fresh, explicitly addressed reply.
        if ((row.attachments?.length || row.references?.length) && !directory.get(id)) {
          row.delivery = 'stored'
          row.error = 'Recipient deleted. Delivery cannot be confirmed and shared materials cannot be redirected.'
          await store.save(row)
          continue
        }
        if (!directory.allowed(id, row.targetScope) || !directory.visible(row)) throw scopeChanged()
        const sender = directory.get(row.sourceConversationId)
        if (!target || isAwaitingAnswer(target) || (sender && isAwaitingAnswer(sender))) continue
        if (steer && !canSteer(request, target)) continue
        host.withDelegation(row.delegation, () => guardDelivery(row))
        if (row.attachments?.length || row.references?.length) {
          if (!pending.length) pending.push(row)
          break
        }
        pending.push(row)
        if (pending.length === 16) break
      } catch (error) {
        const reason = diagnostic(ctx, error)
        if (row.error !== reason) { row.error = reason; await store.save(row) }
      }
    }
    if (!pending.length) return
    try {
      await host.withDelegation(pending[0]!.delegation, () => submit(pending, () => {
        const current = host.getConversation(id)
        assertAvailable(current, !steer)
        for (const row of pending) {
          const request = currentRequest(row)
          if (!request || !directory.allowed(id, row.targetScope) || !directory.visible(row)) throw scopeChanged()
          if (steer && !canSteer(request, current)) throw new HelmxError('conversation_busy', 'The originating turn changed', 409)
          const sender = directory.get(row.sourceConversationId)
          if (sender && isAwaitingAnswer(sender)) throw new HelmxError('ask_pending', 'Await the existing approval', 409)
        }
      }, steer))
    } catch (error) {
      if (error instanceof HelmxError && ['conversation_busy', 'ask_pending', 'state_seq_conflict'].includes(error.code)) return
      for (const row of pending) row.error = diagnostic(ctx, error)
      await store.save(...pending)
    }
  }
  return { confirm, submit, flush, lookup, guardDelivery }
}
