/**
 * Test-only internal kernel exports (`@helmx/kernel/testing`).
 *
 * Exposes internal kernel primitives and PluginHost test fixtures required by sibling package test suites
 * (`hub`, `plugins`, `cli`, `web`, `hub-http`) so tests never reach across package boundaries into `../../kernel/src/`.
 * Production sources (`packages/<pkg>/src/**`) must never import `@helmx/kernel/testing`.
 */
export { debugBackendTsLoaderState } from '@helmx/env-io';
export { EventHub } from './runtime/events.js';
export { conversationTreeFixture } from './testing/conversation-tree-source.js';
export {
  conversationTreeBackground,
  conversationTreeDirectories,
  conversationTreeTrackingDocs,
  indexConversationTreeQuery,
  prepareConversationTreeQuery,
  readConversationTreeQuery,
} from './runtime/conversation-tree-query.js';
export { wrapModelsForCompaction } from './runtime/models.js';
export { HelmxPluginConfigStore } from './runtime/plugin-config-store.js';
export { runNativeSpawn, type NativeSpawnDeps } from './runtime/spawn.js';
export { openHelmxDatabase } from './runtime/sqlite.js';
export { HelmxStore } from './runtime/store.js';
export type { HelmxToolDeps } from './runtime/tool-deps.js';
export { actionToolResult, pluginToolResult } from './runtime/tools/tool-result-contract.js';
export {
  PRE_HOOK_PROFILE_SECTION_IDS,
  TurnContextAssembler,
  projectManagedSections,
} from './runtime/turn-context.js';
export { ScopedSkillService } from './runtime/scoped-skills.js';
export {
  buildManagedEnv,
  createBashTool,
  createEditTool,
  createReadTool,
  createRegisterArtifactTool,
  createWriteTool,
  executionScopeHash,
  readArtifactBytesFromHandle,
  runShell,
  type ArtifactReadHandle,
} from './runtime/tools.js';
// PluginHost test fixtures (shared with sibling package HTTP route suites, e.g. `@helmx/hub-http`).
export { seedCoreSkills } from './testing/core-skills.js';
export { EphemeralKvStore } from './plugins/ephemeral-stores.js';
export { PluginKvRegistry } from './plugins/kv-registry.js';
export { MemoryDocStore } from './testing/memory-doc-store.js';
export * from './testing/plugin-fixtures.js'
export { PluginHostBackendFixtureBase, createPluginHostBackendFixture } from './testing/plugin-host-backend.js';
export { hostBackendStub } from './testing/host-backend-stub.js';
