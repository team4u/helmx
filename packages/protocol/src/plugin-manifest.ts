/**
 * Read-only plugin extension contract projection DTOs
 * (zero `node:*`, zero `@earendil-works/pi-*`, zero live callbacks or secret values).
 */

import type { ConversationScope } from './conversation.js'
import type { LocalizedText } from './locale.js'
import type {
  ActionManifest,
  HookName,
  JsonSchema,
  PluginConfigFieldFormat,
  PluginConfigFieldType,
  PluginConfigFieldValue,
  PluginDiagnosticError,
  PluginHumanChannelInfo,
  PluginPromptFields,
  PluginRouteMethod,
  PluginStatus,
} from './plugin-contract-types.js'

export type PluginManifestAction = ActionManifest

export interface PluginManifestTool extends PluginPromptFields {
  name: string
  description: string
  inputSchema: JsonSchema
  structuredOutputSchema?: JsonSchema
  presentationMetaSchema?: JsonSchema
  replay?: 'safe' | 'unsafe'
  scope?: ConversationScope
  sourceKind: 'tool' | 'action'
  /** Fully-qualified `pluginId.actionId` when `sourceKind === 'action'`. */
  qualifiedId?: string
}

export interface PluginManifestUiItem {
  surface: string
  id: string
  spec: Record<string, unknown>
}

export type PluginManifestRouteMethod = PluginRouteMethod

export interface PluginManifestRoute {
  method: PluginManifestRouteMethod
  path: string
  public: boolean
}

export interface PluginManifestDoc {
  name: string
  kind: 'doc' | 'sessionDoc'
  public: true
  durable: boolean
}

export interface PluginManifestConfigField {
  key: string
  type: PluginConfigFieldType
  secret: boolean
  required: boolean
  enum?: Array<string | number>
  format?: PluginConfigFieldFormat
  label?: LocalizedText
  description?: LocalizedText
  /** Non-secret default value only; strictly omitted when `secret === true`. */
  default?: PluginConfigFieldValue
  minimum?: number
  maximum?: number
  integer?: boolean
}

export interface PluginManifestProvider {
  id: string
  name: string
}

export interface PluginManifestClientModule {
  module: string
  contentHash?: string
}

/**
 * Stably ordered, read-only, JSON-safe projection of a plugin's declared capabilities.
 * Never carries live handlers, runtime config values, secrets, private docs, or provider auth.
 */
export interface PluginManifestProjection {
  id: string
  name: LocalizedText
  description?: LocalizedText
  icon?: string
  version?: string
  enabled: boolean
  status: PluginStatus
  error?: PluginDiagnosticError
  dependencies: string[]
  /** Present when the plugin declares itself as an interactive human channel via `ctx.humanChannel(spec)`. */
  humanChannel?: PluginHumanChannelInfo
  hooks: HookName[]
  actions: PluginManifestAction[]
  tools: PluginManifestTool[]
  ui: PluginManifestUiItem[]
  routes: PluginManifestRoute[]
  /** Public document/sessionDoc descriptors only; private docs and runtime values are omitted. */
  docs: PluginManifestDoc[]
  configFields: PluginManifestConfigField[]
  providers: PluginManifestProvider[]
  services: string[]
  clientModules: PluginManifestClientModule[]
}

export { compareCodeUnit } from './utils.js'
