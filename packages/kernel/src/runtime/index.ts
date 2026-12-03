/**
 * `@helmx/kernel` runtime entry point: `KernelRuntime` and internal mechanism modules.
 */

export { KernelRuntime, type KernelRuntimeOptions } from './runtime.js'
// Consumer-side execution contract: the kernel only ever holds the narrow `ExecutionTargetPort` and creates the
// fabric through the required `KernelRuntimeOptions.execution` factory (Hub injects `@helmx/envfabric` `createEnvFabric`).
export type { ExecutionTargetPort } from './execution-ports.js'
export type { EnvFabricFactory, EnvFabricFactoryPorts } from './runtime-bootstrap.js'
// `helmx` CLI wrapper directory: the kernel carries no installer (layout / entrypoint / shim formats are Hub
// product policy) and only takes the narrow `CliBinDirectoryPort` through `KernelRuntimeOptions.cliBin`.
export type { CliBinDirectoryPort, CliBinDirectoryHost } from './runtime-bootstrap.js'
// Hub listen endpoint discovery: the transport layer reports the real socket binding back through `HubListenInfo`
// (`KernelRuntime.setHubListenInfo`) and formats listener URLs with the same host rule as `buildHubAccessInfo`.
export { formatUrlHost, type HubListenInfo } from './hub-access.js'
export { readWorkspaceFile, type ConversationFileContent } from './workspace-files.js'
export {
  isStrictSemVer,
  normalizeExplicitVersion,
  compareStrictSemVer,
  hubVersion,
} from './semver.js'
export {
  EventHub,
  SessionDocEventHub,
  serializeEventFrame,
  type EventResumeCredentials,
  type EventStreamFrame,
  type EventStreamHandle,
  type EventStreamSink,
  type SessionDocSnapshot,
  type SessionDocTarget,
  type SnapshotProvider,
} from './events.js'
export { AskService } from './asks.js'
export { RuntimeAgentSpawn } from './runtime-agent-spawn.js'
export { RuntimeOwnershipManager } from './runtime-ownership.js'
export { RuntimeTriggerDispatcher } from './runtime-triggers.js'
export { ConversationTracker, deriveTitle, type TrackerEvents } from './conversations.js'
export { toConversationEntry, deriveConversationLive, type EntryRecordLike } from './entries.js'
export { openHelmxDatabase, type HelmxDatabase } from './sqlite.js'
export {
  createDiagnosticEmitter,
  defaultDiagnosticSink,
  emitDiagnostic,
  formatDiagnosticError,
  type KernelDiagnosticEmitter,
  type KernelDiagnosticEvent,
  type KernelDiagnosticInput,
  type KernelDiagnosticSink,
} from './diagnostics.js'
export { HelmxStore, convStatusOf, summaryOf, type ConvMeta, type ConversationSummaryInput } from './store.js'
export { runShell, runGate, createBashTool, createReadTool, createWriteTool, createEditTool, createReadArtifactTool, createRegisterArtifactTool, type ShellRunResult } from './tools.js'
export { runNativeSpawn, type NativeSpawnDeps } from './spawn.js'
export { validateJsonSchema } from './structured-output.js'
export { buildModels, parseModelRef, requireModelRef, listModelCatalog, listModelProviders, type ModelCatalogEntry } from './models.js'
export { createFileModelsStore } from './models-store.js'
export type { HelmxToolDeps } from './tool-deps.js'
export { NodeManager } from './node-manager.js'
export { ModelRegistry } from './model-registry.js'
export { HookBridge, prepareToolResultWith } from './hook-bridge.js'
export { ConversationService, type SubmitInputOptions } from './conversation-service.js'
export { ConversationRewind } from './conversation-rewind.js'
export { ConversationAttachments } from './conversation-attachments.js'
export { ConversationContextOps } from './conversation-context-ops.js'
export { ConversationDetailService } from './conversation-detail.js'
export { ConversationProfileService } from './conversation-profile.js'
export { ConversationInputPipeline, submitDurableInput, type DurableInputTracker } from './conversation-input.js'
export { createRunActionTool, type KernelToolHost } from './kernel-tools.js'
export {
  AGENTS_MD_FILENAME,
  MAX_AGENTS_MD_BYTES,
  MAX_AGENTS_MD_CHARS,
  computeAgentsMdSection,
  type AgentsMdHostPort,
  type AgentsMdInjection,
} from './agents-md.js'
export {
  DEFAULT_NODE_MACHINE_SKILL_ROOTS,
  MAX_NODE_SKILLS,
  MAX_NODE_SKILL_FILE_BYTES,
  MAX_NODE_SKILL_REFERENCES,
  MAX_NODE_SKILL_REFERENCE_DEPTH,
  NODE_SKILLS_CACHE_TTL_MS,
  NODE_SKILLS_RELATIVE_DIR,
  NODE_SKILL_SCAN_CONCURRENCY,
  invalidateNodeSkillsCache,
  nodeSkillsUnavailableSection,
  readNodeSkillFile,
  scanNodeSkills,
  type NodeSkillScan,
  type NodeSkillScanOptions,
  type NodeSkillsHostPort,
} from './node-skills.js'
export {
  ScopedSkillService,
  listScopedSkills,
  type HubSkillsPort,
  type ScopedSkillServiceDeps,
} from './scoped-skills.js'
export { LOAD_SKILL_TOOL_NAME, createLoadSkillTool } from './tools/skill-tools.js'
export {
  POST_HOOK_SKILL_SECTION_IDS,
  PRE_HOOK_PROFILE_SECTION_IDS,
  TurnContextAssembler,
  projectManagedSections,
  type PreparedTurnContext,
  type PromptSection,
  type TurnContextAssemblerDeps,
} from './turn-context.js'
export {
  runOmniboxSearch,
  runOmniboxSuggest,
  matchProviderSurfaceAffinity,
  parseSurfaceParams,
  parseOmniboxSurfaceContext,
  OMNIBOX_DEFAULT_LIMIT,
  OMNIBOX_MAX_ITEMS_PER_PLUGIN,
  OMNIBOX_PRIMARY_PROVIDER_LIMIT,
  OMNIBOX_CONTEXT_ONLY_DEFAULT_LIMIT,
  OMNIBOX_CONTEXT_ONLY_MAX_ITEMS_PER_PLUGIN,
  OMNIBOX_DEFAULT_PROVIDER_TIMEOUT_MS,
  type OmniboxSearchDeps,
  type OmniboxSuggestDeps,
  type OmniboxSearchOptions,
  type OmniboxSurfaceQueryFields,
} from './omnibox-search.js'
