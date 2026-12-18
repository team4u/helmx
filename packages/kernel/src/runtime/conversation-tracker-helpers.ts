/**
 * Pure snapshot-adoption, compaction-detection, and summary helpers extracted from `conversations.ts`.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Cursor, EntryQuery, EntryRecord, Harness, Page } from '@earendil-works/pi-durable'
import type { ConversationInput, ConversationStatus, ConversationSummary, TurnOutcome } from '@helmx/protocol'
import { coveredByRewind, rewindIntervalOf, type RewindInterval } from './conversation-service/input-rewind.js'
import { inputFromMeta, type HelmxInputMeta, type LiveStateShape } from './conversation-mirror.js'
import { assistantTextOfEntry, type EntryRecordLike } from './entries.js'
import { asConversationId, asEntryId, getSdkConversation, getSdkSubmission, readSdkEntryPage, scanSdkEntriesSince } from './sdk-ids.js'
import type { ConvMeta } from './store.js'

export const statusNow = (meta: ConvMeta, outcome: TurnOutcome): ConversationStatus =>
  outcome === 'failed' ? 'error' : outcome === 'aborted' ? 'idle' : meta.unread ? 'done' : 'idle'

export const isReportableRunFailure = (meta: ConvMeta, failure: LiveStateShape['runFailure']): boolean =>
  failure !== undefined && failure.reason !== 'aborted' && meta.failureAckTaskId !== failure.taskId

export const summaryKeyOf = (s: ConversationSummary): string =>
  `${s.status}|${s.doing ?? ''}|${s.pendingAskCount}|${s.lastError ?? ''}|${s.failureTaskId ?? ''}|${s.runStartedAt ?? ''}|${s.runDurationMs ?? 0}|${s.pendingAskSince ?? ''}`

export function lastErrorOf(live: LiveStateShape | undefined, redact: (text: string) => string): string | undefined {
  const failure = live?.runFailure
  if (!failure || failure.reason === 'aborted' || failure.reason === 'reset') return undefined
  const detail = typeof failure.detail === 'string' && failure.detail.trim() !== '' ? `: ${redact(failure.detail).slice(0, 400)}` : ''
  return `${failure.reason}${detail}`
}

export function latestVisibleEntryIdOf(entries: ReadonlyArray<EntryRecordLike>): number {
  const cuts: RewindInterval[] = []
  for (const raw of entries) {
    if (raw.kind !== 'helmx.rewind') continue
    const cut = rewindIntervalOf(raw)
    if (cut !== undefined) cuts.push(cut)
  }
  let latest = 0
  for (const raw of entries) {
    const numeric = Number(raw.id)
    if (!Number.isSafeInteger(numeric) || numeric <= 0 || raw.kind === 'pi.system') continue
    if (raw.kind !== 'helmx.rewind' && coveredByRewind(numeric, cuts)) continue
    if (numeric > latest) latest = numeric
  }
  return latest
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
  let cursor: Cursor | undefined
  do {
    const page = await scan(query, 8, cursor)
    for (const entry of page.items) {
      if (endsAssistantHistory(entry)) return undefined
      const text = assistantTextOfEntry(entry)
      if (text !== '') return text
    }
    cursor = page.next
  } while (cursor !== undefined)
  return undefined
}

/** During an active tool round, the latest assistant entry owns the tool slots. */
export async function readToolRoundAssistant(
  harness: Harness, conversationId: number, before: EntryRecord['id'], first?: number,
): Promise<EntryRecord | undefined> {
  const conversation = await getSdkConversation(harness, conversationId)
  if (conversation === undefined) return undefined
  const query = { order: 'descending' as const, maxEntryId: before, ...(first !== undefined ? { minEntryId: asEntryId(first) } : {}) }
  let cursor: Cursor | undefined
  do {
    const page = await conversation.entries(query, 8, cursor, BACKGROUND_CONTEXT)
    for (const entry of page.items) {
      if (endsAssistantHistory(entry)) return undefined
      if (entry.kind === 'pi.assistant') return entry
    }
    cursor = page.next
  } while (cursor !== undefined)
  return undefined
}

export function collectWindowWatermarks(entries: ReadonlyArray<EntryRecord>, initialWatermark: number, initialSeenEntryId: number) {
  let watermark = initialWatermark
  let usageWatermark = -1
  let seenEntryId = initialSeenEntryId
  for (const raw of entries) {
    const numeric = Number(raw.id)
    if (!Number.isFinite(numeric)) continue
    if (numeric > watermark) watermark = numeric
    if (numeric > usageWatermark) usageWatermark = numeric
    if (numeric > seenEntryId) seenEntryId = numeric
  }
  return { watermark, usageWatermark, seenEntryId }
}

export function extractHelmxInputMetas(entries: ReadonlyArray<EntryRecord>, minEntryId?: number): Array<HelmxInputMeta & { id: string; text: string }> {
  const metas: Array<HelmxInputMeta & { id: string; text: string }> = []
  for (const entry of entries) {
    if (minEntryId !== undefined) {
      const numeric = Number(entry.id)
      if (!Number.isFinite(numeric) || numeric < minEntryId) continue
    }
    if (entry.kind !== 'helmx.input' || entry.data === null || typeof entry.data !== 'object' || Array.isArray(entry.data)) continue
    const record = entry.data as Record<string, unknown>
    if (typeof record['id'] === 'string' && typeof record['text'] === 'string') {
      metas.push(record as unknown as HelmxInputMeta & { id: string; text: string })
    }
  }
  return metas
}

export function detectCompactionTransitions(
  entries: ReadonlyArray<EntryRecord>, prev: LiveStateShape | undefined, live: LiveStateShape | undefined, prevSeenEntryId: number,
): { nextSeenEntryId: number; finishedCompactionsToReconcile: ReadonlyArray<{ taskId: number; trigger: string; blocking: boolean }> } {
  let nextSeenEntryId = prevSeenEntryId
  let hasNewCompactionEntry = false
  for (const raw of entries) {
    const numeric = Number(raw.id)
    if (!Number.isFinite(numeric) || numeric <= prevSeenEntryId) continue
    if (numeric > nextSeenEntryId) nextSeenEntryId = numeric
    if (raw.kind === 'pi.compaction') hasNewCompactionEntry = true
  }
  const nextCompactions = live?.compactions ?? []
  const nextTaskIds = new Set(nextCompactions.map((c) => c.taskId))
  const finished = (prev?.compactions ?? []).filter((c) => !nextTaskIds.has(c.taskId))
  const shouldReconcile = finished.length > 0 && nextCompactions.length === 0 && !hasNewCompactionEntry && live?.run === undefined
  return { nextSeenEntryId, finishedCompactionsToReconcile: shouldReconcile ? finished : [] }
}

export async function loadTurnInputsSince(
  conversation: NonNullable<Awaited<ReturnType<Harness['conversation']>>>, firstEntryId: number,
): Promise<ConversationInput[]> {
  if (!Number.isSafeInteger(firstEntryId) || firstEntryId <= 0) return []
  const rawEntries: EntryRecord[] = []
  const rewindCuts: RewindInterval[] = []
  for (let cursor: unknown = undefined; ;) {
    const page = await scanSdkEntriesSince(conversation, firstEntryId, 100, cursor, BACKGROUND_CONTEXT)
    for (const raw of page.items) {
      if (raw.kind === 'pi.reset') { rawEntries.length = 0; continue }
      if (raw.kind === 'helmx.rewind') { const cut = rewindIntervalOf(raw); if (cut !== undefined) rewindCuts.push(cut); continue }
      if (raw.kind === 'helmx.input') rawEntries.push(raw)
    }
    if (page.next === undefined) break
    cursor = page.next
  }
  const active = rewindCuts.length === 0 ? rawEntries : rawEntries.filter((e) => !coveredByRewind(Number(e.id), rewindCuts))
  const out: ConversationInput[] = []
  const seen = new Set<string>()
  for (const meta of extractHelmxInputMetas(active)) {
    if (meta.id === '' || seen.has(meta.id)) continue
    seen.add(meta.id)
    out.push(inputFromMeta(meta))
  }
  return out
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
