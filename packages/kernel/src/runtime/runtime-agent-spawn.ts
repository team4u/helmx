/**
 * RuntimeAgentSpawn: subagent spawning, verification Gate, target resolution, and active execution tracking.
 */
import { randomUUID } from 'node:crypto'
import type { Harness, Registry } from '@earendil-works/pi-durable'
import {
  HelmxError,
  NODE_ID_PATTERN,
  agentGateResultMissingError,
  isValidNodeId,
  parseModelTierRef,
  sanitizeAgentExecutionInfo,
  sanitizeAgentGateResult,
  sanitizeAgentNamespacedMeta,
  type AgentExecutionInfo,
  type AgentSpawnRequest,
  type ConversationPatch,
  type ConversationSummary,
  type NodePathUsage,
  type Profile,
} from '@helmx/protocol'
import { assertSchemaCompilable } from '../plugins/schema.js'
import type { SecretStash } from '../services/index.js'
import type { ConversationService } from './conversation-service.js'
import type { ResolvedAttachmentItem } from './conversation-service/attachments-submissions.js'
import type { ConversationTracker } from './conversations.js'
import type { EventHub } from './events.js'
import type { ExecutionTargetPort } from './execution-ports.js'
import type { HookBridge } from './hook-bridge.js'
import type { ModelRegistry } from './model-registry.js'
import { resolveDefaultModelRef } from './models.js'
import { assertSpawnForkFields, resolveCleanForkAnchor, resolveForkMode, resolveInheritedModelOverride } from './spawn-fork.js'
import { assertSpawnRequestModes } from './spawn-reattach.js'
import { resolveSpawnTargetChain, resolveSpawnTargetNodeId } from './spawn-target.js'
import {
  assertSpawnRequestTitle,
  isSpawnConversationInTurn,
  normalizeSpawnTitle,
  resolveSpawnResumeId,
  runNativeSpawn,
  type NativeSpawnDeps,
  type RegisterChildConversationOptions,
  type ResolvedProfile,
} from './spawn.js'
import type { HelmxStore } from './store.js'
import { validateJsonSchema, type StructuredOutputSession } from './structured-output.js'
import { normalizeSessionCwd, resolveTargetPlatform, trustedPlatformFromEnvFabric } from './target-cwd.js'
import type { HelmxToolDeps } from './tool-deps.js'
import { runGate } from './tools.js'
import { cwdScopeViolationText } from './tools/cwd-scope.js'

function toResolvedProfile(p: Profile): ResolvedProfile {
  return {
    ...(p.model ? { model: p.model } : {}),
    ...(p.thinkingLevel ? { thinkingLevel: p.thinkingLevel } : {}),
    ...(p.cwd !== undefined ? { cwd: p.cwd } : {}),
    ...(p.nodeId !== undefined ? { nodeId: p.nodeId } : {}),
  }
}

interface RuntimeAgentSpawnDeps {
  readonly store: HelmxStore
  readonly toolDeps: HelmxToolDeps
  readonly harness: Harness
  readonly registry: Registry
  readonly tracker: ConversationTracker
  readonly conversations: ConversationService
  readonly events: EventHub
  readonly envFabric: ExecutionTargetPort
  readonly models: ModelRegistry
  readonly hookBridge: HookBridge
  readonly stashService: SecretStash
  readonly assertWritable?: () => void
  updateConversation(id: number, patch: ConversationPatch): Promise<ConversationSummary>
}

export const MAX_NATIVE_SPAWN_ALIASES = 1024

/** Alias lookups are process-local. The conversation ID remains valid after eviction or restart. */
export class NativeSpawnAliases {
  private readonly entries = new Map<string, { parentId: number; childId: number }>()

  forParent(parentId: number): NativeSpawnDeps['agentSessions'] {
    return {
      get: (alias) => {
        const key = `${parentId}:${alias}`
        const entry = this.entries.get(key)
        if (entry === undefined) return undefined
        this.entries.delete(key)
        this.entries.set(key, entry)
        return entry.childId
      },
      set: (alias, childId) => {
        const key = `${parentId}:${alias}`
        this.entries.delete(key)
        this.entries.set(key, { parentId, childId })
        if (this.entries.size > MAX_NATIVE_SPAWN_ALIASES) this.entries.delete(this.entries.keys().next().value!)
      },
    }
  }

  deleteConversation(id: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.parentId === id || entry.childId === id) this.entries.delete(key)
    }
  }
}

export class RuntimeAgentSpawn {
  readonly activeSpawnExecutions = new Map<string, AgentExecutionInfo>()
  private readonly agentSessions = new NativeSpawnAliases()
  readonly structuredOutputSessions = new Map<number, StructuredOutputSession>()

  constructor(private readonly deps: RuntimeAgentSpawnDeps) {}

  async spawnAgent(request: AgentSpawnRequest): Promise<unknown> {
    this.deps.assertWritable?.()
    if (request.schema !== undefined) assertSchemaCompilable(request.schema)
    sanitizeAgentNamespacedMeta(request.meta, { agentId: request.agentId ?? 'subagent', field: 'spawn request meta' })
    assertSpawnRequestModes(request)
    assertSpawnRequestTitle(request.title)
    await this.assertSpawnCwdScope(request)
    const preResolvedForkAnchor = await this.preflightForkRequest(request)
    const token = randomUUID()
    try {
      if (request.resume !== undefined) {
        const resumeId = resolveSpawnResumeId(this.agentSessions.forParent(request.parentConversationId), request.resume)
        if (resumeId !== undefined) this.reserveExistingChildExecution(token, resumeId, request.parentConversationId, undefined, 'resume')
      } else if (request.reattach !== undefined) {
        this.reserveExistingChildExecution(token, request.reattach.conversationId, request.parentConversationId, request.reattach.effectiveCwd, 'reattach')
      }
      let execution: AgentExecutionInfo | undefined
      let gate: ReturnType<typeof sanitizeAgentGateResult> | undefined
      const observed: AgentSpawnRequest = {
        ...request,
        onResolved: (raw) => {
          const info = sanitizeAgentExecutionInfo(raw, { agentId: request.agentId ?? 'subagent' })
          info.nodeId ??= info.conversationId !== undefined ? this.deps.store.getConv(info.conversationId)?.nodeId : undefined
          execution = info
          this.activeSpawnExecutions.set(token, info)
          request.onResolved?.(info)
        },
        onGateResult: (raw) => {
          gate = sanitizeAgentGateResult(raw, { agentId: request.agentId ?? 'subagent' })
          request.onGateResult?.(gate)
        },
      }
      const result = await this.spawnAgentObserved(observed, preResolvedForkAnchor)
      if (request.schema !== undefined) {
        const validation = validateJsonSchema(result, request.schema)
        if (!validation.ok) {
          throw new HelmxError('schema_validation_failed', `Subagent final output does not match schema: ${validation.errors.join('; ')}`, 502)
        }
      }
      if (request.gate !== undefined && execution?.executionId !== undefined && gate === undefined) {
        throw agentGateResultMissingError({ agentId: request.agentId ?? 'subagent', executionId: execution.executionId, command: request.gate })
      }
      if (gate !== undefined && !gate.ok) {
        throw new HelmxError('gate_failed', `Subagent verification command failed: ${gate.output}`, 502)
      }
      return result
    } finally {
      this.activeSpawnExecutions.delete(token)
    }
  }

  private reserveExistingChildExecution(
    token: string,
    childId: number,
    expectedParentId: number,
    effectiveCwd: string | undefined,
    mode: 'resume' | 'reattach',
  ): void {
    const child = this.deps.store.getConv(childId)
    if (child === undefined || child.parentConversationId !== expectedParentId) {
      if (mode === 'reattach') {
        throw new HelmxError(
          'not_found',
          `Reattach target child conversation ${childId} does not exist or does not belong to parent conversation ${expectedParentId}; refusing to create a new conversation instead`,
          404,
          { conversationId: childId, parentConversationId: expectedParentId },
        )
      }
      return
    }
    this.deps.conversations.assertMutationGuard(childId, { expectedOwnership: 'helmx' })
    if (isSpawnConversationInTurn(this.deps.harness, childId) || [...this.activeSpawnExecutions.values()].some((i) => i.conversationId === childId)) {
      const message =
        mode === 'resume'
          ? `Child conversation ${childId} already has an execution in flight; concurrent resume is not allowed`
          : `Child conversation ${childId} still has an active reattach or execution in flight; concurrent reattach is not allowed`
      throw new HelmxError('subagent_in_use', message, 409, mode === 'reattach' ? { conversationId: childId } : undefined)
    }
    this.activeSpawnExecutions.set(token, { conversationId: childId, nodeId: child.nodeId ?? 'local', effectiveCwd: effectiveCwd ?? child.cwd })
  }

  deleteConversationSessions(conversationId: number): void {
    this.agentSessions.deleteConversation(conversationId)
    this.structuredOutputSessions.delete(conversationId)
  }

  private assertParentCwdScopeViolations(opts: {
    parentConversationId: number
    parentNodeId?: string
    parentCwd?: string
    profileNodeId?: string
    profileCwd?: string
    forkSameProfile: boolean
    requestNodeId?: string
    requestCwd?: string
    nodeLabel: 'requested' | 'resolved'
  }): void {
    const parentNodeId = opts.parentNodeId ?? 'local'
    const effectiveNodeId = resolveSpawnTargetNodeId(opts.profileNodeId, opts.parentNodeId, opts.forkSameProfile, opts.requestNodeId)
    if (effectiveNodeId !== parentNodeId) {
      const noun =
        opts.nodeLabel === 'resolved' && opts.requestNodeId === undefined
          ? `resolved spawn target node '${effectiveNodeId}'`
          : opts.requestNodeId !== undefined
            ? `requested nodeId '${effectiveNodeId}'`
            : `profile target node '${effectiveNodeId}'`
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: ${noun} differs from parent conversation node '${parentNodeId}'; this conversation is restricted to its working directory (Profile.restrictToCwd)`,
        403,
        {
          parentConversationId: opts.parentConversationId,
          parentNodeId,
          ...(opts.requestNodeId !== undefined ? { requestedNodeId: opts.requestNodeId } : {}),
          ...(opts.nodeLabel === 'resolved' ? { resolvedNodeId: effectiveNodeId } : {}),
        },
      )
    }
    const trimmedProfileCwd = opts.profileCwd?.trim()
    const usableProfileCwd =
      !opts.forkSameProfile && trimmedProfileCwd && (opts.profileNodeId === undefined || opts.profileNodeId === effectiveNodeId)
        ? trimmedProfileCwd
        : undefined
    const targetCwd = opts.requestCwd ?? usableProfileCwd
    if (targetCwd !== undefined && opts.parentCwd !== undefined) {
      const parentPlatform = resolveTargetPlatform(parentNodeId, trustedPlatformFromEnvFabric(this.deps.envFabric))
      const violation = cwdScopeViolationText(targetCwd, opts.parentCwd, parentPlatform, { allowRoot: true })
      if (violation !== undefined) {
        throw new HelmxError('path_outside_workspace', violation, 403, {
          parentConversationId: opts.parentConversationId,
          ...(opts.requestCwd !== undefined ? { requestedCwd: opts.requestCwd } : { profileCwd: targetCwd }),
          parentCwd: opts.parentCwd,
        })
      }
    }
  }

  private async assertSpawnCwdScope(request: AgentSpawnRequest): Promise<void> {
    if (
      this.deps.toolDeps.restrictToCwdOf === undefined ||
      ((request.reattach !== undefined || request.resume !== undefined) && request.cwd === undefined && request.nodeId === undefined)
    ) return
    const parent = this.deps.store.getConv(request.parentConversationId)
    if (!parent || !(await this.deps.toolDeps.restrictToCwdOf(request.parentConversationId))) return
    const { profileId, forkSameProfile } = resolveForkMode(request.agentType, request.fork, parent.profileId)
    const profile =
      request.reattach === undefined &&
      request.resume === undefined &&
      (request.nodeId === undefined || request.cwd === undefined) &&
      !profileId.includes(':') &&
      typeof this.deps.conversations?.readProfile === 'function'
        ? await this.deps.conversations.readProfile(profileId)
        : undefined
    this.assertParentCwdScopeViolations({
      parentConversationId: request.parentConversationId,
      parentNodeId: parent.nodeId,
      parentCwd: parent.cwd,
      profileNodeId: profile?.nodeId,
      profileCwd: profile?.cwd,
      forkSameProfile,
      requestNodeId: request.nodeId,
      requestCwd: request.cwd,
      nodeLabel: 'requested',
    })
  }

  private async preflightForkRequest(request: AgentSpawnRequest): Promise<number | undefined> {
    assertSpawnForkFields(request)
    if (request.fork !== true) return undefined
    if ((request.agentType ?? '').includes(':')) {
      throw new HelmxError('unsupported_runtime', `fork is only supported for native Profile sub-conversations; unsupported external runtime '${request.agentType}'`, 400, { agentType: request.agentType })
    }
    const parentMeta = this.deps.store.getConv(request.parentConversationId)
    if (!parentMeta) {
      throw new HelmxError('not_found', `Parent conversation ${request.parentConversationId} not found; cannot fork`, 404, { parentConversationId: request.parentConversationId })
    }
    const { profileId } = resolveForkMode(request.agentType, true, parentMeta.profileId)
    if (!(await this.deps.conversations.readProfile(profileId))) {
      throw new HelmxError('not_found', `agentType '${profileId}' is not a registered Profile (profiles/${profileId} not found)`, 404, { agentType: profileId })
    }
    return resolveCleanForkAnchor(this.deps.harness, request.parentConversationId)
  }

  async spawnAgentObserved(request: AgentSpawnRequest, preResolvedForkAnchor?: number): Promise<unknown> {
    if (request.attachments?.length) {
      await this.deps.conversations.resolveAuthorizedAttachments(request.parentConversationId, request.attachments)
    }
    return this.deps.hookBridge.runHookAround('agent_spawn', request, async (finalRequest) => {
      sanitizeAgentNamespacedMeta(finalRequest.meta, { agentId: finalRequest.agentId ?? request.agentId ?? 'subagent', field: 'spawn request meta' })
      assertSpawnRequestModes(finalRequest)
      assertSpawnRequestTitle(finalRequest.title)
      const forkChanged =
        request.fork !== true ||
        finalRequest.agentType !== request.agentType ||
        finalRequest.parentConversationId !== request.parentConversationId ||
        finalRequest.resume !== undefined
      const resolvedAnchor =
        finalRequest.fork === true && (forkChanged || preResolvedForkAnchor === undefined)
          ? await this.preflightForkRequest(finalRequest)
          : !forkChanged
            ? preResolvedForkAnchor
            : undefined
      const resolvedAttachments = finalRequest.attachments?.length
        ? await this.deps.conversations.resolveAuthorizedAttachments(finalRequest.parentConversationId, finalRequest.attachments)
        : undefined
      return runNativeSpawn(this.nativeDeps(finalRequest, resolvedAttachments, resolvedAnchor), finalRequest)
    })
  }

  private nativeDeps(
    finalRequest: AgentSpawnRequest,
    resolvedAttachments: ReadonlyArray<ResolvedAttachmentItem> | undefined,
    resolvedAnchor: number | undefined,
  ): NativeSpawnDeps {
    const { store, harness, registry, tracker, conversations, events, envFabric, models } = this.deps
    return {
      ...this.deps.toolDeps,
      harness,
      tracker,
      agentSessions: this.agentSessions.forParent(finalRequest.parentConversationId),
      structuredOutputSessions: this.structuredOutputSessions,
      getLastAssistantText: (id) => tracker.getLastAssistantText(id),
      resolveModel: () => resolveDefaultModelRef(models.defaultModel, (ref) => models.resolveModelRef(ref)),
      resolveModelRef: (ref) => models.resolveModelRef(ref),
      assertModelEnabled: (p, m) => models.assertModelEnabled(p, m),
      resolveThinkingLevel: () => models.defaultThinkingLevel,
      modelThinkingLevelOf: (ref) => models.modelThinkingLevelOf(ref),
      modelsForClamp: () => models.models,
      assertNodeAvailable: (nodeId) => {
        if (!envFabric.isOnline(nodeId)) {
          throw new HelmxError('node_offline', `Target node '${nodeId}' is offline; cannot start subagent`, 409, { nodeId })
        }
      },
      ...(resolvedAttachments
        ? {
            buildAttachmentsForPrompt: async (effectiveText: string, options?: { suffixText?: string }) => ({
              content: await conversations.buildAttachmentContent(effectiveText, resolvedAttachments, options),
              attachments: resolvedAttachments.map((r) => r.ref),
            }),
          }
        : {}),
      resolveProfile: async (id) => { const p = await conversations.readProfile(id); return p ? toResolvedProfile(p) : undefined },
      getModelOverride: (id) => store.getConv(id)?.modelOverride,
      getParentOfConversation: (id) => store.getConv(id)?.parentConversationId,
      getConversation: (id) => (store.getConv(id) ? conversations.withOwnership(tracker.summaryOf(id)) : undefined),
      assertChildMutationGuard: (id) => conversations.assertMutationGuard(id, { expectedOwnership: 'helmx' }),
      updateChildConversationGuarded: (id, patch) => conversations.updateConversationGuarded(id, patch, { expectedOwnership: 'helmx' }),
      updateConversation: (id, patch) => this.deps.updateConversation(id, patch),
      installChildExtension: (ext) => registry.install(ext as never),
      registerChildConversation: (opts) => this.registerChildConversation(finalRequest, opts),
      resolveForkAnchor: (parentId) =>
        resolvedAnchor !== undefined && parentId === finalRequest.parentConversationId
          ? Promise.resolve(resolvedAnchor)
          : resolveCleanForkAnchor(harness, parentId),
      bindChildToolCall: (childId, parentToolCallId) => {
        if (conversations.deletingModeOf(childId) !== undefined || store.isDeleted(childId)) return
        const meta = store.getConv(childId)
        if (!meta || meta.parentToolCallId === parentToolCallId) return
        store.upsertConv({ ...meta, parentToolCallId })
        if (!store.isDeleted(childId)) events.publish('conversation.upsert', conversations.withOwnership(tracker.summaryOf(childId)))
      },
      abortChildConversationGuarded: async (childId) => {
        if (conversations.deletingModeOf(childId) !== undefined || store.isDeleted(childId)) return
        const summary = conversations.summaryWithOwnership(childId)
        const ownedBy = summary.ownedBy ?? 'human'
        if (ownedBy === 'human') {
          throw new HelmxError('ownership_conflict', `Child conversation ${childId} is currently human-owned; refusing automatic abort (watchdog hard rule)`, 409, {
            conversationId: childId,
            currentOwnership: ownedBy,
          })
        }
        await conversations.abortConversationGuarded(childId, { expectedOwnership: ownedBy, expectedStateSeq: summary.stateChangeSeq })
      },
    }
  }

  private async registerChildConversation(finalRequest: AgentSpawnRequest, opts: RegisterChildConversationOptions): Promise<void> {
    const { store, tracker, conversations, events, models, stashService } = this.deps
    const { childId, parentId, profileId, childCwd, modelMirror, tags, thinkingLevel, nodeId, thinkingLevelOverride, title, forkedFrom } = opts
    const profile = await conversations.readProfile(profileId)
    const parentMeta = store.getConv(parentId)
    const { forkSameProfile } = resolveForkMode(profileId, finalRequest.fork, parentMeta?.profileId)
    const explicitModelOverride = finalRequest.model ? modelMirror : undefined
    const rawInherited = resolveInheritedModelOverride(explicitModelOverride, forkSameProfile, parentMeta?.modelOverride)
    const inheritedOverride =
      rawInherited !== undefined && parseModelTierRef(rawInherited) !== undefined ? (modelMirror || undefined) : rawInherited
    const now = Date.now()
    const normalizedTitle = normalizeSpawnTitle(title ?? finalRequest.title, childId, (t) => stashService.redact(t))
    await conversations.commitChildRegistration(parentId, childId, () => {
      if (forkedFrom) conversations.recordForkSource(childId, forkedFrom.conversationId, forkedFrom.entryId)
      store.upsertConv({
        id: childId,
        title: normalizedTitle,
        profileId,
        tags,
        parentConversationId: parentId,
        ...(finalRequest.parentToolCallId ? { parentToolCallId: finalRequest.parentToolCallId } : {}),
        ownedBy: 'helmx',
        nodeId: nodeId ?? resolveSpawnTargetNodeId(profile?.nodeId, parentMeta?.nodeId, forkSameProfile, finalRequest.nodeId),
        cwd: childCwd,
        model: modelMirror,
        thinkingLevel: thinkingLevel ?? '',
        ...(thinkingLevelOverride !== undefined ? { thinkingLevelOverride } : {}),
        ...(inheritedOverride ? { modelOverride: inheritedOverride } : {}),
        unread: false,
        pinned: false,
        stateChangeSeq: 1,
        completionSeq: 0,
        runDurationMs: 0,
        createdAt: now,
        updatedAt: now,
      })
    })
    conversations.setEffectiveModelRef?.(childId, inheritedOverride ?? (profile?.model || models.defaultModel))
    await store.flushPublic()
    if (conversations.deletingModeOf(childId) !== undefined || store.isDeleted(childId)) return
    await tracker.observe(childId)
    if (conversations.deletingModeOf(childId) === undefined && store.getConv(childId) !== undefined && !store.isDeleted(childId)) {
      events.publish('conversation.upsert', conversations.withOwnership(tracker.summaryOf(childId)))
    }
  }

  runGate(
    command: string,
    options: { cwd?: string; conversationId?: number; nodeId?: string; signal?: AbortSignal; env?: Record<string, string>; gateTimeoutMs?: number } = {},
  ): Promise<{ ok: boolean; output: string; exitCode?: number | null; timedOut?: boolean }> {
    const nodeId = options.nodeId ?? (options.conversationId !== undefined ? this.deps.store.getConv(options.conversationId)?.nodeId : undefined)
    return runGate(this.deps.toolDeps, command, { ...options, ...(nodeId !== undefined ? { nodeId } : {}) })
  }

  async resolveSpawnTarget(input: {
    parentConversationId: number
    profileId?: string
    requestNodeId?: string
    requestCwd?: string
    fork?: boolean
    ignoreParentCwdScope?: boolean
  }): Promise<{ nodeId: string; sourceCwd: string; parentCwd: string | undefined }> {
    if (input.requestNodeId !== undefined && !isValidNodeId(input.requestNodeId)) {
      throw new HelmxError('validation_error', `requestNodeId must match ${NODE_ID_PATTERN} (received ${String(input.requestNodeId)})`, 400, { requestNodeId: input.requestNodeId })
    }
    const parent = this.deps.store.getConv(input.parentConversationId)
    if (!parent) {
      throw new HelmxError('not_found', `Parent conversation ${input.parentConversationId} not found; cannot resolve spawn target`, 404, { parentConversationId: input.parentConversationId })
    }
    const { profileId, forkSameProfile } = resolveForkMode(input.profileId, input.fork, parent.profileId)
    const isExternalRuntime = profileId.includes(':')
    const profile = isExternalRuntime ? undefined : await this.deps.conversations.readProfile(profileId)
    if (!isExternalRuntime && !profile) {
      throw new HelmxError('not_found', `agentType '${profileId}' is not a registered Profile (profiles/${profileId} not found)`, 404)
    }
    if (input.ignoreParentCwdScope !== true && this.deps.toolDeps.restrictToCwdOf && (await this.deps.toolDeps.restrictToCwdOf(input.parentConversationId))) {
      this.assertParentCwdScopeViolations({
        parentConversationId: input.parentConversationId,
        parentNodeId: parent.nodeId,
        parentCwd: parent.cwd,
        profileNodeId: profile?.nodeId,
        profileCwd: profile?.cwd,
        forkSameProfile,
        requestNodeId: input.requestNodeId,
        requestCwd: input.requestCwd,
        nodeLabel: 'resolved',
      })
    }
    const { nodeId, sourceCwd } = resolveSpawnTargetChain({
      requestNodeId: input.requestNodeId,
      profileNodeId: profile?.nodeId,
      parentNodeId: parent.nodeId,
      requestCwd: input.requestCwd,
      profileCwd: profile?.cwd,
      parentCwd: parent.cwd,
      defaultCwd: this.deps.toolDeps.defaultCwd,
      forkSameProfile,
      isExternalRuntime,
      normalize: (cwd, targetNodeId) =>
        normalizeSessionCwd(cwd, { nodeId: targetNodeId, trustedPlatform: trustedPlatformFromEnvFabric(this.deps.envFabric), entry: 'resolve_spawn_target' }),
    })
    return { nodeId, sourceCwd, parentCwd: parent.cwd }
  }

  listActiveSpawnExecutions(): AgentExecutionInfo[] {
    return [...this.activeSpawnExecutions.values()].map((info) => ({ ...info }))
  }

  async inspectNodePathUsage(input: { nodeId: string; path: string; signal?: AbortSignal }): Promise<NodePathUsage> {
    if (typeof input.nodeId !== 'string' || input.nodeId === '') {
      throw new HelmxError('validation_error', `inspectNodePathUsage requires a non-empty nodeId (received ${String(input.nodeId)})`, 400)
    }
    if (typeof input.path !== 'string' || input.path === '' || input.path.includes('\u0000')) {
      throw new HelmxError('validation_error', 'inspectNodePathUsage requires a non-empty path without NUL bytes', 400)
    }
    return this.deps.envFabric.inspectPathUsage(input.nodeId, input.path, input.signal)
  }
}
