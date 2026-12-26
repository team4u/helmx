/**
 * Conversation input pipeline (`submitDurableInput`, `submitInput`, `continueConversation`)
 * and history rewind/rewrite engine (`collectRewindIntervals`, `rewindIntervalOf`, `coveredByRewind`).
 */
import { randomUUID } from 'node:crypto'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { copyJson, type JsonRepresentation } from '@earendil-works/chord/json'
import {
  InboxDoc, LiveDoc, configure, type AgentChange, type Conversation, type Cursor, type EntryId, type EntryRecord, type Harness, type InboxItem,
  type Submission, type SubmissionId, type Tx, type UserInput,
} from '@earendil-works/pi-durable'
import { FileNotFoundError } from '@helmx/env-io'
import {
  HelmxError, PROMPT_MODEL_SCOPES, deriveConversationTitle, formatSkillFilesIndex, isPlainObject,
  parseLeadingSkillInvocations, redactJsonValue, type ArtifactMetadata, type ContextReference,
  type ConversationAttachmentRef, type ConversationInput, type ConversationInputAdmission, type ConversationInputChannel,
  type ConversationSubmissionAccepted, type ConversationPatch,
  type GuardedMutationExpectation, type InputOrigin, type PromptModelScope, type WhenBusy, type WhenPendingAsk,
} from '@helmx/protocol'
import { contextReferencesViolation, conversationInputViolation } from '../../shared/conversation-shape.js'
import { assertReferenceProviders, redactAndDedupeContextReferences, resolveContextReferencesBlock } from '../context-references.js'
import { requireConv } from '../conversation-require.js'
import { assertConversationExpectedStateSeq } from '../guards/conversation-guards.js'
import { loadTurnInputsSince } from '../conversation-tracker-helpers.js'
import { asConversationId, asEntryId, requireSdkConversation, getSdkSubmission } from '../sdk-ids.js'
import type { ConvMeta } from '../store.js'
import { abortConversation, buildAttachmentContent, resolveAuthorizedAttachments, type PromptContent } from './attachments-submissions.js'
import type { ConversationCtx } from './ctx.js'
import { applyRuntimeModelOverride, assertRuntimeModelAvailable, resolveEffectiveModelDetails, updateConversationConfiguration, validateThinkingLevelStr } from './profile-lifecycle.js'

export const MAX_INPUT_ENTRY_BYTES = 1024 * 1024
// Allow an inlined image at the artifact size limit, including its base64 encoding.
export const MAX_INPUT_BYTES = 24 * 1024 * 1024
export const MAX_QUEUED_INPUT_BYTES = 32 * 1024 * 1024
export const MAX_QUEUED_INPUTS = 32

export interface SubmitInputOptions {
  origin?: InputOrigin
  whenBusy?: WhenBusy
  whenPendingAsk?: WhenPendingAsk
  preserveRejectPolicies?: boolean
  whenIdle?: 'reject'
  meta?: Record<string, unknown>
  attachments?: string[]
  references?: ContextReference[]
  replaceFromEntryId?: number
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
  requestId?: string
  mutationGuard?: GuardedMutationExpectation
  channel?: ConversationInputChannel
  assertBeforeCommit?: () => void
  expectedStateSeq?: number
  readonly onAbort?: 'withdraw' | 'keep'
}

export interface DurableInputTracker {
  registerInput(conversationId: number, input: ConversationInput): void
  bindSubmission(conversationId: number, inputId: string, submissionId: number): void
  dropInput(conversationId: number, inputId: string): void
}

type PreparedInput = ConversationInput & { whenBusy: WhenBusy }

export interface DurableInputSubmitOptions {
  readonly harness: Harness
  readonly conversation: Conversation
  readonly conversationId: number
  readonly input: PreparedInput
  readonly content: PromptContent
  readonly whenIdle?: 'reject'
  readonly onAbort?: 'withdraw' | 'keep'
  readonly tracker?: DurableInputTracker
  readonly assertMutationGuard?: () => void
  readonly requireEmptyInbox?: boolean
  readonly oneTurnModel?: { readonly change: AgentChange; readonly markOverride: () => void }
}

export interface DurableInputSubmitResult { readonly submissionId: number; readonly submission: Submission }
export interface RewindInterval { from: number; through: number; marker: number }

export function rewindIntervalOf(entry: { id: number | string; kind: string; data?: unknown }): RewindInterval | undefined {
  if (entry.kind !== 'helmx.rewind') return undefined
  const data = entry.data as { fromEntryId?: unknown; throughEntryId?: unknown } | undefined
  const from = Number(data?.fromEntryId)
  if (!Number.isSafeInteger(from) || from <= 0) return undefined
  const marker = Number(entry.id)
  const through = Number(data?.throughEntryId)
  if (!Number.isSafeInteger(marker) || !Number.isSafeInteger(through) || through < from || through >= marker) {
    throw new HelmxError('invalid_rewind_entry', `History overwrite marker ${entry.id} has an invalid interval`, 500)
  }
  return { from, through, marker }
}

export const coveredByRewind = (entryId: number, intervals: ReadonlyArray<RewindInterval>): boolean =>
  intervals.some((cut) => entryId >= cut.from && entryId <= cut.through)

export async function collectHistoryBoundaries(conversation: Conversation): Promise<{ cuts: RewindInterval[]; latestResetEntryId?: number }> {
  const cuts: RewindInterval[] = []
  const resets: number[] = []
  for (let cursor: Cursor | undefined = undefined; ;) {
    const page = await conversation.entries({ order: 'ascending' }, 100, cursor, BACKGROUND_CONTEXT)
    for (const raw of page.items) {
      const iv = rewindIntervalOf(raw)
      if (iv !== undefined) cuts.push(iv)
      if (raw.kind === 'pi.reset') resets.push(raw.id)
    }
    if (page.next === undefined) break
    cursor = page.next
  }
  return { cuts, latestResetEntryId: resets.findLast((id) => !coveredByRewind(id, cuts)) }
}

function buildInputEntryData(input: PreparedInput) {
  return copyJson(
    {
      id: input.id, text: input.text, origin: input.origin, createdAt: input.createdAt, whenBusy: input.whenBusy,
      ...(input.whenPendingAsk !== undefined ? { whenPendingAsk: input.whenPendingAsk } : {}),
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.references?.length ? { references: input.references } : {}),
      ...(input.channel !== undefined ? { channel: input.channel } : {}),
    },
    { omitUndefinedProperties: true },
  )
}

function normalizeBusyError(error: unknown): unknown {
  const name = (error as { name?: string })?.name
  if (name === 'ConversationBusy') return new HelmxError('conversation_busy', 'Conversation is busy and whenBusy=reject was specified', 409)
  if (name === 'ConversationIdle') return new HelmxError('conversation_idle', 'Conversation is idle and conflicts with whenIdle=reject', 409)
  return error
}

function assertInputSize(conversationId: number, actualBytes: number, maxBytes: number): void {
  if (actualBytes <= maxBytes) return
  throw new HelmxError('conversation_input_too_large', `Conversation ${conversationId} input is ${actualBytes} bytes and exceeds the ${maxBytes}-byte limit`, 413, { conversationId, actualBytes, maxBytes })
}

function prepareAdmission(conversationId: number, input: PreparedInput, content: PromptContent, onAbort?: 'withdraw' | 'keep') {
  const entry = { kind: 'helmx.input', data: buildInputEntryData(input) }
  assertInputSize(conversationId, Buffer.byteLength(JSON.stringify(entry)), MAX_INPUT_ENTRY_BYTES)
  const queued = {
    mode: input.whenBusy === 'steer' ? 'steer' as const : 'followUp' as const,
    content: copyJson(content, { omitUndefinedProperties: true }) as JsonRepresentation<UserInput>,
    entry,
    ...(onAbort === 'keep' ? { onAbort: 'keep' as const } : {}),
  }
  const bytes = Buffer.byteLength(JSON.stringify({ ...queued, id: Number.MAX_SAFE_INTEGER }))
  assertInputSize(conversationId, bytes, MAX_INPUT_BYTES)
  return { queued, bytes }
}

function assertNoQueuedModelInput(id: number, items: readonly InboxItem[]): void {
  if (items.some((item) => item.mode !== 'write' || item.entry.model !== undefined)) {
    throw new HelmxError('conversation_busy', `Conversation ${id} still has queued submissions; run or withdraw them before this submission`, 409, { conversationId: id })
  }
}

function assertQueueCapacity(conversationId: number, items: ReadonlyArray<{ mode: 'steer' | 'followUp' | 'write' }>, inputBytes: number): void {
  const inputs = items.filter((item) => item.mode !== 'write')
  const queuedCount = inputs.length
  if (queuedCount >= MAX_QUEUED_INPUTS) {
    throw new HelmxError('conversation_queue_full', `Conversation ${conversationId} has ${queuedCount} queued inputs (limit ${MAX_QUEUED_INPUTS})`, 429, { conversationId, queuedCount, maxCount: MAX_QUEUED_INPUTS })
  }
  let queuedBytes = 0
  for (const item of inputs) {
    queuedBytes += Buffer.byteLength(JSON.stringify(item))
    if (queuedBytes + inputBytes > MAX_QUEUED_INPUT_BYTES) {
      throw new HelmxError('conversation_queue_full', `Conversation ${conversationId} cannot queue this input within the ${MAX_QUEUED_INPUT_BYTES}-byte limit`, 429, { conversationId, queuedCount, queuedBytesAtLeast: queuedBytes, inputBytes, maxBytes: MAX_QUEUED_INPUT_BYTES })
    }
  }
}

export async function submitDurableInput(options: DurableInputSubmitOptions): Promise<DurableInputSubmitResult> {
  const { harness, conversation, conversationId, input, content, whenIdle, onAbort, tracker, assertMutationGuard, requireEmptyInbox, oneTurnModel } = options
  const { id: requestId, whenBusy } = input
  const { queued, bytes } = prepareAdmission(conversationId, input, content, onAbort)
  const convId = asConversationId(conversationId)
  let registered = false
  let admission: { submissionId: SubmissionId; fresh: boolean }
  try {
    admission = await conversation.commit(async (tx) => {
      const existing = await tx.submissionByRequest(convId, requestId)
      if (existing !== undefined) {
        if (existing.type !== 'input') throw new Error(`Request ${requestId} already identifies a submission of type ${existing.type}`)
        return { submissionId: existing.id, fresh: false }
      }
      const live = await tx.doc(LiveDoc, convId)
      const inbox = await tx.doc(InboxDoc, convId)
      const running = live.run !== undefined
      if (requireEmptyInbox || oneTurnModel !== undefined) {
        if (running || (live.compactions?.length ?? 0) > 0) {
          throw new HelmxError('conversation_busy', `Conversation ${conversationId} must be idle before this submission`, 409, { conversationId })
        }
        assertNoQueuedModelInput(conversationId, inbox.items)
      }
      const duringCompaction = !running && (live.compactions?.length ?? 0) > 0 && whenIdle !== 'reject'
      if (duringCompaction && whenBusy === 'reject') {
        throw new HelmxError('conversation_busy', `conversation ${conversationId} is currently compacting context; rejecting submission (whenBusy=reject)`, 409, { conversationId })
      }
      // SDK admission can also enqueue behind an idle inbox, e.g. after an aborted run kept its inputs.
      const canQueue = running ? whenBusy !== 'reject' : whenIdle !== 'reject' && (duringCompaction || inbox.items.length > 0)
      if (canQueue) assertQueueCapacity(conversationId, inbox.items, bytes)
      assertMutationGuard?.()
      tracker?.registerInput(conversationId, input)
      registered = tracker !== undefined
      if (duringCompaction) {
        const sub = await tx.createSubmission({ conversationId: convId, requestId, type: 'input', status: 'queued' })
        inbox.items.push({ ...queued, id: sub.id })
        return { submissionId: sub.id, fresh: true }
      }
      const submissionId = await conversation.admit(tx, {
        type: 'input', content: queued.content, whenBusy, whenIdle, onAbort, entry: queued.entry, requestId,
      })
      if (oneTurnModel !== undefined) {
        // The generation and its model become visible together when the SDK commits this input.
        await configure(tx, convId, oneTurnModel.change)
        oneTurnModel.markOverride()
      }
      return { submissionId, fresh: true }
    }, BACKGROUND_CONTEXT)
  } catch (error) {
    if (registered) tracker?.dropInput(conversationId, input.id)
    throw normalizeBusyError(error)
  }
  if (admission.fresh) tracker?.bindSubmission(conversationId, input.id, admission.submissionId)
  const submission = await getSdkSubmission(harness, admission.submissionId, BACKGROUND_CONTEXT)
  if (submission === undefined) {
    throw new HelmxError('not_found', `submission ${admission.submissionId} disappeared immediately after admission`, 500, { conversationId, submissionId: admission.submissionId })
  }
  return { submissionId: admission.submissionId, submission }
}

// ------------------------------------------------------------------
// Rewind / in-place rewrite
// ------------------------------------------------------------------

function assertEditableHumanInput(entry: { kind: string; data?: unknown }, conversationId: number, entryId: number): void {
  if (entry.kind === 'pi.user') return
  if (entry.kind !== 'helmx.input') {
    throw new HelmxError('entry_not_editable', `Only human input entries can be edited (entry ${entryId} has kind=${entry.kind})`, 400, { conversationId, entryId, kind: entry.kind })
  }
  const origin = (entry.data as { origin?: unknown } | undefined)?.origin
  if (origin !== 'human') {
    throw new HelmxError('entry_not_editable', `Entry ${entryId} has origin '${String(origin)}'; only human inputs can be edited in place`, 409, { conversationId, entryId, origin: String(origin) })
  }
}

function assertNotAlreadyRewound(entries: ReadonlyArray<{ id: number | string; kind: string; data?: unknown }>, entryId: number, conversationId?: number): void {
  if (entries.some((e) => { const iv = rewindIntervalOf(e); return iv !== undefined && entryId >= iv.from && entryId <= iv.through })) {
    throw new HelmxError('entry_already_rewound', `entry ${entryId} has already been overwritten`, 409, conversationId !== undefined ? { conversationId, entryId } : undefined)
  }
}

async function validateReplaceTarget(conversation: Conversation, id: number, raw: number | undefined): Promise<number | undefined> {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new HelmxError('validation_error', `replaceFromEntryId must be a positive safe integer (received ${String(raw)})`, 400, { conversationId: id, replaceFromEntryId: raw })
  }
  const entryId = asEntryId(raw)
  const page = await conversation.entries({ minEntryId: entryId, maxEntryId: entryId, order: 'ascending' }, 1, undefined, BACKGROUND_CONTEXT)
  if (page.items.length === 0 || Number(page.items[0]!.id) !== raw) {
    throw new HelmxError('not_found', `entry ${raw} does not exist in conversation ${id}`, 404, { conversationId: id, entryId: raw })
  }
  assertEditableHumanInput(page.items[0]!, id, raw)
  const preCtx = await conversation.context(BACKGROUND_CONTEXT)
  if (!preCtx.entries.some((e) => Number(e.id) === raw)) {
    throw new HelmxError('entry_before_context_head', `entry ${raw} precedes the latest reset or compaction and cannot be overwritten in place; use fork instead`, 409, { conversationId: id, entryId: raw })
  }
  assertNotAlreadyRewound(preCtx.entries, raw, id)
  return raw
}

async function rewriteConversationFrom(
  ctx: ConversationCtx, id: number, conversation: Conversation, replaceFromEntryId: number,
  newInput: { finalInput: ConversationInput & { whenBusy: 'reject' }; content: PromptContent },
  assertBeforeRewrite: () => void, insideGate: boolean,
): Promise<ConversationSubmissionAccepted> {
  const { queued } = prepareAdmission(id, newInput.finalInput, newInput.content)
  assertBeforeRewrite()
  const hadLiveRun = ctx.tracker.hasLiveWork(id)
  if (hadLiveRun || ctx.tracker.isCompacting(id)) {
    if (insideGate) throw new HelmxError('conversation_busy', `conversation ${id} must be idle before rewriting history`, 409, { conversationId: id })
    await abortConversation(ctx, id)
    await conversation.waitForIdle(BACKGROUND_CONTEXT)
    if (hadLiveRun) await ctx.tracker.waitTurnSettled(id)
  }
  assertBeforeRewrite()
  if (insideGate) assertNoPendingAsks(ctx, id, 'rewrite')
  else await ctx.asks.cancelByConversation(id, 'superseded')
  const createdAt = Date.now()
  const commit = async (): Promise<ConversationSubmissionAccepted> => {
    ctx.assertNotDeleting(id)
    assertBeforeRewrite()
    const { submissionId, ftsKeys } = await conversation.commit(async (tx: Tx) => {
      const convId = asConversationId(id)
      const live = await tx.doc(LiveDoc, convId)
      const busyDetail = { conversationId: id, replaceFromEntryId }
      if (live.run !== undefined) throw new HelmxError('conversation_busy', `conversation ${id} has an active turn; refusing in-place overwrite & resend (no queuing)`, 409, busyDetail)
      if ((live.compactions?.length ?? 0) > 0) throw new HelmxError('conversation_busy', `conversation ${id} has a compaction in progress; refusing in-place overwrite & resend`, 409, busyDetail)
      const inbox = await tx.doc(InboxDoc, convId)
      if (inbox.items.length > 0) throw new HelmxError('conversation_busy', `conversation ${id} has ${inbox.items.length} queued submission(s); refusing in-place overwrite & resend (no queuing)`, 409, busyDetail)
      const headMarker = await tx.latestHeadMarker(convId)
      const latestIdRaw = await tx.latestEntryId(convId)
      if (latestIdRaw === undefined || replaceFromEntryId > Number(latestIdRaw)) {
        throw new HelmxError('not_found', `entry ${replaceFromEntryId} does not exist in conversation ${id}`, 404, { conversationId: id, entryId: replaceFromEntryId })
      }
      const tailId = Number(latestIdRaw)
      const headLowerBound = headMarker !== undefined ? Number(headMarker.head) : 0
      if (replaceFromEntryId < headLowerBound) {
        throw new HelmxError('entry_before_context_head', `entry ${replaceFromEntryId} precedes the latest reset or compaction and cannot be overwritten in place; use fork instead`, 409, { conversationId: id, entryId: replaceFromEntryId })
      }
      const tailEntries: EntryRecord[] = []
      for (let cursor: Cursor | undefined = undefined; ;) {
        const page = await tx.scanEntries({ conversationId: convId, minEntryId: asEntryId(replaceFromEntryId), order: 'ascending' }, 200, cursor)
        tailEntries.push(...page.items)
        if (page.next === undefined) break
        cursor = page.next
      }
      const target = tailEntries.find((e) => Number(e.id) === replaceFromEntryId)
      if (!target) throw new HelmxError('not_found', `entry ${replaceFromEntryId} does not exist in conversation ${id}`, 404, { conversationId: id, entryId: replaceFromEntryId })
      assertEditableHumanInput(target, id, replaceFromEntryId)
      assertNotAlreadyRewound(tailEntries, replaceFromEntryId, id)
      let baselineSystemId: number | undefined
      for (let cursor: Cursor | undefined = undefined; ;) {
        const page = await tx.scanEntries({ conversationId: convId, minEntryId: asEntryId(headLowerBound + 1), order: 'ascending' }, 200, cursor)
        const found = page.items.find((e) => e.kind === 'pi.system')
        if (found) { baselineSystemId = Number(found.id); break }
        if (page.next === undefined) break
        cursor = page.next
      }
      const omittedEntryIds: number[] = []
      const omittedInputIds: string[] = []
      const ftsKeys: number[] = []
      for (const e of tailEntries) {
        const numId = Number(e.id)
        if (Number.isSafeInteger(numId) && numId > 0) ftsKeys.push(numId)
        if (e.kind === 'helmx.input') {
          const inputId = (e.data as { id?: unknown } | undefined)?.id
          if (typeof inputId === 'string' && inputId !== '') omittedInputIds.push(inputId)
        }
        if (e.kind !== 'helmx.rewind' && numId !== baselineSystemId) omittedEntryIds.push(numId)
      }
      assertBeforeRewrite()
      const submissionId: SubmissionId = await conversation.admit(tx, {
        type: 'input', content: queued.content, whenBusy: 'reject', requestId: newInput.finalInput.id, entry: queued.entry,
      })
      const edits = omittedEntryIds.map((t) => ({ target: asEntryId(t), action: 'omit' as const }))
      await tx.appendEntry(convId, {
        kind: 'helmx.rewind',
        data: copyJson({ fromEntryId: replaceFromEntryId, throughEntryId: tailId, omittedEntryIds, omittedInputIds, createdAt }, { omitUndefinedProperties: true }),
        ...(edits.length > 0 ? { edits } : {}),
      })
      return { submissionId, ftsKeys }
    }, BACKGROUND_CONTEXT)

    ctx.tracker.registerInput(id, newInput.finalInput)
    try { ctx.tracker.bindSubmission(id, newInput.finalInput.id, submissionId) } catch (error) {
      ctx.tracker.dropInput(id, newInput.finalInput.id)
      throw error
    }
    ctx.store.removeFtsEntries(id, ftsKeys)
    const meta = ctx.store.getConv(id)
    if (meta) ctx.store.upsertConv({ ...meta, stateChangeSeq: meta.stateChangeSeq + 1, updatedAt: Date.now() })
    return { status: 'accepted', submissionId }
  }
  return insideGate ? commit() : ctx.withMutationGate(id, commit)
}

// ------------------------------------------------------------------
// Input preparation & title derivation
// ------------------------------------------------------------------

function channelsEqual(expected: ConversationInputChannel | undefined, actual: unknown): boolean {
  if (expected === undefined && actual === undefined) return true
  if (expected === undefined || !isPlainObject(actual)) return false
  const actualKeys = Object.keys(actual).filter((k) => actual[k] !== undefined)
  return Object.keys(expected).length === actualKeys.length &&
    actual['pluginId'] === expected.pluginId &&
    actual['externalMessageId'] === expected.externalMessageId &&
    actual['externalThreadId'] === expected.externalThreadId &&
    actual['senderName'] === expected.senderName
}

interface PrepareInputHost {
  readonly stash: { redact(text: string): string }
  readonly resolvePluginContextResolver?: ConversationCtx['resolvePluginContextResolver']
  readonly runInputHook: ConversationCtx['runInputHook']
  readonly resolveAuthorizedAttachments: (conversationId: number, ids: string[]) => Promise<Array<{ ref: ConversationAttachmentRef; metadata: ArtifactMetadata }>>
}

export async function prepareInput(
  { stash, runInputHook, resolvePluginContextResolver, resolveAuthorizedAttachments: resolveAtts }: PrepareInputHost,
  id: number, text: string, opts: SubmitInputOptions | undefined,
  initialAttachments: Array<{ ref: ConversationAttachmentRef; metadata: ArtifactMetadata }> | undefined,
) {
  const origin = opts?.origin ?? 'human'
  if (opts?.requestId !== undefined && (typeof opts.requestId !== 'string' || opts.requestId.trim() === '')) {
    throw new HelmxError('validation_error', 'internal requestId must be a non-empty string', 400)
  }
  const redact = (t: string): string => stash.redact(t)
  const inputId = opts?.requestId ?? randomUUID()
  const safeMeta = opts?.meta !== undefined ? (redactJsonValue(opts.meta, redact) as Record<string, unknown>) : undefined
  const safeChannel: ConversationInputChannel | undefined = opts?.channel !== undefined
    ? {
        pluginId: opts.channel.pluginId,
        ...(opts.channel.externalMessageId !== undefined ? { externalMessageId: redact(opts.channel.externalMessageId) } : {}),
        ...(opts.channel.externalThreadId !== undefined ? { externalThreadId: redact(opts.channel.externalThreadId) } : {}),
        ...(opts.channel.senderName !== undefined ? { senderName: redact(opts.channel.senderName) } : {}),
      }
    : undefined
  const safeReferences = opts?.references?.length ? redactAndDedupeContextReferences(opts.references, redact) : undefined
  const payload: { conversationId: number; input: ConversationInput } = {
    conversationId: id,
    input: {
      id: inputId, text, origin, whenBusy: opts?.whenBusy, createdAt: Date.now(),
      ...(opts?.whenPendingAsk !== undefined ? { whenPendingAsk: opts.whenPendingAsk } : {}),
      ...(safeMeta !== undefined ? { meta: safeMeta } : {}),
      ...(initialAttachments !== undefined ? { attachments: initialAttachments.map((r) => r.ref) } : {}),
      ...(safeReferences?.length ? { references: safeReferences } : {}),
      ...(safeChannel !== undefined ? { channel: { ...safeChannel } } : {}),
    },
  }
  // Input hooks may persist membership before the final, transformed references are resolved.
  if (safeReferences) assertReferenceProviders(safeReferences, resolvePluginContextResolver)
  const hookOutcome = await runInputHook(payload)
  if (hookOutcome?.action === 'block') throw new HelmxError('input_blocked', hookOutcome.reason ?? 'input blocked by input hook')
  if (hookOutcome?.action === 'handled') return { kind: 'handled' as const }

  let finalInput: ConversationInput = payload.input
  let finalWhenBusy: WhenBusy | undefined = opts?.whenBusy
  let finalWhenPendingAsk: WhenPendingAsk | undefined = opts?.whenPendingAsk
  if (hookOutcome?.action === 'transform') {
    const value = hookOutcome.value as Partial<typeof payload> | null | undefined
    if (!isPlainObject(value) || !isPlainObject(value.input)) {
      throw new HelmxError('invalid_hook_result', 'input hook transform value must be an object with { conversationId, input }', 500)
    }
    if (value.conversationId !== id) {
      throw new HelmxError('input_identity_changed', `input hook must not change conversationId (${id} -> ${String(value.conversationId)})`, 400)
    }
    finalInput = value.input as ConversationInput
    const violation = conversationInputViolation(finalInput)
    if (violation !== null) throw new HelmxError('invalid_hook_result', `input hook transform input failed ConversationInput validation: ${violation}`, 500)
    if (!opts?.preserveRejectPolicies || finalWhenBusy !== 'reject') finalWhenBusy = finalInput.whenBusy ?? finalWhenBusy
    if (!opts?.preserveRejectPolicies || finalWhenPendingAsk !== 'reject') finalWhenPendingAsk = finalInput.whenPendingAsk ?? finalWhenPendingAsk
  }
  if (finalInput.origin !== origin) throw new HelmxError('invalid_hook_result', `input hook must not modify input.origin (${origin} -> ${String(finalInput.origin)})`, 500)
  if (finalInput.id !== inputId) throw new HelmxError('invalid_hook_result', `input hook must not modify input.id (${inputId} -> ${String(finalInput.id)})`, 500)
  if (!channelsEqual(safeChannel, finalInput.channel)) throw new HelmxError('invalid_hook_result', 'input hook must not forge or modify input.channel', 500)
  const input = { ...finalInput, id: inputId, origin, whenBusy: finalWhenBusy ?? 'steer' }
  if (finalWhenPendingAsk === undefined) delete input.whenPendingAsk
  else input.whenPendingAsk = finalWhenPendingAsk
  if (safeChannel === undefined) delete input.channel
  else input.channel = safeChannel
  const finalIds = input.attachments?.map((a) => a.id) ?? []
  const resolvedAttachments = finalIds.length > 0 ? await resolveAtts(id, finalIds) : undefined
  input.text = redact(input.text)
  const redactedRefs = input.references?.length ? redactAndDedupeContextReferences(input.references, redact) : undefined
  if (input.meta !== undefined) input.meta = redactJsonValue(input.meta, redact) as Record<string, unknown>
  input.attachments = resolvedAttachments?.map((r) => r.ref)
  input.references = redactedRefs?.length ? redactedRefs : undefined
  return { kind: 'final' as const, input, resolvedAttachments }
}

function applyFirstInputTitle(ctx: ConversationCtx, meta: ConvMeta, input: ConversationInput): void {
  if (meta.title !== '') return
  const src = input.text.trim() ? input.text
    : input.attachments?.find((a) => a.name.trim())?.name ?? input.references?.find((r) => r.label.trim())?.label ?? ''
  ctx.store.upsertConv({ ...meta, title: deriveConversationTitle(src), stateChangeSeq: meta.stateChangeSeq + 1, updatedAt: Date.now() })
}

// ------------------------------------------------------------------
// Top-level submitInput & continueConversation
// ------------------------------------------------------------------

function normalizeSubmitOverrides(opts: SubmitInputOptions | undefined) {
  if (opts?.whenPendingAsk !== undefined && opts.whenPendingAsk !== 'supersede' && opts.whenPendingAsk !== 'reject') {
    throw new HelmxError('validation_error', `invalid whenPendingAsk: expected 'supersede' | 'reject', got ${String(opts.whenPendingAsk)}`, 400)
  }
  if (opts?.model !== undefined && (typeof opts.model !== 'string' || opts.model.trim() === '')) {
    throw new HelmxError('validation_error', 'model must be a non-empty model reference string', 400)
  }
  if (opts?.thinkingLevel !== undefined && typeof opts.thinkingLevel !== 'string') {
    throw new HelmxError('validation_error', 'thinkingLevel must be a string when provided', 400)
  }
  const thinkingLevel = opts?.thinkingLevel === undefined ? undefined : validateThinkingLevelStr(opts.thinkingLevel)
  const scope = opts?.modelScope
  if (scope !== undefined && !(PROMPT_MODEL_SCOPES as readonly string[]).includes(scope)) {
    throw new HelmxError('validation_error', `invalid modelScope: expected 'nextTurn' | 'session', got ${String(scope)}`, 400)
  }
  const model = opts?.model?.trim()
  if (model !== undefined || thinkingLevel !== undefined) return { model, thinkingLevel, scope: scope ?? 'nextTurn' }
  if (scope !== undefined) throw new HelmxError('validation_error', 'modelScope requires model or thinkingLevel', 400)
  return undefined
}

function assertIdleForOneTurnOverride(ctx: ConversationCtx, id: number): void {
  const pendingAskCount = ctx.asks.pendingCount(id)
  if (pendingAskCount > 0 || ctx.tracker.isConversationBusy(id) || ctx.tracker.isCompacting(id)) {
    throw new HelmxError('conversation_busy', `Cannot apply one-turn model override while conversation ${id} is busy or awaiting ask resolution`, 409, { conversationId: id })
  }
}

function assertNoPendingAsks(ctx: ConversationCtx, id: number, reasonLabel = 'whenPendingAsk=reject'): void {
  const pendingAskIds = ctx.asks.listPendingIds(id)
  if (pendingAskIds.length > 0) {
    throw new HelmxError('ask_pending', `conversation ${id} has ${pendingAskIds.length} pending AskDoc(s); rejecting submission (${reasonLabel})`, 409, { conversationId: id, pendingAskIds: pendingAskIds.map((askId) => ctx.stash.redact(askId)) })
  }
}

async function resolveTurnOverride(
  ctx: ConversationCtx, id: number, convMeta: ConvMeta, override?: ReturnType<typeof normalizeSubmitOverrides>,
) {
  if (override) assertIdleForOneTurnOverride(ctx, id)
  // Resolve the configured profile even for an explicit model so a broken profile still fails before hooks.
  const configured = await resolveEffectiveModelDetails(ctx, convMeta.modelOverride, convMeta.profileId)
  const chosen = override?.model === undefined ? configured : ctx.registry.resolveModelRef(override.model)
  if (!chosen) {
    throw new HelmxError(
      'model_not_configured',
      `no model configured for conversation ${id} (profile ${convMeta.profileId}) or globally: configure a model on the Profile, HELMX_MODEL, config.json.model, or conversation`,
      503, { conversationId: id, profileId: convMeta.profileId },
    )
  }
  // Explicit selections report a missing model before checking its disabled flag.
  if (override?.model === undefined) ctx.assertResolvedModelEnabled(chosen)
  if (!override) return undefined
  const { scope, model, thinkingLevel } = override
  assertRuntimeModelAvailable(ctx, chosen, model ?? chosen.canonicalRef)
  if (model !== undefined) ctx.assertResolvedModelEnabled(chosen)
  return scope === 'nextTurn'
    ? { scope, target: { model: model ?? chosen.canonicalRef, thinkingLevel, resetOnRunEnd: true } }
    : { scope, patch: { model, thinkingLevel: thinkingLevel === '' ? null : thinkingLevel } }
}

async function expandLeadingSkills(ctx: ConversationCtx, id: number, origin: InputOrigin, text: string, assertPostIo: () => void): Promise<{ skillBlock?: string; userBody: string }> {
  if (origin !== 'human') return { userBody: text }
  const skillInvoke = parseLeadingSkillInvocations(text)
  if (skillInvoke.kind === 'invalid') {
    throw new HelmxError('validation_error', `invalid /skill:<id> invocation '${skillInvoke.rawToken}': ${skillInvoke.reason}`, 400, { token: skillInvoke.rawToken })
  }
  if (skillInvoke.kind !== 'match') return { userBody: text }
  const loader = ctx.toolDeps.loadSkillForConversation
  if (!loader) throw new HelmxError('not_implemented', 'ScopedSkillService is not configured to resolve /skill:<id> invocations', 501, { skillId: skillInvoke.skillIds[0] })
  const blocks: string[] = []
  for (const skillId of skillInvoke.skillIds) {
    let result: { text: string; references?: readonly string[] }
    try { result = await loader(id, { skillId }) } catch (err) {
      if (err instanceof FileNotFoundError) throw new HelmxError('not_found', err.message, 404, { skillId })
      throw err
    }
    const filesSection = result.references?.length ? `\n\n<skill_files>\n${ctx.stash.redact(formatSkillFilesIndex(result.references))}\n</skill_files>` : ''
    blocks.push(`<skill id="${skillId}">\n${ctx.stash.redact(result.text)}${filesSection}\n</skill>`)
  }
  assertPostIo()
  return {
    skillBlock: blocks.join('\n\n'),
    userBody: skillInvoke.remainder !== '' ? skillInvoke.remainder
      : blocks.length === 1 ? 'Follow the instructions in the <skill> block above.' : 'Follow the instructions in all <skill> blocks above.',
  }
}

export async function submitInput(ctx: ConversationCtx, id: number, text: string, opts?: SubmitInputOptions): Promise<ConversationInputAdmission> {
  ctx.assertWritable()
  ctx.assertOpen()
  let expectedSeq = opts?.expectedStateSeq
  let assertInputScopes: (() => void) | undefined
  let assertReferences: (() => void) | undefined
  const assertBeforeCommit = (): void => {
    assertConversationExpectedStateSeq((cid) => ctx.summaryWithOwnership(cid), id, expectedSeq)
    opts?.assertBeforeCommit?.()
    assertInputScopes?.()
    assertReferences?.()
  }
  if (opts?.requestId === undefined) assertBeforeCommit()
  const override = normalizeSubmitOverrides(opts)

  ctx.assertNotDeleting(id)
  const convMeta = requireConv(ctx.store, id)
  const conversation = await requireSdkConversation(ctx.harness, id)
  ctx.assertNotDeleting(id)

  if (opts?.requestId !== undefined) {
    if (typeof opts.requestId !== 'string' || opts.requestId.trim() === '') {
      throw new HelmxError('validation_error', 'internal requestId must be a non-empty string', 400)
    }
    const previous = await ctx.harness.commit((tx) => tx.submissionByRequest(asConversationId(id), opts.requestId!), BACKGROUND_CONTEXT)
    ctx.assertNotDeleting(id)
    if (previous !== undefined) return { status: 'accepted', submissionId: previous.id }
    assertBeforeCommit()
  }
  assertInputSize(id, Buffer.byteLength(text), MAX_INPUT_ENTRY_BYTES)
  if (opts?.attachments !== undefined && (!Array.isArray(opts.attachments) || opts.attachments.some((a) => typeof a !== 'string' || a.length === 0))) {
    throw new HelmxError('validation_error', 'attachments must be an array of non-empty artifact ID strings', 400, { conversationId: id })
  }
  if (opts?.references !== undefined) {
    const refViolation = contextReferencesViolation(opts.references)
    if (refViolation !== null) throw new HelmxError('validation_error', `invalid references: ${refViolation}`, 400, { conversationId: id })
  }

  const change = await resolveTurnOverride(ctx, id, convMeta, override)
  if (opts?.whenPendingAsk === 'reject') assertNoPendingAsks(ctx, id)
  const replaceFromEntryId = await validateReplaceTarget(conversation, id, opts?.replaceFromEntryId)
  const initialAttachments = opts?.attachments?.length ? await resolveAuthorizedAttachments(ctx, id, opts.attachments) : undefined
  if (opts?.meta) assertInputScopes = ctx.guardInputScopes(id, opts.meta)
  const prepared = await prepareInput({
    stash: ctx.stash,
    runInputHook: ctx.runInputHook,
    resolvePluginContextResolver: ctx.resolvePluginContextResolver,
    resolveAuthorizedAttachments: (convId, ids) => resolveAuthorizedAttachments(ctx, convId, ids),
  }, id, text, opts, initialAttachments)
  if (opts?.mutationGuard !== undefined) ctx.assertMutationGuard(id, opts.mutationGuard)
  assertBeforeCommit()
  if (prepared.kind === 'handled') return { status: 'handled' }
  const { input, resolvedAttachments } = prepared
  assertInputSize(id, Buffer.byteLength(input.text), MAX_INPUT_ENTRY_BYTES)
  if (input.whenPendingAsk === 'reject') assertNoPendingAsks(ctx, id)

  ctx.assertOpen()
  const assertPostIoGuards = (): void => {
    ctx.assertOpen()
    ctx.checkGuards(id, opts?.mutationGuard, assertBeforeCommit)
  }

  const { skillBlock, userBody } = await expandLeadingSkills(ctx, id, input.origin, input.text, assertPostIoGuards)
  let referencesBlock: string | undefined
  if (input.references?.length) {
    const resolved = await resolveContextReferencesBlock({
      references: input.references,
      conversation: ctx.summaryWithOwnership(id),
      readWorkspaceFile: (rawPath, signal) => ctx.readConversationFile(id, rawPath, { scope: 'workspace', ...(signal !== undefined ? { signal } : {}) }),
      getConversationSummary: (cid) => { requireConv(ctx.store, cid); return ctx.summaryWithOwnership(cid) },
      listConversationArtifacts: (cid) => ctx.artifactsSvc.list(cid),
      resolvePluginContextResolver: ctx.resolvePluginContextResolver,
      redact: (t) => ctx.stash.redact(t),
    })
    referencesBlock = resolved.block
    assertReferences = resolved.assertBeforeCommit
    assertPostIoGuards()
  }

  const promptParts = [skillBlock, referencesBlock].filter((p): p is string => p !== undefined)
  if (userBody.trim() !== '' || promptParts.length === 0) promptParts.push(userBody)
  const modelPromptText = promptParts.join('\n\n')
  const content = resolvedAttachments !== undefined ? await buildAttachmentContent(ctx, modelPromptText, resolvedAttachments) : modelPromptText

  const applySessionPatch = (patch: ConversationPatch, enforceCas: boolean) => {
    return ctx.withConversationChange(id, () => updateConversationConfiguration(ctx, id, patch, undefined, enforceCas ? assertBeforeCommit : undefined))
  }

  // Both override paths already hold the mutation and ask gates here. Ordinary one-turn
  // submissions configure the SDK atomically inside admit instead of switching beforehand.
  const dispatchWithModelOverride = async <T>(dispatch: (effectiveGuard?: GuardedMutationExpectation) => Promise<T>): Promise<T> => {
    if (!change) return dispatch(opts?.mutationGuard)
    assertIdleForOneTurnOverride(ctx, id)
    await conversation.commit(async (tx) => assertNoQueuedModelInput(id, (await tx.doc(InboxDoc, asConversationId(id))).items), BACKGROUND_CONTEXT)
    if (change.scope === 'session') {
      if (opts?.mutationGuard !== undefined) ctx.assertMutationGuard(id, opts.mutationGuard)
      assertBeforeCommit()
      const prev = requireConv(ctx.store, id)
      const updated = await applySessionPatch(change.patch, true)
      if (expectedSeq !== undefined) expectedSeq = updated.stateChangeSeq
      const effectiveGuard: GuardedMutationExpectation | undefined = opts?.mutationGuard !== undefined
        ? { ...opts.mutationGuard, ...(opts.mutationGuard.expectedStateSeq !== undefined ? { expectedStateSeq: updated.stateChangeSeq } : {}) }
        : undefined
      try { return await dispatch(effectiveGuard) } catch (err) {
        await applySessionPatch({ model: prev.modelOverride ?? null, thinkingLevel: prev.thinkingLevelOverride ?? null }, false).catch(() => {})
        throw err
      }
    }
    await applyRuntimeModelOverride(ctx, id, change.target)
    try { return await dispatch(opts?.mutationGuard) } catch (err) {
      await applyRuntimeModelOverride(ctx, id, null).catch(() => {})
      throw err
    }
  }

  const applyTitleIfPresent = (): void => {
    const latestMeta = ctx.store.getConv(id)
    if (latestMeta !== undefined && !ctx.store.isDeleted(id)) applyFirstInputTitle(ctx, latestMeta, input)
  }

  const assertPendingAsk = input.whenPendingAsk === 'reject' ? () => assertNoPendingAsks(ctx, id) : undefined
  if (replaceFromEntryId !== undefined) {
    const finalInput = { ...input, whenBusy: 'reject' as const }
    const requireIdle = expectedSeq !== undefined
    const gateRewrite = requireIdle || change !== undefined
    const assertRewindAllowed = (): void => {
      ctx.assertNotDeleting(id)
      assertBeforeCommit()
      if (requireIdle) assertNoPendingAsks(ctx, id, 'rewrite')
      else assertPendingAsk?.()
    }
    assertRewindAllowed()
    if (ctx.historyEditsInFlight.has(id)) throw new HelmxError('conversation_busy', `conversation ${id} is currently updating message history; retry later`, 409)
    ctx.historyEditsInFlight.add(id)
    try {
      assertRewindAllowed()
      const current = await conversation.context(BACKGROUND_CONTEXT)
      if (!current.entries.some((e) => Number(e.id) === replaceFromEntryId)) {
        throw new HelmxError('entry_before_context_head', 'edit target is no longer in current context; please re-select message', 409)
      }
      assertNotAlreadyRewound(current.entries, replaceFromEntryId)
      assertRewindAllowed()
      const rewrite = () => dispatchWithModelOverride(async () => {
        const result = await rewriteConversationFrom(
          ctx, id, conversation, replaceFromEntryId,
          { finalInput, content },
          assertRewindAllowed, gateRewrite,
        )
        applyTitleIfPresent()
        return result
      })
      const dispatch = () => change ? ctx.asks.withInputAdmission(id, rewrite) : rewrite()
      return await (gateRewrite ? ctx.withMutationGate(id, dispatch) : dispatch())
    } finally { ctx.historyEditsInFlight.delete(id) }
  }

  const combinedBeforeCommit = (): void => { ctx.assertNotDeleting(id); assertBeforeCommit(); assertPendingAsk?.() }
  combinedBeforeCommit()

  const submit = async (): Promise<ConversationSubmissionAccepted> => {
    combinedBeforeCommit()
    if (opts?.requestId !== undefined && change) {
      const previous = await conversation.commit((tx) => tx.submissionByRequest(asConversationId(id), opts.requestId!), BACKGROUND_CONTEXT)
      if (previous !== undefined) return { status: 'accepted', submissionId: previous.id }
    }
    const admit = async (effectiveGuard?: GuardedMutationExpectation, oneTurnModel?: DurableInputSubmitOptions['oneTurnModel']) => {
      const onAbort = opts?.onAbort ?? (opts?.whenIdle === 'reject' ? 'withdraw' : 'keep')
      return submitDurableInput({
        harness: ctx.harness, conversation, conversationId: id,
        input, content,
        whenIdle: opts?.whenIdle, onAbort, tracker: ctx.tracker, requireEmptyInbox: change?.scope === 'session' || (opts?.preserveRejectPolicies && input.whenBusy === 'reject'), oneTurnModel,
        assertMutationGuard: () => {
          if (effectiveGuard !== undefined) ctx.assertMutationGuard(id, effectiveGuard)
          combinedBeforeCommit()
          if (oneTurnModel !== undefined) assertIdleForOneTurnOverride(ctx, id)
        },
      })
    }
    let admitted: DurableInputSubmitResult | undefined
    if (change?.scope === 'nextTurn') {
      assertIdleForOneTurnOverride(ctx, id)
      await applyRuntimeModelOverride(ctx, id, change.target, opts?.mutationGuard, combinedBeforeCommit, async (agentChange, markOverride) => {
        admitted = await admit(opts?.mutationGuard, { change: agentChange, markOverride })
      })
    } else {
      admitted = await dispatchWithModelOverride(admit)
    }
    if (admitted === undefined) throw new Error('Input admission did not produce a submission')
    applyTitleIfPresent()
    if (!change && opts?.mutationGuard === undefined && assertPendingAsk === undefined && input.origin === 'human' && input.whenBusy !== 'reject') {
      await ctx.supersedePendingAsks(id)
    }
    return { status: 'accepted', submissionId: admitted.submissionId }
  }
  const lockAsks = change !== undefined || (opts?.preserveRejectPolicies && assertPendingAsk !== undefined)
  return ctx.withMutationGate(id, () => lockAsks ? ctx.asks.withInputAdmission(id, submit) : submit())
}

export async function continueConversation(
  ctx: ConversationCtx, id: number, opts?: { mutationGuard?: GuardedMutationExpectation; assertBeforeCommit?: () => void },
): Promise<ConversationSubmissionAccepted> {
  ctx.assertWritable()
  ctx.assertOpen()
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HelmxError('validation_error', `conversationId must be a positive safe integer (received ${String(id)})`, 400, { conversationId: id })
  }
  const assertContinueGuards = (): void => {
    ctx.checkGuards(id, opts?.mutationGuard, opts?.assertBeforeCommit)
    assertNoPendingAsks(ctx, id, 'continue')
  }
  ctx.assertNotDeleting(id)
  const convMeta = requireConv(ctx.store, id)
  const conversation = await requireSdkConversation(ctx.harness, id)
  ctx.assertNotDeleting(id)
  await resolveTurnOverride(ctx, id, convMeta)
  assertContinueGuards()

  return ctx.withMutationGate(id, async () => {
    const convId = asConversationId(id)
    let overrideFailureFirst: number | undefined
    for (let attempt = 0; attempt < 2; attempt += 1) {
      ctx.assertWritable(); ctx.assertOpen(); ctx.assertNotDeleting(id)
      const preContext = await conversation.context(BACKGROUND_CONTEXT)
      const preLastNonSystem = preContext.messages.findLast((m) => m.role !== 'system')
      const preContinuable = preLastNonSystem?.role === 'user' || preLastNonSystem?.role === 'toolResult'
      let preLatestEntryId: EntryId | undefined = preContext.head?.id
      for (const e of preContext.entries) if (preLatestEntryId === undefined || e.id > preLatestEntryId) preLatestEntryId = e.id
      const preFailureFirst = overrideFailureFirst ?? ctx.tracker.lastRunFailureFirst(id)
      const carriedInputs = preFailureFirst !== undefined ? await loadTurnInputsSince(conversation, preFailureFirst) : undefined
      let outcome: { retry: true; failureFirst?: number } | { retry: false; submissionId: number }
      try {
        outcome = await conversation.commit(async (tx) => {
          ctx.assertNotDeleting(id)
          const live = await tx.doc(LiveDoc, convId)
          const inbox = await tx.doc(InboxDoc, convId)
          if (live.run !== undefined) throw new HelmxError('conversation_busy', `Conversation ${id} is currently running; cannot continue while busy`, 409, { conversationId: id })
          if ((live.compactions?.length ?? 0) > 0) throw new HelmxError('conversation_busy', `Conversation ${id} is currently compacting context; cannot continue until compaction finishes`, 409, { conversationId: id })
          assertContinueGuards()
          const hasQueued = inbox.items.some((item) => item.mode === 'steer' || item.mode === 'followUp')
          const latestEntryId = await tx.latestEntryId(convId)
          const actualFailureFirst = live.runFailure?.first !== undefined ? Number(live.runFailure.first) : undefined
          if (!hasQueued) {
            if (latestEntryId !== preLatestEntryId) return { retry: true as const, ...(actualFailureFirst !== undefined ? { failureFirst: actualFailureFirst } : {}) }
            if (!preContinuable) throw new HelmxError('nothing_to_continue', `Conversation ${id} has no pending user message or tool result to continue`, 409, { conversationId: id })
          }
          if (actualFailureFirst !== undefined && actualFailureFirst !== preFailureFirst) return { retry: true as const, failureFirst: actualFailureFirst }
          if (carriedInputs?.length && actualFailureFirst !== undefined) ctx.tracker.stageContinueInputs(id, carriedInputs)
          assertContinueGuards()
          return { retry: false as const, submissionId: await conversation.admit(tx, { type: 'continue' }) }
        }, BACKGROUND_CONTEXT)
      } catch (error) {
        ctx.tracker.clearStagedContinueInputs(id)
        if (error instanceof HelmxError) throw error
        if ((error as { name?: string })?.name === 'ConversationBusy') {
          throw new HelmxError('conversation_busy', `Conversation ${id} is currently busy; cannot continue`, 409, { conversationId: id })
        }
        throw error
      }
      if (!outcome.retry) return { status: 'accepted', submissionId: outcome.submissionId }
      overrideFailureFirst = outcome.failureFirst
    }
    throw new HelmxError('conversation_busy', `Conversation ${id} history changed concurrently while preparing continue`, 409, { conversationId: id })
  })
}
