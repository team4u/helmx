/**
 * Structural host interfaces for `KernelRuntime` consumers (`runtime-services`, `runtime-host-backend`,
 * `core-actions`). Extracting these interfaces into a leaf module eliminates type-only cycles against
 * `runtime.ts` without changing runtime behavior.
 */
import type {
  MaybePromise,
  PluginManagementPort,
  PluginSkillAsset,
  PluginSummary,
  ProcessTokenScope,
} from '@helmx/protocol'
import type { NodeForwardService } from '@helmx/envfabric'
import type { ExecutionTargetPort } from './execution-ports.js'
import type { PluginHost } from '../plugins/index.js'
import type {
  ProfileCatalogPort,
  SkillReader,
  SkillStorePort,
  TemplateStorePort,
} from '../platform-ports.js'
import type { ArtifactService as SvcArtifactService, SecretStash } from '../services/index.js'
import type { AskService } from './asks.js'
import type { ConversationService } from './conversation-service.js'
import type { HubListenInfo } from './hub-access.js'
import type { ModelRegistry } from './model-registry.js'
import type { NodeManager } from './node-manager.js'
import type { ProcessTokenAuthority } from '../shared/process-token-authority.js'
import type { RuntimeAgentSpawn } from './runtime-agent-spawn.js'
import type { RuntimeOwnershipManager } from './runtime-ownership.js'
import type { RuntimeTriggerDispatcher } from './runtime-triggers.js'
import type { ScopedSkillService } from './scoped-skills.js'

/** Minimal runtime surface required by `assembleRuntimeServices` (`runtime-services.ts`). */
export interface RuntimeServicesHost {
  readonly hubUrl: string
  readonly hubListenInfo?: HubListenInfo
  readonly isClosing: boolean
  readonly started: boolean
  readonly processToken: string | undefined
  processTokenForScope?(scope: ProcessTokenScope): string | undefined
  readonly plugins: PluginHost
  /** External plugin management port (`undefined` when the composition root wired none). */
  readonly pluginManagement: PluginManagementPort | undefined
  listPluginsSnapshot(): ReadonlyArray<PluginSummary>
}

/** Structural runtime surface required by `registerCoreActions` (`core-actions/index.ts`): platform catalogs are
 * reached through their ports only (never a concrete platform service class). */
export interface CoreActionsRuntimeHost {
  readonly artifacts: Pick<SvcArtifactService, 'list'>
  readonly asks: AskService
  /** Kernel-owned in-memory process token authority (backing `ctx.host.issueScopedProcessToken`). */
  readonly processTokens: Pick<ProcessTokenAuthority, 'createScopedProcessToken'>
  readonly conversations: ConversationService
  readonly models: ModelRegistry
  readonly nodeForward: NodeForwardService
  readonly nodes: NodeManager
  readonly ownership: RuntimeOwnershipManager
  readonly pluginManagement: PluginManagementPort | undefined
  readonly profiles: ProfileCatalogPort
  readonly skills: SkillStorePort
  readonly scopedSkills: ScopedSkillService
  readonly templates: TemplateStorePort
  readonly stash: SecretStash
}

/** Structural runtime surface required by `createPluginHostBackend` (`runtime-host-backend.ts`): platform
 * catalogs reach the plugin host through narrow ports only. */
export interface RuntimeHostBackendSource {
  readonly isClosing: boolean
  readonly dataDir: string
  /** Machine-level shared skill roots scanned alongside Hub skills (`~/.agents/skills` by default). */
  readonly externalSkillRoots: readonly string[]
  readonly profiles: ProfileCatalogPort
  readonly skills: Pick<SkillReader, 'list'>
  readonly scopedSkills: ScopedSkillService
  readonly templates: TemplateStorePort
  readonly stash: SecretStash
  readonly envFabric: ExecutionTargetPort
  readonly nodes: NodeManager
  readonly triggers: RuntimeTriggerDispatcher
  readonly conversations: ConversationService
  readonly ownership: RuntimeOwnershipManager
  readonly artifacts: SvcArtifactService
  readonly models: ModelRegistry
  readonly agentSpawn: RuntimeAgentSpawn
  readonly asks: AskService
  /** Kernel-owned in-memory process token authority (backing `ctx.host.issueScopedProcessToken`). */
  readonly processTokens: Pick<ProcessTokenAuthority, 'createScopedProcessToken'>
  /** Plugin host (build provider lookup for companion kit bundle export). */
  readonly plugins: PluginHost
  /** External plugin management port (`undefined` when the composition root wired none). */
  readonly pluginManagement: PluginManagementPort | undefined
  /** Storage writability guard shared by every kernel write path (fatal fault / closing). */
  assertStorageWritable(): void
  ensurePluginSkill(asset: PluginSkillAsset, pluginId: string): Promise<void>
  onEvent(type: string, listener: (payload: unknown) => MaybePromise<void>): () => void
  emitHostEvent(type: string, payload: unknown, options?: { broadcast?: boolean }): MaybePromise<void>
}
