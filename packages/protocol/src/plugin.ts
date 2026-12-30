/** Strongly-typed plugin contract (`definePlugin(ctx)`): 4 lifecycle hooks, actions, tools, services, UI, and host runtime API. */
import type { Provider } from '@earendil-works/pi-ai'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import type { Duplex } from 'node:stream'
import type { TSchema } from 'typebox'
import type { ArtifactMetadata } from './artifact.js'
import type { AskResponse, AskCreateSpec, AskResult, AskSpec, AskStatus } from './ask.js'
import type {
  ModelCatalog,
  ModelExecutionMode,
  ModelProvidersRefreshResult,
  ModelTierSpec,
  PluginProviderTurnTraceOptions,
  Profile,
  PromptTemplate,
  SkillScopeTarget,
  SkillSummary,
} from './assets.js'
import type {
  ConversationDetail,
  ConversationDetailOptions,
  ConversationEntry,
  ConversationForkOptions,
  ConversationInit,
  ConversationInput,
  ConversationInputAdmission,
  ConversationInputResult,
  ConversationSubmissionAccepted,
  ConversationListFilter,
  ConversationOwnership,
  ConversationPatch,
  ConversationSubmissionInfo,
  ConversationSummary,
  InputOrigin,
  ModelThinkingLevel,
  TurnSettledPayload,
  WhenBusy,
  WhenPendingAsk,
} from './conversation.js'
import type { ContextReference } from './context-reference.js'
import type { ActionPin, ReceiptRead, ResourceDelegation, ResourceOperation, ResourceRef, ResourceTick } from './resource-contract.js'
import type { ProcessTokenScope, ScopedProcessTokenHandle } from './core-ops/types.js'
import type {
  EnvExecRequest,
  EnvExecResponse,
  EnvScanTreeOptions,
  EnvScanTreeResult,
  NodeInfo,
  NodePathUsage,
  NodeTunnelTarget,
  OpenPipeProcessInput,
} from './env-rpc.js'
import type { HostEventEmitPayload, HostEventMap } from './events.js'
import type { ConversationSearchOptions, ConversationSearchResponse, ConversationWithdrawResponse } from './http.js'
import type { ExecutionText, LocalizedText } from './locale.js'
import type { AgentNamespacedMeta } from './meta.js'
import type { PipeProcessHandle } from './pipe-process.js'
import type { BuildPluginStandaloneBundleOptions, BuildPluginStandaloneBundleResult } from './plugin-build.js'
import type {
  ActionManifest,
  AgentExecutionInfo,
  AgentGateResult,
  ExternalTriggerEnvelope,
  GuardedMutationExpectation,
  HookName,
  JsonSchema,
  MaybePromise,
  PluginDocOptions,
  PluginSessionDocOptions,
  PluginDoctorReport,
  PluginHumanChannelInfo,
  PluginInUseItem,
  PluginPackageRecord,
  PluginRouteMethod,
  PluginSummary,
  PluginToolTextBlock,
} from './plugin-dto.js'
import type { PluginManifestTool } from './plugin-manifest.js'
import type { HelmxHostReadOnlyGitHistoryApi, ScopedFsTarget, ScopedNodeFs, TargetPathRef } from './scoped-fs.js'
import type { ClientComponentRef, PluginUiContribution, PluginUiRegistry } from './ui.js'

export * from './plugin-dto.js'

export interface InputHookPayload {
  conversationId: number
  input: ConversationInput
}

export const TURN_CONTEXT_MAX_ITEMS = 16
export const TURN_CONTEXT_MAX_BYTES = 16 * 1024

export interface BeforeTurnHookPayload {
  conversation: ConversationSummary
  inputs: ConversationInput[]
  tools: PluginToolSpec[]
  sections: Array<{ id: string; text: string }>
  /** Request-only context before the latest input. Up to 16 items, 128 chars per id and 16 KiB of text in total. */
  dynamicContext?: Array<{ id: string; text: string }>
  messages: Array<Record<string, unknown>>
}

export interface AgentSpawnRequest {
  parentConversationId: number
  parentToolCallId?: string
  prompt: string
  title?: string
  agentId?: string
  agentType?: string
  model?: string
  effort?: string
  isolation?: string
  onResolved?: (info: AgentExecutionInfo) => void
  onGateResult?: (result: AgentGateResult) => void
  meta?: AgentNamespacedMeta
  nodeId?: string
  cwd?: string
  schema?: JsonSchema
  gate?: string
  gateTimeoutMs?: number
  resume?: string
  requestId?: string
  reattach?: { conversationId: number; effectiveCwd?: string }
  fork?: boolean
  attachments?: string[]
  signal?: AbortSignal
}

export interface HookPayloadMap {
  input: InputHookPayload
  before_turn: BeforeTurnHookPayload
  agent_spawn: AgentSpawnRequest
  turn_settled: TurnSettledPayload
}

export type HookResult<TPayload, TResult = unknown> =
  | { action: 'continue' }
  | { action: 'transform'; value: TPayload }
  | { action: 'handled'; result?: TResult }
  | { action: 'block'; reason: string }

export type HookHandler<K extends HookName> = K extends 'agent_spawn'
  ? (payload: HookPayloadMap[K], next: (request: AgentSpawnRequest) => Promise<unknown>) => MaybePromise<HookResult<HookPayloadMap[K]> | void> | Promise<unknown>
  : (payload: HookPayloadMap[K]) => MaybePromise<HookResult<HookPayloadMap[K]> | void>

export type InputHookHandler = HookHandler<'input'>
export type BeforeTurnHookHandler = HookHandler<'before_turn'>
export type AgentSpawnHookHandler = HookHandler<'agent_spawn'>
export type TurnSettledHookHandler = HookHandler<'turn_settled'>

export interface HookOptions {
  priority?: number
}

export interface PluginHookRegistry {
  onInput(fn: InputHookHandler, opts?: HookOptions): void
  onBeforeTurn(fn: BeforeTurnHookHandler, opts?: HookOptions): void
  onAgentSpawn(fn: AgentSpawnHookHandler, opts?: HookOptions): void
  onTurnSettled(fn: TurnSettledHookHandler, opts?: HookOptions): void
}

interface PluginTurnContext {
  /** Host-stamped active inputs for model calls. Excludes queued drafts, message bodies and metadata. */
  readonly turnInputs?: ReadonlyArray<{ id: string; origin: InputOrigin; references?: readonly ContextReference[] }>
  /** Request a public final reply. An optional guard rechecks eligibility immediately before persistence. */
  readonly publishTurnReply?: (guard?: QuietReplyGuard) => void
  /** Only references from human inputs in the active turn. */
  readonly turnReferences?: ReadonlyArray<ContextReference>
}

export interface PluginActionContext extends PluginTurnContext {
  readonly expectedContract?: ActionPin
  readonly expectedTarget?: string
  readonly delegation?: ResourceDelegation
  /** Trusted journal sink. This hook records a completed action before checking result disclosure. */
  readonly onCommitted?: (result: unknown, reads: readonly ReceiptRead[]) => Promise<void>
  /** For prepareAction only. Recheck result disclosure without admitting execution. */
  readonly readResult?: boolean
  readonly assertResourceAccess?: (chain: readonly ResourceRef[], tick: ResourceTick) => void
  /** Request-local binary parts. Never persisted in the JSON action input. */
  readonly files?: readonly { name: string; mimeType: string; bytes: Uint8Array }[]
  conversationId?: number
  signal?: AbortSignal
  readonly callerPluginId?: string
  readonly callId?: string
  readonly authKind?: 'user' | 'process'
  readonly callerPrincipal?: string
}

export interface PluginActionToolSpec<TIn = unknown, TOut = unknown> {
  name?: string
  description?: ExecutionText
  replay?: 'safe' | 'unsafe'
  formatOutput?(input: TIn, output: TOut): string | PluginToolTextBlock[]
}

export interface PluginActionSpec<TIn, TOut> extends Omit<ActionManifest, 'pluginId' | 'toolName' | 'exposeAsTool' | 'contract' | 'resource'> {
  readonly contractVersion?: number
  readonly resource?: ResourceOperation & {
    resolve(input: TIn, context: PluginActionContext): readonly ResourceRef[]
    /** Position-based identities must reject stale ownership or location before disclosing a receipt. */
    assertCurrent?(resources: readonly ResourceRef[]): void
  }
  exposeAsTool?: boolean | PluginActionToolSpec<NoInfer<TIn>, NoInfer<TOut>>
  /** Also send the projection to authorized MCP clients in the result's _meta field. */
  sharePresentationMetaWithMcp?: boolean
  projectPresentationMeta?(input: NoInfer<TIn>, output: NoInfer<TOut>): Record<string, unknown> | undefined
  handler(input: TIn, context: PluginActionContext): MaybePromise<TOut>
}

export interface PluginToolAbortFallback {
  output?: string | Array<PluginToolTextBlock>
  presentationMeta?: Record<string, unknown>
}

export interface PluginToolContext extends PluginTurnContext {
  conversationId: number
  callId?: string
  signal?: AbortSignal
  setAbortFallback?(fallback: PluginToolAbortFallback | undefined): void
  /** Append a progress chunk. The final result is returned separately by execute. */
  onUpdate?(partial: { output: string | Array<{ type: 'text'; text: string }>; isError?: boolean }): void
}

export interface PluginToolSpec<TIn = Record<string, unknown>> extends Omit<PluginManifestTool, 'sourceKind' | 'qualifiedId'> {
  execute(input: TIn, context: PluginToolContext): MaybePromise<unknown>
}

export interface PluginDocHandle<T> {
  get(): T
  set(value: T): void
  update(fn: (current: T) => T): void
  flush(): Promise<void>
}

export interface PluginSessionDocHandle<TState = unknown> {
  get(conversationId: number): TState
  set(conversationId: number, value: TState): void
  update(conversationId: number, fn: (current: TState) => TState): void
  delete(conversationId: number): void
  listConversationIds(): number[]
  flush(): Promise<void>
}

export interface EncryptedPluginSessionDocHandle<TState> extends PluginSessionDocHandle<TState> {
  /** The current private context, updated synchronously when a reset becomes visible. */
  contextId(conversationId: number): number
  /** Stage private state for the reset carrying this exact handoff. */
  stageReset(conversationId: number, handoff: string, value: TState): void
}

export interface PluginServiceSpec {
  id: string
  prepare?(): MaybePromise<void>
  start(): MaybePromise<void>
  stop(): MaybePromise<void>
  liveTasks?(): string[]
  reconcile?(): MaybePromise<void>
  reconcileAfter?: readonly string[]
  inUse?(): MaybePromise<PluginInUseItem[]>
  nodeBusyReason?(nodeId: string): string | undefined
  recoveryNodeIds?(): Iterable<string>
}

export interface ProvidedCapability<T = unknown> {
  readonly pluginId: string
  readonly impl: T
}

/** A public conclusion for a successful quiet turn without an explicit model reply. */
export const QUIET_REPLY_CAPABILITY_ID = 'helmx.quiet-reply' as const
export type QuietReplyInputs = readonly Pick<ConversationInput, 'id' | 'meta'>[]
export type QuietReplySource = NonNullable<ConversationEntry['replySource']>
export type QuietReplyGuard = (inputs: QuietReplyInputs) => boolean
export interface QuietReplyCapability {
  /** Public attribution for this answer. Include only references the reviewer actually chose to publish. */
  source?(inputs: QuietReplyInputs): QuietReplySource | undefined
  /** Recheck a durable request to publish the model's final text, including on continuation. */
  publish?(conversationId: number, inputs: QuietReplyInputs): boolean
  resolve(conversationId: number, inputs: QuietReplyInputs): string | undefined
}

export interface ToolNamesCapability {
  readonly toolNames: readonly string[]
}
export const DISPATCH_TOOLS_CAPABILITY_ID = 'helmx.dispatch-tools' as const
export interface DispatchToolsCapability extends ToolNamesCapability {
  /** Per-tool hints for choosing a role. A provider may also expose tools without a role selector. */
  readonly roleTargets?: Readonly<Record<string, { parameter: string; purpose: string }>>
}
/** Interactive prompts and persistent task UI, including action-backed tool aliases. */
export const INTERACTION_TOOLS_CAPABILITY_ID = 'helmx.interaction-tools' as const

/** A synchronous restriction on the caller's model tools and actions. Resolve anew at admission. */
export const CONVERSATION_TOOL_POLICY_CAPABILITY_ID = 'helmx.conversation-tool-policy' as const
export interface ConversationToolPolicy {
  allowsTool(name: string): boolean
  readonly readOnlyActions: boolean
}
export interface ConversationToolPolicyCapability {
  /** Also evaluated when projecting summaries. Use local membership only, without reading the summary. */
  appliesTo(conversationId: number): boolean
  resolve(conversationId: number): ConversationToolPolicy
}

export function resolveConversationToolPolicy(
  providers: readonly ProvidedCapability<ConversationToolPolicyCapability>[], conversationId: number,
): ConversationToolPolicy | undefined {
  const policies = providers.filter(p => p.impl.appliesTo(conversationId)).map(p => p.impl.resolve(conversationId))
  if (policies.length === 0) return
  return {
    allowsTool: name => policies.every(p => p.allowsTool(name)),
    readOnlyActions: policies.some(p => p.readOnlyActions),
  }
}

export const MODEL_TIERS_CAPABILITY_ID = 'helmx.model-tiers' as const
export interface ModelTiersCapability {
  getTiers(): Readonly<Record<string, ModelTierSpec>>
  onChanged?(listener: () => MaybePromise<void>): (() => void) | void
}

export const CONVERSATION_ACTION_GUARD_CAPABILITY_ID = 'helmx.conversation-action-guard' as const
export interface ConversationActionGuardCapability {
  assertActionAllowed(input: {
    conversationId: number
    pluginId: string
    actionId: string
    idempotent: boolean
    surface: 'run_action' | 'plugin'
  }): void
}

/** Root creation and root forks share one owner. Children inherit their execution root's scope. */
export const CONVERSATION_INITIALIZER_CAPABILITY_ID = 'helmx.conversation-initializer' as const
export interface ConversationInitializerCapability {
  readonly defaultGroupId: string
  resolve(input: { init: ConversationInit; sourceConversationId?: number }): {
    profileId?: string
    nodeId?: string
    cwd?: string
    membership: { name: string; value: Record<string, unknown> }
    /** Recheck and reserve synchronously after SDK allocation. The host calls the returned function once, even on failure. */
    reserve(conversationId: number): (committed: boolean) => void
  }
}

export const FORK_CWD_RESOLVER_CAPABILITY_ID = 'helmx.fork-cwd-resolver' as const
export interface ForkCwdResolverCapability {
  resolveForkCwd(input: { sourceConversationId: number; nodeId: string; cwd: string }): string | undefined
}

export interface PluginKvListOptions {
  prefix?: string
  limit?: number
  cursor?: string
}

export interface PluginKvEntry<T = unknown> {
  key: string
  value: T
  updatedAt: number
}

export interface PluginKvListResult<T = unknown> {
  items: Array<PluginKvEntry<T>>
  nextCursor?: string
}

export interface PluginKvHandle<T = unknown> {
  get(key: string): T | undefined
  set(key: string, value: T): void
  delete(key: string): boolean
  list(opts?: PluginKvListOptions): PluginKvListResult<T>
  clear(): void
  flush(): Promise<void>
}

export interface PluginRouteContext {
  readonly params: Readonly<Record<string, string>>
}

export interface PluginRouteSpec {
  method: PluginRouteMethod
  path: string
  public?: boolean
  handler(req: Request, ctx: PluginRouteContext): MaybePromise<Response>
}

export interface PluginChannelAuthContext {
  readonly authKind: 'user' | 'process'
}

export interface PluginChannelConnection {
  send(data: string | Uint8Array): void
  onMessage(listener: (data: string | Uint8Array) => void): () => void
  onClose(listener: (code: number, reason: string) => void): () => void
  close(code?: number, reason?: string): void
  bufferedAmount(): number
}

export interface PluginChannelSpec<TScope = unknown> {
  id: string
  maxPayloadBytes?: number
  authorizeTicket(rawScope: unknown, authCtx: PluginChannelAuthContext): MaybePromise<TScope>
  onConnect(conn: PluginChannelConnection, grantedScope: TScope): MaybePromise<void>
}

export interface PluginSkillAsset {
  id: string
  skillMd: string
  references: Record<string, string>
}

export interface HelmxHostProfilesPort {
  list(): Promise<Profile[]>
  get(id: string): Promise<Profile | undefined>
  getSystem(id: string): Promise<string>
  save(profile: Profile): Promise<Profile>
  directory(id: string): Promise<string>
}

export interface HostSkillReadOptions {
  conversationId?: number
  nodeId?: string
  cwd?: string
  profileId?: string
}

export interface HelmxHostSkillsPort {
  list(): Promise<SkillSummary[]>
  readFile(skillId: string, path?: string, options?: HostSkillReadOptions): Promise<string>
  ensureSkill(asset: PluginSkillAsset): Promise<void>
}

export interface HelmxHostSecretsPort {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
  addRedaction(value: string): () => void
}

export interface HelmxHostNodeIpcPort {
  isOnline(nodeId: string): boolean
  getNodeHubUrl?(nodeId: string): string | undefined
  nodePlatform?(nodeId: string): string | undefined
  listNodes?(): NodeInfo[]
}

export interface HelmxHostOpenTunnelPort {
  (nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal): Promise<Duplex>
}

export interface HelmxHostOpenPipeProcessPort {
  (nodeId: string, input: OpenPipeProcessInput, signal?: AbortSignal): Promise<PipeProcessHandle>
}

export interface PluginProviderOptions {
  readonly executionMode?: ModelExecutionMode
  readonly disableAutoCompaction?: boolean
  readonly statelessCompletionErrorCode?: string
  readonly turnTrace?: PluginProviderTurnTraceOptions
}

export type TurnSteerContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }

export interface QueuedTurnSteer {
  readonly submissionId: number
  readonly content: string | ReadonlyArray<TurnSteerContentBlock>
  readonly text: string
  readonly origin: InputOrigin
  readonly createdAt: number
}

export interface ConsumedTurnSteer extends QueuedTurnSteer {
  readonly entryId: number
  readonly timestamp: number
}

export interface TurnRequestContext {
  readonly conversationId: number
  readonly taskId: number
  readonly attempt: number
  readonly nodeId: string
  readonly cwd: string
  readonly profileId: string
  readonly parentConversationId?: number
  readonly ownedBy: ConversationOwnership
  readonly onSteerAvailable?: (listener: () => void) => () => void
  readonly peekQueuedSteers?: () => readonly QueuedTurnSteer[]
  readonly consumeQueuedSteers?: (submissionIds?: readonly number[]) => Promise<readonly ConsumedTurnSteer[]>
}

export interface HelmxHostCoreApi {
  readonly isClosing: boolean
  redact(text: string): string
  completeText(input: {
    conversationId?: number
    model?: string
    /** 'default' resolves Helmx thinking defaults. Omitting this leaves the provider reasoning option unset. */
    thinkingLevel?: ModelThinkingLevel | 'default'
    systemPrompt: string
    text: string
    maxTokens?: number
    signal?: AbortSignal
  }): Promise<string>
  refreshModels(options?: { providers?: string[]; allowNetwork?: boolean; force?: boolean }): Promise<ModelProvidersRefreshResult>
  listModels(): Promise<ModelCatalog>
  onEvent<K extends keyof HostEventMap>(type: K, listener: (payload: HostEventMap[K]) => MaybePromise<void>): () => void
  onEvent(type: string, listener: (payload: unknown) => MaybePromise<void>): () => void
  emitEvent<K extends keyof HostEventMap>(type: K, payload: HostEventEmitPayload<K>, options?: { broadcast?: boolean }): MaybePromise<void>
  emitEvent(type: string, payload: unknown, options?: { broadcast?: boolean }): MaybePromise<void>
  issueScopedProcessToken(scope: ProcessTokenScope): ScopedProcessTokenHandle
  resolveTurnRequest(signal?: AbortSignal): TurnRequestContext | undefined
}

export interface HelmxHostTriggerApi {
  dispatchTrigger(event: ExternalTriggerEnvelope): Promise<void>
}

interface PluginInputContent {
  attachments?: string[]
  references?: ContextReference[]
  model?: string
  thinkingLevel?: string
}

export interface HelmxAgentReportOptions extends PluginInputContent {
  /** Leave an untitled conversation available for naming by its next ordinary input. */
  preserveTitle?: boolean
  /** Synchronously recheck a live route after hooks, before admitting a new report. Never serialized. */
  assertBeforeCommit?: () => undefined
  /** Private wake-up with isolated queuing. Only a published reply is visible. */
  quiet?: boolean
  /** Suppress unread and completion alerts for internal-only turns without hiding activity or changing admission. */
  quietCompletion?: boolean
  requestId: string
  whenBusy?: WhenBusy
  whenPendingAsk?: 'reject'
  /** Checked for new submissions only. An accepted requestId remains idempotent. */
  expectedStateSeq?: number
  meta: { renderer: string; [key: string]: unknown }
}

export type HumanChannelSpec = PluginHumanChannelInfo

export interface HumanChannelSubmitOptions {
  whenBusy?: WhenBusy
  whenPendingAsk?: WhenPendingAsk
  attachments?: string[]
  requestId?: string
  model?: string
  thinkingLevel?: string
  externalMessageId?: string
  externalThreadId?: string
  senderName?: string
  meta?: Record<string, unknown>
}

export interface HumanChannelListAsksOptions {
  includeDescendants?: boolean
}

export interface HumanChannelHandle {
  submitInput(conversationId: number, text: string, opts?: HumanChannelSubmitOptions): Promise<ConversationInputAdmission>
  waitForInput(conversationId: number, submissionId: number, signal?: AbortSignal): Promise<ConversationInputResult>
  withdrawQueuedInput(conversationId: number, opts: { submissionId: number }): Promise<ConversationWithdrawResponse>
  continueConversation(conversationId: number): Promise<ConversationSubmissionAccepted>
  abortConversation(conversationId: number): Promise<void>
  resetConversation(conversationId: number, opts?: { handoff?: string }): Promise<ConversationSummary>
  compactConversation(conversationId: number, opts?: { instructions?: string }): Promise<{ taskId: number; conversation: ConversationSummary }>
  createConversation(init?: Omit<ConversationInit, 'ownedBy'>): Promise<ConversationSummary>
  forkConversation(id: number, opts?: Pick<ConversationForkOptions, 'entryId' | 'title'>): Promise<ConversationSummary>
  updateConversation(conversationId: number, patch: ConversationPatch): Promise<ConversationSummary>
  listAsks(conversationId: number, status?: AskStatus, opts?: HumanChannelListAsksOptions): AskSpec[]
  /** Rejects with ask_state_conflict when the supplied sequence is stale or the request is superseded by a state advance. */
  answerAsk(conversationId: number, askId: string, response: AskResponse): Promise<void>
}

export type ConversationVisit = {
  /** Refuse a partial subtree before delivering any edges for a move or deletion. */
  requireCompleteTrees?: readonly number[]
  /** Execution edges only, descending by child ID. */
  parent(id: number, parentConversationId: number): false | void
} | (Pick<ConversationListFilter, 'sort' | 'level' | 'profileId' | 'ownedBy' | 'tag' | 'parentConversationId'> & {
  /** A retention or reconciliation scan must not confuse hidden records with missing ones. */
  requireComplete?: true
  /** Exclusive position in descending (sort value, id) order. */
  after?: { value: number; id: number }
  visit(row: Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId' | 'ownedBy' | 'tags' | 'title' | 'profileId' | 'cwd' | 'createdAt' | 'updatedAt'>): false | void
})

export interface HelmxHostConversationApi {
  /** Wait for this exact submission. Aborting the wait does not cancel execution. */
  waitForInput(conversationId: number, submissionId: number, signal?: AbortSignal): Promise<ConversationInputResult>
  deliverAgentReport(conversationId: number, text: string, opts: HelmxAgentReportOptions): Promise<void>
  /** Submit as an agent. Human input is submitted through a registered human channel. */
  submitInputGuarded(
    conversationId: number,
    text: string,
    opts?: PluginInputContent & {
      whenBusy?: WhenBusy
      whenIdle?: 'reject'
      meta?: Record<string, unknown>
      requestId?: string
    },
    guard?: GuardedMutationExpectation,
  ): Promise<void>
  createConversation(init: ConversationInit): Promise<ConversationSummary>
  forkConversation(id: number, opts?: ConversationForkOptions): Promise<ConversationSummary>
  listConversations(filter?: ConversationListFilter): ConversationSummary[]
  /** Synchronous read-only index walk. Return false to stop. Read live state with getConversation only as needed. */
  visitConversations(options: ConversationVisit): void
  searchConversations(query: string, options?: ConversationSearchOptions): Promise<ConversationSearchResponse>
  getConversation(id: number): ConversationSummary
  /** Includes input admission, pending asks, retained inputs and in-flight turn_settled hooks even when the conversation displays as done. */
  isConversationBusy(id: number): boolean
  getConversationDetail(
    id: number,
    options?: ConversationDetailOptions,
  ): Promise<ConversationDetail>
  getConversationSubmission(id: number, requestId: string): Promise<ConversationSubmissionInfo | undefined>
  updateConversation(id: number, patch: ConversationPatch): Promise<ConversationSummary>
  updateConversationGuarded(id: number, patch: ConversationPatch, guard?: GuardedMutationExpectation): Promise<ConversationSummary>
  setConversationRuntimeModel(
    id: number,
    target: { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } | null,
  ): Promise<ConversationSummary>
  /** Stop one live agent submission only when its input is isolated at commit. */
  abortAgentSubmission(id: number, requestId: string, expectedStateSeq: number): Promise<void>
  abortConversationGuarded(id: number, guard: GuardedMutationExpectation): Promise<void>
  deleteConversationGuarded(id: number, guard?: GuardedMutationExpectation, opts?: { allowActive?: boolean }): Promise<void>
  resetConversationGuarded(id: number, opts?: { handoff?: string }, guard?: GuardedMutationExpectation): Promise<ConversationSummary>
  compactConversationGuarded(
    id: number,
    opts?: { instructions?: string },
    guard?: GuardedMutationExpectation,
  ): Promise<{ taskId: number; conversation: ConversationSummary }>
  getConversationOwnership(id: number): ConversationOwnership
  /** Protect against deletion until release. Exclusive execution reserves input for this plugin's
   * deliverAgentReport and prevents external changes to the run. Validate the expected input ID in onInput. */
  manageConversation(id: number, options?: { exclusive?: boolean }): () => void
  markConversationOwnership(id: number, owner: ConversationOwnership): void
}

export interface HelmxHostAskApi {
  createAsk(spec: AskCreateSpec): Promise<AskResult>
  cancelAsk(askId: string, reason?: 'cancelled' | 'superseded'): Promise<void>
}

export interface HelmxHostAgentApi {
  spawnAgent(request: AgentSpawnRequest): Promise<unknown>
  runGate(
    command: string,
    options?: { cwd?: string; conversationId?: number; nodeId?: string; signal?: AbortSignal; env?: Record<string, string>; gateTimeoutMs?: number },
  ): Promise<{ ok: boolean; output: string; exitCode?: number | null; timedOut?: boolean }>
  execEnv(req: Omit<EnvExecRequest, 'stream'>, opts?: { signal?: AbortSignal }): Promise<EnvExecResponse>
  resolveSpawnTarget(input: {
    parentConversationId: number
    profileId?: string
    requestNodeId?: string
    requestCwd?: string
    fork?: boolean
    /** Top-level targets use the system environment for omitted coordinates. The caller's directory restriction still applies. */
    topLevel?: boolean
    ignoreParentCwdScope?: boolean
  }): Promise<{ nodeId: string; sourceCwd: string; parentCwd: string | undefined }>
  listActiveSpawnExecutions(): AgentExecutionInfo[]
}

export interface PreparedPluginAction {
  idempotent: boolean
  readOnly: boolean
  target?: string
  /** Only trusted built-in journal consumers receive canonical identities. */
  resources?: readonly ResourceRef[]
}

export interface HelmxHostActionApi {
  captureDelegation(): ResourceDelegation
  /** Restore a captured ceiling for the whole callback, including nested host calls. */
  withDelegation<T>(delegation: ResourceDelegation, operation: () => T): T
  /** Check now. Call the returned guard again at commit or disclosure to verify both policy and membership. */
  guardConversationAccess(id: number, tick: ResourceTick, delegation?: ResourceDelegation): () => void
  assertResourceAccess(chain: readonly ResourceRef[], tick: ResourceTick, conversationId?: number, delegation?: ResourceDelegation): void
  assertReceiptAccess(pin: ActionPin, resources: readonly ResourceRef[], target: string | undefined, conversationId?: number, delegation?: ResourceDelegation, reads?: readonly ReceiptRead[]): void
  prepareAction(pluginId: string, actionId: string, input: unknown, context?: PluginActionContext): PreparedPluginAction
  invokeAction(pluginId: string, actionId: string, input: unknown, context?: PluginActionContext): Promise<unknown>
  listActions(): ActionManifest[]
  /** Presence only, even while the owner is inactive. Undefined if durable session storage is unavailable. */
  hasStoredSessionDoc(pluginId: string, name: string, conversationId: number): boolean | undefined
  listPlugins(): PluginSummary[]
  listUi(): PluginUiContribution[]
}

export interface ReadArtifactOptions {
  readonly maxBytes?: number
}

export interface HelmxHostAssetApi {
  readonly profiles: HelmxHostProfilesPort
  readonly skills: HelmxHostSkillsPort
  readonly secrets: HelmxHostSecretsPort
  listArtifacts(conversationId: number): Promise<ArtifactMetadata[]>
  createArtifact(conversationId: number, input: { name: string; bytes: Uint8Array; mimeType?: string }): Promise<ArtifactMetadata>
  readArtifact(conversationId: number, artifactId: string, options?: ReadArtifactOptions): Promise<{ metadata: ArtifactMetadata; bytes: Uint8Array }>
  readonly assetSources: HelmxHostAssetSources
}

export interface HelmxHostAssetSources {
  getHubDataDir(): string
  getStagingRoot(): string
  getInstalledPluginsDir(): string
  resolveLocalSkillDir(skill: SkillSummary, scope: SkillScopeTarget): string | undefined
  listSkills(scope: SkillScopeTarget, conversationId?: number): Promise<SkillSummary[]>
  readRemoteSkillFile(skill: SkillSummary, relPath: string, scope: SkillScopeTarget): Promise<string>
  listTemplates(): Promise<PromptTemplate[]>
  containsSecret(text: string): boolean
  assertWritable(): void
  getRegisteredTiers(): Record<string, ModelTierSpec>
  isModelDisabled(providerId: string, modelId: string): boolean
  getManagedPluginRecord(pluginId: string): PluginPackageRecord | undefined
  resolvePluginSourceDir(pluginId: string): Promise<string | undefined>
  doctorPluginDir(dir: string): Promise<PluginDoctorReport | undefined>
  buildPluginStandaloneBundle(options: BuildPluginStandaloneBundleOptions): Promise<BuildPluginStandaloneBundleResult | undefined>
}

export interface HelmxHostEnvApi {
  readonly nodeIpc: HelmxHostNodeIpcPort
  readonly openTunnel: HelmxHostOpenTunnelPort
  readonly openPipeProcess: HelmxHostOpenPipeProcessPort
  executionEnv(nodeId: string, cwd: string): ExecutionEnv
  withFileLock<T>(path: string, fn: () => Promise<T>, opts?: { signal?: AbortSignal }): Promise<T>
  atomicWriteFile(path: string, content: string): Promise<void>
  withTargetLock<T>(target: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }): Promise<T>
  scanNodeTree(nodeId: string, rootPath: string, opts?: EnvScanTreeOptions, signal?: AbortSignal): Promise<EnvScanTreeResult>
  scopedFs(target: ScopedFsTarget): ScopedNodeFs
  readonly readOnlyGitHistory: HelmxHostReadOnlyGitHistoryApi
  inspectNodePathUsage(input: { nodeId: string; path: string; signal?: AbortSignal }): Promise<NodePathUsage>
}

export interface HelmxHostApi
  extends HelmxHostCoreApi,
    HelmxHostTriggerApi,
    HelmxHostConversationApi,
    HelmxHostAskApi,
    HelmxHostAgentApi,
    HelmxHostActionApi,
    HelmxHostAssetApi,
    HelmxHostEnvApi {}

/** A domain owns one interface version. Its local Action declarations define each required method. */
export interface ResourceInterfaceSpec {
  readonly id: string
  readonly version: number
  readonly methods: Readonly<Record<string, string>>
}

/** Explicitly retain the locator for a journaled contract without exposing its old action. */
export interface ResourceReceiptSpec {
  assertCurrent?(resources: readonly ResourceRef[]): void
  readonly contract: ActionPin
  readonly kind: string
  resolve(input: unknown, context: PluginActionContext): readonly ResourceRef[]
}

/** Synchronous public projection for the reader. Storage and plugin-owned handles remain private to the provider. */
export interface PluginDocProjection<T> {
  project?(value: T, conversationId?: number): T
}

export interface HelmxPluginContext<TConfig = Record<string, unknown>> {
  readonly pluginId: string
  readonly dataDir: string
  getConfig(): TConfig
  configSchema(schema: JsonSchema | TSchema): void
  hook: PluginHookRegistry
  action<TIn, TOut>(spec: PluginActionSpec<TIn, TOut>): void
  resourceInterface(spec: ResourceInterfaceSpec): void
  resourceReceipt(spec: ResourceReceiptSpec): void
  tool<TIn>(spec: PluginToolSpec<TIn>): void
  route(spec: PluginRouteSpec): void
  channel<TScope = unknown>(spec: PluginChannelSpec<TScope>): void
  doc<TState>(name: string, initial: TState, opts?: PluginDocOptions & PluginDocProjection<TState>): PluginDocHandle<TState>
  sessionDoc<TState>(name: string, initial: TState, opts: PluginSessionDocOptions & { encrypted: true }): EncryptedPluginSessionDocHandle<TState>
  sessionDoc<TState>(name: string, initial: TState, opts?: PluginSessionDocOptions & PluginDocProjection<TState>): PluginSessionDocHandle<TState>
  kv<T = unknown>(namespace: string): PluginKvHandle<T>
  provide<T>(capabilityId: string, impl: T): () => void
  consume<T>(capabilityId: string): ReadonlyArray<ProvidedCapability<T>>
  onCapabilityChanged(capabilityId: string, listener: () => void): () => void
  service(spec: PluginServiceSpec): void
  provider(provider: Provider, options?: PluginProviderOptions): void
  ui: PluginUiRegistry
  humanChannel(spec: HumanChannelSpec): HumanChannelHandle
  host: HelmxHostApi
}

export interface PluginDefinition {
  /** Require a working content-protection provider while this plugin is enabled. */
  protectsContent?: true
  /** Initial registration only. Persisted user choices take precedence. */
  enabledByDefault?: false
  id: string
  name?: LocalizedText
  description?: LocalizedText
  icon?: string
  version?: string
  dependencies?: ReadonlyArray<string>
  clientRoot?: string
  prebuiltClientDir?: string
  /** Additional client entry points loaded by a plugin outside a registered UI component. */
  clientEntries?: readonly ClientComponentRef[]
  npmDependencies?: Readonly<Record<string, string>>
  definePlugin(ctx: HelmxPluginContext): MaybePromise<void>
}
