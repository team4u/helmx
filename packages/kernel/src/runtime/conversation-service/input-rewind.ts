/**
 * Conversation input pipeline (`submitDurableInput`, `submitInput`, `continueConversation`)
 * and transactional history rewrite. Read-only history boundaries live in conversation-pagination.
 */
import { randomUUID } from 'node:crypto'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { copyJson, type JsonRepresentation } from '@earendil-works/chord/json'
import {
  InboxDoc, LiveDoc, configure, type AgentChange, type Conversation, type EntryId, type EntryRecord, type Harness, type InboxItem,
  type Submission, type SubmissionId, type Tx, type UserInput,
} from '@earendil-works/pi-durable'
import { FileNotFoundError } from '@helmx/env-io'
import {
  HelmxError, PROMPT_MODEL_SCOPES, deriveConversationTitle, formatSkillFilesIndex, isDirectHumanInput, isPlainObject, omitUndefined, pickDefinedFields,
  parseLeadingSkillInvocations, redactJsonValue, type ContextReference,
  type ConversationInput, type ConversationInputAdmission, type ConversationInputChannel,
  type ConversationSubmissionAccepted, type HelmxAgentReportOptions,
  type GuardedMutationExpectation, type InputOrigin, type PromptModelScope, type WhenBusy, type WhenPendingAsk,
} from '@helmx/protocol'
import { contextReferencesViolation, conversationInputViolation } from '../../shared/conversation-shape.js'
import { assertReferenceProviders, redactAndDedupeContextReferences, resolveContextReferencesBlock } from '../context-references.js'
import { historyPages, rewindIntervalOf } from '../conversation-pagination.js'
import { retainedTouch } from '../conversation-touch.js'
import { readEntryById } from '../entries.js'
import { requireConv } from '../conversation-require.js'
import { assertConversationExpectedStateSeq } from '../guards/conversation-guards.js'
import { isQuietTurn } from '../conversation-mirror.js'
import { loadTurnInputsSince } from '../conversation-tracker-helpers.js'
import { asConversationId, asEntryId, requireSdkConversation, getSdkSubmission } from '../sdk-ids.js'
import type { ConvMeta } from '../store.js'
import { abortConversation, buildAttachmentContent, type PromptContent, type ResolvedAttachment } from './attachments-submissions.js'
import { isQuietRun, QuietInbox } from './turn-admission.js'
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
  preserveTitle?: boolean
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
  expectedMembershipGeneration?: number
  readonly onAbort?: 'withdraw' | 'keep'
}

export type DurableInputTracker = Pick<ConversationCtx['tracker'], 'withObservation' | 'registerInput' | 'bindSubmission' | 'dropInput'>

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
  readonly quietPending?: Set<number>
  readonly acknowledgedFailure?: number
  readonly requireEmptyInbox?: boolean
  readonly oneTurnModel?: { readonly change: AgentChange; readonly markOverride: () => void }
}

export interface DurableInputSubmitResult { readonly isolated?: boolean; readonly submissionId: number; readonly submission: Submission }

function buildInputEntryData(input: PreparedInput) {
  return copyJson(
    {
      id: input.id, text: input.text, origin: input.origin, createdAt: input.createdAt, whenBusy: input.whenBusy,
      ...pickDefinedFields(input, 'whenPendingAsk', 'meta', 'quiet', 'quietCompletion'),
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

export function submitDurableInput(options: DurableInputSubmitOptions): Promise<DurableInputSubmitResult> {
  const { tracker, conversationId } = options
  return tracker ? tracker.withObservation(conversationId, () => admitDurableInput(options)) : admitDurableInput(options)
}

async function admitDurableInput(options: DurableInputSubmitOptions): Promise<DurableInputSubmitResult> {
  const { harness, conversation, conversationId, input, content, whenIdle, onAbort, tracker, assertMutationGuard, requireEmptyInbox, oneTurnModel } = options
  const { id: requestId } = input
  const convId = asConversationId(conversationId)
  let registered = false
  let admission: { submissionId: SubmissionId; fresh: boolean; isolated?: boolean }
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
      // A steer is meaningful only within the same audience. Both the stored input and
      // its inbox mode must describe the actual delivery, including across restarts.
      const failed = !running && live.runFailure && live.runFailure.reason !== 'aborted' && live.runFailure.reason !== 'reset' &&
        live.runFailure.taskId !== options.acknowledgedFailure ? live.runFailure : undefined
      const isolated = await isQuietRun(tx, live.run ?? failed)
      const awaitingRetry = !running && isolated && whenIdle !== 'reject'
      const admitted = input.whenBusy === 'steer' && (isolated || input.quiet)
        ? { ...input, whenBusy: 'followUp' as const } : input
      const { whenBusy } = admitted
      const { queued, bytes } = prepareAdmission(conversationId, admitted, content, onAbort)
      const pending = options.quietPending?.has(conversationId) ? await tx.doc(QuietInbox, convId) : undefined
      if (requireEmptyInbox || oneTurnModel !== undefined) {
        if (pending) assertNoQueuedModelInput(conversationId, pending.items)
        if (running || awaitingRetry || (live.compactions?.length ?? 0) > 0) {
          throw new HelmxError('conversation_busy', `Conversation ${conversationId} must be idle before this submission`, 409, { conversationId })
        }
        assertNoQueuedModelInput(conversationId, inbox.items)
      }
      const duringCompaction = !running && (live.compactions?.length ?? 0) > 0 && whenIdle !== 'reject'
      if (awaitingRetry && whenBusy === 'reject') {
        throw new HelmxError('conversation_busy', `Conversation ${conversationId} is waiting for retry`, 409, { conversationId })
      }
      if (duringCompaction && whenBusy === 'reject') {
        throw new HelmxError('conversation_busy', `conversation ${conversationId} is currently compacting context; rejecting submission (whenBusy=reject)`, 409, { conversationId })
      }
      // SDK admission can also enqueue behind an idle inbox, e.g. after an aborted run kept its inputs.
      const canQueue = running ? whenBusy !== 'reject' : whenIdle !== 'reject' && (duringCompaction || awaitingRetry || inbox.items.length > 0)
      if (canQueue) assertQueueCapacity(conversationId, pending ? [...inbox.items, ...pending.items] : inbox.items, bytes)
      if (input.quiet && canQueue) {
        if (!options.quietPending) throw new HelmxError('conversation_busy', 'No scheduler for queued internal input', 409)
        const internal = pending ?? await tx.doc(QuietInbox, convId)
        assertMutationGuard?.()
        const sub = await tx.createSubmission({ conversationId: convId, requestId, type: 'input', status: 'queued' })
        internal.items.push({ ...queued, id: sub.id })
        options.quietPending.add(conversationId)
        return { submissionId: sub.id, fresh: false, isolated }
      }
      assertMutationGuard?.()
      tracker?.registerInput(conversationId, admitted)
      registered = tracker !== undefined
      if (duringCompaction || awaitingRetry) {
        const sub = await tx.createSubmission({ conversationId: convId, requestId, type: 'input', status: 'queued' })
        inbox.items.push({ ...queued, id: sub.id })
        return { submissionId: sub.id, fresh: true, isolated }
      }
      const submissionId = await conversation.admit(tx, {
        type: 'input', content: queued.content, whenBusy, whenIdle, onAbort, entry: queued.entry, requestId,
      })
      if (oneTurnModel !== undefined) {
        // The generation and its model become visible together when the SDK commits this input.
        await configure(tx, convId, oneTurnModel.change)
        oneTurnModel.markOverride()
      }
      return { submissionId, fresh: true, isolated }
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
  return { submissionId: admission.submissionId, submission, isolated: admission.isolated }
}

// ------------------------------------------------------------------
// Rewind / in-place rewrite
// ------------------------------------------------------------------

function assertEditableHumanInput(entry: EntryRecord | undefined, conversationId: number, entryId: number): void {
  if (!entry) throw new HelmxError('not_found', `entry ${entryId} does not exist in conversation ${conversationId}`, 404, { conversationId, entryId })
  if (entry.conversationId !== conversationId) {
    throw new HelmxError('entry_before_fork_anchor', `Entry ${entryId} belongs to inherited fork history and cannot be overwritten in place`, 409, { conversationId, entryId })
  }
  if (entry.kind !== 'helmx.input') {
    throw new HelmxError('entry_not_editable', `Only direct human input entries can be edited (entry ${entryId} has kind=${entry.kind})`, 400, { conversationId, entryId, kind: entry.kind })
  }
  if (!isDirectHumanInput(entry.data)) {
    throw new HelmxError('entry_not_editable', `Entry ${entryId} is not a direct human input and cannot be edited in place`, 409, { conversationId, entryId })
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
  const entry = await readEntryById(conversation, asEntryId(raw))
  assertEditableHumanInput(entry, id, raw)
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
  return ctx.tracker.withObservation(id, async () => {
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
        const scan = (from: number) => historyPages(cursor => tx.scanEntries({
          conversationId: convId, minEntryId: asEntryId(from), order: 'ascending',
        }, 200, cursor))
        for await (const entries of scan(replaceFromEntryId)) tailEntries.push(...entries)
        assertEditableHumanInput(tailEntries.find(e => e.id === replaceFromEntryId), id, replaceFromEntryId)
        assertNotAlreadyRewound(tailEntries, replaceFromEntryId, id)
        let baselineSystemId: number | undefined
        for await (const entries of scan(headLowerBound + 1)) {
          baselineSystemId = entries.find(e => e.kind === 'pi.system')?.id
          if (baselineSystemId !== undefined) break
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
        const retainedTouchedAt = await retainedTouch(tx, id, replaceFromEntryId, tailEntries)
        assertBeforeRewrite()
        const submissionId: SubmissionId = await conversation.admit(tx, {
          type: 'input', content: queued.content, whenBusy: 'reject', requestId: newInput.finalInput.id, entry: queued.entry,
        })
        const edits = omittedEntryIds.map((t) => ({ target: asEntryId(t), action: 'omit' as const }))
        await tx.appendEntry(convId, {
          kind: 'helmx.rewind',
          data: copyJson({ fromEntryId: replaceFromEntryId, throughEntryId: tailId, retainedTouchedAt, omittedEntryIds, omittedInputIds, createdAt }, { omitUndefinedProperties: true }),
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
  })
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

function assertRequestId(requestId: string | undefined): void {
  if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim())) {
    throw new HelmxError('validation_error', 'internal requestId must be a non-empty string', 400)
  }
}

export async function prepareInput(
  host: Pick<ConversationCtx, 'assertOpen' | 'contentProtection' | 'runInputHook' | 'resolvePluginContextResolver' | 'resolveAuthorizedAttachments'> & {
    stash: Pick<ConversationCtx['stash'], 'redact'>
  },
  id: number, text: string, opts: SubmitInputOptions | undefined, initialAttachments: ResolvedAttachment[] | undefined,
) {
  const { stash, runInputHook, resolvePluginContextResolver, resolveAuthorizedAttachments } = host
  const origin = opts?.origin ?? 'human'
  assertRequestId(opts?.requestId)
  const protection = host.contentProtection?.()
  const redact = (t: string): string => {
    const safe = stash.redact(t)
    return protection?.capture(id, safe) ?? safe
  }
  const inputId = opts?.requestId ?? randomUUID()
  const safeMeta = opts?.meta !== undefined ? (redactJsonValue(opts.meta, redact) as Record<string, unknown>) : undefined
  const channel = opts?.channel
  const safeChannel = channel === undefined ? undefined : omitUndefined({
    pluginId: channel.pluginId,
    externalMessageId: channel.externalMessageId === undefined ? undefined : redact(channel.externalMessageId),
    externalThreadId: channel.externalThreadId === undefined ? undefined : redact(channel.externalThreadId),
    senderName: channel.senderName === undefined ? undefined : redact(channel.senderName),
  })
  // Keep the original locator for resolution. Only the persisted reference and prompt may use a private alias.
  const locator = (text: string) => stash.redact(text)
  const safeReferences = opts?.references?.length ? redactAndDedupeContextReferences(opts.references, locator) : undefined
  const payload: { conversationId: number; input: ConversationInput } = {
    conversationId: id,
    input: {
      id: inputId, text: protection ? redact(text) : text, origin, whenBusy: opts?.whenBusy, createdAt: Date.now(),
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
  }
  const policy = <K extends 'whenBusy' | 'whenPendingAsk'>(key: K) => {
    const original = opts?.[key]
    if (hookOutcome?.action !== 'transform' || (opts?.preserveRejectPolicies && original === 'reject')) return original
    return finalInput[key] ?? original
  }
  for (const key of ['quiet', 'quietCompletion'] as const) {
    if (finalInput[key] !== undefined) throw new HelmxError('invalid_hook_result', `input hook must not forge input.${key}`, 500)
  }
  if (finalInput.origin !== origin) throw new HelmxError('invalid_hook_result', `input hook must not modify input.origin (${origin} -> ${String(finalInput.origin)})`, 500)
  if (finalInput.id !== inputId) throw new HelmxError('invalid_hook_result', `input hook must not modify input.id (${inputId} -> ${String(finalInput.id)})`, 500)
  if (!channelsEqual(safeChannel, finalInput.channel)) throw new HelmxError('invalid_hook_result', 'input hook must not forge or modify input.channel', 500)
  const input = { ...finalInput, id: inputId, origin, whenBusy: policy('whenBusy') ?? 'steer' }
  const finalWhenPendingAsk = policy('whenPendingAsk')
  if (finalWhenPendingAsk === undefined) delete input.whenPendingAsk
  else input.whenPendingAsk = finalWhenPendingAsk
  if (safeChannel === undefined) delete input.channel
  else input.channel = safeChannel
  const finalIds = input.attachments?.map((a) => a.id) ?? []
  const resolvedAttachments = finalIds.length > 0 ? await resolveAuthorizedAttachments(id, finalIds) : undefined
  host.assertOpen()
  if (protection !== host.contentProtection?.()) throw new HelmxError('content_protection_changed', 'Content protection changed. Submit the message again.', 409)
  input.text = redact(input.text)
  const references = input.references?.length ? redactAndDedupeContextReferences(input.references, locator) : undefined
  const redactedRefs = references && protection ? redactAndDedupeContextReferences(references, redact) : references
  if (input.meta !== undefined) input.meta = redactJsonValue(input.meta, redact) as Record<string, unknown>
  input.attachments = resolvedAttachments?.map((r) => r.ref)
  input.references = redactedRefs?.length ? redactedRefs : undefined
  return { kind: 'final' as const, input, resolvedAttachments, references }
}

function applyFirstInputTitle(ctx: ConversationCtx, id: number, input: ConversationInput): void {
  const meta = ctx.store.getConv(id)
  if (meta?.title !== '' || ctx.store.isDeleted(id)) return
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
  ctx.registry.assertConversationModelAllowed(id, chosen.provider)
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

async function openInputTarget(ctx: ConversationCtx, id: number) {
  ctx.assertNotDeleting(id)
  const convMeta = requireConv(ctx.store, id)
  const conversation = await requireSdkConversation(ctx.harness, id)
  return { convMeta, conversation }
}

export function guardInputAccess(ctx: ConversationCtx, id: number, opts: SubmitInputOptions) {
  const needsControl = opts.replaceFromEntryId !== undefined || opts.modelScope === 'session'
  return ctx.guardConversationAccess(id, needsControl ? ['control', 'send', 'run'] : ['send', 'run'], opts.expectedMembershipGeneration)
}

async function preflight(ctx: ConversationCtx, id: number, text: string, opts: SubmitInputOptions, reportPluginId?: string) {
  // Only the host report port supplies this identity. Input origin, metadata and request IDs are not credentials.
  ctx.management.assertNotExclusive(id, reportPluginId)
  const assertResource = guardInputAccess(ctx, id, opts)
  const assertAccess = () => {
    ctx.management.assertNotExclusive(id, reportPluginId)
    assertResource()
  }
  let expectedSeq = opts.expectedStateSeq
  let assertInputScopes: (() => void) | undefined
  let assertReferences: (() => void) | undefined
  const assertBeforeCommit = (): void => {
    assertConversationExpectedStateSeq(ctx.summaryWithOwnership, id, expectedSeq)
    const result: unknown = opts.assertBeforeCommit?.()
    if (result !== undefined) {
      if (result instanceof Promise) void result.catch(() => {})
      throw new HelmxError('invalid_commit_check', 'Input checks must complete synchronously without returning a value', 500)
    }
    assertInputScopes?.()
    assertReferences?.()
    assertAccess()
  }
  if (opts.requestId === undefined) assertBeforeCommit()
  const override = normalizeSubmitOverrides(opts)
  const { convMeta, conversation } = await openInputTarget(ctx, id)
  ctx.assertNotDeleting(id)
  const { requestId } = opts
  if (requestId !== undefined) {
    assertRequestId(requestId)
    const previous = await ctx.harness.commit(tx => tx.submissionByRequest(asConversationId(id), requestId), BACKGROUND_CONTEXT)
    ctx.assertNotDeleting(id)
    if (previous !== undefined) {
      assertAccess()
      return { status: 'accepted' as const, submissionId: previous.id }
    }
    assertBeforeCommit()
  }
  assertInputSize(id, Buffer.byteLength(text), MAX_INPUT_ENTRY_BYTES)
  if (opts.attachments !== undefined && (!Array.isArray(opts.attachments) || opts.attachments.some((a) => typeof a !== 'string' || a.length === 0))) {
    throw new HelmxError('validation_error', 'attachments must be an array of non-empty artifact ID strings', 400, { conversationId: id })
  }
  if (opts.references !== undefined) {
    const refViolation = contextReferencesViolation(opts.references)
    if (refViolation !== null) throw new HelmxError('validation_error', `invalid references: ${refViolation}`, 400, { conversationId: id })
  }

  assertInputScopes = ctx.guardInputScopes(id, opts.meta ?? {})
  const change = await resolveTurnOverride(ctx, id, convMeta, override)
  if (opts.whenPendingAsk === 'reject') assertNoPendingAsks(ctx, id)
  const replaceFromEntryId = await validateReplaceTarget(conversation, id, opts.replaceFromEntryId)
  const initialAttachments = opts.attachments?.length ? await ctx.resolveAuthorizedAttachments(id, opts.attachments) : undefined
  assertInputScopes?.()
  assertAccess()
  const protection = ctx.contentProtection?.()
  const revision = protection?.revision
  const prepared = await prepareInput(ctx, id, text, opts, initialAttachments)
  if (opts.mutationGuard !== undefined) ctx.assertMutationGuard(id, opts.mutationGuard)
  assertBeforeCommit()
  if (prepared.kind === 'handled') return { status: 'handled' as const }
  const { input, resolvedAttachments } = prepared
  assertInputSize(id, Buffer.byteLength(input.text), MAX_INPUT_ENTRY_BYTES)
  if (input.whenPendingAsk === 'reject') assertNoPendingAsks(ctx, id)

  ctx.assertOpen()
  const assertPostIoGuards = (): void => {
    ctx.assertOpen()
    ctx.checkGuards(id, opts.mutationGuard, assertBeforeCommit)
  }

  const { skillBlock, userBody } = await expandLeadingSkills(ctx, id, input.origin, input.text, assertPostIoGuards)
  let referencesBlock: string | undefined
  let verifyRevisions: (() => Promise<void>) | undefined
  if (prepared.references?.length) {
    const resolved = await resolveContextReferencesBlock({
      references: prepared.references,
      conversation: ctx.summaryWithOwnership(id),
      assertWorkspaceBinding: (binding, path) => ctx.assertWorkspaceBinding(id, binding, path),
      readWorkspaceFile: (rawPath, expectedWorkspace, signal) => ctx.readConversationFile(id, rawPath, { scope: 'workspace', expectedWorkspace, signal }),
      getConversationSummary: (cid) => {
        requireConv(ctx.store, cid)
        ctx.assertConversationRead(cid, id)
        return ctx.summaryWithOwnership(cid)
      },
      listConversationArtifacts: (cid) => ctx.artifactsSvc.list(cid),
      resolvePluginContextResolver: ctx.resolvePluginContextResolver,
      redact: (t) => ctx.capture(id, t),
    })
    referencesBlock = resolved.block
    assertReferences = resolved.assertBeforeCommit
    verifyRevisions = resolved.verifyRevisions
    assertPostIoGuards()
  }

  const promptParts = [skillBlock, referencesBlock].filter((p): p is string => p !== undefined)
  if (userBody.trim() !== '' || promptParts.length === 0) promptParts.push(userBody)
  const modelPromptText = ctx.capture(id, promptParts.join('\n\n'))
  const content = resolvedAttachments !== undefined ? await buildAttachmentContent(ctx, modelPromptText, resolvedAttachments) : modelPromptText

  // A session configuration commit advances both CAS probes, but no other change may advance them.
  let guard = opts.mutationGuard
  const advance = (seq: number) => {
    if (expectedSeq !== undefined) expectedSeq = seq
    if (guard?.expectedStateSeq !== undefined) guard = { ...guard, expectedStateSeq: seq }
  }
  const idleRewrite = replaceFromEntryId !== undefined && expectedSeq !== undefined
  const rejectAsk = input.whenPendingAsk === 'reject'
  const check = () => {
    ctx.assertNotDeleting(id)
    requireConv(ctx.store, id)
    assertBeforeCommit()
    if (protection !== ctx.contentProtection?.() || protection?.revision !== revision) throw new HelmxError('content_protection_changed', 'Content protection changed. Submit the message again.', 409)
    if (idleRewrite) assertNoPendingAsks(ctx, id, 'rewrite')
    else if (rejectAsk) assertNoPendingAsks(ctx, id)
  }
  return {
    status: 'ready' as const, conversation, input, content, change, replaceFromEntryId, check,
    assertBeforeCommit, verifyRevisions, advance, get guard() { return guard },
    gateRewrite: idleRewrite || change !== undefined,
    lockAsks: change !== undefined || (replaceFromEntryId === undefined && opts.preserveRejectPolicies && rejectAsk),
    supersede: !change && guard === undefined && !rejectAsk && input.origin === 'human' && input.whenBusy !== 'reject',
  }
}

type Admission = Extract<Awaited<ReturnType<typeof preflight>>, { status: 'ready' }>

async function commitInput(ctx: ConversationCtx, id: number, opts: SubmitInputOptions, plan: Admission): Promise<ConversationSubmissionAccepted> {
  const { conversation, input, content, change, replaceFromEntryId, check } = plan
  if (plan.verifyRevisions) {
    check()
    await plan.verifyRevisions()
    check()
  }
  const admit = async (oneTurnModel?: DurableInputSubmitOptions['oneTurnModel']) => {
    const { submissionId, isolated } = await submitDurableInput({
      harness: ctx.harness, conversation, conversationId: id, tracker: ctx.tracker, input, content, oneTurnModel,
      whenIdle: opts.whenIdle, onAbort: opts.onAbort ?? (opts.whenIdle === 'reject' ? 'withdraw' : 'keep'),
      quietPending: ctx.quietPending, acknowledgedFailure: ctx.store.getConv(id)?.failureAckTaskId,
      requireEmptyInbox: change?.scope === 'session' || (opts.preserveRejectPolicies && input.whenBusy === 'reject'),
      assertMutationGuard: () => {
        if (plan.guard !== undefined) ctx.assertMutationGuard(id, plan.guard)
        check()
        if (oneTurnModel) assertIdleForOneTurnOverride(ctx, id)
      },
    })
    if (isolated) plan.supersede = false
    return { status: 'accepted' as const, submissionId }
  }
  if (replaceFromEntryId === undefined) {
    check()
    const { requestId } = opts
    if (requestId !== undefined && change) {
      const previous = await conversation.commit(tx => tx.submissionByRequest(asConversationId(id), requestId), BACKGROUND_CONTEXT)
      if (previous) return { status: 'accepted', submissionId: previous.id }
    }
  }

  // Ordinary one-turn inputs configure the SDK inside admit. Rewrites and session changes
  // must switch first, then restore the previous configuration if the submission fails.
  let result: ConversationSubmissionAccepted | undefined
  let rollback: (() => Promise<unknown>) | undefined
  if (change) {
    assertIdleForOneTurnOverride(ctx, id)
    if (change.scope === 'nextTurn' && replaceFromEntryId === undefined) {
      await applyRuntimeModelOverride(ctx, id, change.target, plan.guard, check, async (model, markOverride) => {
        result = await admit({ change: model, markOverride })
      })
      if (!result) throw new Error('Input admission did not produce a submission')
    } else {
      await conversation.commit(async tx => assertNoQueuedModelInput(id, (await tx.doc(InboxDoc, asConversationId(id))).items), BACKGROUND_CONTEXT)
      if (change.scope === 'session') {
        if (plan.guard !== undefined) ctx.assertMutationGuard(id, plan.guard)
        plan.assertBeforeCommit()
        const prev = requireConv(ctx.store, id)
        const updated = await updateConversationConfiguration(ctx, id, change.patch, undefined, plan.assertBeforeCommit)
        plan.advance(updated.stateChangeSeq)
        rollback = () => updateConversationConfiguration(ctx, id, { model: prev.modelOverride ?? null, thinkingLevel: prev.thinkingLevelOverride ?? null })
      } else {
        await applyRuntimeModelOverride(ctx, id, change.target, plan.guard, check)
        rollback = () => applyRuntimeModelOverride(ctx, id, null)
      }
    }
  }
  try {
    if (replaceFromEntryId !== undefined) {
      const accepted = await rewriteConversationFrom(ctx, id, conversation, replaceFromEntryId,
        { finalInput: { ...input, whenBusy: 'reject' }, content }, check, plan.gateRewrite)
      applyFirstInputTitle(ctx, id, input)
      return accepted
    }
    result ??= await admit()
  } catch (error) {
    await rollback?.().catch(() => {})
    throw error
  }
  if (!input.quiet && !opts.preserveTitle) applyFirstInputTitle(ctx, id, input)
  if (plan.supersede) await ctx.supersedePendingAsks(id)
  return result
}

export function submitInput(ctx: ConversationCtx, id: number, text: string, opts: SubmitInputOptions = {}): Promise<ConversationInputAdmission> {
  return admitInput(ctx, id, text, opts)
}

export function submitAgentReport(ctx: ConversationCtx, id: number, text: string, { quiet, quietCompletion, ...opts }: HelmxAgentReportOptions, pluginId?: string) {
  return admitInput(ctx, id, text, { ...opts, origin: 'agent', preserveRejectPolicies: true }, { quiet, quietCompletion, pluginId })
}

type AdmissionReport = Pick<HelmxAgentReportOptions, 'quiet' | 'quietCompletion'> & { pluginId?: string }

async function admitInput(
  ctx: ConversationCtx, id: number, text: string, opts: SubmitInputOptions,
  report?: AdmissionReport,
): Promise<ConversationInputAdmission> {
  ctx.assertWritable()
  ctx.assertOpen()
  // Scope changes must not interleave with hooks that can persist effects or consume an input.
  ctx.admitting.set(id, (ctx.admitting.get(id) ?? 0) + 1)
  try { return await prepareAndCommit(ctx, id, text, opts, report) }
  finally {
    const active = ctx.admitting.get(id)! - 1
    if (active) ctx.admitting.set(id, active)
    else ctx.admitting.delete(id)
  }
}

async function prepareAndCommit(
  ctx: ConversationCtx, id: number, text: string, opts: SubmitInputOptions,
  report?: AdmissionReport,
): Promise<ConversationInputAdmission> {
  const plan = await preflight(ctx, id, text, opts, report?.pluginId)
  if (plan.status !== 'ready') return plan
  if (report?.quiet) plan.input.quiet = true
  if (report?.quietCompletion) plan.input.quietCompletion = true
  const submit = () => commitInput(ctx, id, opts, plan)
  const dispatch = () => plan.lockAsks ? ctx.asks.withInputAdmission(id, submit) : submit()
  const { replaceFromEntryId, check } = plan
  check()
  if (replaceFromEntryId === undefined) return ctx.withMutationGate(id, dispatch)

  // An unguarded rewrite may have to abort a running turn before acquiring the mutation gate.
  if (ctx.historyEditsInFlight.has(id)) throw new HelmxError('conversation_busy', `conversation ${id} is currently updating message history; retry later`, 409)
  ctx.historyEditsInFlight.add(id)
  try {
    check()
    const current = await plan.conversation.context(BACKGROUND_CONTEXT)
    if (!current.entries.some(e => e.id === replaceFromEntryId)) {
      throw new HelmxError('entry_before_context_head', 'edit target is no longer in current context; please re-select message', 409)
    }
    assertNotAlreadyRewound(current.entries, replaceFromEntryId)
    check()
    return await (plan.gateRewrite ? ctx.withMutationGate(id, dispatch) : dispatch())
  } finally { ctx.historyEditsInFlight.delete(id) }
}

export async function continueConversation(
  ctx: ConversationCtx, id: number, opts?: { mutationGuard?: GuardedMutationExpectation; assertBeforeCommit?: () => void },
): Promise<ConversationSubmissionAccepted> {
  ctx.assertWritable()
  ctx.assertOpen()
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HelmxError('validation_error', `conversationId must be a positive safe integer (received ${String(id)})`, 400, { conversationId: id })
  }
  ctx.management.assertNotExclusive(id)
  const assertResource = ctx.guardConversationAccess(id, ['control', 'run'])
  const assertContinueGuards = (): void => {
    ctx.checkGuards(id, opts?.mutationGuard, opts?.assertBeforeCommit)
    ctx.management.assertNotExclusive(id)
    assertResource()
    assertNoPendingAsks(ctx, id, 'continue')
  }
  const { convMeta, conversation } = await openInputTarget(ctx, id)
  ctx.assertNotDeleting(id)
  await resolveTurnOverride(ctx, id, convMeta)
  assertContinueGuards()

  return ctx.withMutationGate(id, async () => {
    ctx.assertNotDeleting(id)
    requireConv(ctx.store, id)
    return ctx.tracker.withObservation(id, async () => {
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
            const retryQuiet = actualFailureFirst !== undefined && !!carriedInputs && isQuietTurn(carriedInputs)
            if (!hasQueued || retryQuiet) {
              if (latestEntryId !== preLatestEntryId) return { retry: true as const, ...(actualFailureFirst !== undefined ? { failureFirst: actualFailureFirst } : {}) }
              if (!preContinuable) throw new HelmxError('nothing_to_continue', `Conversation ${id} has no pending user message or tool result to continue`, 409, { conversationId: id })
            }
            if (actualFailureFirst !== undefined && actualFailureFirst !== preFailureFirst) return { retry: true as const, failureFirst: actualFailureFirst }
            if (carriedInputs?.length && actualFailureFirst !== undefined) ctx.tracker.stageContinueInputs(id, carriedInputs)
            assertContinueGuards()
            // SDK continue drains the inbox into the failed run. Keep the next audience
            // queued across this boundary, atomically with the new generation.
            const held = retryQuiet && hasQueued ? inbox.items.splice(0) : []
            const submissionId = await conversation.admit(tx, { type: 'continue' })
            if (held.length) inbox.items.push(...held)
            return { retry: false as const, submissionId }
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
  })
}
