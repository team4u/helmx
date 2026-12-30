/**
 * Shared private context (`ConversationCtx`) for all `ConversationService` submodules,
 * replacing per-submodule `*Host` callback bags with direct access to options, state maps, and locks.
 */
import type { Harness, Storage } from '@earendil-works/pi-durable'
import { createKeyedMutex } from '@helmx/env-io'
import {
  boundWorkspaceFileRef, errorMessageOf, isWorkspaceBinding, workspaceBinding, workspaceRootRef, type ResourceRef,
  HelmxError,
  MODEL_TIER_PREFIX,
  parseModelTierRef,
  type ConversationForkSource,
  type ConversationOwnership,
  type ConversationSummary,
  type GuardedMutationExpectation,
  type PluginContextResolver,
  type Profile,
  type ResourceTick,
  type PluginUiContribution, type QuietReplyInputs, type QuietReplySource,
} from '@helmx/protocol'
import type { PluginHost } from '../../plugins/plugin-host.js'
import type { ProfileReader } from '../../platform-ports.js'
import type { ArtifactService as SvcArtifactService, SecretStash } from '../../services/index.js'
import type { AskService } from '../asks.js'
import type { ModelRegistry } from '../model-registry.js'
import type { ConversationTracker } from '../conversations.js'
import type { ConversationVisibility } from '../conversation-visibility.js'
import type { EventHub } from '../events.js'
import type { ExecutionTargetPort } from '../execution-ports.js'
import type { ResolvedModelRef } from '../models.js'
import type { RuntimeOwnershipManager } from '../runtime-ownership.js'
import type { HelmxToolDeps } from '../tool-deps.js'
import type { HelmxStore } from '../store.js'
import type { TrustedNodePlatformSource } from '../target-cwd.js'
import { readWorkspaceFile, type ReadWorkspaceFileDeps, type ConversationFileContent, type ConversationFileReadScope } from '../workspace-files.js'
import { resolveAuthorizedAttachments, type ResolvedAttachment } from './attachments-submissions.js'
import { assertGuardedMutationTarget } from './guarded-mutations.js'

export interface ConversationServiceOptions {
  readonly contentProtection?: () => import('@helmx/protocol').ContentProtection | undefined
  readonly harness: Harness
  readonly storage: Pick<Storage, 'scanConversations' | 'scanTasks' | 'submissionByRequest' | 'submission'>
  readonly replySource: (inputs: QuietReplyInputs) => QuietReplySource
  readonly listUi: () => PluginUiContribution[]
  readonly store: HelmxStore
  readonly tracker: ConversationTracker
  readonly events: EventHub
  readonly profiles: ProfileReader
  readonly assertProfileActive: (profile: Profile, startingOwner?: string) => void
  readonly artifactsSvc: SvcArtifactService
  readonly stash: SecretStash
  readonly toolDeps: Pick<HelmxToolDeps, 'defaultCwd' | 'loadSkillForConversation'>
  readonly evictConversationBase: (conversationId: number) => void
  readonly onConversationDeleted?: (conversationId: number) => void
  readonly initializeConversation: PluginHost['initializeConversation']
  readonly inDefaultGroup: PluginHost['inDefaultGroup']
  readonly onForkPromptPrefix?: (targetConversationId: number, sourceConversationId: number) => void
  readonly onConversationContextCleared?: (conversationId: number) => void
  readonly management: Pick<RuntimeOwnershipManager, 'assertNotExclusive' | 'assertDeletable'>
  readonly asks: Pick<AskService, 'cancelByConversation' | 'listPendingIds' | 'pendingCount' | 'withInputAdmission'>
  readonly supersedePendingAsks: (id: number) => Promise<void>
  readonly ownershipOf: (id: number) => ConversationOwnership
  readonly assertResultReady: (id: number, members: readonly number[]) => void
  readonly hasGroupMembership: (conversationId: number) => boolean
  readonly requiresHostTools: (conversationId: number) => boolean
  readonly conversationVisibility: (requireComplete?: boolean) => ConversationVisibility
  readonly guardConversationAccess: (id: number, ticks: readonly ResourceTick[], expectedGeneration?: number) => () => void
  readonly guardInputScopes: (conversationId: number, meta: Record<string, unknown>) => (() => void) | undefined
  readonly runInputHook: (payload: unknown) => Promise<{ action: string; value?: unknown; reason?: string; result?: unknown } | undefined>
  readonly isClosed: () => boolean
  readonly isStarted: () => boolean
  readonly registry: Pick<ModelRegistry,
    'models' | 'defaultModel' | 'defaultThinkingLevel' | 'modelThinkingLevelOf' | 'resolveModelRef' |
    'statelessCompletionErrorCodeOf' | 'assertModelEnabled' | 'isModelDisabled' | 'assertConversationModelAllowed'
  >
  readonly trustedPlatformOf: TrustedNodePlatformSource
  readonly assertWritable: () => void
  readonly envFabric: ExecutionTargetPort
  readonly resolveForkCwd?: (input: { sourceConversationId: number; nodeId: string; cwd: string }) => string | undefined
  readonly assertWorkspaceRead: (chain: readonly ResourceRef[], id: number) => void
  readonly assertConversationRead: (targetId: number, id: number) => void
  readonly resolvePluginContextResolver?: (provider: string) => PluginContextResolver | undefined
}

export interface ReadConversationFileOptions {
  readonly scope?: ConversationFileReadScope
  readonly expectedResolvedPath?: string
  readonly expectedWorkspace?: string
  readonly authKind?: 'user' | 'process'
  readonly signal?: AbortSignal
}

interface RuntimeModelOverride {
  readonly resetOnRunEnd: boolean
  readonly model: string
  readonly thinkingLevel: string
  readonly effectiveModelRef?: string
}

export type ConversationCtx = ReturnType<typeof createConversationCtx>

export function createConversationCtx(o: ConversationServiceOptions) {
  const mutationMutex = createKeyedMutex<number>()
  const conversationChanges = createKeyedMutex<number>()
  const deletingConversations = new Map<number, 'guarded' | 'unguarded'>()
  const reservedMemberships = new Map<number, number>()
  const runtimeModelOverrides = new Map<number, RuntimeModelOverride>()
  const effectiveModelRefs = new Map<number, string>()
  const forkSources = new Map<number, ConversationForkSource>()

  const ctx = {
    ...o,
    capture(id: number | undefined, text: string) {
      const safe = o.stash.redact(text)
      return o.contentProtection?.()?.capture(id, safe) ?? safe
    },
    deletingConversations,
    quietPending: new Set<number>(),
    admitting: new Map<number, number>(),
    runtimeModelOverrides,
    effectiveModelRefs,
    forkSources,
    parentsOf: (id: number) => [
      o.store.isDeleted(id) ? o.store.tombstoneParentOf(id) : o.store.getConv(id)?.parentConversationId,
      forkSources.get(id)?.conversationId,
    ],
    resolveAuthorizedAttachments: (id: number, ids: readonly string[]): Promise<ResolvedAttachment[]> =>
      resolveAuthorizedAttachments(ctx, id, ids),
    historyEditsInFlight: new Set<number>(),
    withMutationGate: <T>(id: number, op: () => Promise<T>) => mutationMutex.run(id, op),
    withMutationGates: <T>(ids: readonly number[], op: () => Promise<T>): Promise<T> => {
      const sorted = [...new Set(ids)].sort((a, b) => a - b)
      const runAt = (i: number): Promise<T> => (i >= sorted.length ? op() : mutationMutex.run(sorted[i]!, () => runAt(i + 1)))
      return runAt(0)
    },
    withConversationChange: <T>(id: number, change: () => Promise<T>) => conversationChanges.run(id, change),
    assertOpen: () => {
      if (o.isClosed()) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting new input submission', 503)
    },
    exists: (id: number) => !deletingConversations.has(id) && o.store.getConv(id) !== undefined && !o.store.isDeleted(id),
    isDeleting: (id: number) => deletingConversations.has(id),
    assertNotDeleting: (id: number) => {
      if (deletingConversations.has(id)) {
        throw new HelmxError('not_found', `conversation not found: ${id}`, 404, { conversationId: id })
      }
    },
    assertMembershipWritable(id: number) {
      if (deletingConversations.has(id) || reservedMemberships.has(id)) {
        throw new HelmxError('conversation_scope_reserved', `Conversation #${id} has a deletion in progress`, 409, { conversationId: id })
      }
    },
    reserveDeletion(ids: readonly number[], mode: 'guarded' | 'unguarded', membershipRoot?: number): () => void {
      for (const id of ids) deletingConversations.set(id, mode)
      if (membershipRoot !== undefined) reservedMemberships.set(membershipRoot, (reservedMemberships.get(membershipRoot) ?? 0) + 1)
      return () => {
        for (const id of ids) deletingConversations.delete(id)
        if (membershipRoot === undefined) return
        const remaining = reservedMemberships.get(membershipRoot)! - 1
        if (remaining) reservedMemberships.set(membershipRoot, remaining)
        else reservedMemberships.delete(membershipRoot)
      }
    },
    requireAttachableParent(parentId: number) {
      const parent = ctx.store.getConv(parentId)
      if (!parent || ctx.isDeleting(parentId) || ctx.store.isDeleted(parentId)) {
        throw new HelmxError('not_found', `Parent conversation ${parentId} not found`, 404, { parentConversationId: parentId })
      }
      ctx.management.assertNotExclusive(parentId)
      return parent
    },
    commitChildRegistration(
      parentId: number | undefined, childId: number, profile: Profile, onAdmitted: () => void | Promise<void>,
      options: { forkSourceId?: number; refreshParent?: () => Promise<void>; startingOwner?: () => string | undefined } = {},
    ): Promise<void> {
      const { forkSourceId, refreshParent } = options
      const ids = [parentId, forkSourceId].filter(id => id !== undefined)
      return ctx.withMutationGates(ids, async () => {
        try {
          if (refreshParent) await refreshParent()
          if (forkSourceId !== undefined && !ctx.exists(forkSourceId)) {
            throw new HelmxError('not_found', `conversation not found: ${forkSourceId}`, 404, { conversationId: forkSourceId })
          }
          if (parentId !== undefined) ctx.requireAttachableParent(parentId)
          ctx.assertProfileActive(profile, options.startingOwner?.())
          await onAdmitted()
        } catch (error) {
          // The SDK has already allocated the child. Recovery must not recreate its mirror after a refusal.
          const registered = ctx.store.getConv(childId) !== undefined
          ctx.forkSources.delete(childId)
          if (ctx.store.error !== undefined) throw error
          ctx.store.deleteConv(childId)
          await ctx.store.flushPublic()
          if (registered) ctx.events.publish('conversation.deleted', { conversationId: childId })
          throw error
        }
      })
    },
    assertMutationGuard: (id: number, guard: GuardedMutationExpectation) => assertGuardedMutationTarget(o, id, guard, { action: 'mutation' }),
    checkGuards(id: number, guard?: GuardedMutationExpectation, assertBeforeCommit?: () => void): void {
      ctx.assertNotDeleting(id)
      if (guard !== undefined) ctx.assertMutationGuard(id, guard)
      assertBeforeCommit?.()
    },
    summaryWithOwnership: (id: number): ConversationSummary => ctx.withOwnership(o.tracker.summaryOf(id)),
    withOwnership: (summary: ConversationSummary): ConversationSummary => {
      const ownedBy = o.ownershipOf(summary.id)
      const runtimeModel = runtimeModelOverrides.get(summary.id)
      const effectiveModelRef = runtimeModel !== undefined ? runtimeModel.effectiveModelRef : effectiveModelRefs.get(summary.id)
      const forkedFrom = ctx.forkSourceOf(summary.id)
      const { runtimeModelOverride: _r, effectiveModelRef: _e, forkedFrom: _f, ...base } = summary
      return {
        ...base,
        ownedBy,
        // A false value clears membership in clients merging summaries into retained details.
        hasGroupMembership: o.hasGroupMembership(summary.id),
        inDefaultGroup: o.inDefaultGroup(summary.id),
        requiresHostTools: o.requiresHostTools(summary.id),
        ...(runtimeModel !== undefined ? { model: runtimeModel.model, thinkingLevel: runtimeModel.thinkingLevel, runtimeModelOverride: true as const } : {}),
        ...(effectiveModelRef !== undefined ? { effectiveModelRef } : {}),
        ...(forkedFrom !== undefined ? { forkedFrom } : {}),
      }
    },
    forkSourceOf: (id: number): ConversationForkSource | undefined => {
      const src = forkSources.get(id)
      return src ? { conversationId: src.conversationId, ...(src.entryId !== undefined ? { entryId: src.entryId } : {}) } : undefined
    },
    recordForkSource: (conversationId: number, sourceConversationId: number, entryId?: number) => {
      if (!Number.isSafeInteger(sourceConversationId) || sourceConversationId <= 0) return
      const validEntryId = entryId !== undefined && Number.isSafeInteger(entryId) && entryId > 0 ? entryId : undefined
      forkSources.set(conversationId, {
        conversationId: sourceConversationId,
        ...(validEntryId !== undefined ? { entryId: validEntryId } : {}),
      })
    },
    setEffectiveModelRef: (id: number, rawRef: string | undefined) => {
      if (rawRef !== undefined && parseModelTierRef(rawRef) !== undefined) effectiveModelRefs.set(id, rawRef)
      else effectiveModelRefs.delete(id)
    },
    assertResolvedModelEnabled: (resolved: ResolvedModelRef) => {
      if (resolved.tierId !== undefined) o.registry.assertModelEnabled(MODEL_TIER_PREFIX, resolved.tierId)
      else o.registry.assertModelEnabled(resolved.provider, resolved.modelId)
    },
    assertWorkspaceBinding(id: number, binding: string, path?: string) {
      if (!isWorkspaceBinding(binding)) throw new HelmxError('validation_error', 'Invalid workspace binding', 400)
      if (path !== undefined) o.assertWorkspaceRead([boundWorkspaceFileRef(binding, path), workspaceRootRef(binding)], id)
      const nodeId = binding.split(':')[0]!
      if (nodeId !== 'local' && !o.envFabric.isOnline(nodeId)) throw new HelmxError('node_offline', `Node ${nodeId} is offline`, 409, { nodeId })
      const current = o.store.getConv(id)
      if (!current || workspaceBinding(current) !== binding) throw new HelmxError('workspace_changed', 'Workspace changed. Reselect the file.', 409)
    },
    async readConversationFile(id: number, path: string, options?: ReadConversationFileOptions): Promise<ConversationFileContent> {
      const assertRead = ctx.guardConversationAccess(id, ['read'])
      const access = await ctx.fileAccess(id, path, options)
      assertRead()
      const result = await readWorkspaceFile(access)
      assertRead()
      if (result.workspacePath) access.assertWorkspacePath?.(result.workspacePath)
      else if (options?.expectedWorkspace !== undefined) ctx.assertWorkspaceBinding(id, options.expectedWorkspace)
      return result
    },
    async fileAccess(id: number, path: string, options?: ReadConversationFileOptions): Promise<ReadWorkspaceFileDeps> {
      if (o.store.getConv(id) === undefined) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      if (options?.expectedWorkspace !== undefined) ctx.assertWorkspaceBinding(id, options.expectedWorkspace, options.scope === 'node' ? undefined : path)
      const summary = ctx.summaryWithOwnership(id)
      let effectiveScope: ConversationFileReadScope = options?.scope ?? 'workspace'
      if (effectiveScope === 'node' && options?.authKind === 'process') {
        try {
          if ((await o.profiles.get(summary.profileId))?.restrictToCwd === true) effectiveScope = 'workspace'
        } catch (error) {
          throw new HelmxError(
            'profile_read_failed',
            `cannot verify restrictToCwd for profile '${summary.profileId}' of conversation ${id}: ${errorMessageOf(error)}`,
            500,
            { conversationId: id, profileId: summary.profileId },
          )
        }
      }
      return {
        nodeId: summary.nodeId ?? 'local',
        cwd: summary.cwd,
        rawPath: path,
        scope: effectiveScope,
        assertWorkspacePath: (relative: string) => ctx.assertWorkspaceBinding(id, workspaceBinding(summary), relative),
        ...(options?.expectedResolvedPath !== undefined ? { expectedResolvedPath: options.expectedResolvedPath } : {}),
        envFabric: o.envFabric,
        redact: (text) => o.stash.redact(text),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      }
    },
  } as const
  return ctx
}
