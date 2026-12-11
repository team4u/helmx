/**
 * PluginHost type and interface definitions.
 */
import type {
  AskAnswers,
  AskSpec,
  AskStatus,
  ConversationForkOptions,
  ConversationInit,
  ConversationInputChannel,
  ConversationInputResult,
  ConversationPatch,
  ConversationSummary,
  ConversationWithdrawResponse,
  HelmxHostAgentApi,
  HelmxHostAskApi,
  HelmxHostAssetApi,
  HelmxHostConversationApi,
  HelmxHostCoreApi,
  HelmxHostEnvApi,
  HelmxHostKitSyncApi,
  HelmxHostNodeIpcPort,
  HelmxHostOpenPipeProcessPort,
  HelmxHostOpenTunnelPort,
  HelmxHostTriggerApi,
  HookName,
  PluginBuildProvider,
  PluginConfigFieldSchema,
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
  get(pluginId: string): Record<string, unknown>;
  set(
    pluginId: string,
    value: Record<string, unknown>,
    schema: Record<string, PluginConfigFieldSchema>,
  ): Promise<void> | void;
  /**
   * Optional: synchronous read of persisted plugin enabled state (returns cached state, or `undefined` if never persisted).
   * When omitted, `PluginHost` uses in-memory enabled state and resets to each plugin's registration declaration on restart.
   */
  getEnabled?(pluginId: string): boolean | undefined;
  /** Optional: persist plugin enabled state; failures must reject explicitly (wrapped by host as JSON-safe diagnostics). */
  setEnabled?(pluginId: string, enabled: boolean): Promise<void> | void;
}

export interface PluginProviderPort {
  /** Mount a provider and return an idempotent unregister callback (rejections must leave no partial state). */
  register(provider: Provider, pluginId: string, options?: PluginProviderOptions): Promise<() => Promise<void>>;
  /** Optional: preflight check for in-flight streams/refreshes before disabling/unloading; throws when busy (e.g. `plugin_has_live_tasks`). */
  assertIdle?(pluginId: string): void;
}

/**
 * Host backend port backing `ctx.host` (provided by Runtime; see `runtime-host-backend.ts`).
 *
 * Organized by the same capability domains as the protocol `HelmxHostApi` (Core / Trigger /
 * Conversation / Ask / Agent / Asset / Env): each backend domain derives from its protocol slice,
 * and `PluginHostBackend` is their composition, so the flat member shape is unchanged for every
 * backend implementer. Adding a member to a protocol slice makes it required on the backend until
 * it is wired (or explicitly classified below).
 *
 * Shape policy:
 * 1. Reused verbatim from the protocol slice: every member not named below (preserving the
 *    `MaybePromise<void>` awaitable contracts on `onEvent`/`emitEvent` without signature drift);
 * 2. Scoped by `pluginId`: `secrets` / `skills.ensureSkill` / `manageConversation`
 *    (returned release callback is wrapped by `PluginHost` for idempotency);
 * 3. Normalized shape: `isClosing` is a zero-arg function (exposed as a getter on `ctx.host`);
 * 4. Optional ports (`Partial`): when a composition root leaves them unwired, `ctx.host` rejects
 *    explicitly with 501 `not_supported`, never silently falling back (see
 *    `PluginHostOptionalFunctionPort`);
 * 5. Served directly by `PluginHost` (not part of the backend): the Action domain
 *    (`listPlugins` / `listUi` / `listActions` / `invokeAction` / `prepareAction`).
 */

/** Core domain: the public slice, with `isClosing` normalized to a function and optional catalog/token/turn-request ports. */
export interface PluginHostCoreBackend
  extends Omit<HelmxHostCoreApi, 'isClosing' | 'listModels' | 'issueScopedProcessToken' | 'resolveTurnRequest'>,
    Partial<Pick<HelmxHostCoreApi, 'listModels' | 'issueScopedProcessToken' | 'resolveTurnRequest'>> {
  /** Host closing status (backing `ctx.host.isClosing` getter). */
  isClosing(): boolean
}

/** Trigger domain: identical to the public slice. */
export type PluginHostTriggerBackend = HelmxHostTriggerApi

/** Conversation ports a composition root may leave unwired (`ctx.host` rejects with 501 `not_supported`). */
type PluginHostOptionalConversationPort =
  | 'submitInputGuarded'
  | 'updateConversationGuarded'
  | 'getConversationSubmission'
  | 'searchConversations'
  | 'setConversationRuntimeModel'
  | 'abortConversationGuarded'
  | 'deleteConversationGuarded'
  | 'resetConversationGuarded'
  | 'compactConversationGuarded'

/**
 * Conversation domain: the public slice, except `manageConversation` (tagged with the owning
 * `pluginId`) and the ports a host may leave unwired — guarded mutations and conversation reads/search.
 */
export interface PluginHostConversationBackend
  extends Omit<HelmxHostConversationApi, 'manageConversation' | PluginHostOptionalConversationPort>,
    Partial<Pick<HelmxHostConversationApi, PluginHostOptionalConversationPort>> {
  /** Claims exclusive management over conversation `id` for `pluginId`; returns release function. */
  manageConversation(id: number, pluginId: string): () => void
}

/** Ask domain: identical to the public slice. */
export type PluginHostAskBackend = HelmxHostAskApi

/** Agent domain: identical to the public slice. */
export type PluginHostAgentBackend = HelmxHostAgentApi

/** Asset domain: profile/artifact ports from the public slice; skills and secrets are scoped by `pluginId`. */
export interface PluginHostAssetBackend
  extends Omit<
      HelmxHostAssetApi,
      'skills' | 'secrets' | 'createArtifact' | 'readArtifact' | 'kitSync'
    >,
    Partial<Pick<HelmxHostAssetApi, 'createArtifact' | 'readArtifact'>> {
  /** Skill catalog port; `ensureSkill` tags the owning `pluginId`. */
  skills: Pick<HelmxHostAssetApi['skills'], 'list' | 'readFile'> & {
    ensureSkill(asset: PluginSkillAsset, pluginId: string): Promise<void>
  }
  /** Plugin-private secrets backend (`PluginHost` scopes keys by `pluginId`). */
  secrets: {
    get(pluginId: string, key: string): Promise<string | undefined>
    set(pluginId: string, key: string, value: string): Promise<void>
    delete(pluginId: string, key: string): Promise<void>
    addRedaction(value: string): () => void
  }
  /**
   * Companion skill kit coordinates / service facts for `builtin:skill-kits` (wired by `KernelRuntime`).
   * Optional: a host that leaves it unwired exposes a rejecting `ctx.host.kitSync` whose every member fails
   * with 501 `not_supported` (never a silent fallback), mirroring the other optional object ports.
   */
  kitSync?: HelmxHostKitSyncApi
}

/**
 * Env domain: the public slice except the ports a host may leave unwired (`nodeIpc` / `openTunnel` carry
 * their own 501 codes; `withTargetLock` / `scanNodeTree` / `scopedFs` / `readOnlyGitHistory` reject with
 * explicit 501 `not_supported` when unwired, and are always wired in `KernelRuntime`).
 */
export interface PluginHostEnvBackend
  extends Omit<
      HelmxHostEnvApi,
      'nodeIpc' | 'openTunnel' | 'openPipeProcess' | 'withTargetLock' | 'scanNodeTree' | 'scopedFs' | 'readOnlyGitHistory'
    >,
    Partial<
      Pick<HelmxHostEnvApi, 'withTargetLock' | 'scanNodeTree' | 'scopedFs' | 'readOnlyGitHistory'>
    > {
  /** Node status/metadata port (EnvFabric channel). `nodePlatform` is reported by `NodeRegistry` or `undefined` if unknown. */
  nodeIpc?: HelmxHostNodeIpcPort
  /** TCP passthrough tunnel port (`EnvFabric.openTunnel`). */
  openTunnel?: HelmxHostOpenTunnelPort
  /** Bidirectional stdio pipe process port (`EnvFabric.openPipeProcess`). */
  openPipeProcess?: HelmxHostOpenPipeProcessPort
}

export interface PluginHostHumanChannelSubmitOptions {
  whenBusy?: WhenBusy;
  whenPendingAsk?: WhenPendingAsk;
  attachments?: string[];
  requestId?: string;
  model?: string;
  thinkingLevel?: string;
  meta?: Record<string, unknown>;
  channel: ConversationInputChannel;
  assertBeforeCommit: () => void;
}

/**
 * Host backend port backing `ctx.humanChannel(spec)` (`HumanChannelHandle`).
 * Optional on `PluginHostBackend` (wired in `KernelRuntime`; 501 `not_supported` when absent).
 */
export interface PluginHostHumanChannelBackend {
  submitInput(
    conversationId: number,
    text: string,
    opts: PluginHostHumanChannelSubmitOptions,
  ): Promise<{ submissionId: string }>;
  waitForInput(
    conversationId: number,
    submissionId: string,
    signal?: AbortSignal,
  ): Promise<ConversationInputResult>;
  withdrawQueuedInput(
    conversationId: number,
    opts: { submissionId: number },
    assertBeforeCommit: () => void,
  ): Promise<ConversationWithdrawResponse>;
  continueConversation(
    conversationId: number,
    assertBeforeCommit: () => void,
  ): Promise<{ submissionId: string }>;
  abortConversation(
    conversationId: number,
    assertBeforeCommit: () => void,
  ): Promise<void>;
  resetConversation(
    conversationId: number,
    opts: { handoff?: string } | undefined,
    assertBeforeCommit: () => void,
  ): Promise<ConversationSummary>;
  compactConversation(
    conversationId: number,
    opts: { instructions?: string } | undefined,
    assertBeforeCommit: () => void,
  ): Promise<{ taskId: number; conversation: ConversationSummary }>;
  createConversation(init: ConversationInit): Promise<ConversationSummary>;
  forkConversation(
    id: number,
    opts: Pick<ConversationForkOptions, 'entryId' | 'title' | 'ownedBy'>,
  ): Promise<ConversationSummary>;
  updateConversation(
    conversationId: number,
    patch: ConversationPatch,
    assertBeforeCommit: () => void,
  ): Promise<ConversationSummary>;
  listAsks(conversationId: number, status?: AskStatus): AskSpec[];
  getAsk(askId: string): AskSpec | undefined;
  answerAsk(
    askId: string,
    answers: AskAnswers,
    expectedStateSeq?: number,
  ): Promise<void>;
}

export interface PluginHostBackend
  extends PluginHostCoreBackend,
    PluginHostTriggerBackend,
    PluginHostConversationBackend,
    PluginHostAskBackend,
    PluginHostAgentBackend,
    PluginHostAssetBackend,
    PluginHostEnvBackend {
  /** Optional interactive Human Channel backend port (wired in full KernelRuntime; 501 `not_supported` when absent). */
  humanChannel?: PluginHostHumanChannelBackend;
}

/** Optional backend function ports mapped to their (non-undefined) call signatures. */
type PluginHostOptionalFunctionPorts = {
  [K in keyof PluginHostBackend as undefined extends PluginHostBackend[K]
    ? NonNullable<PluginHostBackend[K]> extends (...args: never[]) => unknown
      ? Exclude<K, 'openTunnel' | 'openPipeProcess' | 'withTargetLock' | 'scanNodeTree' | 'scopedFs' | 'issueScopedProcessToken' | 'resolveTurnRequest'>
      : never
    : never]: NonNullable<PluginHostBackend[K]>
}

/**
 * Backend function ports a composition root may leave unwired (derived from the optional members
 * of `PluginHostBackend`; `openTunnel` is excluded for its bespoke Duplex lifetime tracking).
 * `wrapHostApi` resolves them late-bound at call time and rejects with explicit 501 `not_supported`
 * when absent — never a silent fallback to a sibling port.
 */
export type PluginHostOptionalFunctionPort = keyof PluginHostOptionalFunctionPorts

/** Call signature of one optional backend function port (never `undefined`). */
export type PluginHostOptionalFunctionPortCall<K extends PluginHostOptionalFunctionPort> =
  NonNullable<PluginHostOptionalFunctionPorts[K]>

export interface PluginHostOptions {
  dataDir: string;
  host: PluginHostBackend;
  docs: PluginDocStore;
  /** Durable store for per-conversation `sessionDoc`s (`durable !== false`); missing rejects durable declarations with 501. */
  sessionDocs?: PluginSessionDocStore;
  /** Durable store for per-plugin keyed KV storage (`ctx.kv`); missing rejects `ctx.kv` declarations with 501. */
  kv?: PluginKvStore;
  /** Optional per-entry UTF-8 JSON byte limit override for `ctx.kv` (defaults to 256 KiB; mainly for tests). */
  maxKvValueBytes?: number;
  /** Optional TTL override (ms) for `ctx.channel` tickets (defaults to 10_000; mainly for deterministic tests). */
  channelTicketTtlMs?: number;
  /** Optional injectable clock (epoch ms) for `ctx.channel` ticket expiration checks (mainly for tests). */
  channelNow?: () => number;
  config?: PluginConfigStore;
  /** Optional model provider mount port (`ctx.provider`). */
  providers?: PluginProviderPort;
  /** Host text redactor (`SecretStash`) applied to `ctx.host.invokeAction` outputs. */
  redactText?: (text: string) => string;
  /** Structured diagnostic emitter (redacted sink; standalone hosts fall back to a redacted default emitter). */
  emitDiagnostic?: KernelDiagnosticEmitter;
  /** Plugin build port (`client.tsx` compilation + backend TS transpilation) injected by composition root (`@helmx/plugin-build`). */
  buildProvider?: PluginBuildProvider;
  /**
   * Defer service `start()` until `PluginHost.start()` runs the global `prepare -> start` barrier.
   * Defaults to false (starts immediately on register/enable).
   */
  deferServices?: boolean;
}

export interface ServiceEntry extends PluginServiceSpec {
  pluginId: string;
  started: boolean;
  /** Tracks whether `prepare()` has already executed for this cycle. */
  prepared: boolean;
  /** Tracks whether `reconcile()` has already executed for this cycle. */
  reconciled: boolean;
}

/** Provider entry collected during `definePlugin`, mounted on enable and unmounted in reverse order on disable. */
export interface ProviderEntry {
  provider: Provider;
  options?: PluginProviderOptions;
  /** Unregister callback returned after mount; `null` when unmounted. */
  unregister: (() => Promise<void>) | null;
}

/**
 * Plugin lifecycle phase:
 * - `defining`: executing `definePlugin` (registration APIs enabled);
 * - `deactivating`: tearing down (blocks new tasks and stale doc writes);
 * - `idle`: settled state (`enabled` determines external availability).
 */
export type PluginPhase = 'idle' | 'defining' | 'deactivating';

/**
 * Subset of `ctx.host` calls permitted inside the controlled service shutdown window (`stopWindow === true`):
 * reads, cancellations, node cleanup tunnels/env discovery, and final events. New-work entry points remain rejected.
 */
export const STOP_WINDOW_HOST_CALLS: ReadonlySet<string> = new Set([
  'host.listConversations',
  'host.getConversation',
  'host.abortConversationGuarded',
  'host.cancelAsk',
  'host.emitEvent',
  'host.redact',
  'host.nodeIpc.isOnline',
  'host.nodeIpc.getNodeHubUrl',
  'host.nodeIpc.nodePlatform',
  'host.nodeIpc.listNodes',
  'host.openTunnel',
]);

/** Persistent resource usage item reported during pre-disable checks (matches protocol `PluginInUseItem`). */
export interface PluginInUseItem {
  kind: string;
  id: string;
  label: string;
}

export interface PluginState {
  definition: PluginDefinition;
  /** Normalized, deduplicated plugin dependency IDs in declaration order. */
  dependencies: string[];
  enabled: boolean;
  phase: PluginPhase;
  /** Monotonic cycle counter incremented on enable start and disable completion to invalidate stale handles. */
  epoch: number;
  dataDir: string;
  hooks: Set<HookName>;
  services: ServiceEntry[];
  /** Model providers declared in this cycle (mounted on enable, unmounted in reverse order on disable). */
  providers: ProviderEntry[];
  configSchema: Record<string, PluginConfigFieldSchema> | null;
  /** Human Channel capability metadata declared via `ctx.humanChannel(spec)`, or `null` if undeclared. */
  humanChannel: PluginHumanChannelInfo | null;
  /** Host lifecycle resource release handles acquired during this enablement cycle. */
  hostReleases: Set<() => void>;
  /** Backend TS loader root release handle bound to the registered external plugin instance lifetime. */
  releaseTsRoot?: () => void;
  /** True while awaiting service `stop()` chain; opens `STOP_WINDOW_HOST_CALLS` and final doc writes. */
  stopWindow: boolean;
  /** True after host `stop()` completes until host `start()` or plugin re-enable runs; blocks post-stop calls. */
  servicesStopped?: boolean;
  /** Most recent load/enable failure diagnostic (`status: 'failed'`). */
  lastError?: PluginDiagnosticError;
  /** Placeholder marker when scan/load failed without a valid definition (`enable` rejects with `409 plugin_load_failed`). */
  loadFailed?: boolean;
  /** Fault isolation flag (set for external loaders): transitions startup/define failures into `failed` rather than aborting host startup. */
  isolateFailure?: boolean;
}
