/**
 * Native subagent: default `agent_spawn` runner (zero Git/worktree semantics in kernel).
 */
import { randomUUID } from 'node:crypto'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai'
import type { AgentChange, Conversation, Extension, Harness, Submission } from '@earendil-works/pi-durable'
import {
  errorMessageOf,
  HelmxError,
  assertDirectoryOnEnv,
  isModelQuotaExhausted,
  parseModelTierRef,
  sanitizeAgentNamespacedMeta,
  type AgentSpawnRequest,
  type ConversationAttachmentRef,
  type ConversationForkSource,
  type ConversationPatch,
  type ConversationSummary,
  type Profile,
  type WhenBusy,
} from '@helmx/protocol'
import type { PromptContent } from './conversation-service/attachments-submissions.js'
import { submitDurableInput, type DurableInputTracker } from './conversation-service/input-rewind.js'
import { THINKING_LEVELS, parseModelRef, type ModelRefParts, type ResolvedModelRef } from './models.js'
import { asEntryId, asSdkThinkingLevel, getSdkConversation } from './sdk-ids.js'
import { resolveCleanForkAnchor, resolveForkMode, resolveInheritedModelAndThinking } from './spawn-fork.js'
import { assertSpawnRequestModes, readSubmissionAssistantText, recoverAcceptedStructuredOutput } from './spawn-reattach.js'
import { resolveSpawnTargetChain } from './spawn-target.js'
import {
  STRUCTURED_OUTPUT_EXTENSION_NAME,
  buildStructuredOutputExtension,
  parseSchemaCandidate,
  type StructuredOutputSession,
} from './structured-output.js'
import { normalizeSessionCwd, trustedPlatformFromEnvFabric } from './target-cwd.js'
import type { HelmxToolDeps } from './tool-deps.js'
import { MAX_TIMEOUT_MS, runGate } from './tools.js'

const bg = BACKGROUND_CONTEXT
const DEFAULT_SPAWN_PROFILE = 'assistant'
const MAX_SPAWN_TITLE_LENGTH = 120
const MAX_SPAWN_ALIAS_BYTES = 1024

export function assertSpawnRequestTitle(title: unknown): void {
  if (title === undefined) return
  if (typeof title !== 'string') {
    throw new HelmxError('validation_error', `title must be a string (received ${title === null ? 'null' : typeof title})`, 400)
  }
  for (let i = 0; i < title.length; i += 1) {
    const code = title.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) throw new HelmxError('validation_error', 'title must not contain control characters', 400)
  }
}

export function normalizeSpawnTitle(rawTitle: string | undefined, childId: number, redact?: (text: string) => string): string {
  const trimmed = rawTitle?.trim() ?? ''
  if (trimmed === '') return `subagent ${childId}`
  const redacted = (redact ? redact(trimmed) : trimmed).trim()
  return redacted === '' ? `subagent ${childId}` : redacted.slice(0, MAX_SPAWN_TITLE_LENGTH)
}

export type ResolvedProfile = Pick<Profile, 'model' | 'thinkingLevel'>

export interface RegisterChildConversationOptions {
  readonly childId: number
  readonly parentId: number
  readonly profileId: string
  readonly childCwd: string
  readonly modelMirror: string
  readonly tags: string[]
  readonly thinkingLevel?: string
  readonly nodeId: string
  readonly thinkingLevelOverride?: string
  readonly title?: string
  readonly forkedFrom?: ConversationForkSource
}

export interface NativeSpawnDeps extends HelmxToolDeps {
  harness: Harness
  getLastAssistantText(conversationId: number): Promise<string | undefined> | string | undefined
  resolveModel(): { provider: string; modelId: string; tierThinkingLevel?: string }
  resolveModelRef?(ref: string): ResolvedModelRef
  modelsForClamp?(): Models | undefined
  assertModelEnabled?(provider: string, modelId: string): void
  resolveThinkingLevel?(): string | undefined
  modelThinkingLevelOf?(model: ModelRefParts): string | undefined
  agentSessions: Pick<Map<string, number>, 'get'> & { set(alias: string, childId: number): void }
  structuredOutputSessions?: Map<number, StructuredOutputSession>
  tracker?: DurableInputTracker
  registerChildConversation(options: RegisterChildConversationOptions): Promise<void>
  bindChildToolCall?(childId: number, parentToolCallId: string): void
  abortChildConversationGuarded?(childId: number): Promise<void>
  resolveProfile(profileId: string): Promise<ResolvedProfile | undefined>
  getModelOverride(childId: number): string | undefined
  getParentOfConversation(childId: number): number | undefined
  getConversation(childId: number): ConversationSummary | undefined
  assertChildMutationGuard?(childId: number): void
  withChildMutationGate<T>(childId: number, mutate: () => Promise<T>): Promise<T>
  updateChildConversationGuarded?(childId: number, patch: ConversationPatch): Promise<ConversationSummary>
  updateConversation(childId: number, patch: ConversationPatch): Promise<ConversationSummary>
  installChildExtension(extension: Extension): void
  buildAttachmentsForPrompt?(
    effectiveText: string,
    options?: { suffixText?: string },
  ): Promise<{ content: PromptContent; attachments: ConversationAttachmentRef[] }>
  assertNodeAvailable?: (nodeId: string) => void
  resolveForkAnchor?(parentId: number): Promise<number>
}

const conversationInTurn = new WeakMap<Harness, Set<number>>()

function inTurnSet(harness: Harness): Set<number> {
  let set = conversationInTurn.get(harness)
  if (!set) { set = new Set<number>(); conversationInTurn.set(harness, set) }
  return set
}

function claimSpawnConversation(harness: Harness, childId: number): void {
  const set = inTurnSet(harness)
  if (set.has(childId)) {
    throw new HelmxError('subagent_in_use', `Child conversation ${childId} already has an execution in flight; concurrent resume is not allowed`, 409, { conversationId: childId })
  }
  set.add(childId)
}

export function isSpawnConversationInTurn(harness: Harness, childId: number): boolean {
  return conversationInTurn.get(harness)?.has(childId) ?? false
}

function assertChildExecutionAllowed(deps: NativeSpawnDeps, childId: number): void {
  deps.assertChildMutationGuard?.(childId)
  const child = deps.getConversation(childId)
  if (!child) throw new HelmxError('not_found', `Child conversation not found: ${childId}`, 404)
  if (!deps.assertChildMutationGuard && child.ownedBy === 'human') {
    throw new HelmxError('ownership_conflict', `Child conversation ${childId} is currently human-owned; refusing automated subagent mutation`, 409, {
      conversationId: childId,
      currentOwnership: 'human',
    })
  }
  deps.assertNodeAccess(child.nodeId ?? 'local', 'run', childId)
}

export function resolveSpawnResumeId(sessions: Pick<NativeSpawnDeps['agentSessions'], 'get'>, ref: string): number | undefined {
  const id = sessions.get(ref) ?? (/^\d+$/.test(ref) ? Number(ref) : undefined)
  return id !== undefined && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function resolveResumeRef(deps: NativeSpawnDeps, ref: string, parentId: number): number | undefined {
  const candidate = resolveSpawnResumeId(deps.agentSessions, ref)
  if (candidate === undefined) return undefined
  if (deps.getParentOfConversation(candidate) !== parentId) return undefined
  assertChildExecutionAllowed(deps, candidate)
  return candidate
}

function resolveReattachRef(deps: NativeSpawnDeps, convId: number, parentId: number): number {
  if (!Number.isSafeInteger(convId) || convId <= 0) {
    throw new HelmxError('validation_error', `reattach.conversationId must be a positive safe integer (received ${String(convId)})`, 400, { conversationId: convId })
  }
  if (deps.getConversation(convId) === undefined || deps.getParentOfConversation(convId) !== parentId) {
    throw new HelmxError(
      'not_found',
      `Reattach target child conversation ${convId} does not exist or does not belong to parent conversation ${parentId}; refusing to create a new conversation instead`,
      404,
      { conversationId: convId, parentConversationId: parentId },
    )
  }
  assertChildExecutionAllowed(deps, convId)
  return convId
}

function assertSpawnRequestShape(request: AgentSpawnRequest): void {
  assertSpawnRequestModes(request)
  assertSpawnRequestTitle(request.title)
  if (request.agentId !== undefined && Buffer.byteLength(request.agentId) > MAX_SPAWN_ALIAS_BYTES) {
    throw new HelmxError('validation_error', `agentId exceeds the ${MAX_SPAWN_ALIAS_BYTES}-byte alias limit`, 400, { maxBytes: MAX_SPAWN_ALIAS_BYTES })
  }
  if (request.isolation !== undefined && request.isolation !== null && request.isolation !== '') {
    throw new HelmxError(
      'unsupported_runtime',
      `isolation='${request.isolation}' is not supported here: native subagent execution does not implement isolated execution environments (handled by the corresponding plugin via the agent_spawn hook, which is currently unregistered or disabled)`,
      400,
    )
  }
  if (request.signal?.aborted) {
    throw new HelmxError('aborted', 'Spawn request aborted before child creation (signal already aborted)', 409)
  }
  const agentType = request.agentType ?? ''
  if (agentType.includes(':')) {
    throw new HelmxError(
      'unsupported_runtime',
      `agentType '${agentType}' is a namespaced external runtime identifier that must be claimed via the agent_spawn hook (no matching runtime is currently registered)`,
      400,
    )
  }
  if (request.effort !== undefined && !THINKING_LEVELS.has(request.effort)) {
    throw new HelmxError('validation_error', `Invalid effort '${request.effort}'; valid values: ${[...THINKING_LEVELS].join(' | ')}`, 400)
  }
  if (request.gateTimeoutMs !== undefined && (!Number.isInteger(request.gateTimeoutMs) || request.gateTimeoutMs <= 0 || request.gateTimeoutMs > MAX_TIMEOUT_MS)) {
    throw new HelmxError('validation_error', `gateTimeoutMs must be an integer in (0, ${MAX_TIMEOUT_MS}], received ${request.gateTimeoutMs}`, 400, { gateTimeoutMs: request.gateTimeoutMs })
  }
}

interface PreparedStructuredOutput {
  readonly session: StructuredOutputSession
  readonly sessions: Map<number, StructuredOutputSession>
}

function prepareStructuredSession(deps: NativeSpawnDeps, request: AgentSpawnRequest): PreparedStructuredOutput | undefined {
  if (!request.schema) return undefined
  if ((request.schema as { $async?: unknown }).$async !== undefined) {
    throw new HelmxError('invalid_plugin_schema', 'schema contains $async: native subagent synchronous validation boundary does not support async Schemas', 400)
  }
  if (deps.structuredOutputSessions === undefined) {
    throw new HelmxError('invalid_state', 'Request specifies schema but host did not inject structuredOutputSessions (wiring defect): nowhere to register structured output slot', 500)
  }
  return { sessions: deps.structuredOutputSessions, session: { schema: request.schema, accepted: undefined } }
}

function notifyResumeResolved(deps: NativeSpawnDeps, request: AgentSpawnRequest, childId: number, target: { nodeId: string; childCwd: string }): void {
  assertChildExecutionAllowed(deps, childId)
  if (request.parentToolCallId) deps.bindChildToolCall?.(childId, request.parentToolCallId)
  request.onResolved?.({ nodeId: target.nodeId, conversationId: childId, effectiveCwd: target.childCwd })
}

export async function runNativeSpawn(deps: NativeSpawnDeps, request: AgentSpawnRequest): Promise<unknown> {
  sanitizeAgentNamespacedMeta(request.meta, { agentId: request.agentId ?? 'subagent', field: 'spawn request meta' })
  assertSpawnRequestShape(request)
  const resumeChildId = request.resume === undefined ? undefined : resolveResumeRef(deps, request.resume, request.parentConversationId)
  const reattachChildId =
    request.reattach?.conversationId === undefined
      ? undefined
      : resolveReattachRef(deps, request.reattach.conversationId, request.parentConversationId)
  if (reattachChildId !== undefined && request.requestId === undefined) {
    throw new HelmxError('validation_error', 'reattach.conversationId requires requestId for idempotent cross-restart reattachment', 400, { conversationId: reattachChildId })
  }
  if (resumeChildId !== undefined) {
    const status = deps.getConversation(resumeChildId)?.status
    if (status === 'working' || status === 'blocked') {
      throw new HelmxError('subagent_in_use', `Child conversation ${resumeChildId} already has an execution in flight; concurrent resume is not allowed`, 409, { conversationId: resumeChildId })
    }
  }
  const claimedChildId = resumeChildId ?? reattachChildId
  if (claimedChildId !== undefined) claimSpawnConversation(deps.harness, claimedChildId)
  const execution: { childId?: number } = {}
  try {
    if (reattachChildId !== undefined) return await runNativeReattachTurn(deps, request, reattachChildId)
    return await runNativeSpawnTurn(deps, request, execution)
  } finally {
    if (claimedChildId !== undefined) inTurnSet(deps.harness).delete(claimedChildId)
    if (execution.childId !== undefined) inTurnSet(deps.harness).delete(execution.childId)
  }
}

async function runNativeReattachTurn(deps: NativeSpawnDeps, request: AgentSpawnRequest, childId: number): Promise<unknown> {
  const existing = deps.getConversation(childId)
  if (existing === undefined || deps.getParentOfConversation(childId) !== request.parentConversationId) {
    throw new HelmxError('not_found', `Reattach target child conversation ${childId} does not exist or does not belong to parent conversation ${request.parentConversationId}`, 404, {
      conversationId: childId,
      parentConversationId: request.parentConversationId,
    })
  }
  assertChildExecutionAllowed(deps, childId)
  const target = { nodeId: existing.nodeId ?? 'local', childCwd: existing.cwd !== '' ? existing.cwd : (request.reattach?.effectiveCwd ?? deps.defaultCwd) }
  const structured = prepareStructuredSession(deps, request)
  const conversation = await getSdkConversation(deps.harness, childId, bg)
  if (!conversation) {
    throw new HelmxError('not_found', `Child conversation not found: ${childId}`, 404, { conversationId: childId })
  }
  if (structured) {
    const extension = buildStructuredOutputExtension(structured.sessions)
    deps.installChildExtension(extension)
    const agent = await conversation.agent(bg)
    if (!agent.extensions.some((ext) => ext.name === STRUCTURED_OUTPUT_EXTENSION_NAME)) {
      assertChildExecutionAllowed(deps, childId)
      await conversation.configure({ extensions: { add: [extension] } }, bg)
    }
  }
  if (request.agentId) deps.agentSessions.set(request.agentId, childId)
  notifyResumeResolved(deps, request, childId, target)
  return await runChildTurn(deps, request, conversation, childId, structured, target.childCwd)
}

async function runNativeSpawnTurn(deps: NativeSpawnDeps, request: AgentSpawnRequest, execution: { childId?: number }): Promise<unknown> {
  let resume: { isResume: false } | { isResume: true; childId: number; existing: ConversationSummary } = { isResume: false }
  if (request.resume !== undefined) {
    const cid = resolveResumeRef(deps, request.resume, request.parentConversationId)
    if (cid === undefined) {
      throw new HelmxError(
        'not_found',
        `Resume target '${request.resume}' was not found or does not belong to parent conversation ${request.parentConversationId}: neither an existing agentId mapping nor a valid child conversation ID; refusing to create a new conversation instead`,
        404,
      )
    }
    const existing = deps.getConversation(cid)
    if (!existing) {
      throw new HelmxError('not_found', `Resumed conversation ${cid} has no snapshot record (inconsistent host state); refusing blind resume`, 404, { conversationId: cid })
    }
    resume = { isResume: true, childId: cid, existing }
  }

  const parentSummary = deps.getConversation(request.parentConversationId)
  if (request.fork === true && parentSummary === undefined) {
    throw new HelmxError('not_found', `Parent conversation ${request.parentConversationId} not found; cannot fork`, 404, { parentConversationId: request.parentConversationId })
  }
  const { profileId, forkSameProfile } = resume.isResume
    ? { profileId: request.agentType ?? resume.existing.profileId, forkSameProfile: false }
    : resolveForkMode(request.agentType, request.fork, parentSummary?.profileId, DEFAULT_SPAWN_PROFILE)
  const profile = await deps.resolveProfile(profileId)
  if (!profile) {
    throw new HelmxError('not_found', `agentType '${profileId}' is not a registered Profile (profiles/${profileId} not found)`, 404)
  }

  let resumeSummary: ConversationSummary | undefined
  if (resume.isResume) {
    assertChildExecutionAllowed(deps, resume.childId)
    const patch: ConversationPatch = {}
    if (request.agentType !== undefined && request.agentType !== resume.existing.profileId) patch.profileId = profileId
    if (request.cwd !== undefined && request.cwd !== resume.existing.cwd) patch.cwd = request.cwd
    if (request.model !== undefined && (parseModelTierRef(request.model) !== undefined || request.model !== deps.getModelOverride(resume.childId))) {
      patch.model = request.model
    }
    if (request.effort !== undefined) patch.thinkingLevel = request.effort
    resumeSummary = Object.keys(patch).length > 0
      ? await (deps.updateChildConversationGuarded ? deps.updateChildConversationGuarded(resume.childId, patch) : deps.updateConversation(resume.childId, patch))
      : resume.existing
    if (resumeSummary.model !== '') {
      const ref = parseModelRef(resumeSummary.model)
      deps.assertModelEnabled?.(ref.provider, ref.modelId)
    }
  }

  const target = resumeSummary !== undefined
    ? { nodeId: resumeSummary.nodeId ?? 'local', childCwd: resumeSummary.cwd }
    : (() => {
        const chain = resolveSpawnTargetChain({
          requestNodeId: request.nodeId,
          parentNodeId: parentSummary?.nodeId,
          requestCwd: request.cwd,
          parentCwd: parentSummary?.cwd,
          defaultCwd: deps.defaultCwd,
          normalize: (cwd, targetNodeId) =>
            normalizeSessionCwd(cwd, { nodeId: targetNodeId, trustedPlatform: trustedPlatformFromEnvFabric(deps.envFabric), entry: 'agent_spawn' }),
        })
        return { nodeId: chain.nodeId, childCwd: chain.sourceCwd }
      })()
  deps.assertNodeAvailable?.(target.nodeId)
  deps.assertNodeAccess(target.nodeId, 'run', request.parentConversationId)

  const structured = prepareStructuredSession(deps, request)
  let childId: number
  if (!resume.isResume) {
    if (request.signal?.aborted) throw new HelmxError('aborted', 'Spawn request aborted before cwd verification', 499, { nodeId: target.nodeId })
    const probeCtx = request.signal ? withAbortSignal(request.signal, bg) : bg
    await assertDirectoryOnEnv(deps.envFabric.envFor(target.nodeId, target.childCwd), target.nodeId, target.childCwd, probeCtx, { redact: deps.redact })

    const { resolvedModel, createModelRef, thinkingLevel, thinkingLevelOverride } = resolveInheritedModelAndThinking({
      request,
      forkSameProfile,
      profile,
      parentSummary,
      defaultModel: deps.resolveModel,
      resolveModelRef: deps.resolveModelRef,
      defaultThinkingLevel: deps.resolveThinkingLevel,
      modelThinkingLevelOf: deps.modelThinkingLevelOf,
      modelsForClamp: deps.modelsForClamp?.(),
    })
    deps.assertModelEnabled?.(resolvedModel.provider, resolvedModel.modelId)
    const extension = structured ? buildStructuredOutputExtension(structured.sessions) : undefined
    const extensionsChange = extension
      ? { add: [extension] }
      : request.fork === true
        ? { remove: [{ name: STRUCTURED_OUTPUT_EXTENSION_NAME } as Extension] }
        : undefined
    const sdkThinking = asSdkThinkingLevel(thinkingLevel)
    const agentChange: AgentChange = {
      model: { provider: resolvedModel.provider, modelId: resolvedModel.modelId },
      cwd: target.childCwd,
      ...(sdkThinking !== undefined ? { thinkingLevel: sdkThinking } : request.fork === true ? { thinkingLevel: null } : {}),
      ...(extensionsChange !== undefined ? { extensions: extensionsChange } : {}),
    }
    let conv: Conversation
    let forkedFrom: ConversationForkSource | undefined
    if (request.fork === true) {
      const parentConv = await getSdkConversation(deps.harness, request.parentConversationId, bg)
      if (!parentConv) throw new HelmxError('not_found', `Parent conversation not found: ${request.parentConversationId}`, 404, { parentConversationId: request.parentConversationId })
      const anchorEntryId = await (deps.resolveForkAnchor ? deps.resolveForkAnchor(request.parentConversationId) : resolveCleanForkAnchor(deps.harness, request.parentConversationId))
      forkedFrom = { conversationId: request.parentConversationId, ...(Number.isSafeInteger(anchorEntryId) && anchorEntryId > 0 ? { entryId: anchorEntryId } : {}) }
      if (extension) deps.installChildExtension(extension)
      deps.assertNodeAccess(target.nodeId, 'run', request.parentConversationId)
      conv = await parentConv.fork(asEntryId(anchorEntryId), { ownership: { kind: 'ownerless' }, agent: agentChange }, bg)
    } else {
      if (extension) deps.installChildExtension(extension)
      deps.assertNodeAccess(target.nodeId, 'run', request.parentConversationId)
      conv = await deps.harness.createConversation({ ownership: { kind: 'ownerless' }, agent: agentChange }, bg)
    }
    childId = Number(conv.id)
    claimSpawnConversation(deps.harness, childId)
    execution.childId = childId
    await deps.registerChildConversation({
      childId,
      parentId: request.parentConversationId,
      profileId,
      childCwd: target.childCwd,
      modelMirror: createModelRef,
      tags: [],
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      nodeId: target.nodeId,
      ...(thinkingLevelOverride !== undefined ? { thinkingLevelOverride } : {}),
      title: normalizeSpawnTitle(request.title, childId, deps.redact),
      ...(forkedFrom !== undefined ? { forkedFrom } : {}),
    })
    if (request.agentId) deps.agentSessions.set(request.agentId, childId)
    request.onResolved?.({ nodeId: target.nodeId, conversationId: childId, effectiveCwd: target.childCwd })
  } else {
    childId = resume.childId
    notifyResumeResolved(deps, request, childId, target)
  }

  const conversation = await getSdkConversation(deps.harness, childId, bg)
  if (!conversation) throw new HelmxError('not_found', `Child conversation not found: ${childId}`, 404)
  if (resume.isResume && structured) {
    const ext = buildStructuredOutputExtension(structured.sessions)
    deps.installChildExtension(ext)
    assertChildExecutionAllowed(deps, childId)
    await conversation.configure({ extensions: { add: [ext] } }, bg)
  }
  return await runChildTurn(deps, request, conversation, childId, structured, target.childCwd)
}

async function runChildTurn(
  deps: NativeSpawnDeps,
  request: AgentSpawnRequest,
  conversation: NonNullable<Awaited<ReturnType<Harness['conversation']>>>,
  childId: number,
  structured: PreparedStructuredOutput | undefined,
  gateCwd: string,
): Promise<unknown> {
  if (structured) structured.sessions.set(childId, structured.session)
  const abortChildTurn = (): Promise<void> =>
    deps.abortChildConversationGuarded ? deps.abortChildConversationGuarded(childId) : Promise.resolve(conversation.abort(bg)).then(() => undefined)
  let abortError: HelmxError | undefined
  let releaseOnGuardRefusal: ((err: HelmxError) => void) | undefined
  const onAbort = () => {
    abortError = new HelmxError('aborted', 'Subagent execution was cancelled (request.signal aborted)', 499, { conversationId: childId })
    void abortChildTurn().then(
      () => {},
      (guardErr: unknown) => {
        const msg = deps.redact(errorMessageOf(guardErr))
        abortError = new HelmxError('aborted', `Subagent execution was cancelled; child conversation ${childId} is guard-protected and was not aborted (${msg})`, 499, { conversationId: childId })
        process.stderr.write(`[helmx] child conversation ${childId} abort refused/failed: ${msg}\n`)
        releaseOnGuardRefusal?.(abortError)
      },
    )
  }
  request.signal?.addEventListener('abort', onAbort, { once: true })
  const guardRefusal = new Promise<never>((_, reject) => { releaseOnGuardRefusal = reject })
  try {
    if (request.signal?.aborted) {
      await abortChildTurn().catch((err: unknown) => {
        process.stderr.write(`[helmx] child conversation ${childId} startup abort refused/failed: ${deps.redact(errorMessageOf(err))}\n`)
      })
      throw new HelmxError('aborted', 'Subagent execution cancelled during startup', 499, { conversationId: childId })
    }
    const turn = driveTurn(deps, request, conversation, childId, structured, gateCwd)
    void turn.catch(() => {})
    return await Promise.race([turn, guardRefusal])
  } catch (error) {
    if (abortError !== undefined && error !== abortError) throw abortError
    throw error
  } finally {
    request.signal?.removeEventListener('abort', onAbort)
    if (structured && structured.sessions.get(childId) === structured.session) structured.sessions.delete(childId)
  }
}

async function submitChildInput(
  deps: NativeSpawnDeps,
  conversation: NonNullable<Awaited<ReturnType<Harness['conversation']>>>,
  childId: number,
  opts: { text: string; content: PromptContent; whenBusy: WhenBusy; requestId?: string; attachments?: ConversationAttachmentRef[] },
): Promise<Submission> {
  return deps.withChildMutationGate(childId, async () => {
    const check = () => assertChildExecutionAllowed(deps, childId)
    check()
    const { submission } = await submitDurableInput({
      harness: deps.harness,
      conversation,
      conversationId: childId,
      content: opts.content,
      input: {
        id: opts.requestId ?? randomUUID(),
        text: opts.text,
        origin: 'agent',
        whenBusy: opts.whenBusy,
        createdAt: Date.now(),
        ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      },
      tracker: deps.tracker,
      assertMutationGuard: check,
    })
    return submission
  })
}

async function driveTurn(
  deps: NativeSpawnDeps,
  request: AgentSpawnRequest,
  conversation: NonNullable<Awaited<ReturnType<Harness['conversation']>>>,
  childId: number,
  structured: PreparedStructuredOutput | undefined,
  gateCwd: string,
): Promise<unknown> {
  const safePrompt = deps.redact ? deps.redact(request.prompt) : request.prompt
  const effectivePrompt = deps.contentProtection?.()?.capture(childId, safePrompt) ?? safePrompt
  const contractSuffix = structured
    ? `<structured_output_contract>\nAfter finishing your answer, call the register_structured_output tool to submit your final structured result (the output parameter must satisfy the JSON Schema below).\nSchema: ${JSON.stringify(structured.session.schema)}\n</structured_output_contract>`
    : undefined

  let content: PromptContent
  let attachments: ConversationAttachmentRef[] | undefined
  if (request.attachments?.length && deps.buildAttachmentsForPrompt) {
    const built = await deps.buildAttachmentsForPrompt(effectivePrompt, contractSuffix !== undefined ? { suffixText: contractSuffix } : undefined)
    content = built.content
    attachments = built.attachments
  } else {
    content = contractSuffix !== undefined ? (effectivePrompt.length > 0 ? `${effectivePrompt}\n\n${contractSuffix}` : contractSuffix) : effectivePrompt
  }

  const submission = await submitChildInput(deps, conversation, childId, {
    text: effectivePrompt,
    content,
    whenBusy: request.reattach !== undefined ? 'followUp' : 'steer',
    ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
  })
  const settled = await submission.wait(bg)
  assertNotUnanswered(settled, childId, deps.redact)

  const resolveTurnText = async (s: typeof settled): Promise<string | undefined> => {
    if (typeof conversation.entries === 'function' && s.type === 'input' && s.status === 'done' && s.answer !== undefined) {
      return await readSubmissionAssistantText(conversation, s, { redact: deps.redact })
    }
    const fallback = await deps.getLastAssistantText(childId)
    return fallback === undefined ? undefined : (deps.redact ? deps.redact(fallback) : fallback)
  }

  if (structured) {
    const tryAccept = async (turnSettled: typeof settled): Promise<{ ok: true; value: unknown } | { ok: false; lastText: string; raw: string }> => {
      if (structured.session.accepted !== undefined) return { ok: true, value: structured.session.accepted }
      if (turnSettled.type === 'input' && turnSettled.entry !== undefined) {
        const rec = await recoverAcceptedStructuredOutput(conversation, structured.session.schema, turnSettled.entry, turnSettled.answer)
        if (rec.found) { structured.session.accepted = rec.value; return { ok: true, value: rec.value } }
      }
      const text = (await resolveTurnText(turnSettled)) ?? ''
      const parsed = parseSchemaCandidate(text, structured.session.schema)
      return parsed.ok ? { ok: true, value: parsed.value } : { ok: false, lastText: text, raw: parsed.raw }
    }

    const firstTry = await tryAccept(settled)
    if (firstTry.ok) { await settleGate(deps, request, gateCwd, childId); return firstTry.value }

    const healPrompt =
      `Your previous response did not submit the result via the register_structured_output tool. Please call ` +
      `register_structured_output immediately with an output parameter containing valid JSON matching the Schema below.\nSchema: ${JSON.stringify(structured.session.schema)}`
    const heal = await submitChildInput(deps, conversation, childId, {
      text: healPrompt,
      content: healPrompt,
      whenBusy: 'steer',
      ...(request.requestId !== undefined ? { requestId: `${request.requestId}:schema-heal` } : {}),
    })
    const healSettled = await heal.wait(bg)
    assertNotUnanswered(healSettled, childId, deps.redact)
    const secondTry = await tryAccept(healSettled)
    if (secondTry.ok) { await settleGate(deps, request, gateCwd, childId); return secondTry.value }
    throw new HelmxError(
      'schema_validation_failed',
      `Subagent (conversation ${childId}) failed Schema validation twice; final output starts with: ${(secondTry.raw || secondTry.lastText).slice(0, 200)}`,
      502,
      { conversationId: childId, lastText: secondTry.lastText.slice(0, 1000) },
    )
  }

  await settleGate(deps, request, gateCwd, childId)
  const text = await resolveTurnText(settled)
  if (!text) throw new HelmxError('subagent_failed', `Subagent (conversation ${childId}) completed without text output`, 502, { conversationId: childId })
  return text
}

function assertNotUnanswered(settled: { status: string; reason?: string; detail?: unknown }, childId: number, redact?: (text: string) => string): void {
  if (settled.status !== 'unanswered') return
  if (settled.reason === 'aborted') {
    throw new HelmxError('aborted', `Subagent (conversation ${childId}) turn was aborted`, 499, { conversationId: childId, reason: settled.reason })
  }
  const detail = typeof settled.detail === 'string' ? settled.detail : undefined
  const quota = settled.reason === 'model_error' && isModelQuotaExhausted(detail)
  const message = detail !== undefined ? `: ${(redact?.(detail) ?? detail).slice(0, 2000)}` : ''
  throw new HelmxError(quota ? 'model_quota_exhausted' : 'subagent_failed', `Subagent (conversation ${childId}) turn did not complete: ${settled.reason}${message}`, quota ? 429 : 502, { conversationId: childId, reason: settled.reason })
}

async function settleGate(deps: NativeSpawnDeps, request: AgentSpawnRequest, cwd: string, childId: number): Promise<void> {
  if (!request.gate) return
  const gate = await runGate(deps, request.gate, {
    cwd,
    conversationId: childId,
    signal: request.signal,
    ...(request.gateTimeoutMs !== undefined ? { timeoutMs: request.gateTimeoutMs } : {}),
  })
  request.onGateResult?.({ ok: gate.ok, output: gate.output, exitCode: gate.exitCode, timedOut: gate.timedOut })
  if (!gate.ok) {
    const label = gate.timedOut ? 'timed out and was forcibly terminated' : `exitCode=${gate.exitCode}`
    throw new HelmxError('gate_failed', `Verification command failed (${label}): ${request.gate}\n${gate.output.slice(-2000)}`, 502, {
      exitCode: gate.exitCode,
      timedOut: gate.timedOut,
      output: gate.output.slice(-4000),
    })
  }
}
