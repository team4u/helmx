import type {
  AskResponse,
  QuietReplyGuard,
  ResourceAccessPort,
  AskSpec,
  AskStatus,
  ConversationInput,
  ConversationForkOptions,
  ConversationInit,
  ConversationInputChannel,
  ConversationInputAdmission,
  ConversationInputResult,
  ConversationSubmissionAccepted,
  ConversationPatch,
  ConversationSummary,
  ConversationWithdrawResponse,
  HelmxAgentReportOptions,
  HelmxHostAgentApi,
  HelmxHostAskApi,
  HelmxHostAssetApi,
  HelmxHostConversationApi,
  HelmxHostCoreApi,
  HelmxHostEnvApi,
  HelmxHostAssetSources,
  HelmxHostNodeIpcPort,
  HelmxHostOpenPipeProcessPort,
  HelmxHostOpenTunnelPort,
  HelmxHostTriggerApi,
  HookName,
  PluginBuildProvider,
  JsonSchema,
  PluginDefinition,
  PluginDiagnosticError,
  PluginHumanChannelInfo,
  PluginProviderOptions,
  PluginServiceSpec,
  PluginSkillAsset,
  WhenBusy,
  WhenPendingAsk,
} from '@helmx/protocol';
import type { Provider } from '@earendil-works/pi-ai';
import type { KernelDiagnosticEmitter } from '../runtime/diagnostics.js';
import type { PluginDocStore, PluginSessionDocStore } from './doc-registry.js';
import type { PluginKvStore } from './kv-registry.js';

export type { PluginDocStore, PluginSessionDocStore } from './doc-registry.js';
export type { PluginKvStore } from './kv-registry.js';

export interface PluginConfigStore {
  get(pluginId: string, schema?: JsonSchema): Record<string, unknown>;
  set(pluginId: string, value: Record<string, unknown>, schema: JsonSchema, assertBeforeCommit?: () => void): Promise<void> | void;
  getEnabled?(pluginId: string): boolean | undefined;
  setEnabled?(pluginId: string, enabled: boolean, assertBeforeCommit?: () => void): Promise<void> | void;
}

export interface PluginProviderPort {
  register(provider: Provider, pluginId: string, options?: PluginProviderOptions): Promise<() => Promise<void>>;
  assertIdle?(pluginId: string): void;
}

export interface PluginHostCoreBackend
  extends Omit<HelmxHostCoreApi, 'isClosing' | 'listModels' | 'issueScopedProcessToken' | 'resolveTurnRequest'>,
    Partial<Pick<HelmxHostCoreApi, 'listModels' | 'issueScopedProcessToken' | 'resolveTurnRequest'>> {
  isClosing(): boolean
}

export type PluginHostTriggerBackend = HelmxHostTriggerApi
export type PluginHostAskBackend = HelmxHostAskApi
export type PluginHostAgentBackend = HelmxHostAgentApi

type PluginHostOptionalConversationPort =
  | 'submitInputGuarded' | 'updateConversationGuarded' | 'getConversationSubmission' | 'searchConversations'
  | 'setConversationRuntimeModel' | 'abortAgentSubmission' | 'abortConversationGuarded' | 'deleteConversationGuarded'
  | 'resetConversationGuarded' | 'compactConversationGuarded'

export interface PluginHostConversationBackend
  extends Omit<HelmxHostConversationApi, 'manageConversation' | 'deliverAgentReport' | 'createConversation' | PluginHostOptionalConversationPort>,
    Partial<Pick<HelmxHostConversationApi, PluginHostOptionalConversationPort>> {
  createConversation(init: ConversationInit, startingOwner?: () => string | undefined): Promise<ConversationSummary>
  manageConversation(id: number, pluginId: string, options?: Parameters<HelmxHostConversationApi['manageConversation']>[1]): () => void
  deliverAgentReport(id: number, text: string, opts: HelmxAgentReportOptions, pluginId: string): Promise<void>
}

export interface PluginHostAssetBackend
  extends Omit<HelmxHostAssetApi, 'skills' | 'secrets' | 'createArtifact' | 'readArtifact' | 'assetSources'>,
    Partial<Pick<HelmxHostAssetApi, 'createArtifact' | 'readArtifact'>> {
  skills: Pick<HelmxHostAssetApi['skills'], 'list' | 'readFile'> & { ensureSkill(asset: PluginSkillAsset, pluginId: string): Promise<void>; forgetManagedOwner?(pluginId: string): void }
  secrets: {
    get(pluginId: string, key: string): Promise<string | undefined>
    set(pluginId: string, key: string, value: string): Promise<void>
    delete(pluginId: string, key: string): Promise<void>
    addRedaction(value: string): () => void
  }
  assetSources?: HelmxHostAssetSources
}

export interface PluginHostEnvBackend
  extends Omit<HelmxHostEnvApi, 'nodeIpc' | 'openTunnel' | 'openPipeProcess' | 'withTargetLock' | 'scanNodeTree' | 'scopedFs' | 'readOnlyGitHistory'>,
    Partial<Pick<HelmxHostEnvApi, 'withTargetLock' | 'scanNodeTree' | 'scopedFs' | 'readOnlyGitHistory'>> {
  nodeIpc?: HelmxHostNodeIpcPort
  openTunnel?: HelmxHostOpenTunnelPort
  openPipeProcess?: HelmxHostOpenPipeProcessPort
}

export interface PluginHostHumanChannelSubmitOptions {
  whenBusy?: WhenBusy; whenPendingAsk?: WhenPendingAsk; attachments?: string[]; requestId?: string
  model?: string; thinkingLevel?: string; meta?: Record<string, unknown>
  channel: ConversationInputChannel; assertBeforeCommit: () => void
}

export interface PluginHostHumanChannelBackend {
  submitInput(conversationId: number, text: string, opts: PluginHostHumanChannelSubmitOptions): Promise<ConversationInputAdmission>;
  waitForInput(conversationId: number, submissionId: number, signal?: AbortSignal): Promise<ConversationInputResult>;
  withdrawQueuedInput(conversationId: number, opts: { submissionId: number }, assertBeforeCommit: () => void): Promise<ConversationWithdrawResponse>;
  continueConversation(conversationId: number, assertBeforeCommit: () => void): Promise<ConversationSubmissionAccepted>;
  abortConversation(conversationId: number, assertBeforeCommit: () => void): Promise<void>;
  resetConversation(conversationId: number, opts: { handoff?: string } | undefined, assertBeforeCommit: () => void): Promise<ConversationSummary>;
  compactConversation(conversationId: number, opts: { instructions?: string } | undefined, assertBeforeCommit: () => void): Promise<{ taskId: number; conversation: ConversationSummary }>;
  createConversation(init: ConversationInit): Promise<ConversationSummary>;
  forkConversation(id: number, opts: Pick<ConversationForkOptions, 'entryId' | 'title' | 'ownedBy'>): Promise<ConversationSummary>;
  updateConversation(conversationId: number, patch: ConversationPatch, assertBeforeCommit: () => void): Promise<ConversationSummary>;
  listAsks(conversationId: number, status?: AskStatus): AskSpec[];
  getAsk(askId: string): AskSpec | undefined;
  answerAsk(askId: string, response: AskResponse): Promise<void>;
}

export interface PluginHostBackend
  extends PluginHostCoreBackend, PluginHostTriggerBackend, PluginHostConversationBackend,
    PluginHostAskBackend, PluginHostAgentBackend, PluginHostAssetBackend, PluginHostEnvBackend {
  readonly resourceAccess: ResourceAccessPort;
  humanChannel?: PluginHostHumanChannelBackend;
}

type PluginHostOptionalFunctionPorts = {
  [K in keyof PluginHostBackend as undefined extends PluginHostBackend[K]
    ? NonNullable<PluginHostBackend[K]> extends (...args: never[]) => unknown
      ? Exclude<K, 'openTunnel' | 'openPipeProcess' | 'withTargetLock' | 'scanNodeTree' | 'scopedFs' | 'issueScopedProcessToken' | 'resolveTurnRequest'>
      : never
    : never]: NonNullable<PluginHostBackend[K]>
}

export type PluginHostOptionalFunctionPort = keyof PluginHostOptionalFunctionPorts
export type PluginHostOptionalFunctionPortCall<K extends PluginHostOptionalFunctionPort> = NonNullable<PluginHostOptionalFunctionPorts[K]>

export interface PluginHostOptions {
  dataDir: string
  currentTurn?: (conversationId: number) => { inputs: readonly ConversationInput[]; publishTurnReply?: (guard?: QuietReplyGuard) => void }
  host: PluginHostBackend
  docs: PluginDocStore
  sessionDocs?: PluginSessionDocStore
  encryption?: import('../platform-ports.js').StorageEncryptionPort
  sessionContextId?: (conversationId: number) => number
  assertMembershipWritable?: (conversationId: number) => void
  kv?: PluginKvStore
  maxKvValueBytes?: number
  channelTicketTtlMs?: number
  channelNow?: () => number
  config?: PluginConfigStore
  providers?: PluginProviderPort
  redactText?: (text: string) => string
  emitDiagnostic?: KernelDiagnosticEmitter
  buildProvider?: PluginBuildProvider
  deferServices?: boolean
}

export interface ServiceEntry extends PluginServiceSpec { pluginId: string; started: boolean; prepared: boolean; reconciled: boolean }
export interface ProviderEntry { provider: Provider; options?: PluginProviderOptions; unregister: (() => Promise<void>) | null }
export type PluginPhase = 'idle' | 'defining' | 'deactivating'

export const STOP_WINDOW_HOST_CALLS: ReadonlySet<string> = new Set([
  'host.listConversations', 'host.visitConversations', 'host.getConversation', 'host.abortConversationGuarded', 'host.cancelAsk',
  'host.emitEvent', 'host.redact', 'host.nodeIpc.isOnline', 'host.nodeIpc.getNodeHubUrl',
  'host.nodeIpc.nodePlatform', 'host.nodeIpc.listNodes', 'host.openTunnel',
]);

export interface PluginState {
  readonly required: boolean
  /** Retain only storage coordinates across disable, never executable contributions. */
  conversationGroups?: readonly { doc: string; membershipDoc?: string; membershipField?: string }[]
  definition: PluginDefinition
  dependencies: string[]
  enabled: boolean
  phase: PluginPhase
  epoch: number
  dataDir: string
  hooks: Set<HookName>
  services: ServiceEntry[]
  providers: ProviderEntry[]
  configSchema: JsonSchema | null
  humanChannel: PluginHumanChannelInfo | null
  hostReleases: Set<() => void>
  releaseTsRoot?: () => void
  startWindow?: boolean
  stopWindow: boolean
  servicesStopped?: boolean
  lastError?: PluginDiagnosticError
  loadFailed?: boolean
  isolateFailure?: boolean
}
