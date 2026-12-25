/**
 * ConversationService: unified facade backed by a single private `ConversationCtx` and cohesive function modules
 * under `runtime/conversation-service/` (profile-lifecycle, attachments-submissions, input-rewind, guarded-mutations).
 */
import { createHash } from 'node:crypto'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  DEFAULT_CONVERSATION_LIST_LIMIT,
  HelmxError,
  isConversationArchived,
  splitSearchTerms,
  type ArtifactMetadata,
  type ConversationAttachmentRef,
  type ConversationBulkDeleteResponse,
  type ConversationDetail,
  type ConversationDetailOptions,
  type ConversationEntry,
  type ConversationForkSource,
  type ConversationGrepOptions,
  type ConversationGrepResponse,
  type ConversationInit,
  type ConversationInputAdmission,
  type ConversationInputResult,
  type ConversationSubmissionAccepted,
  type ConversationListFilter,
  type ConversationListPage,
  type ConversationListQuery,
  type ConversationOwnership,
  type ConversationPatch,
  type ConversationPromoteQueuedResponse,
  type ConversationSearchResponse,
  type ConversationQueuedInput,
  type ConversationSubmissionInfo,
  type ConversationSummary,
  type ConversationWithdrawResponse,
  type GuardedMutationExpectation,
  type HelmxAgentReportOptions,
  type HubActivityCounts,
  type Profile,
  type ReadArtifactOptions,
} from '@helmx/protocol'
import { normalizeAgentReportOptions } from '../plugins/host-api.js'
import { ConversationDetailService } from './conversation-detail.js'
import { requireConv } from './conversation-require.js'
import {
  abortConversation,
  abortConversationGuarded,
  buildAttachmentBlock,
  buildAttachmentContent,
  completeConversationText,
  getConversationSubmission,
  readQueuedInput,
  isArtifactAuthorized,
  isArtifactReadable,
  promoteQueuedInput,
  readAuthorizedArtifact,
  resolveAuthorizedAttachments,
  waitForInput,
  withdrawQueuedInput,
  type PromptContent,
  type ResolvedAttachmentItem,
} from './conversation-service/attachments-submissions.js'
import {
  createConversationCtx,
  type ConversationCtx,
  type ConversationServiceOptions,
  type ReadConversationFileOptions,
} from './conversation-service/ctx.js'
import { watchConversationFile, type FileWatchOptions } from './conversation-service/file-watch.js'
import { assertGuardShape } from './conversation-service/guarded-mutations.js'
import {
  collectHistoryBoundaries,
  continueConversation,
  submitInput,
  type SubmitInputOptions,
} from './conversation-service/input-rewind.js'
import {
  alignConversationModel,
  alignConversations,
  applyRuntimeModelOverride,
  assertDeletionExcludesCaller,
  bulkDeleteConversations,
  compactConversation,
  createConversation,
  deleteConversation,
  deleteConversationGuarded,
  forkConversation,
  readProfile,
  recoverConversations,
  resetConversation,
  resetRuntimeModelOnRunEnd,
  resolveEffectiveModelDetails,
  resolveEffectiveThinkingLevel,
  updateConversationConfiguration,
} from './conversation-service/profile-lifecycle.js'
import type { SearchOptions } from './fts-search.js'
import { normalizeConversationSearchInput } from './guards/conversation-guards.js'
import type { ResolvedModelRef } from './models.js'
import { getSdkConversation } from './sdk-ids.js'
import type { ConversationFileContent, ConversationFileReadScope } from './workspace-files.js'

export type { ConversationFileContent, ConversationFileReadScope, ReadConversationFileOptions, SubmitInputOptions }

export class ConversationService {
  private readonly ctx: ConversationCtx
  private readonly detailOps: ConversationDetailService

  constructor(options: ConversationServiceOptions) {
    this.ctx = createConversationCtx(options)
    this.detailOps = new ConversationDetailService({
      harness: options.harness,
      store: options.store,
      stash: options.stash,
      getConversation: (id) => this.getConversation(id),
      collectHistoryBoundaries,
      ensureContextUsage: (id) => options.tracker.ensureContextUsage(id),
    })
  }

  private async runGuarded<T>(id: number, guard: GuardedMutationExpectation, op: () => Promise<T>): Promise<T> {
    this.ctx.assertWritable()
    assertGuardShape(guard)
    return this.ctx.withMutationGate(id, op)
  }

  private async runWritable<T>(
    id: number,
    extra: { assertBeforeCommit?: () => void } | undefined,
    op: () => Promise<T>,
    alwaysGate = true,
  ): Promise<T> {
    this.ctx.assertWritable()
    return alwaysGate || extra?.assertBeforeCommit !== undefined ? this.ctx.withMutationGate(id, op) : op()
  }

  deletingModeOf(id: number): 'guarded' | 'unguarded' | undefined {
    return this.ctx.deletingConversations.get(id)
  }

  async commitChildRegistration(parentId: number, childId: number, onAdmitted: () => void): Promise<void> {
    await this.ctx.withMutationGate(parentId, async () => {
      if (this.ctx.isDeleting(parentId) || this.ctx.store.getConv(parentId) === undefined || this.ctx.store.isDeleted(parentId)) {
        this.ctx.store.deleteConv(childId)
        await this.ctx.store.flushPublic()
        throw new HelmxError('not_found', `Parent conversation ${parentId} not found`, 404, { parentConversationId: parentId })
      }
      onAdmitted()
    })
  }

  assertMutationGuard(id: number, guard: GuardedMutationExpectation): void {
    this.ctx.assertMutationGuard(id, guard)
  }

  async abortConversationGuarded(id: number, guard: GuardedMutationExpectation): Promise<void> {
    this.ctx.assertWritable()
    assertGuardShape(guard)
    return abortConversationGuarded(this.ctx, id, guard)
  }

  async submitInputGuarded(
    id: number,
    text: string,
    opts?: SubmitInputOptions,
    guard: GuardedMutationExpectation = {},
  ): Promise<ConversationInputAdmission> {
    this.ctx.assertWritable()
    assertGuardShape(guard)
    if (opts?.whenIdle !== undefined && opts.whenIdle !== 'reject') {
      throw new HelmxError('validation_error', 'guarded submission whenIdle only allows reject', 400)
    }
    if (opts?.replaceFromEntryId !== undefined) {
      throw new HelmxError(
        'validation_error',
        'automated guarded submission does not support replaceFromEntryId (automation must not rewrite history)',
        400,
        { conversationId: id, replaceFromEntryId: opts.replaceFromEntryId },
      )
    }
    this.ctx.assertOpen()
    this.ctx.assertMutationGuard(id, guard)
    return submitInput(this.ctx, id, text, { ...opts, mutationGuard: guard })
  }

  summaryWithOwnership(id: number): ConversationSummary { return this.ctx.summaryWithOwnership(id) }
  withOwnership(summary: ConversationSummary): ConversationSummary { return this.ctx.withOwnership(summary) }
  forkSourceOf(id: number): ConversationForkSource | undefined { return this.ctx.forkSourceOf(id) }
  recordForkSource(conversationId: number, sourceConversationId: number, entryId?: number): void {
    this.ctx.recordForkSource(conversationId, sourceConversationId, entryId)
  }
  effectiveModelRefOf(id: number): string | undefined { return this.ctx.effectiveModelRefs.get(id) }
  setEffectiveModelRef(id: number, rawRef: string | undefined): void { this.ctx.setEffectiveModelRef(id, rawRef) }
  isConversationBusy(id: number): boolean { return this.ctx.tracker.isConversationBusy(id) || this.ctx.tracker.hasQueuedInputs(id) }
  activitySnapshot(): HubActivityCounts { return this.ctx.tracker.activitySnapshot() }
  onActivityBusyEntered(listener: () => void): () => void { return this.ctx.tracker.onActivityBusyEntered(listener) }

  private filterConversationMetas(filter?: ConversationListQuery) {
    const queryTerms = filter?.q?.trim() ? splitSearchTerms(filter.q.trim()).map((t) => t.toLowerCase()) : undefined
    const cwdPrefix = filter?.cwd?.trim() ? filter.cwd.trim().replace(/[\\/]+$/, '') || filter.cwd.trim() : undefined
    // Only status needs the live tracker. Defer full summary projection until after paging.
    const candidates = filter?.conversationIds === undefined ? this.ctx.store.listConvs()
      : [...new Set(filter.conversationIds)].flatMap(id => this.ctx.store.getConv(id) ?? [])
    const items = candidates.filter((s) => {
      if (filter?.profileId && s.profileId !== filter.profileId) return false
      if (filter?.tag && !s.tags.includes(filter.tag)) return false
      if (filter?.ownedBy && filter.ownedBy !== 'all' && (s.ownedBy ?? 'human') !== filter.ownedBy) return false
      if (filter?.parentConversationId !== undefined && s.parentConversationId !== filter.parentConversationId) return false
      if (filter?.level === 'top' && s.parentConversationId !== undefined) return false
      if (filter?.nodeId && (s.nodeId || 'local') !== filter.nodeId) return false
      if (cwdPrefix !== undefined) {
        const convCwd = s.cwd.replace(/[\\/]+$/, '') || s.cwd
        if (convCwd !== cwdPrefix && !convCwd.startsWith(`${cwdPrefix}/`) && !convCwd.startsWith(`${cwdPrefix}\\`)) return false
      }
      if (queryTerms?.length) {
        const haystack = `${s.title}\n${s.cwd}\n${s.profileId}\n${s.tags.join('\n')}`.toLowerCase()
        if (!queryTerms.every((term) => haystack.includes(term))) return false
      }
      return !filter?.status || this.ctx.tracker.summaryOf(s.id).status === filter.status
    })
    const sort = filter?.sort ?? 'id'
    if (sort !== 'id' || filter?.conversationIds !== undefined) items.sort((a, b) => b[sort] - a[sort] || b.id - a.id)
    return items
  }

  listConversations(filter?: ConversationListFilter): ConversationSummary[] {
    const items = this.filterConversationMetas(filter)
    return (filter?.limit !== undefined ? items.slice(0, filter.limit) : items).map(({ id }) => this.ctx.summaryWithOwnership(id))
  }

  listConversationPage({ limit = DEFAULT_CONVERSATION_LIST_LIMIT, cursor, ...filter }: ConversationListQuery): ConversationListPage {
    const appliedFilter = { ...filter, sort: filter.sort ?? 'updatedAt', level: filter.level ?? 'all', ownedBy: filter.ownedBy ?? 'all' } as const
    const orderedFilters = Object.entries(appliedFilter).sort(([a], [b]) => a.localeCompare(b))
    const scope = createHash('sha256').update(JSON.stringify(orderedFilters)).digest('base64url')
    let after: { value: number; id: number } | undefined
    if (cursor !== undefined) {
      const match = /^([\w-]{43})\.(\d{1,16})\.(\d{1,16})$/.exec(cursor)
      const value = Number(match?.[2]), id = Number(match?.[3])
      if (match?.[1] !== scope || !Number.isSafeInteger(value) || !Number.isSafeInteger(id) || id < 1) {
        throw new HelmxError('validation_error', 'cursor is invalid or does not match the conversation list filters', 400)
      }
      after = { value, id }
    }

    const items = this.filterConversationMetas(appliedFilter)
    const start = after === undefined ? 0 : items.findIndex((item) => {
      const value = item[appliedFilter.sort]
      return value < after.value || (value === after.value && item.id < after.id)
    })
    if (start === -1) return { conversations: [] }
    const conversations = items.slice(start, start + limit).map(({ id }) => this.ctx.summaryWithOwnership(id))
    const last = conversations.at(-1)
    return {
      conversations,
      ...(last !== undefined && start + limit < items.length ? { nextCursor: `${scope}.${last[appliedFilter.sort]}.${last.id}` } : {}),
    }
  }

  getConversation(id: number): ConversationSummary {
    requireConv(this.ctx.store, id)
    return this.ctx.summaryWithOwnership(id)
  }

  getConversationDetail(id: number, options?: ConversationDetailOptions): Promise<ConversationDetail> {
    return this.detailOps.getConversationDetail(id, options)
  }
  getConversationEntry(id: number, entryId: number): Promise<ConversationEntry> { return this.detailOps.getConversationEntry(id, entryId) }
  grepConversation(options: ConversationGrepOptions, signal?: AbortSignal): Promise<ConversationGrepResponse> { return this.detailOps.grepConversation(options, signal) }
  async getConversationSubmission(id: number, requestId: string): Promise<ConversationSubmissionInfo | undefined> {
    this.ctx.assertOpen()
    return getConversationSubmission(this.ctx, id, requestId)
  }
  async readQueuedInput(id: number, submissionId: number): Promise<ConversationQueuedInput | undefined> {
    this.ctx.assertOpen()
    return readQueuedInput(this.ctx, id, submissionId)
  }
  async rebuildFts(listIds: () => Array<{ id: number; title: string }> = () => this.listConversations().map((c) => ({ id: c.id, title: c.title }))): Promise<void> {
    this.ctx.assertWritable()
    return this.detailOps.rebuildFts(listIds)
  }

  readProfile(profileId: string): Promise<Profile | undefined> { return readProfile(this.ctx, profileId) }
  resolveEffectiveModelDetails(override: string | undefined, profileId: string): Promise<ResolvedModelRef | undefined> {
    return resolveEffectiveModelDetails(this.ctx, override, profileId)
  }
  async resolveEffectiveModel(override: string | undefined, profileId: string): Promise<string | undefined> {
    return (await resolveEffectiveModelDetails(this.ctx, override, profileId))?.canonicalRef
  }
  hasRuntimeModelOverride(id: number): boolean { return this.ctx.runtimeModelOverrides.has(id) }
  hasAutoResetRuntimeModel(id: number): boolean { return this.ctx.runtimeModelOverrides.get(id)?.resetOnRunEnd === true }
  setConversationRuntimeModel(
    id: number,
    target: { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } | null,
    extra?: { assertBeforeCommit?: () => void },
  ): Promise<ConversationSummary> {
    return this.runWritable(id, extra, () => applyRuntimeModelOverride(this.ctx, id, target, undefined, extra?.assertBeforeCommit))
  }
  setConversationRuntimeModelGuarded(
    id: number,
    target: { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } | null,
    guard: GuardedMutationExpectation = {},
  ): Promise<ConversationSummary> {
    return this.runGuarded(id, guard, () => applyRuntimeModelOverride(this.ctx, id, target, guard))
  }
  resetRuntimeModelOnRunEnd(id: number, opts?: { insideMutationGate?: boolean }): Promise<void> {
    return resetRuntimeModelOnRunEnd(this.ctx, id, opts)
  }
  resolveEffectiveThinkingLevel(
    override: string | undefined,
    profileId: string,
    modelRef?: { provider: string; modelId: string },
    tierThinkingLevel?: string,
  ): Promise<string | undefined> {
    return resolveEffectiveThinkingLevel(this.ctx, override, profileId, modelRef, tierThinkingLevel)
  }
  alignConversationModel(
    id: number,
    emitEvent = false,
    profileCache?: Map<string, Promise<Profile | undefined>>,
    options?: { deferUnregisteredProvider?: boolean },
  ): Promise<{ deferredProvider?: boolean }> {
    return alignConversationModel(this.ctx, id, emitEvent, profileCache, options)
  }
  alignAllConversations(): Promise<void> { return alignConversations(this.ctx) }
  async alignProfileConversations(profileId: string): Promise<void> {
    this.ctx.assertWritable()
    return alignConversations(this.ctx, profileId)
  }

  async createConversation(init: ConversationInit = {}): Promise<ConversationSummary> {
    this.ctx.assertWritable()
    return createConversation(this.ctx, init)
  }
  updateConversation(id: number, patch: ConversationPatch, extra?: { assertBeforeCommit?: () => void }): Promise<ConversationSummary> {
    return this.runWritable(
      id,
      extra,
      () => this.ctx.withConversationChange(id, () => updateConversationConfiguration(this.ctx, id, patch, undefined, extra?.assertBeforeCommit)),
      // Tag writes must serialize with deletion even without an expectedStateSeq.
      patch.tags !== undefined,
    )
  }
  updateConversationGuarded(id: number, patch: ConversationPatch, guard: GuardedMutationExpectation = {}): Promise<ConversationSummary> {
    return this.runGuarded(id, guard, () => this.ctx.withConversationChange(id, () => updateConversationConfiguration(this.ctx, id, patch, guard)))
  }
  async deleteConversation(id: number, extra?: { assertBeforeCommit?: () => void; callerId?: number }): Promise<void> {
    this.ctx.assertWritable()
    return deleteConversation(this.ctx, id, extra?.assertBeforeCommit, undefined, extra?.callerId)
  }
  async deleteConversationGuarded(id: number, guard: GuardedMutationExpectation = {}, opts: { allowActive?: boolean } = {}): Promise<void> {
    this.ctx.assertWritable()
    assertGuardShape(guard)
    return deleteConversationGuarded(this.ctx, id, guard, opts)
  }
  async deleteConversations(ids: readonly number[], callerId?: number, expectedArchived?: boolean): Promise<ConversationBulkDeleteResponse> {
    this.ctx.assertWritable()
    assertDeletionExcludesCaller(this.ctx, ids, callerId)
    return bulkDeleteConversations(ids, (id, settled) => {
      // reserveDeletionSubtree runs this check under the subtree mutation gates before marking any node.
      const assertArchiveState = expectedArchived === undefined ? undefined : () => {
        if (isConversationArchived(requireConv(this.ctx.store, id)) !== expectedArchived) {
          throw new HelmxError('archive_state_conflict', `Conversation ${id} is ${expectedArchived ? 'no longer archived' : 'archived'}`, 409)
        }
      }
      return deleteConversation(this.ctx, id, assertArchiveState, settled, callerId)
    })
  }
  async deleteConversationsGuarded(
    ids: readonly number[],
    guard: GuardedMutationExpectation = {},
    opts: { allowActive?: boolean } = {},
  ): Promise<ConversationBulkDeleteResponse> {
    this.ctx.assertWritable()
    assertGuardShape(guard)
    return bulkDeleteConversations(ids, (id, settled) => deleteConversationGuarded(this.ctx, id, guard, opts, settled))
  }

  isArtifactAuthorized(conversationId: number, artifactConversationId: number): boolean {
    return isArtifactAuthorized(this.ctx, conversationId, artifactConversationId)
  }
  isArtifactReadable(conversationId: number, artifactConversationId: number): boolean {
    return isArtifactReadable(this.ctx, conversationId, artifactConversationId)
  }
  resolveAuthorizedAttachments(
    conversationId: number,
    attachmentIds: readonly string[],
  ): Promise<Array<{ ref: ConversationAttachmentRef; metadata: ArtifactMetadata }>> {
    return resolveAuthorizedAttachments(this.ctx, conversationId, attachmentIds)
  }
  async createArtifact(conversationId: number, input: { name: string; bytes: Uint8Array; mimeType?: string }): Promise<ArtifactMetadata> {
    this.ctx.assertWritable()
    this.ctx.assertOpen()
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      throw new HelmxError('validation_error', `invalid conversationId: ${String(conversationId)}`, 400, { conversationId })
    }
    const exists = (id: number): boolean => !this.ctx.isDeleting(id) && this.ctx.store.getConv(id) !== undefined && !this.ctx.store.isDeleted(id)
    if (!exists(conversationId)) throw new HelmxError('not_found', `conversation not found: ${conversationId}`, 404, { conversationId })
    return this.ctx.artifactsSvc.writeUploaded(conversationId, input, { conversationExists: exists })
  }
  readAuthorizedArtifact(
    conversationId: number,
    artifactId: string,
    options?: ReadArtifactOptions,
  ): Promise<{ metadata: ArtifactMetadata; bytes: Uint8Array }> {
    return readAuthorizedArtifact(this.ctx, conversationId, artifactId, options)
  }
  buildAttachmentBlock(resolved: ReadonlyArray<ResolvedAttachmentItem>): string { return buildAttachmentBlock(resolved) }
  buildAttachmentContent(
    effectiveText: string,
    resolved: ReadonlyArray<ResolvedAttachmentItem>,
    options?: { suffixText?: string },
  ): Promise<PromptContent> {
    return buildAttachmentContent(this.ctx, effectiveText, resolved, options)
  }

  submitInput(id: number, text: string, opts?: SubmitInputOptions): Promise<ConversationInputAdmission> {
    return submitInput(this.ctx, id, text, opts)
  }
  async deliverAgentReport(id: number, text: string, opts: HelmxAgentReportOptions): Promise<ConversationInputAdmission> {
    this.ctx.assertWritable()
    this.ctx.assertOpen()
    const normalized = normalizeAgentReportOptions(id, text, opts)
    requireConv(this.ctx.store, id)
    try {
      return await submitInput(this.ctx, id, text, { ...normalized, origin: 'agent', preserveRejectPolicies: true })
    } catch (error) {
      // A concurrent delivery can win while input hooks run, advancing the watermark before our final checks.
      if (error instanceof HelmxError && (error.code === 'state_seq_conflict' || error.code === 'ask_pending')) {
        const previous = await this.getConversationSubmission(id, normalized.requestId)
        if (previous) return { status: 'accepted', submissionId: previous.id }
      }
      throw error
    }
  }
  continueConversation(id: number, opts?: { assertBeforeCommit?: () => void }): Promise<ConversationSubmissionAccepted> {
    return continueConversation(this.ctx, id, opts)
  }
  async continueConversationGuarded(id: number, guard: GuardedMutationExpectation = {}): Promise<ConversationSubmissionAccepted> {
    this.ctx.assertWritable()
    assertGuardShape(guard)
    this.ctx.assertOpen()
    this.ctx.assertMutationGuard(id, guard)
    return continueConversation(this.ctx, id, { mutationGuard: guard })
  }
  waitForInput(id: number, submissionId: number, signal?: AbortSignal): Promise<ConversationInputResult> {
    return waitForInput(this.ctx, id, submissionId, signal)
  }
  withdrawQueuedInput(id: number, opts: { submissionId: number }, extra?: { assertBeforeCommit?: () => void }): Promise<ConversationWithdrawResponse> {
    return this.runWritable(id, extra, () => withdrawQueuedInput(this.ctx, id, opts, undefined, extra?.assertBeforeCommit))
  }
  withdrawQueuedInputGuarded(id: number, opts: { submissionId: number }, guard: GuardedMutationExpectation = {}): Promise<ConversationWithdrawResponse> {
    return this.runGuarded(id, guard, () => withdrawQueuedInput(this.ctx, id, opts, guard))
  }
  promoteQueuedInput(id: number, opts: { submissionId: number }, extra?: { assertBeforeCommit?: () => void }): Promise<ConversationPromoteQueuedResponse> {
    return this.runWritable(id, extra, () => promoteQueuedInput(this.ctx, id, opts, undefined, extra?.assertBeforeCommit))
  }
  promoteQueuedInputGuarded(id: number, opts: { submissionId: number }, guard: GuardedMutationExpectation = {}): Promise<ConversationPromoteQueuedResponse> {
    return this.runGuarded(id, guard, () => promoteQueuedInput(this.ctx, id, opts, guard))
  }
  async abortConversation(id: number, opts?: { assertBeforeCommit?: () => void }): Promise<void> {
    this.ctx.assertWritable()
    return abortConversation(this.ctx, id, opts)
  }

  resetConversation(id: number, opts?: { handoff?: string }, extra?: { assertBeforeCommit?: () => void }): Promise<ConversationSummary> {
    return this.runWritable(id, extra, () => resetConversation(this.ctx, id, opts, undefined, extra?.assertBeforeCommit), false)
  }
  resetConversationGuarded(id: number, opts?: { handoff?: string }, guard: GuardedMutationExpectation = {}): Promise<ConversationSummary> {
    return this.runGuarded(id, guard, () => resetConversation(this.ctx, id, opts, guard))
  }
  compactConversation(
    id: number,
    opts?: { instructions?: string },
    extra?: { assertBeforeCommit?: () => void },
  ): Promise<{ taskId: number; conversation: ConversationSummary }> {
    return this.runWritable(id, extra, () => compactConversation(this.ctx, id, opts, undefined, extra?.assertBeforeCommit))
  }
  compactConversationGuarded(
    id: number,
    opts?: { instructions?: string },
    guard: GuardedMutationExpectation = {},
  ): Promise<{ taskId: number; conversation: ConversationSummary }> {
    return this.runGuarded(id, guard, () => compactConversation(this.ctx, id, opts, guard))
  }
  async forkConversation(
    id: number,
    opts?: { entryId?: number; title?: string; parentConversationId?: number; ownedBy?: ConversationOwnership; inheritPromptPrefix?: boolean },
  ): Promise<ConversationSummary> {
    this.ctx.assertWritable()
    return forkConversation(this.ctx, id, opts)
  }

  async waitForIdle(id: number): Promise<void> {
    const conversation = await getSdkConversation(this.ctx.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    await conversation.waitForIdle(BACKGROUND_CONTEXT)
    await this.ctx.tracker.waitTurnSettled(id)
  }
  async getLastAssistantText(id: number): Promise<string> { return (await this.ctx.tracker.getLastAssistantText(id)) ?? '' }
  async search(query: string, options?: SearchOptions): Promise<ConversationSearchResponse> {
    const normalized = normalizeConversationSearchInput(query, options)
    return this.ctx.store.search(normalized.query, normalized.options)
  }
  watchConversationFile(id: number, path: string, options: FileWatchOptions): Promise<void> {
    return watchConversationFile(this.ctx, id, path, options)
  }
  readConversationFile(id: number, path: string, options?: ReadConversationFileOptions): Promise<ConversationFileContent> {
    return this.ctx.readConversationFile(id, path, options)
  }
  completeConversationText(input: {
    conversationId?: number
    model?: string
    systemPrompt: string
    text: string
    maxTokens?: number
    signal?: AbortSignal
  }): Promise<string> {
    return completeConversationText(this.ctx, input)
  }
  recover(
    onMissingMirror: (id: number, parentConversationId: number | undefined, parentAt?: number) => Promise<void>,
  ): Promise<{ deferredTierAlignment: boolean; tombstonesWithLiveTasks: number[] }> {
    return recoverConversations(this.ctx, onMissingMirror)
  }
}
