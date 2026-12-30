/**
 * Conversation profile/model inheritance alignment, lifecycle CRUD, cascade deletion,
 * context operations (reset / compact / fork), and startup recovery.
 */
import type { ConversationRuntimeModelTarget } from '../../shared/request-validation.js'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { AgentDoc, LiveDoc, type AgentChange, type Conversation } from '@earendil-works/pi-durable'
import type { ModelThinkingLevel } from '@earendil-works/pi-ai'
import {
  assertDirectoryOnEnv,
  DEFAULT_PROFILE_ID,
  errorMessageOf,
  pickDefinedFields,
  HelmxError, MODEL_TIER_PREFIX, NODE_ID_PATTERN, assertProfileId, isPlainObject, isValidNodeId, parseModelTierRef,
  type ConversationBulkDeleteFailure, type ConversationBulkDeleteResponse, type ConversationInit,
  type ConversationForkOptions, type ConversationOwnership, type ConversationPatch, type ConversationSummary,
  type GuardedMutationExpectation, type Profile,
} from '@helmx/protocol'
import { collectReachableConversationIds, collectReclaimableTombstonedIds } from '../conversation-reachability.js'
import { requireConv } from '../conversation-require.js'
import { conversationSubtreeRevision } from '../conversation-subtree.js'
import { assertNotSelfConversationId, assertValidConversationOwnership } from '../guards/conversation-guards.js'
import { THINKING_LEVELS, clampThinkingLevelForModel, resolveClampedThinkingLevel, type ResolvedModelRef } from '../models.js'
import { asEntryId, asSdkThinkingLevel, getSdkConversation, requireSdkConversation, hasSdkLiveTasks, readSdkEntryPage, scanSdkConversations } from '../sdk-ids.js'
import { resolveCleanForkAnchor } from '../spawn-fork.js'
import { assertParentCwdScope, resolveSpawnTargetChain } from '../spawn-target.js'
import { initialConversationState, type ConvMeta } from '../store/conversation-repo.js'
import { normalizeSessionCwd } from '../target-cwd.js'
import type { ConversationCtx } from './ctx.js'
import { isQuietRun, QuietInbox } from './turn-admission.js'
import { assertGuardedMutationTarget } from './guarded-mutations.js'

export interface ResolvedEffectiveModelDetails extends ResolvedModelRef { readonly rawRef: string }
type ProfileCache = Map<string, Promise<Profile | undefined>>

function publishUpsert(ctx: ConversationCtx, id: number): ConversationSummary {
  const summary = ctx.summaryWithOwnership(id)
  ctx.events.publish('conversation.upsert', summary)
  return summary
}

function assertPositiveInt(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new HelmxError('validation_error', `${field} must be a positive safe integer (received ${String(value)})`, 400, { [field]: value })
  }
}

export function validateThinkingLevelStr(raw: string): string {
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
    throw new HelmxError('validation_error', errorMessageOf(error), 400)
  }
  try { return await ctx.profiles.get(profileId) } catch (error) {
    throw new HelmxError('profile_read_failed', `failed to read Profile ${profileId}: ${errorMessageOf(error)}`, 500, { profileId })
  }
}

async function requireProfile(ctx: ConversationCtx, profileId: string, profileCache?: ProfileCache): Promise<Profile> {
  const profile = await readProfile(ctx, profileId, profileCache)
  if (profile === undefined) {
    throw new HelmxError('profile_not_found', `Profile referenced by conversation does not exist: ${profileId}`, 404, { profileId })
  }
  return profile
}

function resolveExplicitModel(ctx: ConversationCtx, model: string) {
  const resolved = ctx.registry.resolveModelRef(model)
  ctx.assertResolvedModelEnabled(resolved)
  return resolved
}

export async function resolveEffectiveModelDetails(
  ctx: ConversationCtx, override: string | undefined, profileId: string, profileCache?: ProfileCache,
): Promise<ResolvedEffectiveModelDetails | undefined> {
  const profile = await requireProfile(ctx, profileId, profileCache)
  const raw = override || profile.model || ctx.registry.defaultModel
  if (!raw) return undefined
  const resolved = ctx.registry.resolveModelRef(raw)
  return { ...resolved, rawRef: resolved.tierId !== undefined ? `${MODEL_TIER_PREFIX}/${resolved.tierId}` : raw }
}

export async function resolveEffectiveThinkingLevel(
  ctx: ConversationCtx, override: string | undefined, profileId: string | undefined,
  modelRef?: { provider: string; modelId: string }, tierThinkingLevel?: string, profileCache?: ProfileCache,
): Promise<string | undefined> {
  const profile = profileId !== undefined ? await requireProfile(ctx, profileId, profileCache) : undefined
  return resolveClampedThinkingLevel({
    candidates: [override, tierThinkingLevel, modelRef !== undefined ? ctx.registry.modelThinkingLevelOf(modelRef) : undefined, profile?.thinkingLevel, ctx.registry.defaultThinkingLevel],
    models: ctx.registry.models,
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
    const currentModels = ctx.registry.models
    if (options?.deferUnregisteredProvider === true && ref !== undefined && typeof currentModels.getProvider === 'function' && currentModels.getProvider(ref.provider) === undefined) {
      if (effectiveRefChanged) ctx.setEffectiveModelRef(id, nextEffectiveModelRef)
      return { deferredProvider: true }
    }
    const clampedOverride = clampThinkingLevelForModel(currentModels, ref, meta.thinkingLevelOverride)
    const thinking = await resolveEffectiveThinkingLevel(ctx, clampedOverride, meta.profileId, ref, resolved?.tierThinkingLevel, batchProfiles)
    const conversation = await requireSdkConversation(ctx.harness, id)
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
  // Snapshot only the IDs before awaiting model updates, which can change the live indexes.
  const ids: number[] = []
  for (const meta of ctx.store.scanConvs('id')) if (profileId === undefined || meta.profileId === profileId) ids.push(meta.id)
  for (const id of ids) {
    try { await alignConversationModel(ctx, id, true, batchProfiles) } catch (err) {
      if (err instanceof HelmxError && err.code === 'model_tier_not_found') continue
      throw err
    }
  }
}

// ------------------------------------------------------------------
// Lifecycle CRUD & runtime model override
// ------------------------------------------------------------------

const isMetadataOnlyPatch = (p: ConversationPatch): boolean =>
  p.title === undefined && p.profileId === undefined && p.nodeId === undefined &&
  p.cwd === undefined && p.model === undefined && p.thinkingLevel === undefined

function guardChildTarget(ctx: ConversationCtx, parent: ConvMeta, init: ConversationInit) {
  const validateScope = ctx.guardInputScopes(parent.id, {})
  const assertParent = ctx.guardConversationAccess(parent.id, ['write'])
  const target = { parentNodeId: parent.nodeId, parentCwd: parent.cwd, requestNodeId: init.nodeId, requestCwd: init.cwd }
  const explicit = init.nodeId !== undefined || init.cwd !== undefined
  // Editing restrictToCwd does not change the parent conversation's profile ID.
  let epoch: number | undefined
  const refresh = async () => {
    if (!explicit || epoch === ctx.profiles.mutationEpoch) return
    epoch = ctx.profiles.mutationEpoch
    const profile = await requireProfile(ctx, parent.profileId)
    if (profile.restrictToCwd) assertParentCwdScope(parent.id, target, ctx.trustedPlatformOf)
  }
  return {
    explicit, refresh,
    validate() {
      const current = requireConv(ctx.store, parent.id)
      if (current.nodeId !== parent.nodeId || current.cwd !== parent.cwd || current.profileId !== parent.profileId ||
        (explicit && epoch !== ctx.profiles.mutationEpoch)) {
        throw new HelmxError('parent_configuration_changed', `Parent conversation ${parent.id} changed during child creation`, 409, { parentConversationId: parent.id })
      }
      validateScope?.()
      assertParent()
    },
  }
}

function buildFreshConvMeta(fields: Pick<ConvMeta,
  'id' | 'title' | 'profileId' | 'tags' | 'parentConversationId' | 'nodeId' | 'cwd' | 'model' | 'thinkingLevel' | 'modelOverride' | 'thinkingLevelOverride'
> & { ownedBy: ConversationOwnership }): ConvMeta {
  const { modelOverride, thinkingLevelOverride, ...base } = fields
  return {
    ...base,
    ...(modelOverride !== undefined ? { modelOverride } : {}),
    ...(thinkingLevelOverride !== undefined && thinkingLevelOverride !== '' ? { thinkingLevelOverride } : {}),
    ...initialConversationState(Date.now()),
  }
}

export async function createConversation(
  ctx: ConversationCtx, init: ConversationInit = {}, creationKey?: string, startingOwner?: () => string | undefined,
): Promise<ConversationSummary> {
  ctx.assertWritable()
  if (init.ownedBy !== undefined && init.ownedBy !== 'human' && init.ownedBy !== 'helmx') {
    throw new HelmxError('validation_error', `invalid conversation ownership: expected 'human' | 'helmx', got ${String(init.ownedBy)}`, 400, { ownedBy: init.ownedBy })
  }
  if (init.tags !== undefined && (!Array.isArray(init.tags) || init.tags.some((t) => typeof t !== 'string'))) {
    throw new HelmxError('validation_error', 'conversation tags must be a string array', 400)
  }
  const { parentConversationId } = init
  if (parentConversationId !== undefined) assertPositiveInt(parentConversationId, 'parentConversationId')
  const parentMeta = parentConversationId === undefined ? undefined : ctx.requireAttachableParent(parentConversationId)
  if (parentMeta && (init.scope !== undefined || init.workspaceId !== undefined)) {
    throw new HelmxError('validation_error', 'Child conversations inherit their root scope. Specify execution coordinates directly.', 400)
  }
  const parentGuard = parentMeta && guardChildTarget(ctx, parentMeta, init)
  const plan = parentMeta ? undefined : ctx.initializeConversation(init)
  if (plan && init.cwd === undefined && init.nodeId === undefined) {
    init = { ...init, nodeId: plan.nodeId, cwd: plan.cwd }
  }
  const profileId = init.profileId ?? plan?.profileId ?? DEFAULT_PROFILE_ID
  using _binding = ctx.profiles.reserveBinding(profileId)
  const profile = await readProfile(ctx, profileId)
  if (!profile) throw new HelmxError('validation_error', `profile not found: ${profileId} (create profiles/${profileId} first)`, 400)
  ctx.assertProfileActive(profile, startingOwner?.())
  const effectiveOwnedBy: ConversationOwnership = init.ownedBy ?? (parentMeta?.ownedBy === 'helmx' ? 'helmx' : 'human')
  const initial = init.model === '' || init.model === undefined ? undefined : resolveExplicitModel(ctx, init.model)
  const frozenModelOverride = initial?.canonicalRef
  const initTierThinking = initial?.tierThinkingLevel
  const effectiveDetails = await resolveEffectiveModelDetails(ctx, frozenModelOverride, profileId)
  const effectiveRef = effectiveDetails ? { provider: effectiveDetails.provider, modelId: effectiveDetails.modelId } : undefined
  if (init.nodeId !== undefined && !isValidNodeId(init.nodeId)) {
    throw new HelmxError('validation_error', `nodeId must match ${NODE_ID_PATTERN} (received ${String(init.nodeId)})`, 400, { nodeId: init.nodeId })
  }
  if (parentGuard?.explicit) await parentGuard.refresh()
  const { nodeId, sourceCwd: effectiveCwd } = resolveSpawnTargetChain({
    requestNodeId: init.nodeId, requestCwd: init.cwd, parentNodeId: parentMeta?.nodeId, parentCwd: parentMeta?.cwd,
    defaultCwd: ctx.toolDeps.defaultCwd,
    normalize: (cwd, nodeId) => normalizeSessionCwd(cwd, { nodeId, trustedPlatform: ctx.trustedPlatformOf, entry: 'conversation.create' }),
  })
  if (parentGuard?.explicit || (plan && (init.cwd !== undefined || nodeId !== 'local'))) {
    if (!ctx.envFabric.isOnline(nodeId)) throw new HelmxError('node_offline', `Node ${nodeId} is offline`, 409, { nodeId })
    await assertDirectoryOnEnv(ctx.envFabric.envFor(nodeId, effectiveCwd), nodeId, effectiveCwd, BACKGROUND_CONTEXT, { redact: text => ctx.stash.redact(text) })
  }
  const clampedTierThinkingOverride = initTierThinking !== undefined ? clampThinkingLevelForModel(ctx.registry.models, effectiveRef, initTierThinking) : undefined
  const effectiveThinking = await resolveEffectiveThinkingLevel(ctx, clampedTierThinkingOverride, profileId, effectiveRef, initTierThinking ?? effectiveDetails?.tierThinkingLevel)
  const sdkThinking = asSdkThinkingLevel(effectiveThinking)
  const conv = await ctx.harness.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { cwd: effectiveCwd, ...(effectiveRef ? { model: effectiveRef } : {}), ...(sdkThinking ? { thinkingLevel: sdkThinking } : {}) } },
    BACKGROUND_CONTEXT,
  )
  const id = Number(conv.id)
  const convMeta = buildFreshConvMeta({
    id, title: ctx.capture(undefined, init.title ?? ''), profileId, tags: init.tags ?? [], parentConversationId,
    ownedBy: effectiveOwnedBy, nodeId, cwd: effectiveCwd, model: effectiveDetails?.canonicalRef ?? '',
    thinkingLevel: effectiveThinking ?? '', modelOverride: frozenModelOverride, thinkingLevelOverride: clampedTierThinkingOverride,
  })
  await ctx.commitChildRegistration(parentConversationId, id, profile, () => {
    parentGuard?.validate()
    return ctx.store.registerConv(convMeta, creationKey, plan)
  }, { refreshParent: parentGuard?.refresh, startingOwner })
  ctx.setEffectiveModelRef(id, effectiveDetails?.rawRef)
  return ctx.tracker.withObservation(id, () => publishUpsert(ctx, id), { finishRegistration: true })
}

export function updateConversationConfiguration(
  ctx: ConversationCtx, id: number, patch: ConversationPatch,
  guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void,
): Promise<ConversationSummary> {
  // Configuration changes serialize even when they do not need the deletion gate.
  return ctx.withConversationChange(id, async () => {
    ctx.checkGuards(id, guard, assertBeforeCommit)
    const meta = requireConv(ctx.store, id)
    // A descendant or background job can start without changing the root's sequence.
    const checkRead = () => {
      if (patch.unread === false && requireConv(ctx.store, id).unread) ctx.assertResultReady(id, collectConversationSubtree(ctx, id))
    }
    checkRead()
    const failureAckTaskId = patch.clearError === true
      ? (ctx.tracker.lastRunFailureTaskId(id) ?? meta.failureAckTaskId) : undefined
    const flags = {
      ...pickDefinedFields(patch, 'pinned', 'unread'),
      ...(patch.clearError === undefined ? {} : { failureAckTaskId }),
    }
    if (isMetadataOnlyPatch(patch)) {
      const hasPendingAsks = ctx.store.countAsksByConversation(id, 'pending') > 0
      ctx.store.upsertConv({
        ...meta,
        ...flags,
        ...pickDefinedFields(patch, 'tags'),
        stateChangeSeq: patch.tags === undefined && guard === undefined && hasPendingAsks ? meta.stateChangeSeq : meta.stateChangeSeq + 1,
      })
      return publishUpsert(ctx, id)
    }
    const { profileId } = patch
    using _binding = profileId === undefined ? undefined : ctx.profiles.reserveBinding(profileId)
    let profile: Profile | undefined
    if (profileId !== undefined) {
      profile = await readProfile(ctx, profileId)
      if (!profile) throw new HelmxError('validation_error', `profile not found: ${profileId}`, 400)
      ctx.assertProfileActive(profile)
    }
    const selected = patch.model === undefined || patch.model === null ? undefined : resolveExplicitModel(ctx, patch.model)
    const nextOverride = patch.model === undefined ? meta.modelOverride : selected?.canonicalRef
    const patchTierThinking = selected?.tierThinkingLevel
    const nextProfileId = profileId ?? meta.profileId
    const effectiveDetails = await resolveEffectiveModelDetails(ctx, nextOverride, nextProfileId)
    if (effectiveDetails && (patch.model !== undefined || profileId !== undefined)) ctx.registry.assertConversationModelAllowed(id, effectiveDetails.provider)
    const effectiveModel = effectiveDetails?.canonicalRef
    const modelSwitched = patch.model !== undefined && ((effectiveModel ?? '') !== meta.model || (nextOverride ?? '') !== (meta.modelOverride ?? ''))
    const nextThinkingOverride =
      patch.thinkingLevel === undefined
        ? (patchTierThinking ?? (modelSwitched ? undefined : meta.thinkingLevelOverride))
        : patch.thinkingLevel === null ? undefined : validateThinkingLevelStr(patch.thinkingLevel) || undefined
    const effectiveRef = effectiveDetails ? { provider: effectiveDetails.provider, modelId: effectiveDetails.modelId } : undefined
    const clampedOverride = clampThinkingLevelForModel(ctx.registry.models, effectiveRef, nextThinkingOverride)
    const nextThinking = await resolveEffectiveThinkingLevel(ctx, clampedOverride, nextProfileId, effectiveRef, patchTierThinking ?? effectiveDetails?.tierThinkingLevel)
    if (patch.nodeId !== undefined && patch.nodeId !== meta.nodeId && patch.cwd === undefined) {
      throw new HelmxError('validation_error', 'Changing nodes requires an explicit working directory on the target node', 400)
    }
    const effectivePatchCwd = patch.cwd === undefined ? undefined : normalizeSessionCwd(patch.cwd, {
      nodeId: patch.nodeId ?? meta.nodeId,
      trustedPlatform: ctx.trustedPlatformOf,
      entry: 'conversation.update',
    })
    const conversation = await requireSdkConversation(ctx.harness, id)
    const previous = assertBeforeCommit || profile?.managedByPlugin
      ? await ctx.harness.snapshot(AgentDoc, conversation.id, BACKGROUND_CONTEXT) : undefined
    ctx.checkGuards(id, guard, assertBeforeCommit)
    if (profile) ctx.assertProfileActive(profile)
    await conversation.configure(
      { ...(effectivePatchCwd !== undefined ? { cwd: effectivePatchCwd } : {}), model: effectiveRef ?? null, thinkingLevel: asSdkThinkingLevel(nextThinking) ?? null },
      BACKGROUND_CONTEXT,
    )
    try {
      assertBeforeCommit?.()
      checkRead()
      if (profile) ctx.assertProfileActive(profile)
    } catch (error) {
      // Authorization or the profile owner can change during configure. Restore only the fields this switch wrote.
      if (previous) await conversation.configure({
        ...(effectivePatchCwd !== undefined ? { cwd: previous.cwd ?? null } : {}),
        model: previous.model ?? null, thinkingLevel: previous.thinkingLevel ?? null,
      }, BACKGROUND_CONTEXT)
      throw error
    }
    const latest = requireConv(ctx.store, id)
    ctx.store.upsertConv({
      ...latest,
      ...pickDefinedFields(patch, 'tags', 'nodeId'),
      profileId: nextProfileId,
      ...(patch.title !== undefined ? { title: ctx.capture(id, patch.title) } : {}),
      ...(effectivePatchCwd !== undefined ? { cwd: effectivePatchCwd } : {}),
      model: effectiveModel ?? '', thinkingLevel: nextThinking ?? '', thinkingLevelOverride: clampedOverride, modelOverride: nextOverride,
      ...flags,
      stateChangeSeq: latest.stateChangeSeq + 1,
    })
    if (patch.nodeId !== undefined || patch.cwd !== undefined) ctx.evictConversationBase(id)
    if (patch.model !== undefined || profileId !== undefined || patch.thinkingLevel !== undefined) {
      ctx.runtimeModelOverrides.delete(id)
      ctx.tracker.scheduleContextUsageRefresh(id)
    }
    ctx.setEffectiveModelRef(id, effectiveDetails?.rawRef)
    return publishUpsert(ctx, id)
  })
}

export function assertRuntimeModelAvailable(ctx: ConversationCtx, resolved: ResolvedModelRef, model: string): void {
  if (!ctx.registry.models.getModel(resolved.provider, resolved.modelId)) {
    throw new HelmxError('model_not_found', `Runtime model '${resolved.canonicalRef}' is not available in the model catalog`, 404, { model })
  }
}

export async function applyRuntimeModelOverride(
  ctx: ConversationCtx, id: number,
  target: ConversationRuntimeModelTarget,
  guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void,
  admitWithModel?: (change: AgentChange, markOverride: () => void) => Promise<void>,
): Promise<ConversationSummary> {
  return ctx.withConversationChange(id, async () => {
    ctx.checkGuards(id, guard, assertBeforeCommit)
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
      const clampedOverride = clampThinkingLevelForModel(ctx.registry.models, ref, meta.thinkingLevelOverride)
      nextThinking = await resolveEffectiveThinkingLevel(ctx, clampedOverride, meta.profileId, ref, effectiveDetails?.tierThinkingLevel)
      canonicalModel = effectiveDetails?.canonicalRef ?? ''
      effectiveModelRef = effectiveDetails?.rawRef
    } else {
      if (!isPlainObject(target) || typeof target.model !== 'string' || target.model.trim() === '' || (target.resetOnRunEnd !== undefined && typeof target.resetOnRunEnd !== 'boolean')) {
        throw new HelmxError('validation_error', 'runtime model target must be null or an object with a non-empty model string', 400)
      }
      assertNoPendingAsk()
      const meta = requireConv(ctx.store, id)
      const resolved = ctx.registry.resolveModelRef(target.model.trim())
      ctx.registry.assertConversationModelAllowed(id, resolved.provider)
      assertRuntimeModelAvailable(ctx, resolved, target.model)
      ctx.assertResolvedModelEnabled(resolved)
      ref = { provider: resolved.provider, modelId: resolved.modelId }
      if (target.thinkingLevel === undefined) {
        nextThinking = await resolveEffectiveThinkingLevel(ctx, undefined, meta.profileId, ref, resolved.tierThinkingLevel)
      } else if (typeof target.thinkingLevel !== 'string') {
        throw new HelmxError('validation_error', 'thinkingLevel must be a string when provided', 400)
      } else {
        const level = validateThinkingLevelStr(target.thinkingLevel)
        nextThinking = level === '' ? undefined : clampThinkingLevelForModel(ctx.registry.models, ref, level)
      }
      canonicalModel = resolved.canonicalRef
      effectiveModelRef = resolved.tierId !== undefined ? `${MODEL_TIER_PREFIX}/${resolved.tierId}` : undefined
    }

    const conversation = await requireSdkConversation(ctx.harness, id)
    ctx.checkGuards(id, guard, assertBeforeCommit)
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

function collectConversationSubtree(ctx: ConversationCtx, id: number): number[] {
  requireConv(ctx.store, id)
  const ordered: number[] = []
  const visited = new Set([id])
  const stack = [{ id, nextChild: 0 }]
  while (stack.length) {
    const current = stack[stack.length - 1]!
    const child = ctx.store.conversationChildren(current.id)?.[current.nextChild++]
    if (child === undefined) {
      ordered.push(current.id)
      stack.pop()
    } else if (!visited.has(child)) {
      visited.add(child)
      stack.push({ id: child, nextChild: 0 })
    }
  }
  return ordered
}

export function assertDeletionExcludesCaller(ctx: ConversationCtx, ids: readonly number[], callerId: number | undefined): void {
  if (callerId === undefined) return
  const requested = new Set(ids)
  for (let id: number | undefined = callerId; id !== undefined; id = ctx.store.getConv(id)?.parentConversationId) {
    if (requested.has(id)) assertNotSelfConversationId(callerId, callerId, 'conversation deletion', { requestedConversationId: id })
  }
}

interface DeletionOptions {
  guard?: GuardedMutationExpectation
  allowActive?: boolean
  expectedSubtree?: string
  assertScope?: () => number
  assertBeforeCommit?: () => void
  callerId?: number
}

async function reserveDeletionSubtree(ctx: ConversationCtx, id: number, options: DeletionOptions) {
  const { guard, allowActive, assertBeforeCommit, assertScope, callerId, expectedSubtree } = options
  const assertRoot = ctx.guardConversationAccess(id, ['manage'])
  for (;;) {
    ctx.assertNotDeleting(id)
    const candidate = collectConversationSubtree(ctx, id)
    const candidateSet = new Set(candidate)
    const outcome = await ctx.withMutationGates(candidate, async () => {
      ctx.assertNotDeleting(id)
      const current = collectConversationSubtree(ctx, id)
      if (expectedSubtree !== undefined && expectedSubtree !== conversationSubtreeRevision(id, current)) {
        throw new HelmxError('conversation_subtree_changed', `Conversation ${id} has a different set of derived conversations`, 409)
      }
      if (current.some((nodeId) => !candidateSet.has(nodeId))) return { retry: true as const }
      if (callerId !== undefined && current.includes(callerId)) {
        assertNotSelfConversationId(callerId, callerId, 'conversation deletion', { requestedConversationId: id })
      }
      for (const nodeId of current) ctx.assertNotDeleting(nodeId)
      const membershipRoot = assertScope?.()
      assertBeforeCommit?.()
      assertRoot()
      const checks = new Map(current.map(nodeId => [nodeId, nodeId === id ? assertRoot : ctx.guardConversationAccess(nodeId, ['manage'])]))
      for (const nodeId of current) ctx.management.assertDeletable(nodeId, id)
      if (guard !== undefined) {
        ctx.assertMutationGuard(id, guard)
        for (const nodeId of current) {
          assertGuardedMutationTarget(ctx, nodeId, { expectedOwnership: guard.expectedOwnership }, {
            action: 'reservation', requestedConversationId: nodeId === id ? undefined : id,
          })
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
      const release = ctx.reserveDeletion(current, guard === undefined ? 'unguarded' : 'guarded', membershipRoot)
      return { retry: false as const, subtree: current, checks, release }
    })
    if (!outcome.retry) return outcome
  }
}

// Live conversations retain their ancestors independently. GC only needs to traverse
// tombstones, even when a fork also has a long chain of live parents.
function tombstoneParents(ctx: ConversationCtx, id: number) {
  return ctx.store.isDeleted(id) ? ctx.parentsOf(id) : []
}

function collectRetainedArtifactIds(ctx: ConversationCtx, excludingId?: number): Set<number> {
  const atRisk = (id: number) => id === excludingId || ctx.store.isDeleted(id)
  function* parents() {
    for (const { id, parentConversationId } of ctx.store.scanConversationParents()) {
      if (id !== excludingId && atRisk(parentConversationId)) yield parentConversationId
    }
    for (const [id, source] of ctx.forkSources) {
      if (id !== excludingId && atRisk(source.conversationId) && ctx.store.getConv(id)) yield source.conversationId
    }
  }
  return collectReachableConversationIds(parents(), id => tombstoneParents(ctx, id))
}

async function deleteOneConversation(ctx: ConversationCtx, id: number, assertGuarded?: () => void): Promise<void> {
  requireConv(ctx.store, id)
  const conversation = await getSdkConversation(ctx.harness, id, BACKGROUND_CONTEXT)
  assertGuarded?.()
  if (conversation) await conversation.abort(BACKGROUND_CONTEXT)
  assertGuarded?.()
  await ctx.asks.cancelByConversation(id)
  assertGuarded?.()
  const parents = ctx.parentsOf(id)
  const preserveOwnArtifacts = collectRetainedArtifactIds(ctx, id).has(id)
  if (!preserveOwnArtifacts) {
    await ctx.artifactsSvc.deleteConversation(id)
    assertGuarded?.()
  }
  ctx.quietPending.delete(id)
  ctx.tracker.deleteConversation(id)
  ctx.runtimeModelOverrides.delete(id)
  ctx.setEffectiveModelRef(id, undefined)
  ctx.store.deleteConv(id, preserveOwnArtifacts ? { preserveArtifacts: true } : undefined)
  await ctx.store.flushPublic()
  ctx.evictConversationBase(id)
  ctx.onConversationDeleted?.(id)
  ctx.events.publish('conversation.deleted', { conversationId: id })
  if (!parents.some(cid => cid !== undefined && ctx.store.isDeleted(cid))) return
  const reclaimable = collectReclaimableTombstonedIds(
    id, parents, cid => tombstoneParents(ctx, cid),
    (cid) => ctx.store.isDeleted(cid),
    collectRetainedArtifactIds(ctx),
  )
  for (const ancestorId of reclaimable) {
    if (!collectRetainedArtifactIds(ctx).has(ancestorId)) await ctx.artifactsSvc.deleteConversation(ancestorId)
  }
}

export async function deleteConversation(ctx: ConversationCtx, id: number, options: DeletionOptions, settled?: Set<number>): Promise<void> {
  const { subtree, checks, release } = await reserveDeletionSubtree(ctx, id, options)
  const { guard } = options
  try {
    for (const target of subtree) {
      let check = target === id ? options.assertBeforeCommit : undefined
      if (guard) {
        const targetGuard = target === id ? guard : { expectedOwnership: guard.expectedOwnership }
        check = () => assertGuardedMutationTarget(ctx, target, targetGuard, {
          action: 'deletion', requestedConversationId: target === id ? undefined : id,
        })
        check()
      }
      const assertManage = checks.get(target)!
      await deleteOneConversation(ctx, target, () => { check?.(); assertManage() })
      settled?.add(target)
    }
  } finally { release() }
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
      failures.push({ id, code: err instanceof HelmxError ? err.code : 'internal_error', message: errorMessageOf(err) })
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
): Promise<{ conversation: Conversation; safeText?: string }> {
  ctx.assertOpen()
  assertPositiveInt(id, 'conversationId')
  const raw = assertOptionalStringOption(opts, field)
  ctx.assertNotDeleting(id)
  requireConv(ctx.store, id)
  const conversation = await requireSdkConversation(ctx.harness, id)
  ctx.assertNotDeleting(id)
  requireConv(ctx.store, id)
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
  const { conversation, safeText } = await prepareContextOp(ctx, id, opts, 'handoff')
  return ctx.tracker.withObservation(id, async () => {
    ctx.checkGuards(id, guard, assertBeforeCommit)
    requireConv(ctx.store, id)
    const protection = ctx.contentProtection?.()
    const handoff = safeText && (protection?.prepareReset?.(id, safeText) ?? ctx.capture(id, safeText))
    await conversation.reset(handoff, BACKGROUND_CONTEXT)
    ctx.onConversationContextCleared?.(id)
    if (ctx.runtimeModelOverrides.has(id)) {
      ctx.runtimeModelOverrides.delete(id)
      await alignConversationModel(ctx, id)
    }
    return settleContextOp(ctx, id)
  })
}

export async function compactConversation(
  ctx: ConversationCtx, id: number, opts?: { instructions?: string },
  guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void,
): Promise<{ taskId: number; conversation: ConversationSummary }> {
  const { conversation, safeText: instructions } = await prepareContextOp(ctx, id, opts, 'instructions')
  return ctx.tracker.withObservation(id, async () => {
    const safeText = instructions && ctx.capture(id, instructions)
    ctx.checkGuards(id, guard, assertBeforeCommit)
    // A manual summary is an SDK write and drains the inbox when idle, bypassing retry.
    await conversation.commit(async tx => {
      const live = await tx.doc(LiveDoc, conversation.id)
      const failure = live.runFailure
      const pending = failure && failure.taskId !== ctx.store.getConv(id)?.failureAckTaskId && failure.reason !== 'aborted' && failure.reason !== 'reset'
      if (await isQuietRun(tx, live.run ?? (pending ? failure : undefined))) {
        throw new HelmxError('conversation_busy', 'Finish or retry the internal turn before compacting.', 409, { conversationId: id })
      }
    }, BACKGROUND_CONTEXT)
    ctx.checkGuards(id, guard, assertBeforeCommit)
    const taskId = await conversation.compact(safeText, BACKGROUND_CONTEXT)
    return { taskId: Number(taskId), conversation: settleContextOp(ctx, id) }
  })
}

export async function forkConversation(
  ctx: ConversationCtx, id: number,
  opts?: ConversationForkOptions,
): Promise<ConversationSummary> {
  ctx.assertWritable()
  ctx.assertOpen()
  const explicitOwnedBy = opts?.ownedBy !== undefined ? assertValidConversationOwnership(opts.ownedBy) : undefined
  if (opts?.inheritPromptPrefix !== undefined && typeof opts.inheritPromptPrefix !== 'boolean') {
    throw new HelmxError('validation_error', `inheritPromptPrefix must be a boolean (received ${typeof opts.inheritPromptPrefix})`, 400, { inheritPromptPrefix: opts.inheritPromptPrefix })
  }
  if (opts?.entryId !== undefined) assertPositiveInt(opts.entryId, 'entryId')
  const explicitParentId = opts?.parentConversationId
  if (explicitParentId !== undefined) {
    assertPositiveInt(explicitParentId, 'parentConversationId')
    ctx.requireAttachableParent(explicitParentId)
  }
  ctx.assertNotDeleting(id)
  const sourceMeta = requireConv(ctx.store, id)
  const assertSource = ctx.guardConversationAccess(id, ['read'])
  const assertParent = explicitParentId === undefined ? undefined : ctx.guardConversationAccess(explicitParentId, ['write'])
  using _binding = ctx.profiles.reserveBinding(sourceMeta.profileId)
  const profile = await requireProfile(ctx, sourceMeta.profileId)
  ctx.assertProfileActive(profile)
  const sourceConv = await requireSdkConversation(ctx.harness, id)
  const effectiveOwnedBy: ConversationOwnership = explicitOwnedBy ?? (sourceMeta.ownedBy === 'helmx' ? 'helmx' : 'human')
  const sourceNodeId = sourceMeta.nodeId ?? 'local'
  const resolvedForkCwd = ctx.resolveForkCwd?.({ sourceConversationId: id, nodeId: sourceNodeId, cwd: sourceMeta.cwd })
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
  assertSource()
  assertParent?.()
  const plan = explicitParentId === undefined ? ctx.initializeConversation({}, id) : undefined
  const forked = await sourceConv.fork(
    asEntryId(entryId),
    { ownership: { kind: 'ownerless' }, ...(effectiveCwd !== sourceMeta.cwd ? { agent: { cwd: effectiveCwd } } : {}) },
    BACKGROUND_CONTEXT,
  )
  const newId = forked.id as number
  const baseTitle = sourceMeta.title !== '' ? sourceMeta.title : `conversation ${id}`
  const title = opts?.title !== undefined && opts.title.trim() !== '' ? ctx.stash.redact(opts.title.trim()) : `${baseTitle} (fork)`
  await ctx.commitChildRegistration(explicitParentId, newId, profile, () => {
    assertSource()
    assertParent?.()
    ctx.recordForkSource(newId, id, entryId)
    return ctx.store.registerConv(buildFreshConvMeta({
      id: newId, title: ctx.capture(undefined, title), profileId: sourceMeta.profileId, tags: [], parentConversationId: explicitParentId,
      ownedBy: effectiveOwnedBy, nodeId: sourceNodeId, cwd: effectiveCwd, model: sourceMeta.model,
      thinkingLevel: sourceMeta.thinkingLevel, modelOverride: forkedModelOverride, thinkingLevelOverride: sourceMeta.thinkingLevelOverride,
    }), undefined, plan)
  }, { forkSourceId: id })
  await alignConversationModel(ctx, newId)
  if (opts?.inheritPromptPrefix === true) ctx.onForkPromptPrefix?.(newId, id)
  return ctx.tracker.withObservation(newId, () => publishUpsert(ctx, newId), { finishRegistration: true })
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
    const page = await scanSdkConversations(ctx.storage, 500, cursor, BACKGROUND_CONTEXT)
    for (const record of page.items) {
      const id = Number(record.id)
      if (record.parent?.conversationId !== undefined) {
        ctx.recordForkSource(id, Number(record.parent.conversationId), record.parent.at !== undefined ? Number(record.parent.at) : undefined)
      }
      if (ctx.store.isDeleted(id)) {
        if (await hasSdkLiveTasks(ctx.storage, id, BACKGROUND_CONTEXT)) tombstonesWithLiveTasks.push(id)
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
      const hasQuietInbox = Boolean((await ctx.harness.snapshot(QuietInbox, record.id, BACKGROUND_CONTEXT))?.items.length)
      if (hasQuietInbox) ctx.quietPending.add(id)
      await ctx.tracker.recoverObservation(id, hasQuietInbox)
    }
    if (!page.next) break
    cursor = page.next
  }
  return { deferredTierAlignment, tombstonesWithLiveTasks }
}
