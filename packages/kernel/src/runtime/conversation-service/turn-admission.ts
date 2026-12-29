import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { defineDoc, InboxDoc, LiveDoc, type Cursor, type InboxState, type LiveRun, type Tx } from '@earendil-works/pi-durable'
import { isPlainObject } from '@helmx/protocol'
import { asConversationId, requireSdkConversation } from '../sdk-ids.js'
import type { ConversationCtx } from './ctx.js'

// The SDK places all queued steers and follow-ups together. Keep internal submissions
// outside that selection until an idle boundary, with the original submission IDs.
export const QuietInbox = defineDoc<InboxState>({
  kind: 'helmx.quiet-inbox', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ items: [] }), checkpointWhen: value => !value.items.length,
})

export async function dispatchQuietInbox(ctx: ConversationCtx, id: number) {
  if (!ctx.quietPending.has(id) || ctx.isClosed() || !ctx.exists(id)) return
  const conversation = await requireSdkConversation(ctx.harness, id)
  if (!ctx.exists(id)) return
  const cid = asConversationId(id)
  await ctx.tracker.withObservation(id, () => conversation.commit(async tx => {
    const live = await tx.doc(LiveDoc, cid)
    if (live.run || live.runFailure || live.compactions?.length || !ctx.exists(id)) return
    const inbox = await tx.doc(InboxDoc, cid)
    if (inbox.items.length) return
    const pending = await tx.doc(QuietInbox, cid)
    for (const item of pending.items.splice(0)) {
      const submission = await tx.submission(item.id)
      if (submission?.status !== 'queued' || !submission.requestId) continue
      inbox.items.push(item)
      ctx.tracker.bindSubmission(id, submission.requestId, item.id)
    }
    if (inbox.items.length) await conversation.admit(tx, { type: 'continue' })
    ctx.quietPending.delete(id)
  }, BACKGROUND_CONTEXT))
}

/** Inspect the durable run in the admission transaction. The observer can still describe
 * the previous run, and a continuation owns the original first entry. */
export async function isQuietRun(tx: Tx, run: Pick<LiveRun, 'first'> | undefined) {
  if (!run) return false
  let first = run.first && await tx.entry(run.first)
  if (first && first.kind !== 'helmx.input' && first.kind !== 'pi.user' && run.first) {
    // A queued write (e.g. compaction) can precede the first input. On retry the
    // only submission may be a continue, so use the preserved entry range.
    const query = { conversationId: first.conversationId, minEntryId: run.first, order: 'ascending' as const }
    for (let cursor: Cursor | undefined; ;) {
      const page = await tx.scanEntries(query, 16, cursor)
      first = page.items.find(row => row.kind === 'helmx.input' || row.kind === 'pi.user')
      if (first || !page.next) break
      cursor = page.next
    }
  }
  return first?.kind === 'helmx.input' && isPlainObject(first.data) && first.data.origin === 'agent' && first.data.quiet === true
}
