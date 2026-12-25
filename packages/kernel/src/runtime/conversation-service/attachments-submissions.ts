/**
 * Conversation attachment authorization/content assembly, submission inspection/wait/withdraw/promote/abort,
 * and out-of-band single-shot text completion.
 */
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { copyJson } from '@earendil-works/chord/json'
import { InboxDoc } from '@earendil-works/pi-durable'
import { FileNotFoundError } from '@helmx/env-io'
import {
  HelmxError,
  isPlainObject,
  redactJsonValue,
  type ArtifactMetadata,
  type ConversationAttachmentRef,
  type ConversationInputResult,
  type ConversationPromoteQueuedResponse,
  type ConversationQueuedInput,
  type ConversationSubmissionInfo,
  type ConversationWithdrawResponse,
  type GuardedMutationExpectation,
  type ReadArtifactOptions,
} from '@helmx/protocol'
import { BINARY_MIME, isTextMime } from '../../services/file-mime.js'
import { normalizeContextReferences } from '../conversation-mirror.js'
import { requireConv } from '../conversation-require.js'
import { assistantTextOfModel, readEntryById, toConversationEntry } from '../entries.js'
import { requireModelRef } from '../models.js'
import {
  asConversationId,
  asSubmissionId,
  getSdkConversation,
  getSdkSubmission,
  isSdkInputSubmissionFor,
  isSdkTurnSubmissionFor,
} from '../sdk-ids.js'
import type { ConversationCtx } from './ctx.js'
import { resetRuntimeModelOnRunEnd, resolveEffectiveModelDetails } from './profile-lifecycle.js'

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export type PromptContent =
  | string
  | Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>

export interface ResolvedAttachmentItem {
  ref: ConversationAttachmentRef
}

function isParentAncestorOrSelf(ctx: ConversationCtx, childId: number, ancestorId: number): boolean {
  if (childId === ancestorId) return true
  let current: number | undefined = childId
  const seen = new Set<number>()
  for (let depth = 0; depth < 32 && current !== undefined && !seen.has(current); depth += 1) {
    seen.add(current)
    if (current === ancestorId) return true
    current = ctx.store.getConv(current)?.parentConversationId
  }
  return false
}

export function isArtifactAuthorized(ctx: ConversationCtx, conversationId: number, targetId: number): boolean {
  if (conversationId === targetId) return true
  const visited = new Set<number>([conversationId])
  const queue: Array<{ id: number; depth: number }> = [{ id: conversationId, depth: 0 }]
  for (let i = 0; i < queue.length; i += 1) {
    const { id, depth } = queue[i]!
    if (depth >= 32) continue
    for (const next of [ctx.store.getConv(id)?.parentConversationId, ctx.forkSources.get(id)?.conversationId]) {
      if (next === undefined || visited.has(next)) continue
      if (next === targetId) return true
      visited.add(next)
      queue.push({ id: next, depth: depth + 1 })
    }
  }
  return false
}

export function isArtifactReadable(ctx: ConversationCtx, conversationId: number, artifactConversationId: number): boolean {
  if (!ctx.store.isDeleted(artifactConversationId) && ctx.store.getConv(artifactConversationId) !== undefined) return true
  return isArtifactAuthorized(ctx, conversationId, artifactConversationId) || isParentAncestorOrSelf(ctx, artifactConversationId, conversationId)
}

export async function resolveAuthorizedAttachments(
  ctx: ConversationCtx,
  conversationId: number,
  attachmentIds: readonly string[],
): Promise<Array<{ ref: ConversationAttachmentRef; metadata: ArtifactMetadata }>> {
  const out: Array<{ ref: ConversationAttachmentRef; metadata: ArtifactMetadata }> = []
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
    out.push({ ref: { id: metadata.id, name: metadata.name, mimeType: metadata.mimeType, size: metadata.size }, metadata })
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
  return { metadata: { ...metadata }, bytes: await ctx.artifactsSvc.readBufferForMetadata(metadata, options) }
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
  if (typeof requestId !== 'string' || requestId.trim() === '') {
    throw new HelmxError('validation_error', 'requestId must be a non-empty string', 400)
  }
  requireConv(ctx.store, id)
  if (!(await getSdkConversation(ctx.harness, id, BACKGROUND_CONTEXT))) {
    throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
  }
  const record = await ctx.harness.commit((tx) => tx.submissionByRequest(asConversationId(id), requestId), BACKGROUND_CONTEXT)
  if (!record) return undefined
  return {
    id: record.id, requestId: record.requestId ?? requestId, status: record.status,
    ...(record.status === 'unanswered' && record.entry === undefined ? { unplaced: true as const } : {}),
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
  if (!Number.isSafeInteger(submissionId) || submissionId <= 0) {
    throw new HelmxError('validation_error', `submissionId must be a positive safe integer (received ${String(submissionId)})`, 400, {
      conversationId: id,
      submissionId,
    })
  }
  requireConv(ctx.store, id)
  if (!(await getSdkConversation(ctx.harness, id, BACKGROUND_CONTEXT))) {
    throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
  }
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
    const found = inbox.items.find((it) => it.id === submissionId)
    return found === undefined ? undefined : (copyJson({ mode: found.mode, entry: found.entry }, { omitUndefinedProperties: true }) as unknown as { mode: string; entry?: { kind?: string; data?: unknown } })
  }, BACKGROUND_CONTEXT)
  if (item === undefined || (item.mode !== 'steer' && item.mode !== 'followUp')) return undefined
  const d = isPlainObject(item.entry?.data) ? item.entry.data : undefined
  if (d === undefined || typeof d['text'] !== 'string') return undefined
  const redact = (text: string) => ctx.stash.redact(text)
  const { whenBusy: _whenBusy, ...rest } = d
  const input = redactJsonValue({ ...rest, origin: d['origin'] === 'agent' || d['origin'] === 'trigger' ? d['origin'] : 'human' }, redact, {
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
  const entry = toConversationEntry(raw)
  return { status: 'completed', conversationId: id, submissionId, entryId: Number(entry.id), text: ctx.stash.redact(assistantTextOfModel(entry.model)) }
}

async function requireOwnedQueuedSubmission(
  ctx: ConversationCtx,
  id: number,
  raw: number,
  actionLabel: string,
  guard?: GuardedMutationExpectation,
  assertBeforeCommit?: () => void,
) {
  if (ctx.o.isClosed()) throw new HelmxError('runtime_closed', `kernel is closing; rejecting ${actionLabel}`, 503)
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new HelmxError('validation_error', `submissionId must be a positive safe integer (received ${String(raw)})`, 400, {
      conversationId: id,
      submissionId: raw,
    })
  }
  if (guard !== undefined) ctx.assertMutationGuard(id, guard)
  assertBeforeCommit?.()
  ctx.assertNotDeleting(id)
  requireConv(ctx.store, id)
  const sub = await getSdkSubmission(ctx.harness, raw, BACKGROUND_CONTEXT)
  const rec = sub ? await sub.status(BACKGROUND_CONTEXT) : undefined
  if (rec === undefined || !isSdkInputSubmissionFor(rec, id, raw)) {
    throw new HelmxError('not_found', `submission ${raw} does not exist in conversation ${id}`, 404, { conversationId: id, submissionId: raw })
  }
  ctx.assertNotDeleting(id)
  if (guard !== undefined) ctx.assertMutationGuard(id, guard)
  assertBeforeCommit?.()
}

export async function withdrawQueuedInput(
  ctx: ConversationCtx,
  id: number,
  opts: { submissionId: number },
  guard?: GuardedMutationExpectation,
  assertBeforeCommit?: () => void,
): Promise<ConversationWithdrawResponse> {
  const raw = opts.submissionId
  await requireOwnedQueuedSubmission(ctx, id, raw, 'withdrawal', guard, assertBeforeCommit)
  const subId = asSubmissionId(raw)
  const { response, requestId } = await ctx.harness.commit(async (tx): Promise<{
    response: ConversationWithdrawResponse; requestId?: string
  }> => {
    const record = await tx.submission(subId)
    if (record === undefined || !isSdkInputSubmissionFor(record, id, raw)) {
      throw new HelmxError('not_found', `submission ${raw} does not exist in conversation ${id}`, 404, { conversationId: id, submissionId: raw })
    }
    if (record.status !== 'queued') {
      const status = record.status === 'placed' ? 'already_placed' : 'settled'
      if (record.entry === undefined) return { response: { status } }
      const placed = await tx.entry(record.entry)
      return { response: { status, entryId: record.entry, ...withdrawnDraft(ctx, placed?.data) } }
    }
    const inbox = await tx.doc(InboxDoc, asConversationId(id))
    const index = inbox.items.findIndex((item) => item.id === subId)
    const draft = withdrawnDraft(ctx, inbox.items[index]?.entry?.data)
    ctx.assertNotDeleting(id)
    if (guard !== undefined) ctx.assertMutationGuard(id, guard)
    assertBeforeCommit?.()
    tx.settleSubmission(subId, { status: 'unanswered', reason: 'aborted' })
    if (index >= 0) inbox.items.splice(index, 1)
    return { response: { status: 'withdrawn', ...draft }, requestId: record.requestId }
  }, BACKGROUND_CONTEXT)
  if (response.status === 'withdrawn') ctx.tracker.dropSubmission(id, raw, requestId)
  return response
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

export async function promoteQueuedInput(
  ctx: ConversationCtx,
  id: number,
  opts: { submissionId: number },
  guard?: GuardedMutationExpectation,
  assertBeforeCommit?: () => void,
): Promise<ConversationPromoteQueuedResponse> {
  const raw = opts.submissionId
  await requireOwnedQueuedSubmission(ctx, id, raw, 'promotion', guard, assertBeforeCommit)
  const subId = asSubmissionId(raw)
  const result = await ctx.harness.commit<ConversationPromoteQueuedResponse | { status: 'not_found' }>(async (tx) => {
    const record = await tx.submission(subId)
    if (record === undefined || !isSdkInputSubmissionFor(record, id, raw)) return { status: 'not_found' as const }
    if (record.status !== 'queued') {
      return {
        status: record.status === 'placed' ? ('already_placed' as const) : ('settled' as const),
        ...('entry' in record && typeof record.entry === 'number' ? { entryId: record.entry } : {}),
      }
    }
    ctx.assertNotDeleting(id)
    if (guard !== undefined) ctx.assertMutationGuard(id, guard)
    assertBeforeCommit?.()
    const inbox = await tx.doc(InboxDoc, asConversationId(id))
    const item = inbox.items.find((entry) => entry.id === subId)
    if (item === undefined) return { status: 'already_placed' as const }
    if (item.mode === 'write') {
      throw new HelmxError('validation_error', `submission ${raw} is an internal write and cannot be promoted`, 400, {
        conversationId: id,
        submissionId: raw,
      })
    }
    if (item.mode === 'steer') return { status: 'already_steer' as const }
    item.mode = 'steer'
    return { status: 'promoted' as const }
  }, BACKGROUND_CONTEXT)
  if (result.status === 'not_found') {
    throw new HelmxError('not_found', `submission ${raw} does not exist in conversation ${id}`, 404, { conversationId: id, submissionId: raw })
  }
  return result
}

async function finishAbort(ctx: ConversationCtx, id: number, insideMutationGate: boolean): Promise<void> {
  if (ctx.runtimeModelOverrides.get(id)?.resetOnRunEnd === true) {
    await resetRuntimeModelOnRunEnd(ctx, id, insideMutationGate ? { insideMutationGate: true } : undefined)
  }
}

export async function abortConversation(
  ctx: ConversationCtx,
  id: number,
  opts?: { assertBeforeCommit?: () => void },
): Promise<void> {
  const run = async (): Promise<void> => {
    if (ctx.isDeleting(id)) return
    opts?.assertBeforeCommit?.()
    const conversation = await getSdkConversation(ctx.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    if (ctx.isDeleting(id)) return
    opts?.assertBeforeCommit?.()
    const wasBusy = ctx.tracker.hasLiveWork(id)
    await conversation.abort(BACKGROUND_CONTEXT)
    await finishAbort(ctx, id, opts?.assertBeforeCommit !== undefined)
    if (wasBusy) ctx.tracker.settleAborted(id)
    else ctx.tracker.clearQueuedTracking(id)
  }
  if (ctx.isDeleting(id)) return
  return opts?.assertBeforeCommit !== undefined ? ctx.withMutationGate(id, run) : run()
}

export async function abortConversationGuarded(
  ctx: ConversationCtx,
  id: number,
  guard: GuardedMutationExpectation,
): Promise<void> {
  if (ctx.isDeleting(id)) return
  return ctx.withMutationGate(id, async () => {
    if (ctx.isDeleting(id)) return
    if (!ctx.o.isStarted()) {
      const inspection = await ctx.harness.inspect(BACKGROUND_CONTEXT)
      if (ctx.isDeleting(id)) return
      if (inspection.scheduling === 'paused') {
        let matched = false
        for (const task of inspection.tasks) {
          if (Number(task.record.conversationId) !== id) continue
          matched = true
          ctx.assertMutationGuard(id, guard)
          await ctx.harness.abortTask(task.record.id, BACKGROUND_CONTEXT)
        }
        if (!matched) ctx.assertMutationGuard(id, guard)
        return
      }
    }
    const conversation = await getSdkConversation(ctx.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    if (ctx.isDeleting(id)) return
    ctx.assertMutationGuard(id, guard)
    const wasBusy = ctx.tracker.hasLiveWork(id)
    await conversation.abort(BACKGROUND_CONTEXT)
    await finishAbort(ctx, id, true)
    if (wasBusy) ctx.tracker.settleAborted(id)
    else ctx.tracker.clearQueuedTracking(id)
  })
}

// ------------------------------------------------------------------
// Out-of-band single-shot text completion
// ------------------------------------------------------------------

export async function completeConversationText(
  ctx: ConversationCtx,
  input: {
    conversationId?: number
    model?: string
    systemPrompt: string
    text: string
    maxTokens?: number
    signal?: AbortSignal
  },
): Promise<string> {
  input.signal?.throwIfAborted()
  const explicitModel = input.model?.trim()
  let effective: string | undefined
  if (input.conversationId !== undefined) {
    const meta = ctx.store.getConv(input.conversationId)
    if (meta === undefined) {
      throw new HelmxError('not_found', `Conversation not found: ${input.conversationId}`, 404, { conversationId: input.conversationId })
    }
    effective =
      explicitModel !== undefined && explicitModel !== ''
        ? explicitModel
        : (await resolveEffectiveModelDetails(ctx, meta.modelOverride, meta.profileId))?.canonicalRef
    if (effective === undefined || effective === '') {
      throw new HelmxError(
        'model_not_configured',
        `Conversation ${input.conversationId} has no effective model resolved; cannot run text completion`,
        409,
        { conversationId: input.conversationId },
      )
    }
  } else {
    const rawGlobal = ctx.o.defaultModel()?.trim()
    effective = explicitModel || rawGlobal || undefined
    if (effective === undefined) {
      throw new HelmxError('model_not_configured', 'No explicit model or global defaultModel configured; cannot run stateless text completion', 409)
    }
  }
  const ref = ctx.o.resolveModelRef !== undefined ? ctx.o.resolveModelRef(effective) : requireModelRef(effective)
  const models = ctx.o.models()
  const model = models.getModel(ref.provider, ref.modelId)
  if (model === undefined) {
    throw new HelmxError('model_not_found', `Effective model '${effective}' is not in the current model set (may have been removed on hot reload)`, 409, { model: effective })
  }
  if ((ctx.o.isModelDisabled ?? (() => false))(ref.provider, ref.modelId)) {
    throw new HelmxError('model_disabled', `Model ${ref.provider}/${ref.modelId} is disabled; cannot run text completion`, 409, { model: effective })
  }
  if ('executionMode' in ref && ref.executionMode === 'agent_turn') {
    const code = ctx.o.statelessCompletionErrorCodeOf?.(ref.provider) ?? 'stateless_completion_unsupported'
    const canonicalRef = `${ref.provider}/${ref.modelId}`
    throw new HelmxError(code, `Model ${canonicalRef} uses executionMode 'agent_turn' and does not support stateless text completion`, 409, {
      model: effective,
      canonicalRef,
      executionMode: ref.executionMode,
    })
  }
  input.signal?.throwIfAborted()
  const message = await models.completeSimple(
    model,
    {
      systemPrompt: ctx.stash.redact(input.systemPrompt),
      messages: [{ role: 'user', content: ctx.stash.redact(input.text), timestamp: Date.now() }],
    },
    { signal: input.signal, ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}) },
  )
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
  return ctx.stash.redact(text)
}
