/**
 * Conversation profile/model inheritance alignment, lifecycle CRUD, cascade deletion,
 * context operations (reset / compact / fork), and startup recovery.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { AgentChange, Harness } from '@earendil-works/pi-durable'
import type { ModelThinkingLevel } from '@earendil-works/pi-ai'
import {
  HelmxError, MODEL_TIER_PREFIX, NODE_ID_PATTERN, assertProfileId, isPlainObject, isValidNodeId, parseModelTierRef,
  type ConversationBulkDeleteFailure, type ConversationBulkDeleteResponse, type ConversationInit,
  type ConversationOwnership, type ConversationPatch, type ConversationSummary,
  type GuardedMutationExpectation, type Profile,
} from '@helmx/protocol'
import { collectReachableConversationIds, collectReclaimableTombstonedIds } from '../conversation-reachability.js'
import { requireConv } from '../conversation-require.js'
import { assertNotSelfConversationId, assertValidConversationOwnership } from '../guards/conversation-guards.js'
import { THINKING_LEVELS, clampThinkingLevelForModel, resolveClampedThinkingLevel, type ResolvedModelRef } from '../models.js'
import { asEntryId, asSdkThinkingLevel, getSdkConversation, hasSdkLiveTasks, readSdkEntryPage, scanSdkConversations } from '../sdk-ids.js'
import { resolveCleanForkAnchor } from '../spawn-fork.js'
import type { ConvMeta } from '../store.js'
import { normalizeSessionCwd, trustedPlatformFromEnvFabric } from '../target-cwd.js'
import type { ConversationCtx } from './ctx.js'
import { assertGuardedMutationTarget } from './guarded-mutations.js'

export interface ResolvedEffectiveModelDetails extends ResolvedModelRef { readonly rawRef: string }
type ProfileCache = Map<string, Promise<Profile | undefined>>
type SdkConv = NonNullable<Awaited<ReturnType<Harness['conversation']>>>

const isMissing = (ctx: ConversationCtx, id: number): boolean =>
  ctx.isDeleting(id) || ctx.store.getConv(id) === undefined || ctx.store.isDeleted(id)

function checkGuards(ctx: ConversationCtx, id: number, guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void): void {
  ctx.assertNotDeleting(id)
  if (guard !== undefined) ctx.assertMutationGuard(id, guard)
  assertBeforeCommit?.()
}

function publishUpsert(ctx: ConversationCtx, id: number): ConversationSummary {
  const summary = ctx.summaryWithOwnership(id)
  ctx.events.publish('conversation.upsert', summary)
  return summary
}

async function requireSdkConv(ctx: ConversationCtx, id: number): Promise<SdkConv> {
  const conv = await getSdkConversation(ctx.harness, id, BACKGROUND_CONTEXT)
  if (!conv) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
  return conv
}

function assertPositiveInt(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new HelmxError('validation_error', `${field} must be a positive safe integer (received ${String(value)})`, 400, { [field]: value })
  }
}

function validateThinkingLevelStr(raw: string): string {
  const level = raw.trim()
  if (level !== '' && !THINKING_LEVELS.has(level)) {
    throw new HelmxError('validation_error', `invalid thinkingLevel '${level}'; valid values: ${[...THINKING_LEVELS].join(' | ')}`, 400)
  }
  return level
}

// ------------------------------------------------------------------
// Profile & model inheritance chain
// ------------------------------------------------------------------

export async function readProfile(ctx: ConversationCtx, profileId: string, profileCache?: ProfileCache): Promise<Profile | undefined> {
  if (profileCache !== undefined) {
    const cached = profileCache.get(profileId)
    if (cached !== undefined) return cached
    const loading = readProfile(ctx, profileId)
    profileCache.set(profileId, loading)
    return loading
  }
  try { assertProfileId(profileId) } catch (error) {
    throw new HelmxError('validation_error', error instanceof Error ? error.message : String(error), 400)
  }
  try { return await ctx.o.profiles.get(profileId) } catch (error) {
    throw new HelmxError('profile_read_failed', `failed to read Profile ${profileId}: ${error instanceof Error ? error.message : String(error)}`, 500, { profileId })
  }
}

async function requireProfile(ctx: ConversationCtx, profileId: string, profileCache?: ProfileCache): Promise<Profile> {
  const profile = await readProfile(ctx, profileId, profileCache)
  if (profile === undefined) {
    throw new HelmxError('profile_not_found', `Profile referenced by conversation does not exist: ${profileId}`, 404, { profileId })
  }
  return profile
}

export async function resolveEffectiveModelDetails(
  ctx: ConversationCtx, override: string | undefined, profileId: string, profileCache?: ProfileCache,
): Promise<ResolvedEffectiveModelDetails | undefined> {
  const profile = await requireProfile(ctx, profileId, profileCache)
  const raw = override || profile.model || ctx.o.defaultModel()
  if (!raw) return undefined
  const resolved = ctx.resolveRef(raw)
  return { ...resolved, rawRef: resolved.tierId !== undefined ? `${MODEL_TIER_PREFIX}/${resolved.tierId}` : raw }
}

export async function resolveEffectiveThinkingLevel(
  ctx: ConversationCtx, override: string | undefined, profileId: string,
  modelRef?: { provider: string; modelId: string }, tierThinkingLevel?: string, profileCache?: ProfileCache,
): Promise<string | undefined> {
  const profile = await requireProfile(ctx, profileId, profileCache)
  return resolveClampedThinkingLevel({
    candidates: [override, tierThinkingLevel, modelRef !== undefined ? ctx.o.modelThinkingLevelOf(modelRef) : undefined, profile.thinkingLevel, ctx.o.defaultThinkingLevel()],
    models: ctx.o.models(),
    modelRef,
  })
}

export async function alignConversationModel(
  ctx: ConversationCtx, id: number, emitEvent = false, profileCache?: ProfileCache, options?: { deferUnregisteredProvider?: boolean },
): Promise<{ deferredProvider?: boolean }> {
  const batchProfiles = profileCache ?? new Map<string, Promise<Profile | undefined>>()
  return ctx.withConversationChange(id, async () => {
    if (ctx.isDeleting(id) || ctx.store.isDeleted(id) || ctx.runtimeModelOverrides.has(id)) return {}
    const meta = ctx.store.getConv(id)
    if (!meta) return {}
    const resolved = await resolveEffectiveModelDetails(ctx, meta.modelOverride, meta.profileId, batchProfiles)
    const nextEffectiveModelRef = resolved?.rawRef !== undefined && parseModelTierRef(resolved.rawRef) !== undefined ? resolved.rawRef : undefined
    const effectiveRefChanged = ctx.effectiveModelRefs.get(id) !== nextEffectiveModelRef
    const effective = resolved?.canonicalRef
    const ref = resolved ? { provider: resolved.provider, modelId: resolved.modelId } : undefined
    const currentModels = ctx.o.models()
    if (options?.deferUnregisteredProvider === true && ref !== undefined && typeof currentModels.getProvider === 'function' && currentModels.getProvider(ref.provider) === undefined) {
      if (effectiveRefChanged) ctx.setEffectiveModelRef(id, nextEffectiveModelRef)
      return { deferredProvider: true }
    }
    const clampedOverride = clampThinkingLevelForModel(currentModels, ref, meta.thinkingLevelOverride)
    const thinking = await resolveEffectiveThinkingLevel(ctx, clampedOverride, meta.profileId, ref, resolved?.tierThinkingLevel, batchProfiles)
    const conversation = await requireSdkConv(ctx, id)
    const agent = await conversation.agent(BACKGROUND_CONTEXT)
    const change: AgentChange = {
      ...(agent.model?.provider !== ref?.provider || agent.model?.modelId !== ref?.modelId ? { model: ref ?? null } : {}),
      ...(agent.thinkingLevel !== (thinking ?? 'off') ? { thinkingLevel: (thinking as ModelThinkingLevel | undefined) ?? null } : {}),
    }
    const sdkChanged = Object.keys(change).length > 0
    if (sdkChanged) await conversation.configure(change, BACKGROUND_CONTEXT)
    const metaChanged = sdkChanged || meta.model !== (effective ?? '') || meta.thinkingLevel !== (thinking ?? '') || meta.thinkingLevelOverride !== clampedOverride
    if (!metaChanged && !effectiveRefChanged) return {}
    if (effectiveRefChanged) ctx.setEffectiveModelRef(id, nextEffectiveModelRef)
    if (metaChanged) {
      if (ctx.isDeleting(id) || ctx.store.isDeleted(id)) return {}
      const latest = ctx.store.getConv(id)
      if (!latest) return {}
      ctx.store.upsertConv({ ...latest, model: effective ?? '', thinkingLevel: thinking ?? '', thinkingLevelOverride: clampedOverride, stateChangeSeq: latest.stateChangeSeq + 1 })
      ctx.tracker.scheduleContextUsageRefresh(id)
    }
    if (ctx.isDeleting(id) || ctx.store.isDeleted(id)) return {}
    if (emitEvent) publishUpsert(ctx, id)
    return {}
  })
}

export async function alignConversations(ctx: ConversationCtx, profileId?: string): Promise<void> {
  const batchProfiles: ProfileCache = new Map()
  for (const meta of ctx.store.listConvs()) {
    if (profileId !== undefined && meta.profileId !== profileId) continue
    try { await alignConversationModel(ctx, meta.id, true, batchProfiles) } catch (err) {
      if (err instanceof HelmxError && err.code === 'model_tier_not_found') continue
      throw err
    }
  }
}

// ------------------------------------------------------------------
// Lifecycle CRUD & runtime model override
// ------------------------------------------------------------------

const isDisplayFlagPatch = (p: ConversationPatch): boolean =>
  p.title === undefined && p.tags === undefined && p.profileId === undefined && p.nodeId === undefined &&
  p.cwd === undefined && p.model === undefined && p.thinkingLevel === undefined

function resolveInitialCwd(
  ctx: ConversationCtx, init: ConversationInit, nodeId: string, profile: Profile | undefined, parentMeta: ConvMeta | undefined,
): string {
  const inheritedCwd =
    init.cwd ??
    (profile !== undefined && (profile.nodeId === undefined || profile.nodeId === nodeId) ? profile.cwd : undefined) ??
    (parentMeta !== undefined && (parentMeta.nodeId ?? 'local') === nodeId ? parentMeta.cwd : undefined)
  const normalize = (raw: string): string =>
    normalizeSessionCwd(raw, { nodeId, trustedPlatform: ctx.o.trustedPlatformOf ?? trustedPlatformFromEnvFabric(undefined), entry: 'conversation.create' })
  if (inheritedCwd !== undefined) return normalize(inheritedCwd)
  if (nodeId === 'local') return normalize(ctx.o.toolDeps.defaultCwd)
  throw new HelmxError(
    'validation_error',
    `conversation targets remote node ${nodeId} without a cwd (Profile.cwd / parent conversation cwd / init.cwd are all unset; blind execution in node default directory is rejected)`,
    400, { nodeId },
  )
}

function buildFreshConvMeta(fields: {
  id: number; title: string; profileId: string; tags: string[]; parentConversationId?: number;
  ownedBy: ConversationOwnership; nodeId: string; cwd: string; model: string; thinkingLevel: string;
  modelOverride?: string; thinkingLevelOverride?: string;
}): ConvMeta {
  const now = Date.now()
  return {
    id: fields.id, title: fields.title, profileId: fields.profileId, tags: fields.tags,
    parentConversationId: fields.parentConversationId, ownedBy: fields.ownedBy, nodeId: fields.nodeId,
    cwd: fields.cwd, model: fields.model, thinkingLevel: fields.thinkingLevel,
    ...(fields.modelOverride !== undefined ? { modelOverride: fields.modelOverride } : {}),
    ...(fields.thinkingLevelOverride !== undefined && fields.thinkingLevelOverride !== '' ? { thinkingLevelOverride: fields.thinkingLevelOverride } : {}),
    unread: false, pinned: false, stateChangeSeq: 1, completionSeq: 0, runDurationMs: 0, createdAt: now, updatedAt: now,
  }
}

export async function createConversation(ctx: ConversationCtx, init: ConversationInit = {}): Promise<ConversationSummary> {
  if (init.ownedBy !== undefined && init.ownedBy !== 'human' && init.ownedBy !== 'helmx') {
    throw new HelmxError('validation_error', `invalid conversation ownership: expected 'human' | 'helmx', got ${String(init.ownedBy)}`, 400, { ownedBy: init.ownedBy })
  }
  if (init.tags !== undefined && (!Array.isArray(init.tags) || init.tags.some((t) => typeof t !== 'string'))) {
    throw new HelmxError('validation_error', 'conversation tags must be a string array', 400)
  }
  let parentMeta: ConvMeta | undefined
  if (init.parentConversationId !== undefined) {
    if (!Number.isSafeInteger(init.parentConversationId) || init.parentConversationId <= 0) {
      throw new HelmxError('validation_error', `invalid parentConversationId: ${String(init.parentConversationId)}`, 400, { parentConversationId: init.parentConversationId })
    }
    ctx.assertNotDeleting(init.parentConversationId)
    parentMeta = ctx.store.getConv(init.parentConversationId)
    if (parentMeta === undefined || ctx.store.isDeleted(parentMeta.id)) {
      throw new HelmxError('not_found', `Parent conversation ${init.parentConversationId} not found`, 404, { parentConversationId: init.parentConversationId })
    }
  }
  const profileId = init.profileId ?? 'assistant'
  const profile = await readProfile(ctx, profileId)
  if (!profile) throw new HelmxError('validation_error', `profile not found: ${profileId} (create profiles/${profileId} first)`, 400)
  const effectiveOwnedBy: ConversationOwnership = init.ownedBy ?? (parentMeta?.ownedBy === 'helmx' ? 'helmx' : 'human')
  let frozenModelOverride: string | undefined
  let initTierThinking: string | undefined
  if (init.model !== undefined && init.model !== '') {
    const resolvedInit = ctx.resolveRef(init.model)
    ctx.assertResolvedModelEnabled(resolvedInit)
    frozenModelOverride = resolvedInit.canonicalRef
    initTierThinking = resolvedInit.tierThinkingLevel
  }
  const effectiveDetails = await resolveEffectiveModelDetails(ctx, frozenModelOverride, profileId)
  const effectiveRef = effectiveDetails ? { provider: effectiveDetails.provider, modelId: effectiveDetails.modelId } : undefined
  if (init.nodeId !== undefined && !isValidNodeId(init.nodeId)) {
    throw new HelmxError('validation_error', `nodeId must match ${NODE_ID_PATTERN} (received ${String(init.nodeId)})`, 400, { nodeId: init.nodeId })
  }
  const nodeId = init.nodeId ?? profile.nodeId ?? parentMeta?.nodeId ?? 'local'
  const effectiveCwd = resolveInitialCwd(ctx, init, nodeId, profile, parentMeta)
  const clampedTierThinkingOverride = initTierThinking !== undefined ? clampThinkingLevelForModel(ctx.o.models(), effectiveRef, initTierThinking) : undefined
  const effectiveThinking = await resolveEffectiveThinkingLevel(ctx, clampedTierThinkingOverride, profileId, effectiveRef, initTierThinking ?? effectiveDetails?.tierThinkingLevel)
  const sdkThinking = asSdkThinkingLevel(effectiveThinking)
  const conv = await ctx.harness.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { cwd: effectiveCwd, ...(effectiveRef ? { model: effectiveRef } : {}), ...(sdkThinking ? { thinkingLevel: sdkThinking } : {}) } },
    BACKGROUND_CONTEXT,
  )
  const id = Number(conv.id)
  const convMeta = buildFreshConvMeta({
    id, title: init.title ?? '', profileId, tags: init.tags ?? [], parentConversationId: init.parentConversationId,
    ownedBy: effectiveOwnedBy, nodeId, cwd: effectiveCwd, model: effectiveDetails?.canonicalRef ?? '',
    thinkingLevel: effectiveThinking ?? '', modelOverride: frozenModelOverride, thinkingLevelOverride: clampedTierThinkingOverride,
  })
  if (init.parentConversationId !== undefined) {
    const parentId = init.parentConversationId
    await ctx.withMutationGate(parentId, async () => {
      if (isMissing(ctx, parentId)) {
        ctx.store.deleteConv(id)
        await ctx.store.flushPublic()
        throw new HelmxError('not_found', `Parent conversation ${parentId} not found`, 404, { parentConversationId: parentId })
      }
      ctx.store.upsertConv(convMeta)
    })
  } else {
    ctx.store.upsertConv(convMeta)
  }
  await ctx.store.flushPublic()
  ctx.setEffectiveModelRef(id, effectiveDetails?.rawRef)
  await ctx.tracker.observe(id)
  return publishUpsert(ctx, id)
}

export async function updateConversationConfiguration(
  ctx: ConversationCtx, id: number, patch: ConversationPatch,
  guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void,
): Promise<ConversationSummary> {
  checkGuards(ctx, id, guard, assertBeforeCommit)
  const meta = requireConv(ctx.store, id)
  const failureAckTaskId = patch.clearError === true
    ? (ctx.tracker.lastRunFailureTaskId(id) ?? meta.failureAckTaskId) : undefined
  const failureAckPatch = patch.clearError === undefined ? {} : { failureAckTaskId }
  if (isDisplayFlagPatch(patch)) {
    const hasPendingAsks = ctx.store.countAsksByConversation(id, 'pending') > 0
    ctx.store.upsertConv({
      ...meta,
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      ...(patch.unread !== undefined ? { unread: patch.unread } : {}),
      ...failureAckPatch,
      stateChangeSeq: guard === undefined && hasPendingAsks ? meta.stateChangeSeq : meta.stateChangeSeq + 1,
    })
    return publishUpsert(ctx, id)
  }
  if (patch.profileId !== undefined && !(await readProfile(ctx, patch.profileId))) {
    throw new HelmxError('validation_error', `profile not found: ${patch.profileId}`, 400)
  }
  let nextOverride: string | undefined
  let patchTierThinking: string | undefined
  if (patch.model === undefined) {
    nextOverride = meta.modelOverride
  } else if (patch.model !== null) {
    const resolvedPatch = ctx.resolveRef(patch.model)
    ctx.assertResolvedModelEnabled(resolvedPatch)
    nextOverride = resolvedPatch.canonicalRef
    patchTierThinking = resolvedPatch.tierThinkingLevel
  }
  const nextProfileId = patch.profileId ?? meta.profileId
  const effectiveDetails = await resolveEffectiveModelDetails(ctx, nextOverride, nextProfileId)
  const effectiveModel = effectiveDetails?.canonicalRef
  const modelSwitched = patch.model !== undefined && ((effectiveModel ?? '') !== meta.model || (nextOverride ?? '') !== (meta.modelOverride ?? ''))
  const nextThinkingOverride =
    patch.thinkingLevel === undefined
      ? (patchTierThinking ?? (modelSwitched ? undefined : meta.thinkingLevelOverride))
      : patch.thinkingLevel === null ? undefined : validateThinkingLevelStr(patch.thinkingLevel) || undefined
  const effectiveRef = effectiveDetails ? { provider: effectiveDetails.provider, modelId: effectiveDetails.modelId } : undefined
  const clampedOverride = effectiveRef ? clampThinkingLevelForModel(ctx.o.models(), effectiveRef, nextThinkingOverride) : nextThinkingOverride
  const nextThinking = await resolveEffectiveThinkingLevel(ctx, clampedOverride, nextProfileId, effectiveRef, patchTierThinking ?? effectiveDetails?.tierThinkingLevel)
  const cwdToNormalize = patch.cwd !== undefined ? patch.cwd : patch.nodeId !== undefined ? meta.cwd : undefined
  const effectivePatchCwd = cwdToNormalize === undefined ? undefined : normalizeSessionCwd(cwdToNormalize, {
    nodeId: patch.nodeId ?? meta.nodeId,
    trustedPlatform: ctx.o.trustedPlatformOf ?? trustedPlatformFromEnvFabric(undefined),
    entry: 'conversation.update',
  })
  const conversation = await requireSdkConv(ctx, id)
  checkGuards(ctx, id, guard, assertBeforeCommit)
  await conversation.configure(
    { ...(effectivePatchCwd !== undefined ? { cwd: effectivePatchCwd } : {}), model: effectiveRef ?? null, thinkingLevel: asSdkThinkingLevel(nextThinking) ?? null },
    BACKGROUND_CONTEXT,
  )
  const latest = requireConv(ctx.store, id)
  ctx.store.upsertConv({
    ...latest,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.profileId !== undefined ? { profileId: patch.profileId } : {}),
    ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
    ...(patch.nodeId !== undefined ? { nodeId: patch.nodeId } : {}),
    ...(effectivePatchCwd !== undefined ? { cwd: effectivePatchCwd } : {}),
    model: effectiveModel ?? '', thinkingLevel: nextThinking ?? '', thinkingLevelOverride: clampedOverride, modelOverride: nextOverride,
    ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
    ...(patch.unread !== undefined ? { unread: patch.unread } : {}),
    ...failureAckPatch,
    stateChangeSeq: latest.stateChangeSeq + 1,
  })
  if (patch.nodeId !== undefined || patch.cwd !== undefined) ctx.o.evictConversationBase(id)
  if (patch.model !== undefined || patch.profileId !== undefined || patch.thinkingLevel !== undefined) {
    ctx.runtimeModelOverrides.delete(id)
    ctx.tracker.scheduleContextUsageRefresh(id)
  }
  ctx.setEffectiveModelRef(id, effectiveDetails?.rawRef)
  return publishUpsert(ctx, id)
}

export async function applyRuntimeModelOverride(
  ctx: ConversationCtx, id: number,
  target: { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } | null,
  guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void,
  admitWithModel?: (change: AgentChange, markOverride: () => void) => Promise<void>,
): Promise<ConversationSummary> {
  return ctx.withConversationChange(id, async () => {
    checkGuards(ctx, id, guard, assertBeforeCommit)
    let ref: { provider: string; modelId: string } | undefined
    let canonicalModel: string
    let nextThinking: string | undefined
    let effectiveModelRef: string | undefined
    const assertNoPendingAsk = (): void => {
      if (ctx.store.countAsksByConversation(id, 'pending') > 0) {
        throw new HelmxError('ask_pending', `Cannot switch runtime model on conversation ${id} while an ask is pending`, 409, { conversationId: id })
      }
    }

    if (target === null) {
      const meta = requireConv(ctx.store, id)
      const effectiveDetails = await resolveEffectiveModelDetails(ctx, meta.modelOverride, meta.profileId)
      ref = effectiveDetails ? { provider: effectiveDetails.provider, modelId: effectiveDetails.modelId } : undefined
      const clampedOverride = ref ? clampThinkingLevelForModel(ctx.o.models(), ref, meta.thinkingLevelOverride) : meta.thinkingLevelOverride
      nextThinking = await resolveEffectiveThinkingLevel(ctx, clampedOverride, meta.profileId, ref, effectiveDetails?.tierThinkingLevel)
      canonicalModel = effectiveDetails?.canonicalRef ?? ''
      effectiveModelRef = effectiveDetails?.rawRef
    } else {
      if (!isPlainObject(target) || typeof target.model !== 'string' || target.model.trim() === '' || (target.resetOnRunEnd !== undefined && typeof target.resetOnRunEnd !== 'boolean')) {
        throw new HelmxError('validation_error', 'runtime model target must be null or an object with a non-empty model string', 400)
      }
      assertNoPendingAsk()
      const meta = requireConv(ctx.store, id)
      const resolved = ctx.resolveRef(target.model.trim())
      if (!ctx.o.models().getModel(resolved.provider, resolved.modelId)) {
        throw new HelmxError('model_not_found', `Runtime model '${resolved.canonicalRef}' is not available in the model catalog`, 404, { model: target.model })
      }
      ctx.assertResolvedModelEnabled(resolved)
      ref = { provider: resolved.provider, modelId: resolved.modelId }
      if (target.thinkingLevel === undefined) {
        nextThinking = await resolveEffectiveThinkingLevel(ctx, undefined, meta.profileId, ref, resolved.tierThinkingLevel)
      } else if (typeof target.thinkingLevel !== 'string') {
        throw new HelmxError('validation_error', 'thinkingLevel must be a string when provided', 400)
      } else {
        const level = validateThinkingLevelStr(target.thinkingLevel)
        nextThinking = level === '' ? undefined : clampThinkingLevelForModel(ctx.o.models(), ref, level)
      }
      canonicalModel = resolved.canonicalRef
      effectiveModelRef = resolved.tierId !== undefined ? `${MODEL_TIER_PREFIX}/${resolved.tierId}` : undefined
    }

    const conversation = await requireSdkConv(ctx, id)
    checkGuards(ctx, id, guard, assertBeforeCommit)
    if (target !== null) assertNoPendingAsk()
    const change = { model: ref ?? null, thinkingLevel: asSdkThinkingLevel(nextThinking) ?? null }
    const previousOverride = ctx.runtimeModelOverrides.get(id)
    const markOverride = (): void => {
      if (target === null) ctx.runtimeModelOverrides.delete(id)
      else ctx.runtimeModelOverrides.set(id, { resetOnRunEnd: Boolean(target.resetOnRunEnd), model: canonicalModel, thinkingLevel: nextThinking ?? '', effectiveModelRef })
    }
    if (admitWithModel === undefined) {
      await conversation.configure(change, BACKGROUND_CONTEXT)
      markOverride()
    } else {
      try { await admitWithModel(change, markOverride) } catch (error) {
        if (previousOverride === undefined) ctx.runtimeModelOverrides.delete(id)
        else ctx.runtimeModelOverrides.set(id, previousOverride)
        throw error
      }
    }
    ctx.setEffectiveModelRef(id, effectiveModelRef)
    const latest = requireConv(ctx.store, id)
    ctx.store.upsertConv({ ...latest, model: canonicalModel, thinkingLevel: nextThinking ?? '' })
    ctx.tracker.scheduleContextUsageRefresh(id)
    return publishUpsert(ctx, id)
  })
}

export async function resetRuntimeModelOnRunEnd(ctx: ConversationCtx, id: number, opts?: { insideMutationGate?: boolean }): Promise<void> {
  if (ctx.runtimeModelOverrides.get(id)?.resetOnRunEnd !== true) return
  if (ctx.store.getConv(id) === undefined || ctx.store.isDeleted(id)) { ctx.runtimeModelOverrides.delete(id); return }
  if (opts?.insideMutationGate) await applyRuntimeModelOverride(ctx, id, null)
  else { ctx.assertWritable(); await ctx.withMutationGate(id, () => applyRuntimeModelOverride(ctx, id, null)) }
}

// ------------------------------------------------------------------
// Cascade deletion
// ------------------------------------------------------------------

function collectDeletionSubtree(ctx: ConversationCtx, id: number): number[] {
  const childrenOf = new Map<number, number[]>()
  for (const meta of ctx.store.listConvs()) {
    if (meta.parentConversationId === undefined) continue
    const list = childrenOf.get(meta.parentConversationId)
    if (list) list.push(meta.id)
    else childrenOf.set(meta.parentConversationId, [meta.id])
  }
  requireConv(ctx.store, id)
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

export function assertDeletionExcludesCaller(ctx: ConversationCtx, ids: readonly number[], callerId: number | undefined): void {
  if (callerId === undefined) return
  const requested = new Set(ids)
  for (let id: number | undefined = callerId; id !== undefined; id = ctx.store.getConv(id)?.parentConversationId) {
    if (requested.has(id)) assertNotSelfConversationId(callerId, callerId, 'conversation deletion', { requestedConversationId: id })
  }
}

async function reserveDeletionSubtree(
  ctx: ConversationCtx, id: number, mode: 'guarded' | 'unguarded',
  guarded?: { guard: GuardedMutationExpectation; allowActive: boolean }, assertBeforeCommit?: () => void, callerId?: number,
): Promise<number[]> {
  for (;;) {
    ctx.assertNotDeleting(id)
    const candidate = collectDeletionSubtree(ctx, id)
    const candidateSet = new Set(candidate)
    const outcome = await ctx.withMutationGates(candidate, async () => {
      ctx.assertNotDeleting(id)
      const current = collectDeletionSubtree(ctx, id)
      if (current.some((nodeId) => !candidateSet.has(nodeId))) return { retry: true as const }
      if (callerId !== undefined && current.includes(callerId)) {
        assertNotSelfConversationId(callerId, callerId, 'conversation deletion', { requestedConversationId: id })
      }
      for (const nodeId of current) {
        ctx.assertNotDeleting(nodeId)
        const owners = [...(ctx.o.managedConversations.get(nodeId) ?? [])]
        if (owners.length > 0) {
          throw new HelmxError(
            'conversation_managed_by_plugin',
            `conversation ${id} cannot be deleted: ${nodeId === id ? 'it is currently' : `its derived conversation ${nodeId} is`} managed by plugin(s) (${owners.join(', ')}); release management before deleting`,
            409, { conversationId: nodeId, owners, ...(nodeId !== id ? { requestedConversationId: id } : {}) },
          )
        }
      }
      assertBeforeCommit?.()
      if (guarded !== undefined) {
        const { guard, allowActive } = guarded
        ctx.assertMutationGuard(id, guard)
        for (const nodeId of current) {
          const ownedBy = ctx.o.ownershipOf(nodeId)
          if (ownedBy === 'human' || (guard.expectedOwnership !== undefined && ownedBy !== guard.expectedOwnership)) {
            throw new HelmxError(
              'ownership_conflict',
              `conversation ${id} cannot be deleted automatically: ${nodeId === id ? 'it' : `derived conversation ${nodeId}`} is currently owned by ${ownedBy}; refusing automated mutation (human-ownership invariant)`,
              409,
              {
                conversationId: nodeId, currentOwnership: ownedBy,
                ...(nodeId !== id ? { requestedConversationId: id } : {}),
                ...(guard.expectedOwnership !== undefined ? { expectedOwnership: guard.expectedOwnership } : {}),
              },
            )
          }
          if (!allowActive) {
            const summary = ctx.tracker.summaryOf(nodeId)
            if (summary.status === 'working' || summary.status === 'blocked' || summary.pendingAskCount > 0) {
              throw new HelmxError(
                'conversation_active',
                `conversation ${id} cannot be deleted automatically while ${nodeId === id ? 'it' : `derived conversation ${nodeId}`} is ${summary.status}${summary.pendingAskCount > 0 ? ` (${summary.pendingAskCount} pending asks)` : ''}`,
                409,
                { conversationId: nodeId, status: summary.status, pendingAskCount: summary.pendingAskCount, ...(nodeId !== id ? { requestedConversationId: id } : {}) },
              )
            }
          }
        }
      }
      ctx.markDeleting(current, mode)
      return { retry: false as const, subtree: current }
    })
    if (!outcome.retry) return outcome.subtree
  }
}

function collectRetainedArtifactIds(ctx: ConversationCtx, excludingId?: number): Set<number> {
  const roots = ctx.store.listConvs().filter((m) => m.id !== excludingId).map((m) => m.id)
  return collectReachableConversationIds(roots, (id) => [ctx.store.getConv(id)?.parentConversationId, ctx.forkSources.get(id)?.conversationId])
}

async function deleteOneConversation(ctx: ConversationCtx, id: number, assertGuarded?: () => void): Promise<void> {
  requireConv(ctx.store, id)
  const conversation = await getSdkConversation(ctx.harness, id, BACKGROUND_CONTEXT)
  assertGuarded?.()
  if (conversation) await conversation.abort(BACKGROUND_CONTEXT)
  assertGuarded?.()
  await ctx.o.cancelAsksByConversation(id)
  assertGuarded?.()
  const directParentId = ctx.store.getConv(id)?.parentConversationId
  const preserveOwnArtifacts = collectRetainedArtifactIds(ctx, id).has(id)
  if (!preserveOwnArtifacts) {
    await ctx.artifactsSvc.deleteConversation(id)
    assertGuarded?.()
  }
  ctx.tracker.deleteConversation(id)
  ctx.runtimeModelOverrides.delete(id)
  ctx.setEffectiveModelRef(id, undefined)
  ctx.store.deleteConv(id, preserveOwnArtifacts ? { preserveArtifacts: true } : undefined)
  await ctx.store.flushPublic()
  ctx.o.evictConversationBase(id)
  ctx.o.onConversationDeleted?.(id)
  ctx.events.publish('conversation.deleted', { conversationId: id })
  const reclaimable = collectReclaimableTombstonedIds(
    id, [directParentId, ctx.forkSources.get(id)?.conversationId],
    (cid) => [ctx.forkSources.get(cid)?.conversationId],
    (cid) => ctx.store.isDeleted(cid),
    collectRetainedArtifactIds(ctx),
  )
  for (const ancestorId of reclaimable) {
    if (!collectRetainedArtifactIds(ctx).has(ancestorId)) await ctx.artifactsSvc.deleteConversation(ancestorId)
  }
}

export async function deleteConversation(ctx: ConversationCtx, id: number, assertBeforeCommit?: () => void, settled?: Set<number>, callerId?: number): Promise<void> {
  const subtree = await reserveDeletionSubtree(ctx, id, 'unguarded', undefined, assertBeforeCommit, callerId)
  try {
    for (const target of subtree) {
      await deleteOneConversation(ctx, target, target === id ? assertBeforeCommit : undefined)
      settled?.add(target)
    }
  } finally { ctx.unmarkDeleting(subtree) }
}

export async function deleteConversationGuarded(
  ctx: ConversationCtx, id: number, guard: GuardedMutationExpectation, opts: { allowActive?: boolean }, settled = new Set<number>(),
): Promise<void> {
  const subtree = await reserveDeletionSubtree(ctx, id, 'guarded', { guard, allowActive: opts.allowActive === true })
  try {
    for (const target of subtree) {
      const targetGuard: GuardedMutationExpectation = target === id ? guard : { expectedOwnership: guard.expectedOwnership }
      const assertTargetOwned = (): void =>
        assertGuardedMutationTarget(ctx.o, target, targetGuard, { action: 'deletion', ...(target !== id ? { requestedConversationId: id } : {}) })
      assertTargetOwned()
      await deleteOneConversation(ctx, target, assertTargetOwned)
      settled.add(target)
    }
  } finally { ctx.unmarkDeleting(subtree) }
}

export async function bulkDeleteConversations(
  ids: readonly number[], deleteOne: (id: number, settled: Set<number>) => Promise<void>,
): Promise<ConversationBulkDeleteResponse> {
  const settled = new Set<number>()
  const deleted: number[] = []
  const failures: ConversationBulkDeleteFailure[] = []
  for (const id of new Set(ids)) {
    if (settled.has(id)) { deleted.push(id); continue }
    try { await deleteOne(id, settled); deleted.push(id) } catch (err) {
      failures.push({ id, code: err instanceof HelmxError ? err.code : 'internal_error', message: err instanceof Error ? err.message : String(err) })
    }
  }
  return { deleted, failures }
}

// ------------------------------------------------------------------
// Context operations: reset / compact / fork
// ------------------------------------------------------------------

function assertOptionalStringOption(opts: unknown, field: 'handoff' | 'instructions'): string | undefined {
  if (opts === undefined) return undefined
  if (!isPlainObject(opts)) throw new HelmxError('validation_error', 'options must be a plain object', 400)
  const value = opts[field]
  if (value !== undefined && typeof value !== 'string') throw new HelmxError('validation_error', `${field} must be a string`, 400, { field })
  return value
}

async function prepareContextOp(
  ctx: ConversationCtx, id: number, opts: unknown, field: 'handoff' | 'instructions',
  guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void,
): Promise<{ conversation: SdkConv; safeText?: string }> {
  ctx.assertOpen()
  assertPositiveInt(id, 'conversationId')
  const raw = assertOptionalStringOption(opts, field)
  ctx.assertNotDeleting(id)
  requireConv(ctx.store, id)
  const conversation = await requireSdkConv(ctx, id)
  checkGuards(ctx, id, guard, assertBeforeCommit)
  return { conversation, safeText: raw !== undefined && raw !== '' ? ctx.stash.redact(raw) : undefined }
}

function settleContextOp(ctx: ConversationCtx, id: number): ConversationSummary {
  ctx.assertNotDeleting(id)
  const latestMeta = ctx.store.getConv(id)
  if (latestMeta === undefined || ctx.store.isDeleted(id)) {
    throw new HelmxError('not_found', `conversation not found: ${id}`, 404, { conversationId: id })
  }
  ctx.store.upsertConv({ ...latestMeta, stateChangeSeq: latestMeta.stateChangeSeq + 1, updatedAt: Date.now() })
  ctx.tracker.scheduleContextUsageRefresh(id)
  return publishUpsert(ctx, id)
}

export async function resetConversation(
  ctx: ConversationCtx, id: number, opts?: { handoff?: string },
  guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void,
): Promise<ConversationSummary> {
  const { conversation, safeText } = await prepareContextOp(ctx, id, opts, 'handoff', guard, assertBeforeCommit)
  await conversation.reset(safeText, BACKGROUND_CONTEXT)
  ctx.o.onConversationContextCleared?.(id)
  if (ctx.runtimeModelOverrides.has(id)) {
    ctx.runtimeModelOverrides.delete(id)
    await alignConversationModel(ctx, id)
  }
  return settleContextOp(ctx, id)
}

export async function compactConversation(
  ctx: ConversationCtx, id: number, opts?: { instructions?: string },
  guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void,
): Promise<{ taskId: number; conversation: ConversationSummary }> {
  const { conversation, safeText } = await prepareContextOp(ctx, id, opts, 'instructions', guard, assertBeforeCommit)
  const taskId = await conversation.compact(safeText, BACKGROUND_CONTEXT)
  return { taskId: Number(taskId), conversation: settleContextOp(ctx, id) }
}

export async function forkConversation(
  ctx: ConversationCtx, id: number,
  opts?: { entryId?: number; title?: string; parentConversationId?: number; ownedBy?: ConversationOwnership; inheritPromptPrefix?: boolean },
): Promise<ConversationSummary> {
  ctx.assertOpen()
  const explicitOwnedBy = opts?.ownedBy !== undefined ? assertValidConversationOwnership(opts.ownedBy) : undefined
  if (opts?.inheritPromptPrefix !== undefined && typeof opts.inheritPromptPrefix !== 'boolean') {
    throw new HelmxError('validation_error', `inheritPromptPrefix must be a boolean (received ${typeof opts.inheritPromptPrefix})`, 400, { inheritPromptPrefix: opts.inheritPromptPrefix })
  }
  if (opts?.entryId !== undefined) assertPositiveInt(opts.entryId, 'entryId')
  const explicitParentId = opts?.parentConversationId
  if (explicitParentId !== undefined) {
    assertPositiveInt(explicitParentId, 'parentConversationId')
    if (isMissing(ctx, explicitParentId)) {
      throw new HelmxError('not_found', `parent conversation not found: ${explicitParentId}`, 404, { parentConversationId: explicitParentId })
    }
  }
  ctx.assertNotDeleting(id)
  const sourceMeta = requireConv(ctx.store, id)
  const sourceConv = await requireSdkConv(ctx, id)
  const effectiveOwnedBy: ConversationOwnership = explicitOwnedBy ?? (sourceMeta.ownedBy === 'helmx' ? 'helmx' : 'human')
  const sourceNodeId = sourceMeta.nodeId ?? 'local'
  const resolvedForkCwd = ctx.o.resolveForkCwd?.({ sourceConversationId: id, nodeId: sourceNodeId, cwd: sourceMeta.cwd })
  const effectiveCwd = resolvedForkCwd !== undefined && resolvedForkCwd.trim() !== '' ? resolvedForkCwd.trim() : sourceMeta.cwd
  const rawOverride = sourceMeta.modelOverride
  const forkedModelOverride =
    rawOverride !== undefined && parseModelTierRef(rawOverride) !== undefined ? (sourceMeta.model !== '' ? sourceMeta.model : undefined) : rawOverride
  let entryId: number
  if (opts?.entryId !== undefined) {
    const page = await readSdkEntryPage(sourceConv, opts.entryId, BACKGROUND_CONTEXT)
    if (page.items.length === 0 || Number(page.items[0]!.id) !== opts.entryId) {
      throw new HelmxError(
        'not_found',
        `entry ${opts.entryId} does not exist in conversation ${id} (omit entryId to fork from the latest clean anchor, or pass an integer entry id returned by core:conversations.get)`,
        404, { conversationId: id, entryId: opts.entryId },
      )
    }
    entryId = opts.entryId
  } else {
    entryId = await resolveCleanForkAnchor(ctx.harness, id)
  }
  const forked = await sourceConv.fork(
    asEntryId(entryId),
    { ownership: { kind: 'ownerless' }, ...(effectiveCwd !== sourceMeta.cwd ? { agent: { cwd: effectiveCwd } } : {}) },
    BACKGROUND_CONTEXT,
  )
  const newId = forked.id as number
  const baseTitle = sourceMeta.title !== '' ? sourceMeta.title : `conversation ${id}`
  const title = opts?.title !== undefined && opts.title.trim() !== '' ? ctx.stash.redact(opts.title.trim()) : `${baseTitle} (fork)`
  await ctx.withMutationGates(explicitParentId !== undefined ? [id, explicitParentId] : [id], async () => {
    if (isMissing(ctx, id) || (explicitParentId !== undefined && isMissing(ctx, explicitParentId))) {
      ctx.store.deleteConv(newId)
      await ctx.store.flushPublic()
      if (isMissing(ctx, id)) throw new HelmxError('not_found', `conversation not found: ${id}`, 404, { conversationId: id })
      throw new HelmxError('not_found', `parent conversation not found: ${explicitParentId}`, 404, { parentConversationId: explicitParentId })
    }
    ctx.recordForkSource(newId, id, entryId)
    ctx.store.upsertConv(buildFreshConvMeta({
      id: newId, title, profileId: sourceMeta.profileId, tags: [], parentConversationId: explicitParentId,
      ownedBy: effectiveOwnedBy, nodeId: sourceNodeId, cwd: effectiveCwd, model: sourceMeta.model,
      thinkingLevel: sourceMeta.thinkingLevel, modelOverride: forkedModelOverride, thinkingLevelOverride: sourceMeta.thinkingLevelOverride,
    }))
    // Do not yield between exposing the new mirror row and initializing its session documents.
    if (explicitParentId === undefined) {
      try {
        ctx.o.initializeFork({ sourceConversationId: id, targetConversationId: newId })
      } catch (error) {
        ctx.forkSources.delete(newId)
        ctx.store.deleteConv(newId)
        await ctx.store.flushPublic()
        ctx.events.publish('conversation.deleted', { conversationId: newId })
        throw error
      }
    }
  })
  await ctx.store.flushPublic()
  await alignConversationModel(ctx, newId)
  if (opts?.inheritPromptPrefix === true) ctx.o.onForkPromptPrefix?.(newId, id)
  await ctx.tracker.observe(newId)
  return publishUpsert(ctx, newId)
}

// ------------------------------------------------------------------
// Startup recovery
// ------------------------------------------------------------------

export async function recoverConversations(
  ctx: ConversationCtx,
  onMissingMirror: (id: number, parentConversationId: number | undefined, parentAt?: number) => Promise<void>,
): Promise<{ deferredTierAlignment: boolean; tombstonesWithLiveTasks: number[] }> {
  const batchProfiles: ProfileCache = new Map()
  const tombstonesWithLiveTasks: number[] = []
  let deferredTierAlignment = false
  for (let cursor: unknown = undefined; ;) {
    const page = await scanSdkConversations(ctx.o.storage, 500, cursor, BACKGROUND_CONTEXT)
    for (const record of page.items) {
      const id = Number(record.id)
      if (record.parent?.conversationId !== undefined) {
        ctx.recordForkSource(id, Number(record.parent.conversationId), record.parent.at !== undefined ? Number(record.parent.at) : undefined)
      }
      if (ctx.store.isDeleted(id)) {
        if (await hasSdkLiveTasks(ctx.o.storage, id, BACKGROUND_CONTEXT)) tombstonesWithLiveTasks.push(id)
        continue
      }
      if (!ctx.store.getConv(id)) {
        await onMissingMirror(
          id,
          record.parent?.conversationId !== undefined ? Number(record.parent.conversationId) : undefined,
          record.parent?.at !== undefined ? Number(record.parent.at) : undefined,
        )
        if (ctx.store.isDeleted(id)) continue
      }
      try {
        const aligned = await alignConversationModel(ctx, id, false, batchProfiles, { deferUnregisteredProvider: true })
        if (aligned.deferredProvider === true) deferredTierAlignment = true
      } catch (err) {
        if (!(err instanceof HelmxError && err.code === 'model_tier_not_found')) throw err
        deferredTierAlignment = true
      }
      await ctx.tracker.observe(id)
    }
    if (!page.next) break
    cursor = page.next
  }
  return { deferredTierAlignment, tombstonesWithLiveTasks }
}
