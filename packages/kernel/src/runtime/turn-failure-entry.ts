import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { LiveDoc, type Cursor, type EntryRecord, type Harness } from '@earendil-works/pi-durable'
import { TURN_FAILURE_ENTRY_KIND, type TurnFailureEntryData } from '@helmx/protocol'
import { isQuietRun } from './conversation-service/turn-admission.js'
import type { LiveStateShape } from './conversation-mirror.js'
import { asConversationId, asEntryId } from './sdk-ids.js'

type RunFailure = NonNullable<LiveStateShape['runFailure']>
const MAX_FAILURE_DETAIL_CHARS = 4_096

export function representsTurnFailure(entry: EntryRecord, failure: RunFailure): boolean {
  if (entry.kind === TURN_FAILURE_ENTRY_KIND) {
    const data = entry.data as { taskId?: unknown } | undefined
    return data?.taskId === failure.taskId
  }
  return entry.kind === 'pi.assistant' && entry.byTaskId === failure.taskId && failure.reason === 'model_error' &&
    entry.model?.some((message) => message.role === 'assistant' && message.stopReason === 'error' && message.errorMessage === failure.detail) === true
}

export async function persistTurnFailureEntry(
  harness: Harness, id: number, failure: RunFailure, redact: (text: string) => string, isCurrent: () => boolean,
): Promise<void> {
  const convId = asConversationId(id)
  const detail = typeof failure.detail === 'string' ? redact(failure.detail).trim().slice(0, MAX_FAILURE_DETAIL_CHARS) : ''
  await harness.commit(async (tx) => {
    if (!isCurrent() || !(await tx.conversation(convId))) return
    const live = await tx.doc(LiveDoc, convId)
    // The summary carries the retry action. An internal failure has no public timeline entry.
    if (live.runFailure?.taskId !== failure.taskId || await isQuietRun(tx, live.runFailure)) return
    // Task and entry IDs share a sequence. The failure cannot precede the task that recorded it.
    const query = { conversationId: convId, minEntryId: asEntryId(failure.taskId), order: 'descending' as const }
    for (let cursor: Cursor | undefined; ;) {
      const page = await tx.scanEntries(query, 32, cursor)
      if (page.items.some((entry) => representsTurnFailure(entry, failure))) return
      if (page.next === undefined) break
      cursor = page.next
    }
    if (!isCurrent()) return
    await tx.appendEntry(convId, {
      kind: TURN_FAILURE_ENTRY_KIND,
      data: { taskId: failure.taskId, reason: failure.reason, ...(detail !== '' ? { detail } : {}), createdAt: Date.now() } satisfies TurnFailureEntryData,
    })
  }, BACKGROUND_CONTEXT)
}
