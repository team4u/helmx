/**
 * Conversation CRUD, model/cwd configuration updates, and cascade subtree deletion.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { AgentChange, Harness } from '@earendil-works/pi-durable'
import type { Models } from '@earendil-works/pi-ai'
import type {
  ConversationBulkDeleteFailure,
  ConversationBulkDeleteResponse,
  ConversationInit,
  ConversationPatch,
  ConversationSummary,
  GuardedMutationExpectation,
} from '@helmx/protocol'
import { HelmxError, MODEL_TIER_PREFIX, isValidNodeId, NODE_ID_PATTERN, type Profile } from '@helmx/protocol'
import type { ArtifactService as SvcArtifactService } from '../services/index.js'
import type { ConversationTracker } from './conversations.js'
import type { EventHub } from './events.js'
import type { ConversationOwnership } from './runtime-ownership.js'
import { requireConv } from './conversation-require.js'
import { assertGuardedMutationTarget } from './conversation-service/guarded-mutations.js'
import {
  THINKING_LEVELS,
  clampThinkingLevelForModel,
  type ResolvedModelRef,
} from './models.js'
import { type ConversationProfileService } from './conversation-profile.js'
import { asSdkThinkingLevel, getSdkConversation } from './sdk-ids.js'
import type { ConvMeta, HelmxStore } from './store.js'
import { normalizeSessionCwd, trustedPlatformFromEnvFabric, type TrustedNodePlatformSource } from './target-cwd.js'

export interface ConversationLifecycleHost {
  readonly harness: Harness
  readonly store: HelmxStore
  readonly tracker: ConversationTracker
  readonly events: EventHub
  readonly artifactsSvc: SvcArtifactService
  readonly profileAlignment: ConversationProfileService
  readonly defaultCwd: string
  readonly models: () => Models
  readonly resolveModelRef?: (ref: string) => ResolvedModelRef
  readonly assertModelEnabled: (provider: string, modelId: string) => void
  readonly trustedPlatformOf?: TrustedNodePlatformSource
  readonly evictConversationBase: (conversationId: number) => void
  readonly onConversationDeleted?: (conversationId: number) => void
  readonly hasRuntimeModelOverride: (conversationId: number) => boolean
  readonly onSetRuntimeModelOverride: (conversationId: number, resetOnRunEnd: boolean) => void
  readonly onClearRuntimeModelOverride: (conversationId: number) => void
  readonly setEffectiveModelRef?: (conversationId: number, rawRef: string | undefined) => void
  readonly managedConversations: Map<number, Set<string>>
  readonly cancelAsksByConversation: (id: number) => Promise<void>
  readonly ownershipOf: (id: number) => ConversationOwnership
  readonly summaryWithOwnership: (id: number) => ConversationSummary
  readonly withOwnership: (summary: ConversationSummary) => ConversationSummary
  readonly forkSourceOf?: (conversationId: number) => number | undefined
  readonly assertMutationGuard: (id: number, guard: GuardedMutationExpectation) => void
  readonly withMutationGate: <T>(id: number, op: () => Promise<T>) => Promise<T>
  readonly withMutationGates: <T>(ids: readonly number[], op: () => Promise<T>) => Promise<T>
  readonly isDeleting: (id: number) => boolean
  readonly assertNotDeleting: (id: number) => void
  readonly markDeleting: (ids: readonly number[], mode: 'guarded' | 'unguarded') => void
  readonly unmarkDeleting: (ids: readonly number[]) => void
}

/** Whether a patch carries no substantive field (title/tags/profileId/nodeId/cwd/model/thinkingLevel): display flags only. */
function isDisplayFlagPatch(patch: ConversationPatch): boolean {
  return (
    patch.title === undefined &&
    patch.tags === undefined &&
    patch.profileId === undefined &&
    patch.nodeId === undefined &&
    patch.cwd === undefined &&
    patch.model === undefined &&
    patch.thinkingLevel === undefined
  )
}

export class ConversationLifecycleService {
  constructor(private readonly host: ConversationLifecycleHost) {}

  private async resolveProfileForCreate(init: ConversationInit): Promise<string> {
    const requested = init.profileId ?? 'assistant'
    const found = await this.host.profileAlignment.readProfile(requested)
    if (!found) {
      throw new HelmxError('validation_error', `profile not found: ${requested} (create profiles/${requested} first)`, 400)
    }
    return requested
  }

  private assertResolvedModelEnabled(resolved: ResolvedModelRef): void {
    if (resolved.tierId !== undefined) {
      this.host.assertModelEnabled(MODEL_TIER_PREFIX, resolved.tierId)
      return
    }
    this.host.assertModelEnabled(resolved.provider, resolved.modelId)
  }

  async createConversation(init: ConversationInit = {}): Promise<ConversationSummary> {
    if (init.ownedBy !== undefined && init.ownedBy !== 'human' && init.ownedBy !== 'helmx') {
      throw new HelmxError(
        'validation_error',
        `invalid conversation ownership: expected 'human' | 'helmx', got ${String(init.ownedBy)}`,
        400,
        { ownedBy: init.ownedBy },
      )
    }
    if (init.tags !== undefined && (!Array.isArray(init.tags) || init.tags.some((t) => typeof t !== 'string'))) {
      throw new HelmxError(
        'validation_error',
        'conversation tags must be a string array',
        400,
      )
    }
    let parentMeta: ConvMeta | undefined
    if (init.parentConversationId !== undefined) {
      if (!Number.isSafeInteger(init.parentConversationId) || init.parentConversationId <= 0) {
        throw new HelmxError(
          'validation_error',
          `invalid parentConversationId: ${String(init.parentConversationId)}`,
          400,
          { parentConversationId: init.parentConversationId },
        )
      }
      this.host.assertNotDeleting(init.parentConversationId)
      parentMeta = this.host.store.getConv(init.parentConversationId)
      if (parentMeta === undefined || this.host.store.isDeleted(parentMeta.id)) {
        throw new HelmxError(
          'not_found',
          `Parent conversation ${init.parentConversationId} not found`,
          404,
          { parentConversationId: init.parentConversationId },
        )
      }
    }
    const profileId = await this.resolveProfileForCreate(init)
    const profile = await this.host.profileAlignment.readProfile(profileId)
    const effectiveOwnedBy: ConversationOwnership =
      init.ownedBy ??
      (parentMeta !== undefined && parentMeta.ownedBy === 'helmx'
        ? 'helmx'
        : 'human')
    let frozenModelOverride: string | undefined
    let initTierThinking: string | undefined
    if (init.model !== undefined && init.model !== '') {
      const resolvedInit = this.host.profileAlignment.resolveRef(init.model)
      this.assertResolvedModelEnabled(resolvedInit)
      // Freeze concrete `'provider/modelId'` so later tier edits or plugin disables never break
      // in-flight conversations or bust prompt caches.
      frozenModelOverride = resolvedInit.canonicalRef
      initTierThinking = resolvedInit.tierThinkingLevel
    }
    const effectiveDetails = await this.host.profileAlignment.resolveEffectiveModelDetails(
      frozenModelOverride,
      profileId,
    )
    const effectiveModel = effectiveDetails?.canonicalRef
    const effectiveRef = effectiveDetails
      ? { provider: effectiveDetails.provider, modelId: effectiveDetails.modelId }
      : undefined
    if (init.nodeId !== undefined && !isValidNodeId(init.nodeId)) {
      throw new HelmxError(
        'validation_error',
        `nodeId must match ${NODE_ID_PATTERN} (received ${String(init.nodeId)})`,
        400,
        { nodeId: init.nodeId },
      )
    }
    const nodeId = init.nodeId ?? profile?.nodeId ?? parentMeta?.nodeId ?? 'local'
    const effectiveCwd = this.resolveInitialCwd(init, nodeId, profile, parentMeta)
    const clampedTierThinkingOverride =
      initTierThinking !== undefined
        ? clampThinkingLevelForModel(this.host.models(), effectiveRef, initTierThinking)
        : undefined
    const effectiveThinking = await this.host.profileAlignment.resolveEffectiveThinkingLevel(
      clampedTierThinkingOverride,
      profileId,
      effectiveRef,
      initTierThinking ?? effectiveDetails?.tierThinkingLevel,
    )
    const sdkThinking = asSdkThinkingLevel(effectiveThinking)
    const conv = await this.host.harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          cwd: effectiveCwd,
          ...(effectiveRef ? { model: { provider: effectiveRef.provider, modelId: effectiveRef.modelId } } : {}),
          ...(sdkThinking ? { thinkingLevel: sdkThinking } : {}),
        },
      },
      BACKGROUND_CONTEXT,
    )
    const id = Number(conv.id)
    const now = Date.now()
    const convMeta = {
      id,
      title: init.title ?? '',
      profileId,
      tags: init.tags ?? [],
      parentConversationId: init.parentConversationId,
      ownedBy: effectiveOwnedBy,
      nodeId,
      cwd: effectiveCwd,
      model: effectiveModel ?? '',
      thinkingLevel: effectiveThinking ?? '',
      ...(frozenModelOverride !== undefined ? { modelOverride: frozenModelOverride } : {}),
      ...(clampedTierThinkingOverride !== undefined && clampedTierThinkingOverride !== ''
        ? { thinkingLevelOverride: clampedTierThinkingOverride }
        : {}),
      unread: false,
      pinned: false,
      stateChangeSeq: 1,
      completionSeq: 0,
      runDurationMs: 0,
      createdAt: now,
      updatedAt: now,
    }
    if (init.parentConversationId !== undefined) {
      const parentId = init.parentConversationId
      await this.host.withMutationGate(parentId, async () => {
        if (
          this.host.isDeleting(parentId) ||
          this.host.store.getConv(parentId) === undefined ||
          this.host.store.isDeleted(parentId)
        ) {
          this.host.store.deleteConv(id)
          await this.host.store.flushPublic()
          throw new HelmxError(
            'not_found',
            `Parent conversation ${parentId} not found`,
            404,
            { parentConversationId: parentId },
          )
        }
        this.host.store.upsertConv(convMeta)
      })
    } else {
      this.host.store.upsertConv(convMeta)
    }
    await this.host.store.flushPublic()
    this.host.setEffectiveModelRef?.(id, effectiveDetails?.rawRef)
    await this.host.tracker.observe(id)
    const summary = this.host.summaryWithOwnership(id)
    this.host.events.publish('conversation.upsert', summary)
    return summary
  }

  private resolveInitialCwd(
    init: ConversationInit,
    nodeId: string,
    profile: Profile | undefined,
    parentMeta: ConvMeta | undefined,
  ): string {
    const usableProfileCwd =
      profile !== undefined && (profile.nodeId === undefined || profile.nodeId === nodeId)
        ? profile.cwd
        : undefined
    const usableParentCwd =
      parentMeta !== undefined && (parentMeta.nodeId ?? 'local') === nodeId
        ? parentMeta.cwd
        : undefined
    const inheritedCwd = init.cwd ?? usableProfileCwd ?? usableParentCwd
    const platformSource = this.host.trustedPlatformOf ?? trustedPlatformFromEnvFabric(undefined)
    const normalizeCwd = (raw: string): string =>
      normalizeSessionCwd(raw, { nodeId, trustedPlatform: platformSource, entry: 'conversation.create' })
    if (inheritedCwd !== undefined) return normalizeCwd(inheritedCwd)
    if (nodeId === 'local') return normalizeCwd(this.host.defaultCwd)
    throw new HelmxError(
      'validation_error',
      `conversation targets remote node ${nodeId} without a cwd (Profile.cwd / parent conversation cwd / init.cwd are all unset; blind execution in node default directory is rejected)`,
      400,
      { nodeId },
    )
  }

  async updateConversationConfiguration(
    id: number,
    patch: ConversationPatch,
    guard?: GuardedMutationExpectation,
    assertBeforeCommit?: () => void,
  ): Promise<ConversationSummary> {
    this.host.assertNotDeleting(id)
    if (guard !== undefined) this.host.assertMutationGuard(id, guard)
    assertBeforeCommit?.()
    const meta = requireConv(this.host.store, id)
    if (isDisplayFlagPatch(patch)) return this.applyDisplayFlagPatch(id, meta, patch, guard)
    if (patch.profileId !== undefined) {
      const found = await this.host.profileAlignment.readProfile(patch.profileId)
      if (!found) {
        throw new HelmxError('validation_error', `profile not found: ${patch.profileId}`, 400)
      }
    }
    let nextOverride: string | undefined
    let patchTierThinking: string | undefined
    if (patch.model === undefined) {
      nextOverride = meta.modelOverride
    } else if (patch.model !== '') {
      const resolvedPatch = this.host.profileAlignment.resolveRef(patch.model)
      this.assertResolvedModelEnabled(resolvedPatch)
      nextOverride = resolvedPatch.canonicalRef
      patchTierThinking = resolvedPatch.tierThinkingLevel
    }
    const nextProfileId = patch.profileId ?? meta.profileId
    const effectiveDetails = await this.host.profileAlignment.resolveEffectiveModelDetails(
      nextOverride,
      nextProfileId,
    )
    const effectiveModel = effectiveDetails?.canonicalRef
    const modelSwitched =
      patch.model !== undefined &&
      ((effectiveModel ?? '') !== meta.model || (nextOverride ?? '') !== (meta.modelOverride ?? ''))
    let nextThinkingOverride: string | undefined
    if (patch.thinkingLevel === undefined) {
      if (patchTierThinking !== undefined) {
        nextThinkingOverride = patchTierThinking
      } else {
        nextThinkingOverride = modelSwitched ? undefined : meta.thinkingLevelOverride
      }
    } else {
      const level = patch.thinkingLevel.trim()
      if (level !== '' && !THINKING_LEVELS.has(level)) {
        throw new HelmxError(
          'validation_error',
          `invalid thinkingLevel '${level}'; valid values: ${[...THINKING_LEVELS].join(' | ')}`,
          400,
        )
      }
      nextThinkingOverride = level || undefined
    }
    const effectiveRef = effectiveDetails
      ? { provider: effectiveDetails.provider, modelId: effectiveDetails.modelId }
      : undefined
    const clampedOverride = effectiveRef
      ? clampThinkingLevelForModel(this.host.models(), effectiveRef, nextThinkingOverride)
      : nextThinkingOverride
    const nextThinking = await this.host.profileAlignment.resolveEffectiveThinkingLevel(
      clampedOverride,
      nextProfileId,
      effectiveRef,
      patchTierThinking ?? effectiveDetails?.tierThinkingLevel,
    )
    const nextNodeId = patch.nodeId ?? meta.nodeId
    const cwdToNormalize =
      patch.cwd !== undefined ? patch.cwd : patch.nodeId !== undefined ? meta.cwd : undefined
    const effectivePatchCwd =
      cwdToNormalize === undefined
        ? undefined
        : normalizeSessionCwd(cwdToNormalize, {
            nodeId: nextNodeId,
            trustedPlatform: this.host.trustedPlatformOf ?? trustedPlatformFromEnvFabric(undefined),
            entry: 'conversation.update',
          })
    const configureChange: AgentChange = {
      ...(effectivePatchCwd !== undefined ? { cwd: effectivePatchCwd } : {}),
      model: effectiveRef ?? null,
      thinkingLevel: asSdkThinkingLevel(nextThinking) ?? null,
    }
    const conversation = await getSdkConversation(this.host.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    this.host.assertNotDeleting(id)
    if (guard !== undefined) this.host.assertMutationGuard(id, guard)
    assertBeforeCommit?.()
    await conversation.configure(configureChange, BACKGROUND_CONTEXT)
    const latest = requireConv(this.host.store, id)
    // Substantive patches always advance stateChangeSeq (CAS watermark); display-flag-only patches take the
    // no-configure path above.
    const nextStateChangeSeq = latest.stateChangeSeq + 1
    // Preserve `latest.updatedAt`: configuration/metadata PATCHes (`unread`, `pinned`, `tags`, `title`, model/cwd
    // pre-selection) advance `stateChangeSeq` per CAS rules, while `updatedAt` tracks genuine conversation/turn activity.
    const updated: ConvMeta = {
      ...latest,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.profileId !== undefined ? { profileId: patch.profileId } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.nodeId !== undefined ? { nodeId: patch.nodeId } : {}),
      ...(effectivePatchCwd !== undefined ? { cwd: effectivePatchCwd } : {}),
      model: effectiveModel ?? '',
      thinkingLevel: nextThinking ?? '',
      thinkingLevelOverride: clampedOverride,
      ...(nextOverride !== undefined ? { modelOverride: nextOverride } : { modelOverride: undefined }),
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      ...(patch.unread !== undefined ? { unread: patch.unread } : {}),
      stateChangeSeq: nextStateChangeSeq,
    }
    this.host.store.upsertConv(updated)
    if (patch.nodeId !== undefined || patch.cwd !== undefined) {
      this.host.evictConversationBase(id)
    }
    if (patch.model !== undefined || patch.profileId !== undefined || patch.thinkingLevel !== undefined) {
      this.host.onClearRuntimeModelOverride(id)
      this.host.tracker.scheduleContextUsageRefresh(id)
    }
    this.host.setEffectiveModelRef?.(id, effectiveDetails?.rawRef)
    const summary = this.host.withOwnership(this.host.tracker.summaryOf(id))
    this.host.events.publish('conversation.upsert', summary)
    return summary
  }

  /**
   * Display-flag-only patches (`unread` / `pinned` / `clearError`) never read a Profile, resolve a model or call SDK
   * `configure`: acknowledging a failure must not depend on model resolution, nor write a stale baseline model over an
   * active runtime override. Guards, the seq rule and the upsert publication match the substantive path.
   */
  private applyDisplayFlagPatch(
    id: number,
    meta: ConvMeta,
    patch: ConversationPatch,
    guard?: GuardedMutationExpectation,
  ): ConversationSummary {
    // Pure UI read/bookmark/acknowledgement flags must not advance stateChangeSeq while an AskDoc is pending,
    // otherwise Web foreground unread clearing or sidebar pinning falsely triggers AskDoc CAS superseded.
    const hasPendingAsks = this.host.store.countAsksByConversation(id, 'pending') > 0
    const nextStateChangeSeq =
      guard === undefined && hasPendingAsks ? meta.stateChangeSeq : meta.stateChangeSeq + 1
    // Without a residual failure there is nothing to acknowledge: keep the recorded task ID (idempotent no-op).
    const failureAckTaskId =
      patch.clearError === undefined
        ? meta.failureAckTaskId
        : patch.clearError
          ? (this.host.tracker.lastRunFailureTaskId(id) ?? meta.failureAckTaskId)
          : undefined
    this.host.store.upsertConv({
      ...meta,
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      ...(patch.unread !== undefined ? { unread: patch.unread } : {}),
      failureAckTaskId,
      stateChangeSeq: nextStateChangeSeq,
    })
    const summary = this.host.withOwnership(this.host.tracker.summaryOf(id))
    this.host.events.publish('conversation.upsert', summary)
    return summary
  }

  /**
   * Switch a conversation's active runtime SDK model/thinkingLevel without modifying persisted `modelOverride`,
   * `thinkingLevelOverride`, or advancing `stateChangeSeq` (safe against pending AskDoc CAS).
   * Passing `null` clears any transient override and restores the conversation's configured baseline.
   */
  async setConversationRuntimeModel(
    id: number,
    target: { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } | null,
    guard?: GuardedMutationExpectation,
    assertBeforeCommit?: () => void,
  ): Promise<ConversationSummary> {
    this.host.assertNotDeleting(id)
    if (guard !== undefined) this.host.assertMutationGuard(id, guard)
    assertBeforeCommit?.()
    if (target === null) {
      const meta = requireConv(this.host.store, id)
      const conversation = await getSdkConversation(this.host.harness, id, BACKGROUND_CONTEXT)
      if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      const effectiveDetails = await this.host.profileAlignment.resolveEffectiveModelDetails(
        meta.modelOverride,
        meta.profileId,
      )
      const ref = effectiveDetails
        ? { provider: effectiveDetails.provider, modelId: effectiveDetails.modelId }
        : undefined
      const clampedOverride = ref
        ? clampThinkingLevelForModel(this.host.models(), ref, meta.thinkingLevelOverride)
        : meta.thinkingLevelOverride
      const nextThinking = await this.host.profileAlignment.resolveEffectiveThinkingLevel(
        clampedOverride,
        meta.profileId,
        ref,
        effectiveDetails?.tierThinkingLevel,
      )
      this.host.assertNotDeleting(id)
      if (guard !== undefined) this.host.assertMutationGuard(id, guard)
      assertBeforeCommit?.()
      await conversation.configure(
        {
          model: ref ?? null,
          thinkingLevel: asSdkThinkingLevel(nextThinking) ?? null,
        },
        BACKGROUND_CONTEXT,
      )
      this.host.onClearRuntimeModelOverride(id)
      this.host.setEffectiveModelRef?.(id, effectiveDetails?.rawRef)
      const latest = requireConv(this.host.store, id)
      this.host.store.upsertConv({
        ...latest,
        model: effectiveDetails?.canonicalRef ?? '',
        thinkingLevel: nextThinking ?? '',
      })
      this.host.tracker.scheduleContextUsageRefresh(id)
      const summary = this.host.withOwnership(this.host.tracker.summaryOf(id))
      this.host.events.publish('conversation.upsert', summary)
      return summary
    }

    if (
      typeof target !== 'object' ||
      Array.isArray(target) ||
      typeof target.model !== 'string' ||
      target.model.trim() === '' ||
      (target.resetOnRunEnd !== undefined && typeof target.resetOnRunEnd !== 'boolean')
    ) {
      throw new HelmxError(
        'validation_error',
        'runtime model target must be null or an object with a non-empty model string',
        400,
      )
    }
    if (this.host.store.countAsksByConversation(id, 'pending') > 0) {
      throw new HelmxError(
        'ask_pending',
        `Cannot switch runtime model on conversation ${id} while an ask is pending`,
        409,
        { conversationId: id },
      )
    }
    const meta = requireConv(this.host.store, id)
    const resolved = this.host.profileAlignment.resolveRef(target.model.trim())
    if (!this.host.models().getModel(resolved.provider, resolved.modelId)) {
      throw new HelmxError(
        'model_not_found',
        `Runtime model '${resolved.canonicalRef}' is not available in the model catalog`,
        404,
        { model: target.model },
      )
    }
    this.assertResolvedModelEnabled(resolved)
    const ref = { provider: resolved.provider, modelId: resolved.modelId }

    let nextThinking: string | undefined
    if (target.thinkingLevel === undefined) {
      nextThinking = await this.host.profileAlignment.resolveEffectiveThinkingLevel(
        undefined,
        meta.profileId,
        ref,
        resolved.tierThinkingLevel,
      )
    } else if (typeof target.thinkingLevel !== 'string') {
      throw new HelmxError('validation_error', 'thinkingLevel must be a string when provided', 400)
    } else {
      const level = target.thinkingLevel.trim()
      if (level !== '' && !THINKING_LEVELS.has(level)) {
        throw new HelmxError(
          'validation_error',
          `invalid thinkingLevel '${level}'; valid values: ${[...THINKING_LEVELS].join(' | ')}`,
          400,
        )
      }
      nextThinking = level === '' ? undefined : clampThinkingLevelForModel(this.host.models(), ref, level)
    }

    const conversation = await getSdkConversation(this.host.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    this.host.assertNotDeleting(id)
    if (guard !== undefined) this.host.assertMutationGuard(id, guard)
    assertBeforeCommit?.()
    if (this.host.store.countAsksByConversation(id, 'pending') > 0) {
      throw new HelmxError(
        'ask_pending',
        `Cannot switch runtime model on conversation ${id} while an ask is pending`,
        409,
        { conversationId: id },
      )
    }
    await conversation.configure(
      {
        model: ref,
        thinkingLevel: asSdkThinkingLevel(nextThinking) ?? null,
      },
      BACKGROUND_CONTEXT,
    )

    this.host.onSetRuntimeModelOverride(id, Boolean(target.resetOnRunEnd))
    // 与持久化基线路径对齐：当前生效模型解析自哪个档位（具体模型则清空），供选择器高亮档位行
    this.host.setEffectiveModelRef?.(
      id,
      resolved.tierId !== undefined ? `${MODEL_TIER_PREFIX}/${resolved.tierId}` : undefined,
    )
    const latest = requireConv(this.host.store, id)
    this.host.store.upsertConv({
      ...latest,
      model: resolved.canonicalRef,
      thinkingLevel: nextThinking ?? '',
    })
    this.host.tracker.scheduleContextUsageRefresh(id)
    const summary = this.host.withOwnership(this.host.tracker.summaryOf(id))
    this.host.events.publish('conversation.upsert', summary)
    return summary
  }

  private async reserveDeletionSubtree(
    id: number,
    mode: 'guarded' | 'unguarded',
    guarded?: { guard: GuardedMutationExpectation; allowActive: boolean },
    assertBeforeCommit?: () => void,
  ): Promise<number[]> {
    for (;;) {
      this.host.assertNotDeleting(id)
      const candidate = this.collectDeletionSubtree(id)
      const candidateSet = new Set(candidate)
      // Zero-await barrier inside sorted gates: drain in-flight admissions, stabilize subtree membership,
      // run all guards, and synchronously mark deleting before releasing mutexes (never hold across abort()).
      const outcome = await this.host.withMutationGates(candidate, async () => {
        this.host.assertNotDeleting(id)
        const current = this.collectDeletionSubtree(id)
        if (current.some((nodeId) => !candidateSet.has(nodeId))) {
          return { retry: true as const }
        }
        for (const nodeId of current) {
          this.host.assertNotDeleting(nodeId)
        }
        this.assertSubtreeUnmanaged(current, id)
        assertBeforeCommit?.()
        if (guarded !== undefined) {
          const { guard, allowActive } = guarded
          this.host.assertMutationGuard(id, guard)
          for (const nodeId of current) {
            const ownedBy = this.host.ownershipOf(nodeId)
            if (ownedBy === 'human' || (guard.expectedOwnership !== undefined && ownedBy !== guard.expectedOwnership)) {
              throw new HelmxError(
                'ownership_conflict',
                `conversation ${id} cannot be deleted automatically: ${
                  nodeId === id ? 'it' : `derived conversation ${nodeId}`
                } is currently owned by ${ownedBy}; refusing automated mutation (human-ownership invariant)`,
                409,
                {
                  conversationId: nodeId,
                  currentOwnership: ownedBy,
                  ...(nodeId !== id ? { requestedConversationId: id } : {}),
                  ...(guard.expectedOwnership !== undefined ? { expectedOwnership: guard.expectedOwnership } : {}),
                },
              )
            }
            if (!allowActive) {
              const summary = this.host.tracker.summaryOf(nodeId)
              if (summary.status === 'working' || summary.status === 'blocked' || summary.pendingAskCount > 0) {
                throw new HelmxError(
                  'conversation_active',
                  `conversation ${id} cannot be deleted automatically while ${
                    nodeId === id ? 'it' : `derived conversation ${nodeId}`
                  } is ${summary.status}${summary.pendingAskCount > 0 ? ` (${summary.pendingAskCount} pending asks)` : ''}`,
                  409,
                  {
                    conversationId: nodeId,
                    status: summary.status,
                    pendingAskCount: summary.pendingAskCount,
                    ...(nodeId !== id ? { requestedConversationId: id } : {}),
                  },
                )
              }
            }
          }
        }
        this.host.markDeleting(current, mode)
        return { retry: false as const, subtree: current }
      })
      if (!outcome.retry) return outcome.subtree
    }
  }

  async deleteConversation(id: number, assertBeforeCommit?: () => void): Promise<void> {
    const subtree = await this.reserveDeletionSubtree(id, 'unguarded', undefined, assertBeforeCommit)
    try {
      for (const target of subtree) {
        await this.deleteOneConversation(target, target === id ? assertBeforeCommit : undefined)
      }
    } finally {
      this.host.unmarkDeleting(subtree)
    }
  }

  async deleteConversationGuarded(
    id: number,
    guard: GuardedMutationExpectation,
    opts: { allowActive?: boolean },
  ): Promise<void> {
    return this.deleteConversationGuardedInternal(id, guard, opts, new Set())
  }

  private async deleteConversationGuardedInternal(
    id: number,
    guard: GuardedMutationExpectation,
    opts: { allowActive?: boolean },
    settled: Set<number>,
  ): Promise<void> {
    const subtree = await this.reserveDeletionSubtree(id, 'guarded', {
      guard,
      allowActive: opts.allowActive === true,
    })
    try {
      for (const target of subtree) {
        // Derived targets re-check ownership only; the CAS watermark applies to the requested conversation alone.
        // Shared primitive (single source of the red line): conversation-service/guarded-mutations.ts.
        const targetGuard: GuardedMutationExpectation = target === id ? guard : { expectedOwnership: guard.expectedOwnership }
        const assertTargetOwned = (): void =>
          assertGuardedMutationTarget(this.host, target, targetGuard, {
            action: 'deletion',
            ...(target !== id ? { requestedConversationId: id } : {}),
          })
        assertTargetOwned()
        await this.deleteOneConversation(target, assertTargetOwned)
        settled.add(target)
      }
    } finally {
      this.host.unmarkDeleting(subtree)
    }
  }

  async deleteConversationsGuarded(
    ids: readonly number[],
    guard: GuardedMutationExpectation,
    opts: { allowActive?: boolean } = {},
  ): Promise<ConversationBulkDeleteResponse> {
    return this.bulkDelete(ids, (id, settled) => this.deleteConversationGuardedInternal(id, guard, opts, settled))
  }

  async deleteConversations(ids: readonly number[]): Promise<ConversationBulkDeleteResponse> {
    return this.bulkDelete(ids, async (id, settled) => {
      const subtree = await this.reserveDeletionSubtree(id, 'unguarded')
      try {
        for (const target of subtree) {
          await this.deleteOneConversation(target)
          settled.add(target)
        }
      } finally {
        this.host.unmarkDeleting(subtree)
      }
    })
  }

  /**
   * Shared bulk-delete loop (guarded and unguarded variants differ only in `deleteOne`): requests are deduped, every
   * deleted subtree member (including children removed transitively) is recorded in `settled` so a later request for it
   * reports success instead of a bogus not_found, and each failing id is reported honestly without aborting the batch.
   */
  private async bulkDelete(
    ids: readonly number[],
    deleteOne: (id: number, settled: Set<number>) => Promise<void>,
  ): Promise<ConversationBulkDeleteResponse> {
    const requested = [...new Set(ids)]
    const settled = new Set<number>()
    const deleted: number[] = []
    const failures: ConversationBulkDeleteFailure[] = []
    for (const id of requested) {
      if (settled.has(id)) {
        deleted.push(id)
        continue
      }
      try {
        await deleteOne(id, settled)
        deleted.push(id)
      } catch (err) {
        failures.push({
          id,
          code: err instanceof HelmxError ? err.code : 'internal_error',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return { deleted, failures }
  }

  private collectDeletionSubtree(id: number): number[] {
    const childrenOf = new Map<number, number[]>()
    for (const meta of this.host.store.listConvs()) {
      const parent = meta.parentConversationId
      if (parent === undefined) continue
      const siblings = childrenOf.get(parent)
      if (siblings === undefined) childrenOf.set(parent, [meta.id])
      else siblings.push(meta.id)
    }
    requireConv(this.host.store, id)
    const ordered: number[] = []
    const visited = new Set<number>()
    const walk = (current: number): void => {
      if (visited.has(current)) return
      visited.add(current)
      for (const child of childrenOf.get(current) ?? []) walk(child)
      ordered.push(current)
    }
    walk(id)
    return ordered
  }

  private assertSubtreeUnmanaged(subtree: readonly number[], requestedId: number): void {
    for (const nodeId of subtree) {
      const owners = [...(this.host.managedConversations.get(nodeId) ?? [])]
      if (owners.length === 0) continue
      throw new HelmxError(
        'conversation_managed_by_plugin',
        `conversation ${requestedId} cannot be deleted: ${
          nodeId === requestedId ? 'it is currently' : `its derived conversation ${nodeId} is`
        } managed by plugin(s) (${owners.join(', ')}); release management before deleting`,
        409,
        { conversationId: nodeId, owners, ...(nodeId !== requestedId ? { requestedConversationId: requestedId } : {}) },
      )
    }
  }

  private collectRetainedArtifactConversationIds(excludingId?: number): Set<number> {
    const retained = new Set<number>()
    const queue: Array<{ id: number; depth: number }> = []
    for (const meta of this.host.store.listConvs()) {
      if (meta.id === excludingId || retained.has(meta.id)) continue
      retained.add(meta.id)
      queue.push({ id: meta.id, depth: 0 })
    }
    for (let i = 0; i < queue.length; i += 1) {
      const { id, depth } = queue[i]!
      if (depth >= 32) continue
      const parentId = this.host.store.getConv(id)?.parentConversationId
      const forkSourceId = this.host.forkSourceOf?.(id)
      for (const next of [parentId, forkSourceId]) {
        if (next === undefined || retained.has(next)) continue
        retained.add(next)
        queue.push({ id: next, depth: depth + 1 })
      }
    }
    return retained
  }

  private collectReclaimableTombstonedAncestors(
    startId: number,
    retained: ReadonlySet<number>,
    initialDirectParentId?: number,
  ): number[] {
    const visited = new Set<number>([startId])
    const queue: Array<{ id: number; depth: number }> = []
    const reclaimable: number[] = []
    for (const seed of [initialDirectParentId, this.host.forkSourceOf?.(startId)]) {
      if (seed === undefined || visited.has(seed)) continue
      visited.add(seed)
      queue.push({ id: seed, depth: 1 })
    }
    for (let i = 0; i < queue.length; i += 1) {
      const { id, depth } = queue[i]!
      if (this.host.store.isDeleted(id) && !retained.has(id)) {
        reclaimable.push(id)
      }
      if (depth >= 32) continue
      const forkSourceId = this.host.forkSourceOf?.(id)
      if (forkSourceId !== undefined && !visited.has(forkSourceId)) {
        visited.add(forkSourceId)
        queue.push({ id: forkSourceId, depth: depth + 1 })
      }
    }
    return reclaimable
  }

  private async deleteOneConversation(id: number, assertGuarded?: () => void): Promise<void> {
    requireConv(this.host.store, id)
    const conversation = await getSdkConversation(this.host.harness, id, BACKGROUND_CONTEXT)
    assertGuarded?.()
    if (conversation) await conversation.abort(BACKGROUND_CONTEXT)
    assertGuarded?.()
    await this.host.cancelAsksByConversation(id)
    assertGuarded?.()
    const directParentId = this.host.store.getConv(id)?.parentConversationId
    const preserveOwnArtifacts = this.collectRetainedArtifactConversationIds(id).has(id)
    if (!preserveOwnArtifacts) {
      await this.host.artifactsSvc.deleteConversation(id)
      assertGuarded?.()
    }
    this.host.tracker.deleteConversation(id)
    this.host.onClearRuntimeModelOverride(id)
    this.host.setEffectiveModelRef?.(id, undefined)
    this.host.store.deleteConv(id, preserveOwnArtifacts ? { preserveArtifacts: true } : undefined)
    await this.host.store.flushPublic()
    this.host.evictConversationBase(id)
    this.host.onConversationDeleted?.(id)
    this.host.events.publish('conversation.deleted', { conversationId: id })
    const retainedAfter = this.collectRetainedArtifactConversationIds()
    for (const ancestorId of this.collectReclaimableTombstonedAncestors(id, retainedAfter, directParentId)) {
      if (this.collectRetainedArtifactConversationIds().has(ancestorId)) continue
      await this.host.artifactsSvc.deleteConversation(ancestorId)
    }
  }
}
