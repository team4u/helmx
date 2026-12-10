/**
 * `@helmx/kernel` runtime entry point: `KernelRuntime` plus the internal mechanism modules that are
 * actually consumed through this barrel (the package root `src/index.ts` public API and kernel tests).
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
export { hubVersion } from './semver.js'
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
export { NodeManager } from './node-manager.js'
export { ModelRegistry } from './model-registry.js'
export { createDiagnosticEmitter, type KernelDiagnosticEvent, type KernelDiagnosticInput } from './diagnostics.js'
export { ConversationService } from './conversation-service.js'
export { ScopedSkillService } from './scoped-skills.js'
export { UiPreferencesStore } from './ui-preferences-store.js'
export {
  runOmniboxSearch,
  runOmniboxSuggest,
  matchProviderSurfaceAffinity,
  parseSurfaceParams,
  OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN,
  OMNIBOX_MAX_ITEMS_PER_PLUGIN,
  OMNIBOX_PRIMARY_PROVIDER_LIMIT,
} from './omnibox-search.js'
