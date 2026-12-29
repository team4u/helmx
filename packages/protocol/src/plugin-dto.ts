/** Cross-end serializable plugin DTOs and constants (browser-safe). */
import type { WhenBusy } from './conversation.js'
import type { AgentNamespacedMeta } from './meta.js'
import type { JsonSchema } from './plugin-contract-types.js'
import type { PluginManifestProjection } from './plugin-manifest.js'

export * from './plugin-contract-types.js'

export type MaybePromise<T> = T | Promise<T>

export interface ExternalTriggerEnvelope {
  id: string
  readonly requestId?: string
  source: string
  text: string
  /** The plugin resolves its delivery policy to one existing conversation before dispatch. */
  targetConversationId: number
  /** Optional return address from trusted trigger configuration, never from the external body. */
  replyToConversationId?: number
  whenBusy?: WhenBusy
  metadata?: Record<string, unknown>
  createdAt: number
}

export interface AgentExecutionInfo {
  nodeId?: string
  conversationId?: number
  executionId?: string
  effectiveCwd?: string
  meta?: AgentNamespacedMeta
}

export interface AgentGateResult {
  ok: boolean
  output: string
  exitCode?: number | null
  timedOut?: boolean
}

export interface PluginDocOptions {
  public?: boolean
  durable?: boolean
}

export interface PluginSessionDocOptions extends PluginDocOptions {
  /** Private durable data bound to the current conversation context. Reset retires it even while the plugin is disabled. */
  encrypted?: true
}

export interface PublicPluginSessionDoc {
  pluginId: string
  name: string
  conversationId: number
  value: unknown
  deleted?: boolean
}

export interface PublicPluginDoc {
  pluginId: string
  name: string
  value: unknown
}

export interface PluginInUseItem {
  kind: string
  id: string
  label: string
}

export interface PluginChannelTicketResult {
  ticket: string
  expiresAt: number
}

export type PluginConfigFieldSource = 'configured' | 'default' | 'unset'

export type PluginConfigSource = PluginConfigFieldSource | PluginConfigSources

export interface PluginConfigSources {
  [key: string]: PluginConfigSource
}

export interface PluginConfigResponse {
  values: Record<string, unknown>
  schema: JsonSchema
  sources?: PluginConfigSources
}

export interface GuardedMutationExpectation {
  expectedOwnership?: 'helmx'
  expectedStateSeq?: number
  rejectIfPendingAsk?: boolean
}

export interface PluginSummary extends Pick<PluginManifestProjection,
  'id' | 'name' | 'description' | 'icon' | 'version' | 'humanChannel' | 'enabled' | 'error' | 'hooks'
>, Partial<Pick<PluginManifestProjection, 'dependencies' | 'status'>> {
  actions: string[]
  tools: string[]
  /** Assigned by the Hub when registering a built-in plugin. */
  required?: boolean
  managed?: PluginManagedMeta
  clientHashes?: Record<string, string>
  protectsContent?: true
  publicConfig?: Record<string, unknown>
}

export type PluginActivityLike = Pick<PluginSummary, 'enabled' | 'status' | 'error'>

/** Active iff enabled, status omitted or `'active'`, and no diagnostic error. */
export function isPluginSummaryActive(plugin: PluginActivityLike): boolean {
  return plugin.enabled && (plugin.status === undefined || plugin.status === 'active') && plugin.error === undefined
}

export interface PluginManagedMeta {
  source: PluginPackageSource
  installId: string
  installedVersion: string
  installedAt: number
}

export interface PluginToolTextBlock {
  type: 'text'
  text: string
}

export interface PluginToolControl {
  handoff?: string
  terminate?: boolean
}

export interface PluginToolResultEnvelope {
  output?: string | PluginToolTextBlock[]
  structuredOutput?: unknown
  presentationMeta?: Record<string, unknown>
  isError?: boolean
  control?: PluginToolControl
}

export interface PluginDoctorCheck {
  id: string
  label: string
  error?: { code: string; message: string; details?: unknown }
}

export interface PluginDoctorReport {
  dir: string
  requestedId?: string
  pluginId?: string
  ok: boolean
  checks: PluginDoctorCheck[]
  summary?: PluginSummary
  screens?: string[]
  manifest?: PluginManifestProjection
}

export interface PluginReloadResult {
  pluginId: string
  wasEnabled: boolean
  generation: number
  summary: PluginSummary
}

export interface PluginRescanResult {
  registered: string[]
  skipped: number
  plugins: PluginSummary[]
}

export interface PluginSourceNpm {
  kind: 'npm'
  raw: string
  spec: string
}

export interface PluginSourceGit {
  kind: 'git'
  raw: string
  repo: string
  ref?: string
  subdirectory?: string
}

export interface PluginSourceLocal {
  kind: 'local'
  raw: string
  path: string
}

export type PluginPackageSource = PluginSourceNpm | PluginSourceGit | PluginSourceLocal

export interface PluginPackageRecord {
  id: string
  pluginId: string
  source: PluginPackageSource
  installPath: string
  version: string
  installedAt: number
  updatedAt: number
}

export interface PluginInstallResult {
  record: PluginPackageRecord
  summary: PluginSummary
  enableError?: { code: string; message: string }
}

export interface PluginUpdateResult {
  record: PluginPackageRecord
  summary: PluginSummary
  changed: boolean
  previousVersion: string
}

export interface PluginRemoveResult {
  pluginId: string
  installPath: string
  wasEnabled: boolean
  installId: string
}
