/** Foundational plugin contract types shared by `plugin-manifest.ts` and `plugin-dto.ts`. */
import type { ConversationScope } from './conversation.js'
import type { ExecutionText, LocalizedText } from './locale.js'

export type JsonSchema = Record<string, unknown>

export type HookName = 'input' | 'before_turn' | 'agent_spawn' | 'turn_settled'
export const PLUGIN_HOOK_NAMES = ['input', 'before_turn', 'agent_spawn', 'turn_settled'] as const satisfies readonly HookName[]

type _AssertAllHookNamesListed = Exclude<HookName, (typeof PLUGIN_HOOK_NAMES)[number]> extends never ? true : never
const _assertAllHookNamesListed: _AssertAllHookNamesListed = true
void _assertAllHookNamesListed

export interface PluginActionCliPositionalSpec {
  field: string
  required?: boolean
  readFileInto?: string
}

export interface PluginActionCliDefaultCwdSpec {
  field: string
  nodeIdField?: string
  unlessFields?: string[]
}

export interface PluginActionCliResultExtractSpec {
  path: string[]
  requiresFlag?: string
}

export interface PluginActionCliSpec {
  command?: string[]
  description?: string
  hidden?: boolean
  positional?: PluginActionCliPositionalSpec[]
  timeoutMs?: number
  defaultCwd?: PluginActionCliDefaultCwdSpec
  jsonFileFields?: string[]
  resultExtract?: PluginActionCliResultExtractSpec
}

/** Locale-stable execution prompt guidance shared by `ctx.tool`, `ctx.action`, and `ActionManifest`. */
export interface PluginPromptFields {
  promptSnippet?: ExecutionText
  promptGuidelines?: Array<ExecutionText>
}

export type PluginRouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'

export const PLUGIN_CONFIG_FIELD_TYPES = ['string', 'number', 'boolean', 'string[]'] as const
export type PluginConfigFieldType = (typeof PLUGIN_CONFIG_FIELD_TYPES)[number]

export const PLUGIN_CONFIG_FIELD_FORMATS = ['model', 'node', 'profile', 'directory', 'file'] as const
export type PluginConfigFieldFormat = (typeof PLUGIN_CONFIG_FIELD_FORMATS)[number]

export type PluginConfigFieldValue = string | number | boolean | string[]

export interface PluginConfigFieldSchema {
  type: PluginConfigFieldType
  enum?: Array<string | number>
  format?: PluginConfigFieldFormat
  label?: LocalizedText
  description?: LocalizedText
  default?: PluginConfigFieldValue
  secret?: boolean
  required?: boolean
  minimum?: number
  maximum?: number
  integer?: boolean
}

export type PluginStatus = 'active' | 'disabled' | 'failed'

export interface PluginDiagnosticError {
  code: string
  message: string
  stage: 'scan' | 'load' | 'define' | 'enable'
  details?: Record<string, unknown>
}

/** Action visibility tier: `'public'` (all surfaces), `'ui'` (HTTP/Web/plugin), or `'internal'` (plugin-only). */
export type PluginActionVisibility = 'public' | 'ui' | 'internal'

export interface ActionManifest extends PluginPromptFields {
  pluginId: string
  id: string
  description: ExecutionText
  inputSchema: JsonSchema
  outputSchema: JsonSchema
  visibility?: PluginActionVisibility
  exposeAsTool?: boolean
  toolName?: string
  presentationMetaSchema?: JsonSchema
  exposeToPrompt?: boolean
  idempotent?: boolean
  readOnly?: boolean
  cli?: PluginActionCliSpec
  scope?: ConversationScope
}

export interface PluginHumanChannelInfo {
  label: LocalizedText
  icon?: string
  description?: LocalizedText
}
