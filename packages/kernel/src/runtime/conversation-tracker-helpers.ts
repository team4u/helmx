/**
 * Pure snapshot-adoption, compaction-detection, and summary helpers extracted from `conversations.ts`.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Conversation, Cursor, EntryQuery, EntryRecord, Harness, Page } from '@earendil-works/pi-durable'
import type { ConversationInput, ConversationStatus, ConversationSummary, TurnOutcome } from '@helmx/protocol'
import { collectRewind, coveredByRewind, historyPages, rewindIntervalOf, type RewindInterval } from './conversation-pagination.js'
import { inputOf, type LiveStateShape } from './conversation-mirror.js'
import { assistantTextOfEntry } from './entries.js'
import { asConversationId, asEntryId, getSdkConversation, getSdkSubmission, readSdkEntryPage, scanSdkEntriesSince } from './sdk-ids.js'
import type { ConvMeta } from './store.js'

export const statusNow = (meta: ConvMeta, outcome: TurnOutcome): ConversationStatus =>
  outcome === 'failed' ? 'error' : outcome === 'aborted' ? 'idle' : meta.unread ? 'done' : 'idle'

export const isReportableRunFailure = (meta: Pick<ConvMeta, 'failureAckTaskId'>, failure: LiveStateShape['runFailure']): boolean =>
  failure !== undefined && failure.reason !== 'aborted' && meta.failureAckTaskId !== failure.taskId

export const summaryKeyOf = (s: ConversationSummary): string =>
  `${s.status}|${s.quiet ?? false}|${s.doing ?? ''}|${s.pendingAskCount}|${s.lastError ?? ''}|${s.failureTaskId ?? ''}|${s.runSubmissionIds ?? ''}|${s.runStartedAt ?? ''}|${s.runDurationMs ?? 0}|${s.pendingAskSince ?? ''}`

export function lastErrorOf(live: LiveStateShape | undefined, redact: (text: string) => string): string | undefined {
  const failure = live?.runFailure
  if (!failure || failure.reason === 'aborted' || failure.reason === 'reset') return undefined
  const detail = typeof failure.detail === 'string' && failure.detail.trim() !== '' ? `: ${redact(failure.detail).slice(0, 400)}` : ''
  return `${failure.reason}${detail}`
}

/** A rewind marker is itself visible and strictly newer than everything it hides. */
export function windowWatermarks(entries: readonly EntryRecord[], previous: number, descending = false) {
  let latestVisible = 0, latest = -1, newCompaction = false
  for (const entry of entries) {
    if (entry.kind === 'helmx.rewind') rewindIntervalOf(entry)
    if (!Number.isFinite(entry.id)) continue
    latest = Math.max(latest, entry.id)
    if (entry.kind === 'pi.compaction' && entry.id > previous) newCompaction = true
    if (entry.kind === 'pi.system' || !Number.isSafeInteger(entry.id) || entry.id <= latestVisible) continue
    latestVisible = entry.id
    if (descending) break
  }
  return { latestVisible, latest, newCompaction }
}

export const endsAssistantHistory = (entry: EntryRecord): boolean => entry.kind === 'helmx.rewind' || entry.kind === 'pi.reset'

export async function readLatestAssistantText(
  scan: (query: Omit<EntryQuery, 'conversationId'>, limit: number, cursor: Cursor | undefined) => Promise<Page<EntryRecord, Cursor>>,
  bounds?: { minEntryId: number; maxEntryId: number },
): Promise<string | undefined> {
  const query = {
    order: 'descending' as const,
    ...(bounds !== undefined ? { minEntryId: asEntryId(bounds.minEntryId), maxEntryId: asEntryId(bounds.maxEntryId) } : {}),
  }
  return readAssistant(cursor => scan(query, 8, cursor), entry => assistantTextOfEntry(entry) || undefined)
}

async function readAssistant<T>(
  read: (cursor?: Cursor) => Promise<Page<EntryRecord, Cursor>>, select: (entry: EntryRecord) => T | undefined,
): Promise<T | undefined> {
  for await (const entries of historyPages(read)) {
    for (const entry of entries) {
      if (endsAssistantHistory(entry)) return undefined
      const value = select(entry)
      if (value !== undefined) return value
    }
  }
  return undefined
}

/** During an active tool round, the latest assistant entry owns the tool slots. */
export async function readToolRoundAssistant(
  harness: Harness, conversationId: number, before: EntryRecord['id'], first?: number,
): Promise<EntryRecord | undefined> {
  const conversation = await getSdkConversation(harness, conversationId)
  if (conversation === undefined) return undefined
  const query = { order: 'descending' as const, maxEntryId: before, ...(first !== undefined ? { minEntryId: asEntryId(first) } : {}) }
  return readAssistant(cursor => conversation.entries(query, 8, cursor, BACKGROUND_CONTEXT), entry =>
    entry.kind === 'pi.assistant' ? entry : undefined,
  )
}

export function* inputsOf(entries: readonly EntryRecord[], minEntryId?: number) {
  for (const entry of entries) {
    if (minEntryId !== undefined && (!Number.isFinite(entry.id) || entry.id < minEntryId)) continue
    const input = inputOf(entry)
    if (input) yield input
  }
}

export async function loadTurnInputsSince(
  conversation: Pick<Conversation, 'entries'>, firstEntryId: number,
): Promise<ConversationInput[]> {
  if (!Number.isSafeInteger(firstEntryId) || firstEntryId <= 0) return []
  const rawEntries: EntryRecord[] = []
  const rewindCuts: RewindInterval[] = []
  for await (const entries of historyPages(cursor => scanSdkEntriesSince(conversation, firstEntryId, 100, cursor))) {
    for (const raw of entries) {
      if (raw.kind === 'pi.reset') rawEntries.length = 0
      else if (raw.kind === 'helmx.input') rawEntries.push(raw)
      else collectRewind(raw, rewindCuts)
    }
  }
  const active = rewindCuts.length === 0 ? rawEntries : rawEntries.filter((e) => !coveredByRewind(Number(e.id), rewindCuts))
  const inputs = new Map<string, ConversationInput>()
  for (const input of inputsOf(active)) {
    if (input.id && !inputs.has(input.id)) inputs.set(input.id, input)
  }
  return [...inputs.values()]
}

export async function loadRunInputEntriesFromSdk(
  harness: Harness, id: number, submissionIds: readonly number[],
): Promise<{ entries: EntryRecord[]; pairs: Array<{ submissionId: number; requestId: string }>; hasContinueSubmission: boolean }> {
  if (submissionIds.length === 0) return { entries: [], pairs: [], hasContinueSubmission: false }
  const conversation = await getSdkConversation(harness, id, BACKGROUND_CONTEXT)
  if (!conversation) return { entries: [], pairs: [], hasContinueSubmission: false }
  const entries: EntryRecord[] = []
  const pairs: Array<{ submissionId: number; requestId: string }> = []
  let hasContinueSubmission = false
  for (const submissionId of submissionIds) {
    const submission = await getSdkSubmission(harness, submissionId, BACKGROUND_CONTEXT)
    if (!submission) continue
    const record = await submission.status(BACKGROUND_CONTEXT)
    if (record.conversationId !== asConversationId(id)) continue
    if (record.type === 'continue') hasContinueSubmission = true
    const entryId = 'entry' in record ? record.entry : undefined
    if (entryId !== undefined) {
      const raw = (await readSdkEntryPage(conversation, entryId, BACKGROUND_CONTEXT)).items[0]
      if (raw !== undefined) entries.push(raw)
    }
    if (record.requestId !== undefined) pairs.push({ submissionId, requestId: record.requestId })
  }
  return { entries, pairs, hasContinueSubmission }
}
