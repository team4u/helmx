/** Read-only plugin extension contract projection DTOs (browser-safe). */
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
  humanChannel?: PluginHumanChannelInfo
  hooks: HookName[]
  actions: PluginManifestAction[]
  tools: PluginManifestTool[]
  ui: PluginManifestUiItem[]
  routes: PluginManifestRoute[]
  docs: PluginManifestDoc[]
  configFields: PluginManifestConfigField[]
  providers: PluginManifestProvider[]
  services: string[]
  clientModules: PluginManifestClientModule[]
}

export { compareCodeUnit } from './utils.js'
