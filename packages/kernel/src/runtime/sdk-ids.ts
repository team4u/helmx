/**
 * Typed adapter boundary for `@earendil-works/pi-durable` branded IDs, cursors, views, and queries.
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { ModelThinkingLevel } from '@earendil-works/pi-ai'
import type {
  Conversation, ConversationId, ConversationRecord, ConversationView, Cursor, EntryId, EntryRecord,
  Harness, Observation, Observer, Page, Storage, Submission, SubmissionId, SubmissionRecord, TaskId,
} from '@earendil-works/pi-durable'
import { HelmxError, MODEL_THINKING_LEVELS, isPlainObject } from '@helmx/protocol'

const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(MODEL_THINKING_LEVELS)
const LIVE_SDK_TASK_STATUSES = ['pending', 'running', 'waiting', 'sleeping', 'completing'] as const

export const asConversationId = (id: number): ConversationId => id as ConversationId
export const asEntryId = (id: number): EntryId => id as EntryId
export const asSubmissionId = (id: number): SubmissionId => id as SubmissionId

function asSdkCursor(cursor: unknown): Cursor | undefined {
  if (cursor === undefined) return undefined
  if (!isPlainObject(cursor)) throw new HelmxError('validation_error', 'pagination cursor must be a plain object', 400)
  return cursor as Cursor
}

export function asSdkThinkingLevel(level: string | undefined): ModelThinkingLevel | undefined {
  if (level === undefined || level === '') return undefined
  if (!THINKING_LEVEL_SET.has(level)) {
    throw new HelmxError('validation_error', `invalid thinkingLevel '${level}'; valid values: ${MODEL_THINKING_LEVELS.join(' | ')}`, 400)
  }
  return level as ModelThinkingLevel
}

export const getSdkConversation = (harness: Pick<Harness, 'conversation'>, id: number, ctx: Context = BACKGROUND_CONTEXT): Promise<Conversation | undefined> =>
  harness.conversation(asConversationId(id), ctx)

export async function requireSdkConversation(harness: Pick<Harness, 'conversation'>, id: number, ctx = BACKGROUND_CONTEXT): Promise<Conversation> {
  const conversation = await getSdkConversation(harness, id, ctx)
  if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
  return conversation
}

export const getSdkSubmission = (harness: Pick<Harness, 'submission'>, id: number, ctx: Context = BACKGROUND_CONTEXT): Promise<Submission | undefined> =>
  harness.submission(asSubmissionId(id), ctx)

export const getSdkTask = <R = unknown>(harness: Pick<Harness, 'getTask'>, id: number, ctx: Context = BACKGROUND_CONTEXT) =>
  harness.getTask(id as TaskId<R>, ctx)

export const observeSdkConversation = (
  harness: Pick<Harness, 'observeConversation'>, id: number, observer: Observer<ConversationView>, ctx: Context = BACKGROUND_CONTEXT,
): Promise<Observation<ConversationView>> => harness.observeConversation(asConversationId(id), observer, ctx, { min: 1, max: 1 })

// The insert op carries the entire append even when the same revision trims the window.
export function appendedSdkEntries(ops: Extract<Parameters<Observer<ConversationView>['advance']>[0], { kind: 'value' }>['ops']): readonly EntryRecord[] {
  for (const op of ops) {
    if (op[0] === 'p' && op[1].length === 1 && op[1][0] === 'entries' && op[3] === 0) {
      return op[4] as unknown as readonly EntryRecord[]
    }
  }
  return []
}

export function readSdkEntryPage(
  conversation: Pick<Conversation, 'entries'>, entryId: number, ctx: Context = BACKGROUND_CONTEXT,
): Promise<Page<EntryRecord, Cursor>> {
  const target = asEntryId(entryId)
  return conversation.entries({ minEntryId: target, maxEntryId: target, order: 'ascending' }, 1, undefined, ctx)
}

export const scanSdkEntries = (
  conversation: Pick<Conversation, 'entries'>, order: 'ascending' | 'descending', limit: number, cursor: unknown, ctx: Context = BACKGROUND_CONTEXT,
): Promise<Page<EntryRecord, Cursor>> => conversation.entries({ order }, limit, asSdkCursor(cursor), ctx)

export const scanSdkEntriesSince = (
  conversation: Pick<Conversation, 'entries'>, minEntryId: number, limit: number, cursor: unknown, ctx: Context = BACKGROUND_CONTEXT,
): Promise<Page<EntryRecord, Cursor>> => conversation.entries({ minEntryId: asEntryId(minEntryId), order: 'ascending' }, limit, asSdkCursor(cursor), ctx)

export const scanSdkConversations = (
  storage: Pick<Storage, 'scanConversations'>, limit: number, cursor: unknown, ctx: Context = BACKGROUND_CONTEXT,
): Promise<Page<ConversationRecord, Cursor>> => storage.scanConversations({}, limit, asSdkCursor(cursor), ctx)

export async function hasSdkLiveTasks(
  storage: Pick<Storage, 'scanTasks'>, conversationId: number, ctx: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
  const sdkConvId = asConversationId(conversationId)
  for (const status of LIVE_SDK_TASK_STATUSES) {
    const page = await storage.scanTasks({ conversationId: sdkConvId, status }, 1, undefined, ctx)
    if (page.items.length > 0) return true
  }
  return false
}

export const isSdkInputSubmissionFor = (
  record: SubmissionRecord, conversationId: number, submissionId: number,
): record is Extract<SubmissionRecord, { type: 'input' }> =>
  record.type === 'input' && String(record.conversationId) === String(conversationId) && String(record.id) === String(submissionId)

export const isSdkTurnSubmissionFor = (
  record: SubmissionRecord, conversationId: number, submissionId: number,
): record is Extract<SubmissionRecord, { type: 'input' | 'continue' }> =>
  (record.type === 'input' || record.type === 'continue') &&
  String(record.conversationId) === String(conversationId) &&
  String(record.id) === String(submissionId)
