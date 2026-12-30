/**
 * ConversationService: unified facade backed by a single private `ConversationCtx` and cohesive function modules
 * under `runtime/conversation-service/` (profile-lifecycle, attachments-submissions, input-rewind, guarded-mutations).
 */
import { hash } from 'node:crypto'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  ARCHIVED_TAG,
  DEFAULT_CONVERSATION_LIST_LIMIT,
  HelmxError,
  matchChinesePinyin,
  matchFuzzySubsequence,
  matchWordInitialAcronym,
  isConversationArchived,
  selectConversationWorkingSet,
  splitSearchTerms,
  type BackgroundBadgeCandidate,
  type ArtifactMetadata,
  type ConversationBulkDeleteRequest,
  type ConversationBulkDeleteResponse,
  type ConversationGrepOptions,
  type ConversationGrepResponse,
  type ConversationInit,
  type ConversationInputAdmission,
  type ConversationListFilter,
  type ConversationListPage,
  type ConversationListQuery,
  type ConversationModelOverrideCounts,
  type ConversationPatch,
  type ConversationSummary,
  type ConversationVisit,
  type conversationWorkingSetTargets,
  type GuardedMutationExpectation,
  type HelmxAgentReportOptions,
} from '@helmx/protocol'
import { normalizeAgentReportOptions } from '../plugins/host-api.js'
import type { ConversationRuntimeModelTarget } from '../shared/request-validation.js'
import { ConversationDetailService } from './conversation-detail.js'
import { requireConv } from './conversation-require.js'
import { dispatchQuietInbox } from './conversation-service/turn-admission.js'
import * as submissions from './conversation-service/attachments-submissions.js'
import { createConversationCtx, type ConversationCtx, type ConversationServiceOptions, type ReadConversationFileOptions } from './conversation-service/ctx.js'
import { watchConversationFile } from './conversation-service/file-watch.js'
import { assertGuardShape } from './conversation-service/guarded-mutations.js'
import { continueConversation, guardInputAccess, submitAgentReport, submitInput, type SubmitInputOptions } from './conversation-service/input-rewind.js'
import * as lifecycle from './conversation-service/profile-lifecycle.js'
import type { SearchOptions } from './fts-search.js'
import { assertConversationExpectedStateSeq, normalizeConversationSearchInput } from './guards/conversation-guards.js'
import type { ResolvedModelRef } from './models.js'
import { grepConversationEntries } from './conversation-grep.js'
import { requireSdkConversation } from './sdk-ids.js'
import type { ReadonlyConvMeta } from './store/conversation-repo.js'
import type { ConversationTreeSource } from './conversation-tree-query.js'
import { requireCompleteInventory, type ConversationVisibility } from './conversation-visibility.js'
import type { ConversationListPosition } from './store.js'
import type { ConversationFileContent, ConversationFileReadScope } from './workspace-files.js'

export type { ConversationFileContent, ConversationFileReadScope, ReadConversationFileOptions, SubmitInputOptions }

type CommitCheck = { assertBeforeCommit?: () => void }
type ContextOp<F extends typeof lifecycle.resetConversation | typeof lifecycle.compactConversation, C> =
  (id: number, options?: Parameters<F>[2], check?: C) => ReturnType<F>
type Mutation<T, R> = (ctx: ConversationCtx, id: number, input: T, guard?: GuardedMutationExpectation, check?: () => void) => Promise<R>

function matchesConversationListQuery(
  { id, title, cwd, profileId, tags }: Pick<ReadonlyConvMeta, 'id' | 'title' | 'cwd' | 'profileId' | 'tags'>,
  terms: readonly string[], fuzzy: boolean,
): boolean {
  const haystack = `${title}\n${cwd}\n${profileId}\n${tags.join('\n')}`.toLowerCase()
  if (!fuzzy) return terms.every(term => haystack.includes(term))
  const fields = [title, profileId, ...tags]
  const idText = String(id)
  return terms.every(term => {
    if (haystack.includes(term) || term === idText || term === `#${idText}`) return true
    if (term.length < 2 || /^#?\d+$/.test(term)) return false
    return fields.some(field => matchWordInitialAcronym(field, term) !== null || matchChinesePinyin(field, term) !== null) ||
      (terms.length === 1 && matchFuzzySubsequence(title.trim(), term) !== null)
  })
}

function discloseSummaries(view: ConversationVisibility, rows: ConversationSummary[]) {
  view.assertCurrent()
  if (view.disclose) for (const row of rows) {
    view.disclose(row.id)
    view.disclose(row.parentConversationId)
    view.disclose(row.forkedFrom?.conversationId)
  }
}

function discloseHits(view: ConversationVisibility, hits: readonly { conversationId: number }[]) {
  view.assertCurrent()
  if (view.disclose) for (const hit of hits) view.disclose(hit.conversationId)
}

export class ConversationService {
  private readonly ctx: ConversationCtx
  private readonly detailOps: ConversationDetailService
  private readonly pendingCreations = new Set<Promise<ConversationSummary>>()
  getConversationEntry
  getConversationDetail
  commitChildRegistration
  resolveAuthorizedAttachments
  summaryWithOwnership
  withOwnership
  forkSourceOf
  recordForkSource
  setEffectiveModelRef
  readConversationFile

  constructor(options: ConversationServiceOptions) {
    this.ctx = createConversationCtx(options)
    this.resolveAuthorizedAttachments = this.ctx.resolveAuthorizedAttachments
    this.commitChildRegistration = this.ctx.commitChildRegistration
    this.summaryWithOwnership = this.ctx.summaryWithOwnership
    this.withOwnership = this.ctx.withOwnership
    this.forkSourceOf = this.ctx.forkSourceOf
    this.recordForkSource = this.ctx.recordForkSource
    this.setEffectiveModelRef = this.ctx.setEffectiveModelRef
    this.readConversationFile = this.ctx.readConversationFile
    this.detailOps = new ConversationDetailService({
      harness: options.harness,
      storage: options.storage,
      listUi: options.listUi,
      replySource: options.replySource,
      store: options.store,
      stash: options.stash,
      getConversation: (id) => this.getConversation(id),
      activeRunFirstEntryId: (id) => options.tracker.activeRunFirstEntryId(id),
      ensureContextUsage: (id) => options.tracker.ensureContextUsage(id),
    })
    this.getConversationEntry = this.detailOps.getConversationEntry.bind(this.detailOps)
    this.getConversationDetail = this.detailOps.getConversationDetail.bind(this.detailOps)
  }

  private operation<A extends unknown[], R>(op: (ctx: ConversationCtx, ...args: A) => R) {
    return (...args: A) => op(this.ctx, ...args)
  }

  // Attach to external writes only. Settlement and model restoration also use the lifecycle helpers.
  private mutationCheck(id: number, check?: () => void) {
    this.ctx.management.assertNotExclusive(id)
    const assertResource = this.ctx.guardConversationAccess(id, ['control'])
    return () => {
      check?.()
      this.ctx.management.assertNotExclusive(id)
      assertResource()
    }
  }

  assertCanAttachChild(parentId: number): void {
    this.ctx.requireAttachableParent(parentId)
  }

  assertMutationGuard(id: number, guard: GuardedMutationExpectation): void {
    this.ctx.assertNotDeleting(id)
    this.ctx.management.assertNotExclusive(id)
    this.ctx.assertMutationGuard(id, guard)
  }

  withMutationGate<T>(id: number, mutate: () => Promise<T>): Promise<T> {
    return this.ctx.withMutationGate(id, mutate)
  }

  private creation<A extends unknown[]>(op: (ctx: ConversationCtx, ...args: A) => Promise<ConversationSummary>) {
    return async (...args: A): Promise<ConversationSummary> => {
      const pending = op(this.ctx, ...args)
      this.pendingCreations.add(pending)
      try { return await pending }
      finally { this.pendingCreations.delete(pending) }
    }
  }

  async drainCreations(): Promise<void> {
    await Promise.allSettled(this.pendingCreations)
  }

  private guarded<T, R>(op: Mutation<T, R>) {
    return async (id: number, input: T, guard: GuardedMutationExpectation = {}) => {
      this.ctx.assertWritable()
      assertGuardShape(guard)
      const check = this.mutationCheck(id)
      return this.ctx.withMutationGate(id, () => op(this.ctx, id, input, guard, check))
    }
  }

  private writable<T, R>(op: Mutation<T, R>, gate: (input: T) => boolean = () => true) {
    return async (id: number, input: T, extra?: CommitCheck) => {
      this.ctx.assertWritable()
      const check = this.mutationCheck(id, extra?.assertBeforeCommit)
      const run = () => op(this.ctx, id, input, undefined, check)
      return gate(input) || extra?.assertBeforeCommit !== undefined ? this.ctx.withMutationGate(id, run) : run()
    }
  }

  assertMembershipWritable(id: number): void {
    this.ctx.assertMembershipWritable(id)
  }

  deletingModeOf(id: number): 'guarded' | 'unguarded' | undefined {
    return this.ctx.deletingConversations.get(id)
  }

  async abortAgentSubmission(id: number, requestId: string, expectedStateSeq: number): Promise<void> {
    if (!Number.isSafeInteger(expectedStateSeq) || expectedStateSeq < 0 || typeof requestId !== 'string' || !requestId.trim()) {
      throw new HelmxError('validation_error', 'Expected a submission request ID and a state sequence', 400)
    }
    return this.abortConversation(id, { assertBeforeCommit: () => {
      assertConversationExpectedStateSeq(this.ctx.summaryWithOwnership, id, expectedStateSeq)
      const inputs = this.ctx.tracker.currentRunInputs(id)
      if (inputs.length !== 1 || inputs[0]?.id !== requestId || inputs[0].origin !== 'agent' || this.ctx.tracker.hasQueuedInputs(id)) {
        throw new HelmxError('submission_not_isolated', 'The agent input is no longer the only input in this conversation run', 409)
      }
    } })
  }

  async abortConversationGuarded(id: number, guard: GuardedMutationExpectation): Promise<void> {
    this.ctx.assertWritable()
    assertGuardShape(guard)
    return submissions.abortConversationGuarded(this.ctx, id, guard)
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
    this.assertMutationGuard(id, guard)
    return submitInput(this.ctx, id, text, { ...opts, mutationGuard: guard })
  }

  effectiveModelRefOf(id: number): string | undefined { return this.ctx.effectiveModelRefs.get(id) }
  isConversationBusy(id: number): boolean {
    const { tracker, quietPending, admitting, asks } = this.ctx
    // An admitted write can still be committing while the latest activity snapshot reports idle.
    return admitting.has(id) || asks.pendingCount(id) > 0 || quietPending.has(id) || tracker.isConversationBusy(id) ||
      tracker.hasQueuedInputs(id) || !!tracker.mirrors.get(id)?.observationUsers
  }
  activitySnapshot() { return this.ctx.tracker.activitySnapshot() }
  onActivityBusyEntered(listener: () => void): () => void { return this.ctx.tracker.onActivityBusyEntered(listener) }

  private *matchingConversationMetas(
    view: ConversationVisibility,
    { sort = 'id', conversationIds, ...filter }: ConversationListQuery = {}, after?: ConversationListPosition,
  ) {
    const queryTerms = filter.q?.trim() ? splitSearchTerms(filter.q.trim()).map((t) => t.toLowerCase()) : undefined
    const cwdPrefix = filter.cwd?.trim() ? filter.cwd.trim().replace(/[\\/]+$/, '') || filter.cwd.trim() : undefined
    const ids = view.unrestricted ? conversationIds : conversationIds?.filter(id => this.ctx.store.getConv(id) && view.canRead(id))
    for (const s of this.ctx.store.scanConvs(sort, after, ids)) {
      if (filter.profileId && s.profileId !== filter.profileId) continue
      if (filter.tag && !s.tags.includes(filter.tag)) continue
      if (filter.ownedBy && filter.ownedBy !== 'all' && (s.ownedBy ?? 'human') !== filter.ownedBy) continue
      if (filter.parentConversationId !== undefined && (s.parentConversationId !== filter.parentConversationId || !view.canRead(s.parentConversationId))) continue
      if (filter.level === 'top' && s.parentConversationId !== undefined) continue
      if (filter.pinned !== undefined && Boolean(s.pinned) !== filter.pinned) continue
      if (filter.nodeId && (s.nodeId || 'local') !== filter.nodeId) continue
      if (cwdPrefix !== undefined) {
        const convCwd = s.cwd.replace(/[\\/]+$/, '') || s.cwd
        if (convCwd !== cwdPrefix && !convCwd.startsWith(`${cwdPrefix}/`) && !convCwd.startsWith(`${cwdPrefix}\\`)) continue
      }
      if (queryTerms?.length && !matchesConversationListQuery(s, queryTerms, filter.fuzzy === true)) continue
      if (!ids && !view.canRead(s.id)) continue
      if (filter.status && this.ctx.tracker.summaryOf(s.id).status !== filter.status) continue
      yield s
    }
  }

  private visibleSummary(id: number, view: ConversationVisibility) {
    const summary = this.ctx.summaryWithOwnership(id)
    // A deleted fork source has no live membership to bind to a receipt.
    if (view.unrestricted && (!view.disclose || !summary.forkedFrom)) return summary
    const result = { ...summary }
    if (result.parentConversationId !== undefined && !view.canRead(result.parentConversationId)) {
      delete result.parentConversationId
      delete result.parentToolCallId
    }
    const source = result.forkedFrom?.conversationId
    if (source !== undefined && (!this.ctx.store.getConv(source) || !view.canRead(source))) delete result.forkedFrom
    return result
  }

  listConversations(filter?: ConversationListFilter): ConversationSummary[] {
    const view = this.ctx.conversationVisibility()
    const rows: ConversationSummary[] = []
    const limit = filter?.limit ?? Infinity
    if (limit <= 0) return rows
    for (const { id } of this.matchingConversationMetas(view, filter)) {
      rows.push(this.visibleSummary(id, view))
      if (rows.length >= limit) break
    }
    discloseSummaries(view, rows)
    return rows
  }

  visitConversations(options: ConversationVisit): void {
    const view = 'requireComplete' in options && options.requireComplete
      ? requireCompleteInventory(this.ctx.conversationVisibility) : this.ctx.conversationVisibility()
    if ('parent' in options) {
      const roots = options.requireCompleteTrees
      const tree = roots && new Set(roots)
      if (tree) {
        for (const id of tree) {
          if (!view.canRead(id)) throw new HelmxError('resource_forbidden', 'Operation requires a complete conversation tree', 403)
          for (const child of this.ctx.store.conversationChildren(id) ?? []) tree.add(child)
        }
      }
      for (const { id, parentConversationId } of this.ctx.store.scanConversationParents()) {
        if (tree && !tree.has(parentConversationId)) continue
        if (!view.canRead(id) || !view.canRead(parentConversationId)) continue
        view.assertCurrent()
        view.disclose?.(id)
        view.disclose?.(parentConversationId)
        if (options.parent(id, parentConversationId) === false) break
      }
      view.assertCurrent()
      return
    }
    for (const row of this.matchingConversationMetas(view, options, options.after)) {
      const { id, ownedBy, tags, title, profileId, cwd, createdAt, updatedAt } = row
      const parentConversationId = row.parentConversationId !== undefined && view.canRead(row.parentConversationId) ? row.parentConversationId : undefined
      const parentToolCallId = parentConversationId === undefined ? undefined : row.parentToolCallId
      view.assertCurrent()
      view.disclose?.(id)
      view.disclose?.(parentConversationId)
      if (options.visit({ id, parentConversationId, parentToolCallId, ownedBy, tags: [...tags], title, profileId, cwd, createdAt, updatedAt }) === false) break
    }
    view.assertCurrent()
  }

  conversationTreeSource(view: ConversationVisibility): ConversationTreeSource {
    const { store, tracker, runtimeModelOverrides, summaryWithOwnership } = this.ctx
    const hasActivity: ConversationTreeSource['hasActivity'] = meta => tracker.hasSnapshotActivity(meta) || runtimeModelOverrides.has(meta.id)
    if (view.unrestricted) return {
      get ordered() { return store.scanConvsByRecency() },
      parents: store.scanConversationParents(), meta: id => store.getConv(id), read: summaryWithOwnership, hasActivity,
    }
    const visible = new Set<number>()
    for (const { id } of store.scanConvs('id')) if (view.canRead(id)) visible.add(id)
    const project = (row: ReadonlyConvMeta) => row.parentConversationId !== undefined && !visible.has(row.parentConversationId)
      ? { ...row, parentConversationId: undefined } : row
    function* ordered() {
      for (const row of store.scanConvsByRecency()) if (visible.has(row.id)) yield project(row)
    }
    function* parents() {
      for (const row of store.scanConversationParents()) if (visible.has(row.id) && visible.has(row.parentConversationId)) yield row
    }
    return {
      get ordered() { return ordered() },
      parents: parents(),
      meta: id => visible.has(id) ? project(store.getConv(id)!) : undefined,
      read: id => this.visibleSummary(id, view), hasActivity,
    }
  }

  snapshotConversations(required: Iterable<number>, background: (candidate: BackgroundBadgeCandidate) => boolean,
    targets: ReturnType<typeof conversationWorkingSetTargets>): ConversationSummary[] {
    const { store, tracker, runtimeModelOverrides, inDefaultGroup } = this.ctx
    const ids = selectConversationWorkingSet({
      scan: () => store.scanConvs('updatedAt'), read: id => store.getConv(id), required, targets,
      isActive: meta => {
        if (tracker.hasSnapshotActivity(meta)) return true
        const override = runtimeModelOverrides.get(meta.id)
        return background(override ? { ...meta, model: override.model } : meta)
      },
      inDefaultGroup: meta => inDefaultGroup(meta.id),
    })
    return Array.from(ids, id => this.ctx.summaryWithOwnership(id))
  }

  listConversationPage({ limit = DEFAULT_CONVERSATION_LIST_LIMIT, cursor, withWatermark, withRevision, ...filter }: ConversationListQuery): ConversationListPage {
    const view = this.ctx.conversationVisibility()
    const appliedFilter = { ...filter, sort: filter.sort ?? 'updatedAt', level: filter.level ?? 'all', ownedBy: filter.ownedBy ?? 'all' } as const
    const orderedFilters = Object.entries(appliedFilter).sort(([a], [b]) => a.localeCompare(b))
    const cursorScope = hash('sha256', JSON.stringify([orderedFilters, view.key]), 'base64url')
    let after: ConversationListPosition | undefined
    if (cursor !== undefined) {
      const match = /^([\w-]{43})\.(\d{1,16})\.(\d{1,16})$/.exec(cursor)
      const value = Number(match?.[2]), id = Number(match?.[3])
      if (match?.[1] !== cursorScope || !Number.isSafeInteger(value) || !Number.isSafeInteger(id) || id < 1) {
        throw new HelmxError('validation_error', 'cursor is invalid or does not match the conversation list filters', 400)
      }
      after = { value, id }
    }

    const conversations: ConversationSummary[] = []
    let hasMore = false
    for (const { id } of this.matchingConversationMetas(view, appliedFilter, after)) {
      if (conversations.length >= limit) {
        hasMore = true
        break
      }
      conversations.push(this.visibleSummary(id, view))
    }
    discloseSummaries(view, conversations)
    const last = conversations.at(-1)
    // Pinned and unpinned pages share a visible catalog revision, but their cursors are not interchangeable.
    const { events, store } = this.ctx
    return {
      conversations,
      ...(hasMore && last !== undefined ? { nextCursor: `${cursorScope}.${last[appliedFilter.sort]}.${last.id}` } : {}),
      ...(withWatermark ? { watermark: { bootId: events.bootId, seq: events.seq } } : {}),
      ...(withRevision ? { revision: `${events.bootId}:${store.conversationQueryRevision}:${hash('sha256', view.key, 'base64url')}` } : {}),
    }
  }

  countModelOverrides(profileId?: string): ConversationModelOverrideCounts {
    const { store, runtimeModelOverrides } = this.ctx
    let sessionOverrideCount = 0
    let tempOverrideCount = 0
    for (const conversation of store.scanConvs('id')) {
      if ((profileId !== undefined && conversation.profileId !== profileId) || conversation.tags.includes(ARCHIVED_TAG)) continue
      if (conversation.modelOverride?.trim()) sessionOverrideCount++
      if (runtimeModelOverrides.has(conversation.id)) tempOverrideCount++
    }
    return { sessionOverrideCount, tempOverrideCount }
  }

  guardConversationRead(id: number) {
    return this.ctx.guardConversationAccess(id, ['read'])
  }

  getConversation(id: number): ConversationSummary {
    requireConv(this.ctx.store, id)
    return this.ctx.summaryWithOwnership(id)
  }

  getConversationSubmission = this.operation(submissions.getConversationSubmission)
  readQueuedInput = this.operation(submissions.readQueuedInput)

  async rebuildFts(listIds: () => Array<{ id: number; title: string }> = () => Array.from(this.ctx.store.scanConvs('id'), ({ id, title }) => ({ id, title }))): Promise<void> {
    this.ctx.assertWritable()
    return this.detailOps.rebuildFts(listIds)
  }

  readProfile(profileId: string) { return lifecycle.readProfile(this.ctx, profileId) }
  resolveEffectiveModelDetails(override: string | undefined, profileId: string): Promise<ResolvedModelRef | undefined> {
    return lifecycle.resolveEffectiveModelDetails(this.ctx, override, profileId)
  }
  async resolveEffectiveModel(override: string | undefined, profileId: string): Promise<string | undefined> {
    return (await lifecycle.resolveEffectiveModelDetails(this.ctx, override, profileId))?.canonicalRef
  }
  hasRuntimeModelOverride(id: number): boolean { return this.ctx.runtimeModelOverrides.has(id) }
  hasAutoResetRuntimeModel(id: number): boolean { return this.ctx.runtimeModelOverrides.get(id)?.resetOnRunEnd === true }
  setConversationRuntimeModel = this.writable<ConversationRuntimeModelTarget, ConversationSummary>(lifecycle.applyRuntimeModelOverride)
  setConversationRuntimeModelGuarded = this.guarded<ConversationRuntimeModelTarget, ConversationSummary>(lifecycle.applyRuntimeModelOverride)
  resetRuntimeModelOnRunEnd = this.operation(lifecycle.resetRuntimeModelOnRunEnd)
  resolveEffectiveThinkingLevel(
    override: string | undefined,
    profileId: string,
    modelRef?: { provider: string; modelId: string },
    tierThinkingLevel?: string,
  ): Promise<string | undefined> {
    return lifecycle.resolveEffectiveThinkingLevel(this.ctx, override, profileId, modelRef, tierThinkingLevel)
  }
  alignConversationModel = this.operation(lifecycle.alignConversationModel)
  alignAllConversations(): Promise<void> { return lifecycle.alignConversations(this.ctx) }
  async alignProfileConversations(profileId: string): Promise<void> {
    this.ctx.assertWritable()
    return lifecycle.alignConversations(this.ctx, profileId)
  }

  createConversation = this.creation((ctx, init: ConversationInit = {}, origin: 'agent' | 'human' = 'agent', startingOwner?: () => string | undefined) => {
    const { requestId, ...body } = init
    const execute = (key?: string) => lifecycle.createConversation(ctx, body, key, startingOwner)
    if (requestId === undefined) return execute()
    return ctx.store.conversationRequests.run({
      operation: 'create', requestId, payload: { origin, body },
      execute,
      recover: async id => this.getConversation(id),
    })
  })
  // Tag writes must serialize with deletion even without an expectedStateSeq.
  updateConversation = this.writable<ConversationPatch, ConversationSummary>(lifecycle.updateConversationConfiguration, (patch) => patch.tags !== undefined)
  updateConversationGuarded = this.guarded(lifecycle.updateConversationConfiguration)
  async deleteConversation(id: number, extra?: { assertBeforeCommit?: () => void; assertScope?: () => number; callerId?: number }): Promise<void> {
    this.ctx.assertWritable()
    return lifecycle.deleteConversation(this.ctx, id, extra ?? {})
  }
  async deleteConversationGuarded(id: number, guard: GuardedMutationExpectation = {}, opts: { allowActive?: boolean } = {}): Promise<void> {
    this.ctx.assertWritable()
    assertGuardShape(guard)
    return lifecycle.deleteConversation(this.ctx, id, { guard, allowActive: opts.allowActive === true })
  }
  async deleteConversations(ids: readonly number[], callerId?: number, expectedArchived?: boolean,
    expectedSubtrees?: ConversationBulkDeleteRequest['expectedSubtrees'], assertScope?: (id: number) => number): Promise<ConversationBulkDeleteResponse> {
    this.ctx.assertWritable()
    const expected = expectedSubtrees && new Map(expectedSubtrees.map(({ id, revision }) => [id, revision]))
    if (expected && (expected.size !== expectedSubtrees!.length || expected.size !== new Set(ids).size || ids.some(id => !expected.has(id)))) {
      throw new HelmxError('validation_error', 'expectedSubtrees must include exactly one revision for each requested ID', 400)
    }
    lifecycle.assertDeletionExcludesCaller(this.ctx, ids, callerId)
    return lifecycle.bulkDeleteConversations(ids, (id, settled) => {
      // reserveDeletionSubtree runs this check under the subtree mutation gates before marking any node.
      const assertArchiveState = expectedArchived === undefined ? undefined : () => {
        if (isConversationArchived(requireConv(this.ctx.store, id)) !== expectedArchived) {
          throw new HelmxError('archive_state_conflict', `Conversation ${id} is ${expectedArchived ? 'no longer archived' : 'archived'}`, 409)
        }
      }
      return lifecycle.deleteConversation(this.ctx, id, {
        assertBeforeCommit: assertArchiveState, assertScope: assertScope && (() => assertScope(id)), callerId, expectedSubtree: expected?.get(id),
      }, settled)
    })
  }
  async deleteConversationsGuarded(
    ids: readonly number[],
    guard: GuardedMutationExpectation = {},
    opts: { allowActive?: boolean } = {},
  ): Promise<ConversationBulkDeleteResponse> {
    this.ctx.assertWritable()
    assertGuardShape(guard)
    return lifecycle.bulkDeleteConversations(ids, (id, settled) => lifecycle.deleteConversation(this.ctx, id, { guard, allowActive: opts.allowActive === true }, settled))
  }

  isArtifactAuthorized = this.operation(submissions.isArtifactAuthorized)
  isArtifactReadable = this.operation(submissions.isArtifactReadable)
  async createArtifact(conversationId: number, input: { name: string; bytes: Uint8Array; mimeType?: string }): Promise<ArtifactMetadata> {
    this.ctx.assertWritable()
    this.ctx.assertOpen()
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      throw new HelmxError('validation_error', `invalid conversationId: ${String(conversationId)}`, 400, { conversationId })
    }
    const { exists } = this.ctx
    if (!exists(conversationId)) throw new HelmxError('not_found', `conversation not found: ${conversationId}`, 404, { conversationId })
    return this.ctx.artifactsSvc.writeUploaded(conversationId, input, { conversationExists: exists })
  }
  readAuthorizedArtifact = this.operation(submissions.readAuthorizedArtifact)
  buildAttachmentBlock = submissions.buildAttachmentBlock
  buildAttachmentContent = this.operation(submissions.buildAttachmentContent)

  submitInput = this.operation(async (ctx, id: number, text: string, options: SubmitInputOptions & { clientRequestId?: string; verifyOnly?: boolean } = {}) => {
    const { clientRequestId, verifyOnly, ...opts } = options
    if (verifyOnly && !clientRequestId) throw new HelmxError('validation_error', 'verifyOnly requires clientRequestId', 400)
    if (clientRequestId === undefined) return submitInput(ctx, id, text, opts)
    // Pin before the request ledger yields. A replay can skip admission entirely.
    const assertResource = guardInputAccess(ctx, id, opts)
    const result = await ctx.store.conversationRequests.run<ConversationInputAdmission>({
      operation: 'send', requestId: clientRequestId, verifyOnly, conversationId: id, payload: { id, text, ...opts },
      execute: requestId => {
        assertResource()
        return submitInput(ctx, id, text, { ...opts, requestId })
      },
      recover: async (conversationId, requestId) => {
        const previous = await submissions.getConversationSubmission(ctx, conversationId, requestId)
        return previous && { status: 'accepted', submissionId: previous.id }
      },
    })
    assertResource()
    return result
  })
  async deliverAgentReport(id: number, text: string, opts: HelmxAgentReportOptions, pluginId?: string): Promise<ConversationInputAdmission> {
    this.ctx.assertWritable()
    this.ctx.assertOpen()
    const normalized = normalizeAgentReportOptions(id, text, opts)
    requireConv(this.ctx.store, id)
    try {
      return await submitAgentReport(this.ctx, id, text, normalized, pluginId)
    } catch (error) {
      // A concurrent delivery can win while input hooks run, advancing the watermark before our final checks.
      if (error instanceof HelmxError && (error.code === 'state_seq_conflict' || error.code === 'ask_pending')) {
        const previous = await this.getConversationSubmission(id, normalized.requestId)
        if (previous) return { status: 'accepted', submissionId: previous.id }
      }
      throw error
    }
  }
  continueConversation(id: number, opts?: CommitCheck) {
    return continueConversation(this.ctx, id, opts)
  }
  async continueConversationGuarded(id: number, guard: GuardedMutationExpectation = {}) {
    this.ctx.assertWritable()
    assertGuardShape(guard)
    this.ctx.assertOpen()
    this.assertMutationGuard(id, guard)
    return continueConversation(this.ctx, id, { mutationGuard: guard })
  }
  waitForInput = this.operation(submissions.waitForInput)
  withdrawQueuedInput = this.writable(submissions.withdrawQueuedInput)
  withdrawQueuedInputGuarded = this.guarded(submissions.withdrawQueuedInput)
  promoteQueuedInput = this.writable(submissions.promoteQueuedInput)
  promoteQueuedInputGuarded = this.guarded(submissions.promoteQueuedInput)
  async abortConversation(id: number, opts?: CommitCheck) {
    this.ctx.assertWritable()
    return submissions.abortConversation(this.ctx, id, opts)
  }

  resetConversation: ContextOp<typeof lifecycle.resetConversation, CommitCheck> = this.writable(lifecycle.resetConversation, () => false)
  resetConversationGuarded: ContextOp<typeof lifecycle.resetConversation, GuardedMutationExpectation> = this.guarded(lifecycle.resetConversation)
  compactConversation: ContextOp<typeof lifecycle.compactConversation, CommitCheck> = this.writable(lifecycle.compactConversation)
  compactConversationGuarded: ContextOp<typeof lifecycle.compactConversation, GuardedMutationExpectation> = this.guarded(lifecycle.compactConversation)
  forkConversation = this.creation(lifecycle.forkConversation)

  async dispatchQueuedReports(id?: number) {
    if (id !== undefined) return dispatchQuietInbox(this.ctx, id)
    for (const pending of this.ctx.quietPending) await dispatchQuietInbox(this.ctx, pending)
  }
  async waitForIdle(id: number): Promise<void> {
    const conversation = await requireSdkConversation(this.ctx.harness, id)
    do {
      await conversation.waitForIdle(BACKGROUND_CONTEXT)
      await this.ctx.tracker.waitTurnSettled(id)
    } while (this.ctx.tracker.hasLiveWork(id))
  }
  async getLastAssistantText(id: number): Promise<string> { return (await this.ctx.tracker.getLastAssistantText(id)) ?? '' }
  async grepConversation(options: ConversationGrepOptions, signal?: AbortSignal): Promise<ConversationGrepResponse> {
    const view = this.ctx.conversationVisibility()
    const canRead = (id: number) => view.unrestricted || Boolean(this.ctx.store.getConv(id)) && view.canRead(id)
    const result = await grepConversationEntries(options, async (id, context) => {
      this.getConversation(id)
      return requireSdkConversation(this.ctx.harness, id, context)
    }, text => this.ctx.stash.redact(text), canRead, signal)
    discloseHits(view, result.hits)
    return result
  }

  async search(query: string, options?: SearchOptions) {
    const normalized = normalizeConversationSearchInput(query, options)
    const view = this.ctx.conversationVisibility()
    let scope = normalized.options
    if (!view.unrestricted) {
      // Keep single-conversation searches uncapped. SQL applies the allowed IDs before ranking and OFFSET.
      if (scope?.conversationId !== undefined) {
        if (!this.ctx.store.getConv(scope.conversationId) || !view.canRead(scope.conversationId)) return { hits: [], hasMore: false }
      } else {
        const conversationIds: number[] = []
        for (const { id } of this.ctx.store.scanConvs('id', undefined, scope?.conversationIds)) if (view.canRead(id)) conversationIds.push(id)
        scope = { ...scope, conversationIds }
      }
    }
    const result = await this.ctx.store.search(normalized.query, scope)
    discloseHits(view, result.hits)
    return result
  }
  watchConversationFile = this.operation(watchConversationFile)
  completeConversationText = this.operation(submissions.completeConversationText)
  recover = this.operation(lifecycle.recoverConversations)
}
