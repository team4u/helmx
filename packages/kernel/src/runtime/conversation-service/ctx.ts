/**
 * Shared private context (`ConversationCtx`) for all `ConversationService` submodules,
 * replacing per-submodule `*Host` callback bags with direct access to options, state maps, and locks.
 */
import type { Harness, Storage } from '@earendil-works/pi-durable'
import type { Models } from '@earendil-works/pi-ai'
import { createKeyedMutex } from '@helmx/env-io'
import {
  HelmxError,
  MODEL_TIER_PREFIX,
  parseModelTierRef,
  type ConversationForkSource,
  type ConversationOwnership,
  type ConversationSummary,
  type GuardedMutationExpectation,
  type ForkInitializerCapability,
  type PluginContextResolver,
} from '@helmx/protocol'
import type { ProfileReader } from '../../platform-ports.js'
import type { ArtifactService as SvcArtifactService, SecretStash } from '../../services/index.js'
import type { ConversationTracker } from '../conversations.js'
import type { EventHub } from '../events.js'
import type { ExecutionTargetPort } from '../execution-ports.js'
import { resolveModelRefWith, type ResolvedModelRef } from '../models.js'
import type { HelmxToolDeps } from '../tool-deps.js'
import type { HelmxStore } from '../store.js'
import type { TrustedNodePlatformSource } from '../target-cwd.js'
import { readWorkspaceFile, type ReadWorkspaceFileDeps, type ConversationFileContent, type ConversationFileReadScope } from '../workspace-files.js'
import { assertGuardedMutationTarget } from './guarded-mutations.js'

export interface ConversationServiceOptions {
  readonly harness: Harness
  readonly storage: Pick<Storage, 'scanConversations' | 'scanTasks'>
  readonly store: HelmxStore
  readonly tracker: ConversationTracker
  readonly events: EventHub
  readonly profiles: ProfileReader
  readonly artifactsSvc: SvcArtifactService
  readonly stash: SecretStash
  readonly toolDeps: Pick<HelmxToolDeps, 'defaultCwd' | 'loadSkillForConversation'>
  readonly evictConversationBase: (conversationId: number) => void
  readonly onConversationDeleted?: (conversationId: number) => void
  readonly initializeFork: ForkInitializerCapability['initializeFork']
  readonly onForkPromptPrefix?: (targetConversationId: number, sourceConversationId: number) => void
  readonly onConversationContextCleared?: (conversationId: number) => void
  readonly managedConversations: Map<number, Set<string>>
  readonly cancelAsksByConversation: (id: number) => Promise<void>
  readonly cancelPendingAsksForRewrite: (id: number) => Promise<void>
  readonly withAskAdmission: <T>(id: number, operation: () => Promise<T>) => Promise<T>
  readonly listPendingAskIds?: (id: number) => string[]
  readonly supersedePendingAsks?: (id: number) => Promise<void>
  readonly markOwnership: (id: number, owner: ConversationOwnership) => void
  readonly ownershipOf: (id: number) => ConversationOwnership
  readonly guardInputScopes: (conversationId: number, meta: Record<string, unknown>) => (() => void) | undefined
  readonly runInputHook: (payload: unknown) => Promise<{ action: string; value?: unknown; reason?: string; result?: unknown } | undefined>
  readonly isClosed: () => boolean
  readonly isStarted: () => boolean
  readonly defaultModel: () => string | undefined
  readonly defaultThinkingLevel: () => string | undefined
  readonly modelThinkingLevelOf: (ref: { provider: string; modelId: string }) => string | undefined
  readonly models: () => Models
  readonly parseModelRefOrThrow: (ref: string) => { provider: string; modelId: string }
  readonly resolveModelRef?: (ref: string) => ResolvedModelRef
  readonly statelessCompletionErrorCodeOf?: (providerId: string) => string
  readonly assertModelEnabled: (provider: string, modelId: string) => void
  readonly trustedPlatformOf?: TrustedNodePlatformSource
  readonly assertWritable?: () => void
  readonly envFabric: ExecutionTargetPort
  readonly isModelDisabled?: (providerId: string, modelId: string) => boolean
  readonly resolveForkCwd?: (input: { sourceConversationId: number; nodeId: string; cwd: string }) => string | undefined
  readonly resolvePluginContextResolver?: (provider: string) => PluginContextResolver | undefined
}

export interface ReadConversationFileOptions {
  readonly scope?: ConversationFileReadScope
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
  const runtimeModelOverrides = new Map<number, RuntimeModelOverride>()
  const effectiveModelRefs = new Map<number, string>()
  const forkSources = new Map<number, ConversationForkSource>()
  const historyEditsInFlight = new Set<number>()

  const ctx = {
    o,
    // Keep the public SDK alias in declaration emit instead of its private harness/types path.
    harness: o.harness as Harness,
    store: o.store,
    tracker: o.tracker,
    events: o.events,
    artifactsSvc: o.artifactsSvc,
    stash: o.stash,
    mutationMutex,
    conversationChanges,
    deletingConversations,
    runtimeModelOverrides,
    effectiveModelRefs,
    forkSources,
    historyEditsInFlight,
    withMutationGate: <T>(id: number, op: () => Promise<T>) => mutationMutex.run(id, op),
    withMutationGates: <T>(ids: readonly number[], op: () => Promise<T>): Promise<T> => {
      const sorted = [...new Set(ids)].sort((a, b) => a - b)
      const runAt = (i: number): Promise<T> => (i >= sorted.length ? op() : mutationMutex.run(sorted[i]!, () => runAt(i + 1)))
      return runAt(0)
    },
    withConversationChange: <T>(id: number, change: () => Promise<T>) => conversationChanges.run(id, change),
    assertWritable: (): void => o.assertWritable?.(),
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
    markDeleting: (ids: readonly number[], mode: 'guarded' | 'unguarded') => {
      for (const id of ids) deletingConversations.set(id, mode)
    },
    unmarkDeleting: (ids: readonly number[]) => {
      for (const id of ids) deletingConversations.delete(id)
    },
    commitChildRegistration(parentId: number, childId: number, onAdmitted: () => void): Promise<void> {
      return ctx.withMutationGate(parentId, async () => {
        if (!ctx.exists(parentId)) {
          ctx.store.deleteConv(childId)
          await ctx.store.flushPublic()
          throw new HelmxError('not_found', `Parent conversation ${parentId} not found`, 404, { parentConversationId: parentId })
        }
        onAdmitted()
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
    resolveRef: (ref: string) => resolveModelRefWith(ref, o.resolveModelRef, o.parseModelRefOrThrow),
    assertResolvedModelEnabled: (resolved: ResolvedModelRef) => {
      if (resolved.tierId !== undefined) o.assertModelEnabled(MODEL_TIER_PREFIX, resolved.tierId)
      else o.assertModelEnabled(resolved.provider, resolved.modelId)
    },
    async readConversationFile(id: number, path: string, options?: ReadConversationFileOptions): Promise<ConversationFileContent> {
      return readWorkspaceFile(await ctx.fileAccess(id, path, options))
    },
    async fileAccess(id: number, path: string, options?: ReadConversationFileOptions): Promise<ReadWorkspaceFileDeps> {
      if (o.store.getConv(id) === undefined) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      const summary = ctx.summaryWithOwnership(id)
      let effectiveScope: ConversationFileReadScope = options?.scope ?? 'workspace'
      if (effectiveScope === 'node' && options?.authKind === 'process') {
        try {
          if ((await o.profiles.get(summary.profileId))?.restrictToCwd === true) effectiveScope = 'workspace'
        } catch (error) {
          throw new HelmxError(
            'profile_read_failed',
            `cannot verify restrictToCwd for profile '${summary.profileId}' of conversation ${id}: ${error instanceof Error ? error.message : String(error)}`,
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
        envFabric: o.envFabric,
        redact: (text) => o.stash.redact(text),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      }
    },
  } as const
  return ctx
}
