/**
 * Pure-file static cognitive asset contracts (profiles / skills / providers).
 * Storage and hot-reload mechanics live in the kernel; only the cross-runtime shared data shapes are defined here.
 */

import { isValidCoreOwnerId } from './namespace.js'

/** Scope for a prompt/starter model preset or input submission model override. */
export const PROMPT_MODEL_SCOPES = ['nextTurn', 'session'] as const
export type PromptModelScope = (typeof PROMPT_MODEL_SCOPES)[number]

/** Static starter prompt for a Profile; clicking fills the draft by default, or submits immediately when `autoSend: true` (slotless prompts only). */
export interface ProfileStarterPrompt {
  /** Display title; at most 24 Unicode code points after trimming. */
  label: string
  /** Kept verbatim; non-whitespace-only; at most 4000 Unicode code points. */
  prompt: string
  /** Whether pinned to the empty-conversation / standby quick-chip bar (defaults to `true`). */
  pinToEmpty?: boolean
  /** Whether triggering this template immediately submits when the draft text is empty and the conversation is ready (defaults to `false`; forbidden when `prompt` contains `{{...}}` slots). */
  autoSend?: boolean
  /** Optional model preset (`provider/modelId` or `tier/<id>`). */
  model?: string
  /** Optional thinking level preset (`off|minimal|low|medium|high|xhigh|max`). */
  thinkingLevel?: string
  /** Preset application scope (`'nextTurn'` one-turn override [default] or `'session'` multi-turn switch). */
  modelScope?: PromptModelScope
}

export const PROFILE_STARTERS_MAX_ITEMS = 20
/** Maximum number of pinned starters (`pinToEmpty !== false`) rendered on empty standby/timeline chip bars. */
export const PROFILE_STARTERS_EMPTY_PIN_LIMIT = 6
export const PROFILE_STARTER_LABEL_MAX_LENGTH = 24
export const PROFILE_STARTER_PROMPT_MAX_LENGTH = 4000

/** Global cross-profile reusable prompt template stored in `<dataDir>/templates.json`. */
export interface PromptTemplate {
  /** Unique slug identifier (`^[a-z0-9][a-z0-9_-]{0,63}$`). */
  id: string
  /** Display title; at most 24 Unicode code points after trimming. */
  label: string
  /** Kept verbatim; non-whitespace-only; at most 4000 Unicode code points. */
  prompt: string
  /** Whether triggering this template immediately submits when the draft text is empty and the conversation is ready (defaults to `false`; forbidden when `prompt` contains `{{...}}` slots). */
  autoSend?: boolean
  /** Optional model preset (`provider/modelId` or `tier/<id>`). */
  model?: string
  /** Optional thinking level preset (`off|minimal|low|medium|high|xhigh|max`). */
  thinkingLevel?: string
  /** Preset application scope (`'nextTurn'` one-turn override [default] or `'session'` multi-turn switch). */
  modelScope?: PromptModelScope
}

export const GLOBAL_TEMPLATES_MAX_ITEMS = 50

/** Concrete `'provider/modelId'` reference (both segments non-empty, no whitespace; model ids may contain `/`). */
export const MODEL_REF_PATTERN = /^[^/\s]+\/[^\s]+$/
export const TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** Whether `id` is a valid global prompt template identifier. */
export function isValidTemplateId(id: string): boolean {
  return TEMPLATE_ID_PATTERN.test(id)
}

/**
 * Conversation Profile: `~/.helmx/profiles/<id>/profile.json` + SYSTEM.md.
 * MEMORY.md long-term memory is self-managed by the builtin:memory plugin (not part
 * of the Profile contract).
 */
export interface Profile {
  id: string
  name?: string
  /** The Profile's system prompt and memory are file-carried; detail endpoints (GET/POST/PUT) attach the full text, and it is stripped when profile.json is persisted. */
  model?: string
  /** Profile-level thinking level (off/minimal/low/medium/high/xhigh/max); follows the global default when unset. */
  thinkingLevel?: string
  /** Compute node ID the Profile binds to by default (defaults to 'local'). */
  nodeId?: string
  /** Default working directory of the Profile. */
  cwd?: string
  tags?: string[]
  /** Loadable skill allowlist; defaults to all available skills, an empty array disables all. A disabled plugin's managed skills are always unavailable. */
  skills?: string[]
  /** Plugin ID that bootstrapped or manages this Profile (the frontend may hide it when that plugin is not enabled). */
  managedByPlugin?: string
  /**
   * Guardrail: restrict model-driven file tools (`read`/`write`/`edit`/`register_artifact`) and explicit
   * subagent `cwd` to the conversation's own working directory (defaults to false = unrestricted).
   * This is a model-facing boundary, not an OS sandbox: `bash` keeps its OS-permission boundary
   * (symlinks inside cwd remain the user's filesystem reality); hard isolation belongs to node-level
   * deployment (bind the Profile to a dedicated node).
   */
  restrictToCwd?: boolean
  /** At most 20 items; empty standby/timeline chips show the first 6 with `pinToEmpty !== false`, while `+` and `/` menus show all. */
  starters?: ProfileStarterPrompt[]
  /** Full SYSTEM.md text (read/written by detail endpoints; never written into profile.json). */
  system?: string
}

/** Skill catalog summary: dataDir root `~/.helmx/skills/<id>/` (SKILL.md + references/*.md), machine-level shared source `~/.agents/skills/<id>/` (source='agents'), or the conversation node's own workspace source `<cwd>/.helmx/skills/<id>/` (source='node'; discovered and loaded read-only on the node, never copied into the Hub dataDir). */
export interface SkillSummary {
  id: string
  name: string
  description?: string
  /** Relative paths of sub-files that support on-demand reading (e.g. 'references/xxx.md'). */
  references: string[]
  /**
   * Managing owner ID for this skill:
   * - a valid kernel `core:<domain>` owner ID (always active; resident kernel capabilities never appear in `enabledPluginIds`), or
   * - a plugin ID (`builtin:*` or external); when that plugin is not enabled, the conversation catalog, skill menu and `load_skill` are all unavailable.
   */
  managedByPlugin?: string
  /**
   * Source root marker: default 'data' (~/.helmx/skills); 'agents' marks the machine-level shared source ~/.agents/skills (the pi ecosystem skill library);
   * 'node' marks the conversation node's workspace source <cwd>/.helmx/skills. Only marks the discovery source, not a filesystem permission boundary.
   * Same-name priority contract: data (managed skills included, always highest) > agents > node — a node skill can only add, never shadow, Hub skills.
   */
  source?: 'data' | 'agents' | 'node'
}

/**
 * Coordinate-scoped merged skill catalog (`Hub` + `node` + optional workspace `cwd`).
 * Returned by `GET /api/skills/scoped/catalog` (`core:skills.catalog`).
 */
export interface ScopedSkillCatalog {
  nodeId: string
  cwd?: string
  /** Merged effective catalog (Hub data > Hub agents > node machine > workspace), sorted by id. */
  skills: SkillSummary[]
  /** Node skill ids shadowed by a same-name Hub skill (the Hub version is always effective). */
  shadowedNodeSkillIds: string[]
  /** Explicit redacted diagnostic when the node-side scan failed (absent when healthy; never a silent empty list). */
  nodeUnavailable?: string
}

/**
 * Whether a Profile's managing owner (`managedByPlugin`) is currently active:
 * - unmanaged (`undefined`): always active;
 * - valid kernel `core:<domain>` owner: always active (resident kernel capabilities never appear in `enabledPluginIds`);
 * - plugin owner (`builtin:*` or external): active iff present in `enabledPluginIds`.
 */
export function isProfileOwnerActive(
  managedByPlugin: string | undefined,
  enabledPluginIds: ReadonlySet<string>,
): boolean {
  if (managedByPlugin === undefined) return true
  if (isValidCoreOwnerId(managedByPlugin)) return true
  return enabledPluginIds.has(managedByPlugin)
}

/**
 * Whether a skill's managing owner (`managedByPlugin`) is currently active:
 * - unmanaged (`undefined`): always active;
 * - valid kernel `core:<domain>` owner: always active (kernel capabilities are resident and never appear in `enabledPluginIds`);
 * - plugin owner (`builtin:*` or external): active iff present in `enabledPluginIds`.
 */
export function isSkillOwnerActive(
  managedByPlugin: string | undefined,
  enabledPluginIds: ReadonlySet<string>,
): boolean {
  if (managedByPlugin === undefined) return true
  if (isValidCoreOwnerId(managedByPlugin)) return true
  return enabledPluginIds.has(managedByPlugin)
}

/** Availability rule shared by the conversation skill catalog and load_skill; not a filesystem or tool-execution permission boundary. */
export function isSkillAvailable(
  skill: Pick<SkillSummary, 'id' | 'managedByPlugin'>,
  profile: Pick<Profile, 'skills'>,
  enabledPluginIds: ReadonlySet<string>,
): boolean {
  return isSkillOwnerActive(skill.managedByPlugin, enabledPluginIds) &&
    (profile.skills === undefined || profile.skills.includes(skill.id))
}

/** Reserved provider prefix for semantic model tiers (`tier/<id>`). Kernel rejects custom/runtime providers using this ID. */
export const MODEL_TIER_PREFIX = 'tier' as const

/**
 * Validated thinking levels (`MODEL_THINKING_LEVELS`) are shared via `conversation.ts`.
 */

/** Allowed model tier identifier pattern (lowercase slug, 1..63 chars). */
const MODEL_TIER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/

/** Maximum Unicode code-point / char length of a tier routing description. */
export const MODEL_TIER_DESCRIPTION_MAX_LENGTH = 240

/** Whether `id` is a valid model tier identifier. */
export function isValidModelTierId(id: string): boolean {
  return MODEL_TIER_ID_PATTERN.test(id)
}

/** Model tier binding (`tier/<id>`). */

/**
 * Parse a `tier/<id>` model reference; returns the raw `<id>` segment (non-empty)
 * when `ref` targets the reserved `tier` namespace, or `undefined` otherwise.
 */
export function parseModelTierRef(ref: string): string | undefined {
  const prefix = `${MODEL_TIER_PREFIX}/`
  if (!ref.startsWith(prefix)) return undefined
  const id = ref.slice(prefix.length)
  return id.length > 0 ? id : undefined
}

/** One model tier binding registered into the kernel ModelRegistry at runtime. */
export interface ModelTierSpec {
  /** Concrete target model reference in `'provider/modelId'` format (must not point to `'tier/*'`). */
  model: string
  /** Optional default thinking level. */
  thinkingLevel?: string
  /** Optional concise routing description for humans and agents (<= 240 chars). */
  description?: string
}

/** Execution mode of a model provider: `'llm'` (stateless LLM API, default) or `'agent_turn'` (stateful external agent turn driver with native tool loop, unsupported for stateless single-shot completions). */
export const MODEL_EXECUTION_MODES = ['llm', 'agent_turn'] as const
export type ModelExecutionMode = (typeof MODEL_EXECUTION_MODES)[number]

/** Optional read-only sessionDoc names declared by a plugin provider (`ctx.provider`) for external turn tool traces. */
export interface PluginProviderTurnTraceOptions {
  readonly liveDoc: string
  readonly archiveDoc: string
}

/** Host-stamped read-only external turn trace source propagated onto model and tier catalog entries. */
export interface ModelTurnTraceSource {
  readonly pluginId: string
  readonly liveDoc: string
  readonly archiveDoc: string
}

/** Single external tool execution step projected inline into the native host conversation timeline. */
export interface ExternalTurnToolStep {
  readonly callId: string
  readonly toolName: string
  readonly input?: unknown
  readonly resultText?: string
  readonly status: 'running' | 'done' | 'error'
  readonly isError?: boolean
  readonly startedAt?: number
  readonly endedAt?: number
  readonly durationMs?: number
  readonly afterContentIndex?: number
  readonly presentationMeta?: Readonly<Record<string, unknown>>
}

/** Inline anchor for a mid-turn steered user entry consumed during an active external turn. */
export interface ExternalTurnSteeredInput {
  readonly entryId: string
  readonly afterContentIndex: number
}

/** External tool trace for one assistant turn (live or settled). */
export interface ExternalTurnTrace {
  readonly turnId: string
  readonly taskId?: number
  readonly attempt?: number
  readonly assistantTimestamp?: number
  readonly toolSteps: ReadonlyArray<ExternalTurnToolStep>
  readonly steeredInputs?: ReadonlyArray<ExternalTurnSteeredInput>
}

/** Public sessionDoc contract for the active in-flight external turn trace. */
export interface ExternalTurnLiveDoc {
  readonly activeTurn?: ExternalTurnTrace | null
}

/** Public sessionDoc contract for settled historical external turn traces. */
export interface ExternalTurnArchiveDoc {
  readonly turns?: ReadonlyArray<ExternalTurnTrace>
}

/** Public model tier entry exposed in `GET /api/models` (`ModelCatalog.modelTiers`). */
export interface ModelTierCatalogEntry extends ModelTierSpec {
  /** Tier identifier (addressed as `tier/<id>`). */
  id: string
  /** True iff the target model exists in the current catalog, has valid auth (available), and is not disabled. */
  available: boolean
  /** True iff the target model is explicitly disabled in config.json.disabledModels. */
  disabled?: boolean
  /** Supported thinking levels of the target model (omitted when target model is absent from catalog). */
  thinkingLevels?: string[]
  /** Target model execution mode (omitted when `'llm'`; explicitly `'agent_turn'` for stateful agent-turn providers). */
  executionMode?: ModelExecutionMode
  /** Optional default compute node ID hint propagated from the resolved target model. */
  defaultNodeId?: string
  /** Optional default working directory hint propagated from the resolved target model. */
  defaultCwd?: string
  /** Optional external turn trace sessionDoc source propagated from the resolved target model. */
  turnTrace?: ModelTurnTraceSource
}

/** Public model catalog entry of `GET /api/models`. */
export interface ModelCatalogEntry {
  provider: string
  modelId: string
  available: boolean
  /** Real known model context window (tokens); omitted when unknown. */
  contextWindow?: number
  /** User explicitly disabled this model (catalog annotation; available still reflects credential usability — the two are independent). */
  disabled?: boolean
  /** Model execution mode (omitted when `'llm'`; explicitly `'agent_turn'` for stateful agent-turn providers). */
  executionMode?: ModelExecutionMode
  /** Optional default compute node ID hint declared by a runtime provider model (used by standby composer when nodeId is not explicitly overridden). */
  defaultNodeId?: string
  /** Optional default working directory hint declared by a runtime provider model (paired with `defaultNodeId`). */
  defaultCwd?: string
  /** Optional external turn trace sessionDoc source declared by the registering plugin provider. */
  turnTrace?: ModelTurnTraceSource
}

/** Full catalog of `GET /api/models`: model list + per-model thinking levels (off/minimal/low/medium/high/xhigh/max). */
export interface ModelCatalog {
  models: ModelCatalogEntry[]
  /** provider/modelId -> supported thinking levels (defaults to off only). */
  thinkingLevels: Record<string, string[]>
  /** Global default model (config.json.model / startup argument; omitted when unset). */
  defaultModel?: string
  /** Global default thinking level (config.json.thinkingLevel; omitted when unset). */
  defaultThinkingLevel?: string
  /** Per-model thinking defaults keyed by full `'provider/modelId'` reference (config.json.modelThinkingLevels; omitted when empty). */
  modelThinkingLevels?: Record<string, string>
  /** Global compaction model (config.json.compactionModel; omitted when unset). */
  defaultCompactionModel?: string
  /** Global compaction thinking level (config.json.compactionThinkingLevel; omitted when unset). */
  defaultCompactionThinkingLevel?: string
  /** Active runtime model tiers mounted by plugins (e.g. builtin:tiers); omitted when none are registered. */
  modelTiers?: ModelTierCatalogEntry[]
}

/** Public catalog of PI built-in providers, plugin dynamic providers and enabled custom gateways; contains no credentials or private request headers. */
export interface ModelProviderSummary {
  id: string
  name: string
  modelCount: number
  authMethods: Array<{ type: 'api_key' | 'oauth'; label: string }>
  /** Whether remote dynamic catalog refresh is supported (providers implementing refreshModels). */
  dynamic?: boolean
  /** The provider's public gateway root URL or baseUrl (non-secret display). */
  baseUrl?: string
  /** Plugin ID that registered this provider (auto-filled by the kernel; absent for non-plugin providers). */
  pluginId?: string
}

/** Result of `POST /api/models/refresh` dynamic model catalog refresh. */
export interface ModelProvidersRefreshResult {
  /** Target provider IDs refreshed by this request (an empty array means all configured dynamic providers). */
  providers: string[]
  /** Whether the refresh was aborted midway. */
  aborted: boolean
  /** Per dynamic provider refresh errors (providerId -> error message). */
  errors: Record<string, string>
  /** Latest model catalog after the refresh. */
  models: ModelCatalogEntry[]
  /** Latest provider catalog summary after the refresh. */
  providerCatalog: ModelProviderSummary[]
}

/** Diagnostic outcome classification for `POST /api/models/test` (`core:models.test`). */
export type ModelProviderTestStatus =
  | 'ok'
  | 'auth_failed'
  | 'unreachable'
  | 'endpoint_error'
  | 'model_unavailable'
  | 'unsupported'
  | 'unconfigured'

/** Read-only connection, authentication, and catalog reachability check result for a configured provider. */
export interface ModelProviderTestResult {
  provider: string
  ok: boolean
  status: ModelProviderTestStatus
  /** True when the remote catalog/probe endpoint returned an HTTP response (false on timeout/network failure/blocked redirect). */
  reachable: boolean
  /** Authentication check outcome (`true` accepted, `false` 401/403 or missing credential, `null` not evaluated/unauthenticated). */
  authenticated: boolean | null
  /** Number of models returned by the read-only remote catalog endpoint (when supported). */
  modelCount?: number
  /** Bounded sample of remote model IDs returned by the catalog endpoint (max 50, read-only, never persisted). */
  discoveredModels?: string[]
  /** When the provider configures explicit model IDs, count of configured IDs found in the remote catalog. */
  matchedConfiguredModels?: number
  configuredModelCount?: number
  latencyMs: number
  /** Protocol/transport label used for the read-only probe (or reason for unsupported). */
  protocol: string
  /** Redacted diagnostic summary suitable for UI / CLI / agent consumption (never contains raw credentials). */
  message: string
}

/** `PUT /api/models/filter` request body: per-provider set of explicitly disabled model IDs (empty array = clear all disabled entries for that provider; provider omitted = clear all). */
export interface SetModelFilterBody {
  provider?: string
  disabledModels: string[]
}

/** `PUT /api/models/filter` response: the full updated model catalog. */
export interface SetModelFilterResult {
  catalog: ModelCatalog
}

/**
 * `~/.helmx/providers.json` custom model gateway entry.
 * Must never contain secret fields — API keys always live in credentials.json (mode 0600).
 */
export interface ProviderConfig {
  id: string
  /** OpenAI / Anthropic compatible protocol type. */
  protocol: 'openai' | 'anthropic'
  baseUrl: string
  /** Model IDs available under this gateway. */
  models: string[]
  /** Display name (non-secret). */
  label?: string
  /** Whether enabled. */
  enabled: boolean
}
