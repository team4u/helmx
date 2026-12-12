/**
 * Generic mid-turn steer relay primitive for active `GenerationTask` runs.
 *
 * Uses only official `@earendil-works/pi-durable` public APIs (`harness.commit`, `InboxDoc`,
 * `LiveDoc`, `UserEntry`, `tx.appendEntry`, `tx.placeSubmission`) to observe and atomically
 * consume queued `steer` inputs without ending the active `live.run` or touching `followUp` / `write` items.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { copyJson } from '@earendil-works/chord/json'
import {
  InboxDoc,
  LiveDoc,
  UserEntry,
  type EntryRecord,
  type Harness,
  type InputEntry,
  type UserInput,
} from '@earendil-works/pi-durable'
import type {
  ConsumedTurnSteer,
  InputOrigin,
  QueuedTurnSteer,
  TurnSteerContentBlock,
} from '@helmx/protocol'
import { isPlainObject } from '@helmx/protocol'
import type { InboxItemShape } from './conversation-mirror.js'
import { asConversationId } from './sdk-ids.js'

/** Clone and validate multimodal user content blocks so callers never mutate internal mirrors. */
function cloneSteerContent(raw: unknown): string | ReadonlyArray<TurnSteerContentBlock> | undefined {
  if (typeof raw === 'string') return raw
  if (!Array.isArray(raw)) return undefined
  const blocks: TurnSteerContentBlock[] = []
  for (const block of raw) {
    if (!isPlainObject(block)) continue
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      blocks.push(Object.freeze({ type: 'text' as const, text: block['text'] }))
    } else if (
      block['type'] === 'image' &&
      typeof block['data'] === 'string' &&
      typeof block['mimeType'] === 'string'
    ) {
      blocks.push(
        Object.freeze({
          type: 'image' as const,
          data: block['data'],
          mimeType: block['mimeType'],
        }),
      )
    }
  }
  return Object.freeze(blocks)
}

/** Extract plain text from a steer `content` payload when no `helmx.input` text field is present. */
function extractSteerText(content: string | ReadonlyArray<TurnSteerContentBlock>): string {
  if (typeof content === 'string') return content
  return content
    .filter((block): block is Extract<TurnSteerContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

/** Convert a queued `pi.inbox` item to a read-only `QueuedTurnSteer`; returns `undefined` for non-`steer` items. */
export function toQueuedTurnSteer(
  item: InboxItemShape,
  fallbackCreatedAt: number,
): QueuedTurnSteer | undefined {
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
    if (typeof d['createdAt'] === 'number' && Number.isFinite(d['createdAt'])) {
      createdAt = d['createdAt']
    }
  }

  const content = cloneSteerContent(item.content) ?? (dataText ?? '')
  const text = dataText ?? extractSteerText(content)

  return Object.freeze({
    submissionId,
    content,
    text,
    origin,
    createdAt,
  })
}

/** Snapshot currently queued `steer` items in arrival order (excludes `followUp` and `write`). */
export function peekQueuedTurnSteers(
  inboxItems: ReadonlyArray<InboxItemShape> | undefined,
  fallbackCreatedAt: number,
): readonly QueuedTurnSteer[] {
  if (inboxItems === undefined || inboxItems.length === 0) return Object.freeze([])
  const steers: QueuedTurnSteer[] = []
  for (const item of inboxItems) {
    const steer = toQueuedTurnSteer(item, fallbackCreatedAt)
    if (steer !== undefined) steers.push(steer)
  }
  return Object.freeze(steers)
}

/** Copy `{ kind, data }` from an inbox `InputEntry` draft matching `pi-durable`'s `pickInputEntry` semantics. */
function pickInputEntryDraft(entry: InputEntry): { kind: string; data?: ReturnType<typeof copyJson> } {
  const picked = entry.data === undefined ? { kind: entry.kind } : { kind: entry.kind, data: entry.data }
  return copyJson(picked, { omitUndefinedProperties: true }) as { kind: string; data?: ReturnType<typeof copyJson> }
}

export interface ConsumeQueuedTurnSteersOptions {
  readonly harness: Harness
  readonly conversationId: number
  readonly taskId: number
  readonly submissionIds?: readonly number[]
  readonly signal?: AbortSignal
  readonly now?: () => number
}

/**
 * Atomically consume queued `steer` items from `InboxDoc` into the active `LiveDoc.run` (`taskId` match required).
 *
 * For each selected `steer` item (preserving arrival order, skipping withdrawn items, never touching `followUp` or `write`):
 * 1. Appends its durable user entry (`tx.appendEntry`), preserving `helmx.input` kind/data or falling back to `UserEntry`;
 * 2. Places the submission (`tx.placeSubmission(item.id, entry.id)`);
 * 3. Appends `item.id` to `live.run.inputs` (so `submission.wait()` and `turn_settled` settle with the active run);
 * 4. Removes the consumed item from `inbox.items`.
 */
export async function consumeQueuedTurnSteers(
  options: ConsumeQueuedTurnSteersOptions,
): Promise<readonly ConsumedTurnSteer[]> {
  if (options.signal?.aborted) return Object.freeze([])

  let idFilter: Set<number> | undefined
  if (options.submissionIds !== undefined) {
    idFilter = new Set<number>()
    for (const rawId of options.submissionIds) {
      if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0) {
        idFilter.add(rawId)
      }
    }
    if (idFilter.size === 0) return Object.freeze([])
  }

  const convId = asConversationId(options.conversationId)
  const getNow = options.now ?? Date.now

  return options.harness.commit(async (tx) => {
    if (options.signal?.aborted) return Object.freeze([])

    // All reads must precede the commit's first table write (pi-durable ReadAfterWrite rule).
    const live = await tx.doc(LiveDoc, convId)
    if (live.run === undefined || Number(live.run.taskId) !== options.taskId) {
      return Object.freeze([])
    }
    const inbox = await tx.doc(InboxDoc, convId)

    const selectedIndexes: number[] = []
    for (let i = 0; i < inbox.items.length; i += 1) {
      const item = inbox.items[i]
      if (item === undefined || item.mode !== 'steer') continue
      if (idFilter !== undefined && !idFilter.has(Number(item.id))) continue
      selectedIndexes.push(i)
    }
    if (selectedIndexes.length === 0) return Object.freeze([])

    const ts = getNow()
    const consumed: ConsumedTurnSteer[] = []

    for (const index of selectedIndexes) {
      const item = inbox.items[index]
      if (item === undefined || item.mode !== 'steer') continue
      const contentCopy = copyJson(item.content, { omitUndefinedProperties: true }) as UserInput
      const parsed = toQueuedTurnSteer(
        {
          id: Number(item.id),
          mode: item.mode,
          content: contentCopy,
          entry: item.entry as { kind?: string; data?: unknown } | undefined,
        },
        ts,
      )
      const message = { role: 'user' as const, content: contentCopy, timestamp: ts }
      let entry: EntryRecord
      if (item.entry === undefined) {
        entry = await tx.appendEntry(UserEntry, convId, { model: [message] })
      } else {
        const picked = pickInputEntryDraft(item.entry as InputEntry)
        entry = await tx.appendEntry(convId, { ...picked, model: [message] })
      }
      tx.placeSubmission(item.id, entry.id)
      live.run.inputs.push(item.id)
      live.run.first ??= entry.id

      const fallbackContent = cloneSteerContent(contentCopy) ?? ''
      consumed.push(
        Object.freeze({
          ...(parsed ?? {
            submissionId: Number(item.id),
            content: fallbackContent,
            text: extractSteerText(fallbackContent),
            origin: 'human' as const,
            createdAt: ts,
          }),
          entryId: Number(entry.id),
          timestamp: ts,
        }),
      )
    }

    // Splice removed items in descending index order so remaining followUp/write/unselected items preserve order.
    for (let i = selectedIndexes.length - 1; i >= 0; i -= 1) {
      inbox.items.splice(selectedIndexes[i]!, 1)
    }

    return Object.freeze(consumed)
  }, BACKGROUND_CONTEXT)
}
