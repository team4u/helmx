/**
 * Public exports for the generic plugin host: PluginHost, dry-run doctor host, hook pipeline,
 * schema validation, and task tracking. Protocol contract types are re-exported from
 * `@helmx/protocol` as the single source of truth. External plugin management (scan / doctor /
 * reload / package install) is NOT part of this package: see `@helmx/plugin-build`, which drives
 * the host through `PluginHost.managementHost()`.
 */
export { PluginHost, type PluginRegisterOptions } from './plugin-host.js';
export { createPluginDoctorHost } from './plugin-doctor-host.js';
export { PLUGIN_DATA_DIR_NAME, pluginDataDir, pluginDataDirName } from './plugin-dir-name.js';
export { HookPipeline, HOOK_ALLOWED_ACTIONS, assertHookPayload } from './hooks.js';
export { PluginTaskTracker } from './tracking.js';
export { validatePluginInput, validatePluginOutput, validateOrThrow, assertSchemaCompilable } from './schema.js';
export type { PluginDocStore, PluginSessionDocStore, PluginDocRegistryOptions } from './doc-registry.js';
export { PLUGIN_DOC_MAX_JSON_BYTES } from './doc-registry.js';
export type { PluginKvStore, PluginKvRawEntry, PluginKvRegistryOptions } from './kv-registry.js';
export { PLUGIN_KV_MAX_VALUE_BYTES } from './kv-registry.js';
export {
  PluginChannelRegistry,
  PLUGIN_CHANNEL_TICKET_TTL_MS,
  PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES,
  PLUGIN_CHANNEL_MAX_PAYLOAD_UPPER_BOUND,
  PLUGIN_CHANNEL_STOPPED_CLOSE_CODE,
  PLUGIN_CHANNEL_STOPPED_CLOSE_REASON,
  type ConsumedChannelTicket,
  type PluginChannelConfig,
  type PluginChannelLifecycleInfo,
  type PluginChannelRegistryOptions,
} from './channel-registry.js';
export { CAPABILITY_ID_PATTERN } from './capability-service-registry.js';
export {
  type ActionCallerIdentity,
  type ActionInvocationSurface,
  type CapabilityDescriptor,
  type CapabilitySchemas,
  descriptorSchemas,
  type PluginRouteEntry,
  PROVIDER_SAFE_TOOL_NAME,
  actionToolAlias,
} from './capability-registry.js';
export type {
  PluginConfigStore,
  PluginHostBackend,
  PluginHostOptions,
  PluginPhase,
  PluginProviderPort,
  PluginState,
} from './types.js';
