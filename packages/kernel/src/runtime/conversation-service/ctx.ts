/**
 * Shared private context (`ConversationCtx`) for all `ConversationService` submodules,
 * replacing per-submodule `*Host` callback bags with direct access to options, state maps, and locks.
 */
import type { Harness, Storage } from '@earendil-works/pi-durable'
import type { Models } from '@earendil-works/pi-ai'
import { createKeyedMutex, type KeyedMutex } from '@helmx/env-io'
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
  readonly toolDeps: {
    defaultCwd: string
    loadSkillForConversation?: (
      conversationId: number,
      input: { skillId: string; path?: string },
    ) => Promise<{ text: string; references?: readonly string[] }>
  }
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

export interface ConversationCtx {
  readonly o: ConversationServiceOptions
  readonly harness: Harness
  readonly store: HelmxStore
  readonly tracker: ConversationTracker
  readonly events: EventHub
  readonly artifactsSvc: SvcArtifactService
  readonly stash: SecretStash
  readonly mutationMutex: KeyedMutex<number>
  readonly conversationChanges: KeyedMutex<number>
  readonly deletingConversations: Map<number, 'guarded' | 'unguarded'>
  readonly runtimeModelOverrides: Map<number, RuntimeModelOverride>
  readonly effectiveModelRefs: Map<number, string>
  readonly forkSources: Map<number, ConversationForkSource>
  readonly historyEditsInFlight: Set<number>
  withMutationGate<T>(id: number, op: () => Promise<T>): Promise<T>
  withMutationGates<T>(ids: readonly number[], op: () => Promise<T>): Promise<T>
  withConversationChange<T>(id: number, change: () => Promise<T>): Promise<T>
  assertWritable(): void
  assertOpen(): void
  isDeleting(id: number): boolean
  assertNotDeleting(id: number): void
  markDeleting(ids: readonly number[], mode: 'guarded' | 'unguarded'): void
  unmarkDeleting(ids: readonly number[]): void
  assertMutationGuard(id: number, guard: GuardedMutationExpectation): void
  summaryWithOwnership(id: number): ConversationSummary
  withOwnership(summary: ConversationSummary): ConversationSummary
  forkSourceOf(id: number): ConversationForkSource | undefined
  recordForkSource(conversationId: number, sourceConversationId: number, entryId?: number): void
  setEffectiveModelRef(id: number, rawRef: string | undefined): void
  resolveRef(ref: string): ResolvedModelRef
  assertResolvedModelEnabled(resolved: ResolvedModelRef): void
  fileAccess(id: number, path: string, options?: ReadConversationFileOptions): Promise<ReadWorkspaceFileDeps>
  readConversationFile(id: number, path: string, options?: ReadConversationFileOptions): Promise<ConversationFileContent>
}

export function createConversationCtx(o: ConversationServiceOptions): ConversationCtx {
  const mutationMutex = createKeyedMutex<number>()
  const conversationChanges = createKeyedMutex<number>()
  const deletingConversations = new Map<number, 'guarded' | 'unguarded'>()
  const runtimeModelOverrides = new Map<number, RuntimeModelOverride>()
  const effectiveModelRefs = new Map<number, string>()
  const forkSources = new Map<number, ConversationForkSource>()
  const historyEditsInFlight = new Set<number>()

  const ctx: ConversationCtx = {
    o,
    harness: o.harness,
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
    withMutationGate: (id, op) => mutationMutex.run(id, op),
    withMutationGates: <T>(ids: readonly number[], op: () => Promise<T>): Promise<T> => {
      const sorted = [...new Set(ids)].sort((a, b) => a - b)
      const runAt = (i: number): Promise<T> => (i >= sorted.length ? op() : mutationMutex.run(sorted[i]!, () => runAt(i + 1)))
      return runAt(0)
    },
    withConversationChange: (id, change) => conversationChanges.run(id, change),
    assertWritable: () => o.assertWritable?.(),
    assertOpen: () => {
      if (o.isClosed()) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting new input submission', 503)
    },
    isDeleting: (id) => deletingConversations.has(id),
    assertNotDeleting: (id) => {
      if (deletingConversations.has(id)) {
        throw new HelmxError('not_found', `conversation not found: ${id}`, 404, { conversationId: id })
      }
    },
    markDeleting: (ids, mode) => {
      for (const id of ids) deletingConversations.set(id, mode)
    },
    unmarkDeleting: (ids) => {
      for (const id of ids) deletingConversations.delete(id)
    },
    assertMutationGuard: (id, guard) => assertGuardedMutationTarget(o, id, guard, { action: 'mutation' }),
    summaryWithOwnership: (id) => ctx.withOwnership(o.tracker.summaryOf(id)),
    withOwnership: (summary) => {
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
    forkSourceOf: (id) => {
      const src = forkSources.get(id)
      return src ? { conversationId: src.conversationId, ...(src.entryId !== undefined ? { entryId: src.entryId } : {}) } : undefined
    },
    recordForkSource: (conversationId, sourceConversationId, entryId) => {
      if (!Number.isSafeInteger(sourceConversationId) || sourceConversationId <= 0) return
      const validEntryId = entryId !== undefined && Number.isSafeInteger(entryId) && entryId > 0 ? entryId : undefined
      forkSources.set(conversationId, {
        conversationId: sourceConversationId,
        ...(validEntryId !== undefined ? { entryId: validEntryId } : {}),
      })
    },
    setEffectiveModelRef: (id, rawRef) => {
      if (rawRef !== undefined && parseModelTierRef(rawRef) !== undefined) effectiveModelRefs.set(id, rawRef)
      else effectiveModelRefs.delete(id)
    },
    resolveRef: (ref) => resolveModelRefWith(ref, o.resolveModelRef, o.parseModelRefOrThrow),
    assertResolvedModelEnabled: (resolved) => {
      if (resolved.tierId !== undefined) o.assertModelEnabled(MODEL_TIER_PREFIX, resolved.tierId)
      else o.assertModelEnabled(resolved.provider, resolved.modelId)
    },
    async readConversationFile(id, path, options) {
      return readWorkspaceFile(await ctx.fileAccess(id, path, options))
    },
    async fileAccess(id, path, options) {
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
  }
  return ctx
}
