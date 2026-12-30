/**
 * Conversation attachment authorization/content assembly, submission inspection/wait/withdraw/promote/abort,
 * and out-of-band single-shot text completion.
 */
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { copyJson } from '@earendil-works/chord/json'
import { InboxDoc, LiveDoc } from '@earendil-works/pi-durable'
import { FileNotFoundError } from '@helmx/env-io'
import {
  HelmxError,
  MODEL_THINKING_LEVELS,
  isDirectHumanInput,
  isPlainObject,
  redactJsonValue,
  type ArtifactMetadata,
  type ConversationAttachmentRef,
  type ConversationInputResult,
  type ConversationPromoteQueuedResponse,
  type ConversationQueuedInput,
  type ConversationSubmissionInfo,
  type ConversationWithdrawRequest,
  type ConversationWithdrawResponse,
  type GuardedMutationExpectation,
  type HelmxHostCoreApi,
  type ReadArtifactOptions,
} from '@helmx/protocol'
import { BINARY_MIME, isTextMime } from '../../services/file-mime.js'
import { isQuietRun, QuietInbox } from './turn-admission.js'
import { normalizeContextReferences, publicInputOrigin } from '../conversation-mirror.js'
import { collectReachableConversationIds } from '../conversation-reachability.js'
import { requireConv } from '../conversation-require.js'
import { assistantTextOfModel, readEntryById, toConversationEntry } from '../entries.js'
import { clampThinkingLevelForModel, type ResolvedModelRef } from '../models.js'
import { captureModelText, completeProtectedModel, getModelContentProtection } from '../model-content-protection.js'
import {
  asConversationId,
  asSdkThinkingLevel,
  asSubmissionId,
  getSdkConversation,
  requireSdkConversation,
  getSdkSubmission,
  isSdkInputSubmissionFor,
  isSdkTurnSubmissionFor,
} from '../sdk-ids.js'
import type { ConversationCtx } from './ctx.js'
import { resetRuntimeModelOnRunEnd, resolveEffectiveModelDetails, resolveEffectiveThinkingLevel } from './profile-lifecycle.js'

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export type PromptContent =
  | string
  | Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>

export interface ResolvedAttachmentItem {
  ref: ConversationAttachmentRef
}

export interface ResolvedAttachment extends ResolvedAttachmentItem {
  metadata: ArtifactMetadata
}

export function isArtifactAuthorized(ctx: ConversationCtx, conversationId: number, targetId: number): boolean {
  return conversationId === targetId || collectReachableConversationIds([conversationId], ctx.parentsOf, {
    maxDepth: 32, target: targetId,
  }).has(targetId)
}

export function isArtifactReadable(ctx: ConversationCtx, conversationId: number, artifactConversationId: number): boolean {
  if (!ctx.store.isDeleted(artifactConversationId) && ctx.store.getConv(artifactConversationId) !== undefined) return true
  if (isArtifactAuthorized(ctx, conversationId, artifactConversationId)) return true
  // The reverse check covers 32 nodes including the child and never follows forks.
  return collectReachableConversationIds([artifactConversationId], cid => [ctx.store.getConv(cid)?.parentConversationId], {
    maxDepth: 31, target: conversationId,
  }).has(conversationId)
}

export async function resolveAuthorizedAttachments(
  ctx: ConversationCtx,
  conversationId: number,
  attachmentIds: readonly string[],
): Promise<ResolvedAttachment[]> {
  const out: ResolvedAttachment[] = []
  for (const artifactId of new Set(attachmentIds)) {
    const metadata = await ctx.artifactsSvc.get(artifactId).catch((error: unknown) => {
      if (error instanceof FileNotFoundError) {
        throw new HelmxError('not_found', `attachment artifact not found: ${artifactId}`, 404, { artifactId })
      }
      throw error
    })
    if (!isArtifactAuthorized(ctx, conversationId, metadata.conversationId)) {
      throw new HelmxError(
        'artifact_forbidden',
        `artifact ${artifactId} does not belong to conversation ${conversationId} or its ancestor chain; refusing unauthorized attachment`,
        403,
        { conversationId, artifactId, artifactConversationId: metadata.conversationId },
      )
    }
    out.push({ ref: { id: metadata.id, name: ctx.capture(conversationId, metadata.name), mimeType: metadata.mimeType, size: metadata.size }, metadata })
  }
  return out
}

export async function readAuthorizedArtifact(
  ctx: ConversationCtx,
  conversationId: number,
  artifactId: string,
  options?: ReadArtifactOptions,
): Promise<{ metadata: ArtifactMetadata; bytes: Uint8Array }> {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw new HelmxError('validation_error', `invalid conversationId: ${String(conversationId)}`, 400, { conversationId })
  }
  if (typeof artifactId !== 'string' || artifactId.trim() === '') {
    throw new HelmxError('validation_error', 'artifactId must be a non-empty string', 400, { conversationId, artifactId })
  }
  if (options?.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0)) {
    throw new HelmxError('validation_error', `readArtifact maxBytes must be a non-negative safe integer (got ${String(options.maxBytes)})`, 400, {
      conversationId,
      artifactId,
      maxBytes: options.maxBytes,
    })
  }
  const assertReader = ctx.guardConversationAccess(conversationId, ['read'])
  const metadata = await ctx.artifactsSvc.get(artifactId).catch((error: unknown) => {
    if (error instanceof FileNotFoundError) throw new HelmxError('not_found', `artifact not found: ${artifactId}`, 404, { artifactId })
    throw error
  })
  if (!isArtifactReadable(ctx, conversationId, metadata.conversationId)) {
    throw new HelmxError(
      'artifact_forbidden',
      `artifact ${artifactId} belongs to conversation ${metadata.conversationId}, which is no longer live and outside conversation ${conversationId}'s fork/ancestor lineage; refusing unauthorized read`,
      403,
      { conversationId, artifactId, artifactConversationId: metadata.conversationId },
    )
  }
  // Live sources have their own scope. A deleted ancestor's retained files belong to the surviving fork history.
  const assertSource = metadata.conversationId !== conversationId && !ctx.store.isDeleted(metadata.conversationId)
    ? ctx.guardConversationAccess(metadata.conversationId, ['read']) : undefined
  assertReader()
  const bytes = await ctx.artifactsSvc.readBufferForMetadata(metadata, options)
  assertSource?.()
  assertReader()
  return { metadata: { ...metadata }, bytes }
}

export function buildAttachmentBlock(resolved: ReadonlyArray<ResolvedAttachmentItem>): string {
  const guidance = ['Attachments are stored as artifacts and are not automatically saved to the working directory.']
  if (resolved.some(({ ref }) => isTextMime(ref.mimeType) || ref.mimeType === BINARY_MIME)) {
    guidance.push('When available, use `read_artifact({ id })` to read or search text attachments, including possible text labeled `application/octet-stream`.')
  }
  if (resolved.some(({ ref }) => IMAGE_MIMES.has(ref.mimeType))) {
    guidance.push('Inspect images marked `inlined=true` directly when image input is supported.')
  }
  guidance.push('When a local file is needed or you cannot inspect an attachment directly, use `helmx artifacts get <id> --output <new-path>` if the CLI is available. Choose an unused path.')

  const lines = resolved.map(({ ref }) => {
    const inlined = IMAGE_MIMES.has(ref.mimeType) ? ', inlined=true' : ''
    return `- ${ref.name} (id=${ref.id}, mime=${ref.mimeType}, size=${ref.size} bytes${inlined})`
  })
  return `[Attached Files]\n${guidance.join('\n')}\n\n${lines.join('\n')}`
}

export async function buildAttachmentContent(
  ctx: ConversationCtx,
  effectiveText: string,
  resolved: ReadonlyArray<ResolvedAttachmentItem>,
  options?: { suffixText?: string },
): Promise<PromptContent> {
  const sections: string[] = []
  if (effectiveText.length > 0) sections.push(effectiveText)
  sections.push(buildAttachmentBlock(resolved))
  if (options?.suffixText !== undefined && options.suffixText.length > 0) sections.push(options.suffixText)
  const modelText = sections.join('\n\n')
  if (!resolved.some(({ ref }) => IMAGE_MIMES.has(ref.mimeType))) return modelText
  const parts: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [{ type: 'text', text: modelText }]
  for (const item of resolved) {
    if (!IMAGE_MIMES.has(item.ref.mimeType)) continue
    const bytes = await ctx.artifactsSvc.readBuffer(item.ref.id)
    parts.push({ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: item.ref.mimeType })
  }
  return parts
}

// ------------------------------------------------------------------
// Submissions & abort
// ------------------------------------------------------------------

export async function getConversationSubmission(
  ctx: ConversationCtx,
  id: number,
  requestId: string,
): Promise<ConversationSubmissionInfo | undefined> {
  ctx.assertOpen()
  if (typeof requestId !== 'string' || requestId.trim() === '') {
    throw new HelmxError('validation_error', 'requestId must be a non-empty string', 400)
  }
  requireConv(ctx.store, id)
  await requireSdkConversation(ctx.harness, id)
  const record = await ctx.harness.commit((tx) => tx.submissionByRequest(asConversationId(id), requestId), BACKGROUND_CONTEXT)
  if (!record) return undefined
  return {
    id: record.id, requestId: record.requestId ?? requestId, status: record.status,
    ...(record.status === 'unanswered' && record.entry === undefined ? { unplaced: true as const } : {}),
  }
}

function assertQueuedSubmissionId(id: number, submissionId: number): void {
  if (!Number.isSafeInteger(submissionId) || submissionId <= 0) {
    throw new HelmxError('validation_error', `submissionId must be a positive safe integer (received ${String(submissionId)})`, 400, {
      conversationId: id,
      submissionId,
    })
  }
}

/**
 * Read one still-queued input by submission ID (untruncated). Returns `undefined` once the submission has left
 * the queue; callers then fall back to the placed entry instead of overwriting it with a stale snapshot.
 */
export async function readQueuedInput(
  ctx: ConversationCtx,
  id: number,
  submissionId: number,
): Promise<ConversationQueuedInput | undefined> {
  ctx.assertOpen()
  assertQueuedSubmissionId(id, submissionId)
  requireConv(ctx.store, id)
  await requireSdkConversation(ctx.harness, id)
  const sub = await getSdkSubmission(ctx.harness, submissionId, BACKGROUND_CONTEXT)
  const rec = sub ? await sub.status(BACKGROUND_CONTEXT) : undefined
  if (rec === undefined) {
    throw new HelmxError('not_found', `submission ${submissionId} does not exist in conversation ${id}`, 404, { conversationId: id, submissionId })
  }
  if (!isSdkInputSubmissionFor(rec, id, submissionId)) {
    throw new HelmxError('not_found', `submission ${submissionId} does not belong to conversation ${id}`, 404, { conversationId: id, submissionId })
  }
  if (rec.status !== 'queued') return undefined
  // Copy inside the transaction: the document overlay settles once the commit returns.
  const item = await ctx.harness.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, asConversationId(id))
    const found = inbox.items.find((it) => it.id === submissionId) ?? (ctx.quietPending.has(id)
      ? (await tx.doc(QuietInbox, asConversationId(id))).items.find(it => it.id === submissionId) : undefined)
    return found === undefined ? undefined : (copyJson({ mode: found.mode, entry: found.entry }, { omitUndefinedProperties: true }) as unknown as { mode: string; entry?: { kind?: string; data?: unknown } })
  }, BACKGROUND_CONTEXT)
  if (item === undefined || (item.mode !== 'steer' && item.mode !== 'followUp')) return undefined
  const d = isPlainObject(item.entry?.data) ? item.entry.data : undefined
  if (d === undefined || typeof d['text'] !== 'string') return undefined
  const redact = (text: string) => ctx.stash.redact(text)
  const { whenBusy: _whenBusy, ...rest } = d
  const input = redactJsonValue({ ...rest, origin: publicInputOrigin(d.origin) }, redact, {
    stripUndefined: 'object-proto-only',
  }) as unknown as ConversationQueuedInput['input']
  return { conversationId: id, submissionId, input, mode: item.mode }
}

export async function waitForInput(
  ctx: ConversationCtx,
  id: number,
  submissionId: number,
  signal?: AbortSignal,
): Promise<ConversationInputResult> {
  if (!Number.isSafeInteger(submissionId) || submissionId <= 0) {
    throw new HelmxError('validation_error', `invalid submissionId: ${submissionId}`, 400)
  }
  requireConv(ctx.store, id)
  const assertRead = ctx.guardConversationAccess(id, ['read'])
  const waitContext = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT)
  const abortedErr = (): HelmxError =>
    new HelmxError('aborted', `waiting for result of submission ${submissionId} in conversation ${id} was cancelled`, 499, {
      conversationId: id,
      submissionId,
    })
  const runWaitOp = async <T>(op: () => Promise<T>): Promise<T> => {
    if (signal?.aborted) throw abortedErr()
    try {
      return await awaitWithContext(op(), waitContext)
    } catch (error) {
      if (signal?.aborted) throw abortedErr()
      throw error
    }
  }
  const submission = await runWaitOp(() => getSdkSubmission(ctx.harness, submissionId, waitContext))
  if (!submission) {
    throw new HelmxError('not_found', `submission not found: ${submissionId}`, 404, { conversationId: id, submissionId })
  }
  const status = await runWaitOp(() => submission.status(waitContext))
  if (!isSdkTurnSubmissionFor(status, id, submissionId)) {
    throw new HelmxError('not_found', `submission ${submissionId} does not belong to conversation ${id}`, 404, { conversationId: id, submissionId })
  }
  const settled = await runWaitOp(() => submission.wait(waitContext))
  assertRead()
  if (settled.status === 'unanswered') {
    const reason = settled.reason ?? 'unknown'
    const aborted = reason === 'aborted' || reason === 'interrupted' || reason === 'reset'
    throw new HelmxError(
      aborted ? 'turn_aborted' : 'turn_failed',
      `conversation ${id} turn produced no answer (${reason}${settled.detail !== undefined ? `: ${String(settled.detail)}` : ''})`,
      aborted ? 499 : 502,
      { conversationId: id, submissionId, reason, detail: settled.detail },
    )
  }
  if ((settled.type !== 'input' && settled.type !== 'continue') || settled.status !== 'done' || settled.answer === undefined) {
    throw new HelmxError('turn_failed', `submission ${submissionId} settled in non-terminal state ${settled.status}`, 502, {
      conversationId: id,
      submissionId,
      status: settled.status,
    })
  }
  const conversation = await runWaitOp(() => getSdkConversation(ctx.harness, id, waitContext))
  if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
  const raw = await runWaitOp(() => readEntryById(conversation, settled.answer!, waitContext))
  if (raw === undefined) {
    throw new HelmxError('not_found', `answer entry missing: ${settled.answer}`, 502, { conversationId: id, submissionId })
  }
  assertRead()
  const entry = toConversationEntry(raw)
  return { status: 'completed', conversationId: id, submissionId, entryId: Number(entry.id), text: ctx.stash.redact(assistantTextOfModel(entry.model)) }
}

function withdrawnDraft(ctx: ConversationCtx, data: unknown): Pick<ConversationWithdrawResponse, 'input'> {
  if (!isPlainObject(data) || typeof data['text'] !== 'string') return {}
  const input = {
    text: data['text'],
    ...(Array.isArray(data['attachments']) ? { attachments: data['attachments'] } : {}),
    ...(Array.isArray(data['references']) ? { references: normalizeContextReferences(data['references']) } : {}),
  }
  return { input: redactJsonValue(input, (text) => ctx.stash.redact(text), { stripUndefined: 'object-proto-only' }) as ConversationWithdrawResponse['input'] }
}

type QueuedMutation<R> = (
  ctx: ConversationCtx, id: number, opts: ConversationWithdrawRequest,
  guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void,
) => Promise<R>

function queuedMutation(action: 'withdrawal'): QueuedMutation<ConversationWithdrawResponse>
function queuedMutation(action: 'promotion'): QueuedMutation<ConversationPromoteQueuedResponse>
function queuedMutation(action: 'withdrawal' | 'promotion'): QueuedMutation<ConversationWithdrawResponse | ConversationPromoteQueuedResponse> {
  return async (ctx, id, { submissionId, requireDirectHuman }, guard, assertBeforeCommit) => {
    if (ctx.isClosed()) throw new HelmxError('runtime_closed', `kernel is closing; rejecting ${action}`, 503)
    assertQueuedSubmissionId(id, submissionId)
    if (guard !== undefined) ctx.assertMutationGuard(id, guard)
    assertBeforeCommit?.()
    ctx.assertNotDeleting(id)
    requireConv(ctx.store, id)
    const missing = () => new HelmxError('not_found', `submission ${submissionId} does not exist in conversation ${id}`, 404, { conversationId: id, submissionId })
    const sub = await getSdkSubmission(ctx.harness, submissionId, BACKGROUND_CONTEXT)
    const current = await sub?.status(BACKGROUND_CONTEXT)
    if (!current || !isSdkInputSubmissionFor(current, id, submissionId)) throw missing()
    ctx.assertNotDeleting(id)
    return ctx.tracker.withObservation(id, async () => {
      const check = () => ctx.checkGuards(id, guard, assertBeforeCommit)
      check()
      const checkSource = (entry: { kind?: unknown; data?: unknown } | undefined) => {
        if (requireDirectHuman === true && (entry?.kind !== 'helmx.input' || !isDirectHumanInput(entry.data))) {
          throw new HelmxError('submission_source_mismatch', `Submission ${submissionId} is not a direct human input`, 409, { conversationId: id, submissionId })
        }
      }

      // Ownership and placement can change between the public lookup and the serialized SDK commit.
      const subId = asSubmissionId(submissionId)
      let requestId: string | undefined
      const response = await ctx.harness.commit<ConversationWithdrawResponse | ConversationPromoteQueuedResponse | undefined>(async (tx) => {
        const record = await tx.submission(subId)
        if (!record || !isSdkInputSubmissionFor(record, id, submissionId)) {
          if (action === 'withdrawal') throw missing()
          return undefined
        }
        if (record.status !== 'queued') {
          const status = record.status === 'placed' ? 'already_placed' : 'settled'
          const entry = record.entry !== undefined && (requireDirectHuman === true || action === 'withdrawal')
            ? await tx.entry(record.entry) : undefined
          checkSource(entry)
          const draft = action === 'withdrawal' ? withdrawnDraft(ctx, entry?.data) : {}
          return { status, ...(record.entry !== undefined ? { entryId: record.entry } : {}), ...draft }
        }
        if (action === 'promotion') check()
        let inbox = await tx.doc(InboxDoc, asConversationId(id))
        let index = inbox.items.findIndex((item) => item.id === subId)
        const internal = index < 0 && ctx.quietPending.has(id)
        if (internal) {
          inbox = await tx.doc(QuietInbox, asConversationId(id))
          index = inbox.items.findIndex(item => item.id === subId)
        }
        const item = inbox.items[index]
        checkSource(item?.entry)
        if (action === 'withdrawal') {
          const draft = withdrawnDraft(ctx, item?.entry?.data)
          check()
          tx.settleSubmission(subId, { status: 'unanswered', reason: 'aborted' })
          if (index >= 0) inbox.items.splice(index, 1)
          if (internal && !inbox.items.length) ctx.quietPending.delete(id)
          requestId = record.requestId
          return { status: 'withdrawn', ...draft }
        }
        if (!item) return { status: 'already_placed' }
        if (item.mode === 'write') {
          throw new HelmxError('validation_error', `submission ${submissionId} is an internal write and cannot be promoted`, 400, { conversationId: id, submissionId })
        }
        const live = await tx.doc(LiveDoc, asConversationId(id))
        if ((isPlainObject(item.entry?.data) && item.entry.data.quiet === true) || await isQuietRun(tx, live.run ?? live.runFailure)) {
          throw new HelmxError('conversation_busy', 'Cannot promote across an internal turn. This message remains queued.', 409)
        }
        if (item.mode === 'steer') return { status: 'already_steer' }
        check()
        item.mode = 'steer'
        return { status: 'promoted' }
      }, BACKGROUND_CONTEXT)
      if (!response) throw missing()
      if (response.status === 'withdrawn') ctx.tracker.dropSubmission(id, submissionId, requestId)
      return response
    })
  }
}

export const withdrawQueuedInput = queuedMutation('withdrawal')
export const promoteQueuedInput = queuedMutation('promotion')

async function abortLiveConversation(
  ctx: ConversationCtx, id: number, insideMutationGate: boolean, assertBeforeAbort: () => void,
): Promise<void> {
  const conversation = await requireSdkConversation(ctx.harness, id)
  if (!ctx.exists(id)) return
  return ctx.tracker.withObservation(id, async () => {
    if (!ctx.exists(id)) return
    assertBeforeAbort()
    const wasBusy = ctx.tracker.hasLiveWork(id)
    await conversation.abort(BACKGROUND_CONTEXT)
    if (ctx.runtimeModelOverrides.get(id)?.resetOnRunEnd === true) {
      await resetRuntimeModelOnRunEnd(ctx, id, insideMutationGate ? { insideMutationGate: true } : undefined)
    }
    if (wasBusy) ctx.tracker.settleAborted(id)
    else ctx.tracker.clearQueuedTracking(id)
  })
}

export async function abortConversation(
  ctx: ConversationCtx,
  id: number,
  opts?: { assertBeforeCommit?: () => void },
): Promise<void> {
  if (ctx.isDeleting(id)) return
  const assertControl = ctx.guardConversationAccess(id, ['control'])
  const check = () => {
    opts?.assertBeforeCommit?.()
    assertControl()
  }
  const run = async (): Promise<void> => {
    if (ctx.isDeleting(id)) return
    check()
    return abortLiveConversation(ctx, id, opts?.assertBeforeCommit !== undefined, check)
  }
  return opts?.assertBeforeCommit !== undefined ? ctx.withMutationGate(id, run) : run()
}

export async function abortConversationGuarded(
  ctx: ConversationCtx,
  id: number,
  guard: GuardedMutationExpectation,
): Promise<void> {
  if (ctx.isDeleting(id)) return
  const assertControl = ctx.guardConversationAccess(id, ['control'])
  const check = () => {
    ctx.assertMutationGuard(id, guard)
    assertControl()
  }
  return ctx.withMutationGate(id, async () => {
    if (ctx.isDeleting(id)) return
    if (!ctx.isStarted()) {
      const inspection = await ctx.harness.inspect(BACKGROUND_CONTEXT)
      if (ctx.isDeleting(id)) return
      if (inspection.scheduling === 'paused') {
        let matched = false
        for (const task of inspection.tasks) {
          if (Number(task.record.conversationId) !== id) continue
          matched = true
          check()
          await ctx.harness.abortTask(task.record.id, BACKGROUND_CONTEXT)
        }
        if (!matched) check()
        return
      }
    }
    return abortLiveConversation(ctx, id, true, check)
  })
}

// ------------------------------------------------------------------
// Out-of-band single-shot text completion
// ------------------------------------------------------------------

export async function completeConversationText(
  ctx: ConversationCtx,
  input: Parameters<HelmxHostCoreApi['completeText']>[0],
): Promise<string> {
  input.signal?.throwIfAborted()
  const explicitModel = input.model?.trim()
  const requestedLevel = input.thinkingLevel
  if (requestedLevel !== undefined && requestedLevel !== 'default' && !MODEL_THINKING_LEVELS.includes(requestedLevel)) {
    throw new HelmxError('validation_error', `Invalid thinkingLevel '${requestedLevel}'. Expected default or one of ${MODEL_THINKING_LEVELS.join(' | ')}`, 400)
  }
  let effective: string | undefined
  let inherited: ResolvedModelRef | undefined
  let profileId: string | undefined
  if (input.conversationId !== undefined) {
    const meta = ctx.store.getConv(input.conversationId)
    if (meta === undefined) {
      throw new HelmxError('not_found', `Conversation not found: ${input.conversationId}`, 404, { conversationId: input.conversationId })
    }
    profileId = meta.profileId
    if (!explicitModel) inherited = await resolveEffectiveModelDetails(ctx, meta.modelOverride, profileId)
    effective = explicitModel || inherited?.canonicalRef
    if (effective === undefined || effective === '') {
      throw new HelmxError(
        'model_not_configured',
        `Conversation ${input.conversationId} has no effective model resolved; cannot run text completion`,
        409,
        { conversationId: input.conversationId },
      )
    }
  } else {
    const rawGlobal = ctx.registry.defaultModel?.trim()
    effective = explicitModel || rawGlobal || undefined
    if (effective === undefined) {
      throw new HelmxError('model_not_configured', 'No explicit model or global defaultModel configured; cannot run stateless text completion', 409)
    }
  }
  const ref = inherited ?? ctx.registry.resolveModelRef(effective)
  const models = ctx.registry.models
  const model = models.getModel(ref.provider, ref.modelId)
  if (model === undefined) {
    throw new HelmxError('model_not_found', `Effective model '${effective}' is not in the current model set (may have been removed on hot reload)`, 409, { model: effective })
  }
  if (ctx.registry.isModelDisabled(ref.provider, ref.modelId)) {
    throw new HelmxError('model_disabled', `Model ${ref.provider}/${ref.modelId} is disabled; cannot run text completion`, 409, { model: effective })
  }
  if (ref.executionMode === 'agent_turn') {
    const code = ctx.registry.statelessCompletionErrorCodeOf(ref.provider)
    const canonicalRef = `${ref.provider}/${ref.modelId}`
    throw new HelmxError(code, `Model ${canonicalRef} uses executionMode 'agent_turn' and does not support stateless text completion`, 409, {
      model: effective,
      canonicalRef,
      executionMode: ref.executionMode,
    })
  }
  const level = requestedLevel === 'default'
    ? await resolveEffectiveThinkingLevel(ctx, undefined, profileId, ref, ref.tierThinkingLevel)
    : clampThinkingLevelForModel(models, ref, requestedLevel)
  const reasoning = model.reasoning ? asSdkThinkingLevel(level) : undefined
  input.signal?.throwIfAborted()
  const protection = getModelContentProtection(() => ctx.contentProtection?.())
  const redact = (text: string) => ctx.stash.redact(text)
  const context: Parameters<typeof models.completeSimple>[1] = {
    systemPrompt: protection ? input.systemPrompt : redact(input.systemPrompt),
    messages: [{ role: 'user', content: protection ? input.text : redact(input.text), timestamp: Date.now() }],
  }
  const options = {
    signal: input.signal,
    ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    ...(reasoning !== undefined && reasoning !== 'off' ? { reasoning } : {}),
  }
  const message = protection
    ? await completeProtectedModel(models, model, context, options, protection, { conversationId: input.conversationId }, redact)
    : await models.completeSimple(model, context, options)
  input.signal?.throwIfAborted()
  if (message.stopReason !== 'stop') {
    throw new HelmxError(
      'model_completion_unavailable',
      `Text completion did not finish cleanly (stopReason=${message.stopReason}${message.errorMessage !== undefined ? `: ${ctx.stash.redact(String(message.errorMessage)).slice(0, 200)}` : ''}); refusing to return partial text`,
      502,
      { stopReason: message.stopReason },
    )
  }
  const text = (message.content as Array<{ type?: string; text?: string }>)
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
  return protection ? captureModelText(protection, input.conversationId, redact)(text) : redact(text)
}
