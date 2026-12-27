/**
 * Mid-turn steer relay primitive for active `GenerationTask` runs using official pi-durable APIs.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { copyJson } from '@earendil-works/chord/json'
import { InboxDoc, LiveDoc, UserEntry, type Harness, type InputEntry, type UserInput } from '@earendil-works/pi-durable'
import { isPlainObject, type ConsumedTurnSteer, type InputOrigin, type QueuedTurnSteer, type TurnSteerContentBlock } from '@helmx/protocol'
import type { InboxItemShape } from './conversation-mirror.js'
import { asConversationId } from './sdk-ids.js'

function cloneSteerContent(raw: unknown): string | ReadonlyArray<TurnSteerContentBlock> | undefined {
  if (typeof raw === 'string') return raw
  if (!Array.isArray(raw)) return undefined
  const blocks: TurnSteerContentBlock[] = []
  for (const block of raw) {
    if (!isPlainObject(block)) continue
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      blocks.push(Object.freeze({ type: 'text' as const, text: block['text'] }))
    } else if (block['type'] === 'image' && typeof block['data'] === 'string' && typeof block['mimeType'] === 'string') {
      blocks.push(Object.freeze({ type: 'image' as const, data: block['data'], mimeType: block['mimeType'] }))
    }
  }
  return Object.freeze(blocks)
}

function extractSteerText(content: string | ReadonlyArray<TurnSteerContentBlock>): string {
  if (typeof content === 'string') return content
  return content
    .filter((b): b is Extract<TurnSteerContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
}

export function toQueuedTurnSteer(item: InboxItemShape, fallbackCreatedAt: number): QueuedTurnSteer | undefined {
  if (item.mode !== 'steer') return undefined
  const submissionId = Number(item.id)
  if (!Number.isSafeInteger(submissionId) || submissionId <= 0) return undefined
  let dataText: string | undefined
  let origin: InputOrigin = 'human'
  let createdAt = fallbackCreatedAt
  if (item.entry?.kind === 'helmx.input' && isPlainObject(item.entry.data)) {
    const d = item.entry.data
    if (typeof d['text'] === 'string') dataText = d['text']
    if (d['origin'] === 'agent' || d['origin'] === 'trigger') origin = d['origin']
    if (typeof d['createdAt'] === 'number' && Number.isFinite(d['createdAt'])) createdAt = d['createdAt']
  }
  const content = cloneSteerContent(item.content) ?? (dataText ?? '')
  return Object.freeze({ submissionId, content, text: dataText ?? extractSteerText(content), origin, createdAt })
}

export function peekQueuedTurnSteers(
  inboxItems: ReadonlyArray<InboxItemShape> | undefined, fallbackCreatedAt: number,
): readonly QueuedTurnSteer[] {
  if (!inboxItems?.length) return Object.freeze([])
  const steers: QueuedTurnSteer[] = []
  for (const item of inboxItems) {
    const steer = toQueuedTurnSteer(item, fallbackCreatedAt)
    if (steer !== undefined) steers.push(steer)
  }
  return Object.freeze(steers)
}

export interface ConsumeQueuedTurnSteersOptions {
  readonly harness: Harness
  readonly conversationId: number
  readonly taskId: number
  readonly submissionIds?: readonly number[]
  readonly signal?: AbortSignal
  readonly now?: () => number
}

export async function consumeQueuedTurnSteers(options: ConsumeQueuedTurnSteersOptions): Promise<readonly ConsumedTurnSteer[]> {
  if (options.signal?.aborted) return Object.freeze([])
  let idFilter: Set<number> | undefined
  if (options.submissionIds !== undefined) {
    idFilter = new Set(options.submissionIds.filter((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0))
    if (idFilter.size === 0) return Object.freeze([])
  }
  const convId = asConversationId(options.conversationId)
  const getNow = options.now ?? Date.now

  return options.harness.commit(async (tx) => {
    if (options.signal?.aborted) return Object.freeze([])
    const live = await tx.doc(LiveDoc, convId)
    if (live.run === undefined || Number(live.run.taskId) !== options.taskId) return Object.freeze([])
    const inbox = await tx.doc(InboxDoc, convId)

    const selectedIndexes: number[] = []
    for (let i = 0; i < inbox.items.length; i += 1) {
      const item = inbox.items[i]
      if (item?.mode !== 'steer') continue
      if (idFilter !== undefined && !idFilter.has(Number(item.id))) continue
      selectedIndexes.push(i)
    }
    if (selectedIndexes.length === 0) return Object.freeze([])

    const ts = getNow()
    const consumed: ConsumedTurnSteer[] = []
    for (const index of selectedIndexes) {
      const item = inbox.items[index]
      if (item?.mode !== 'steer') continue
      const contentCopy = copyJson(item.content, { omitUndefinedProperties: true }) as UserInput
      const parsed = toQueuedTurnSteer(
        { id: Number(item.id), mode: item.mode, content: contentCopy, entry: item.entry as { kind?: string; data?: unknown } | undefined },
        ts,
      )
      const message = { role: 'user' as const, content: contentCopy, timestamp: ts }
      // An unanswered submission has no answer ID. Record the SDK owner while it is still known.
      const draft = item.entry as InputEntry | undefined
      const data = draft?.kind === 'helmx.input' && live.run.first && isPlainObject(draft.data)
        ? { ...draft.data, steeredInto: live.run.first } : draft?.data
      const entry = draft === undefined
        ? await tx.appendEntry(UserEntry, convId, { model: [message] })
        : await tx.appendEntry(convId, { kind: draft.kind, model: [message],
            ...(data !== undefined ? { data: copyJson(data, { omitUndefinedProperties: true }) } : {}) })
      tx.placeSubmission(item.id, entry.id)
      live.run.inputs.push(item.id)
      live.run.first ??= entry.id
      const fallbackContent = cloneSteerContent(contentCopy) ?? ''
      consumed.push(Object.freeze({
        ...(parsed ?? { submissionId: Number(item.id), content: fallbackContent, text: extractSteerText(fallbackContent), origin: 'human' as const, createdAt: ts }),
        entryId: entry.id, timestamp: ts,
      }))
    }
    for (let i = selectedIndexes.length - 1; i >= 0; i -= 1) inbox.items.splice(selectedIndexes[i]!, 1)
    return Object.freeze(consumed)
  }, BACKGROUND_CONTEXT)
}
