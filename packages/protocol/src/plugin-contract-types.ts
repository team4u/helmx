import type { SchemaFormUnit, SchemaFormWidget } from './schema-form-contract.js'
/** Foundational plugin contract types shared by `plugin-manifest.ts` and `plugin-dto.ts`. */
import type { ConversationScope } from './conversation.js'
import type { ExecutionText, LocalizedText } from './locale.js'

export type JsonSchema = Record<string, unknown>

export const PLUGIN_HOOK_NAMES = ['input', 'before_turn', 'agent_spawn', 'turn_settled'] as const
export type HookName = (typeof PLUGIN_HOOK_NAMES)[number]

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
  /** Also set input.conversationId when the caller explicitly passes --current. */
  currentConversation?: boolean
  /** Public field paths for human CLI output. Arrays preserve shape. --json keeps the complete result. */
  summaryFields?: string[]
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

export interface PluginConfigMetadata {
  title?: LocalizedText
  description?: LocalizedText
  secret?: true
  widget?: SchemaFormWidget
  unit?: SchemaFormUnit
  placeholder?: LocalizedText
  collapsed?: boolean
  nodeRef?: string
  thinkingLevelField?: string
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
  /** Computed by the registry, never trusted from the caller. */
  readonly contract?: import('./resource-contract.js').ActionPin
  readonly stable?: true
  readonly resource?: import('./resource-contract.js').ResourceOperation
  acceptsFiles?: boolean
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
  /** Declares the handler has no persistent side effects (no doc/kv/sessionDoc writes, no events, no conversation mutation, no external write API).
   * Requires `idempotent: true`. Consumed by the server-side `intent: 'query'` gate, which refuses to run non-`readOnly` actions. */
  readOnly?: boolean
  cli?: PluginActionCliSpec
  scope?: ConversationScope
}

export interface PluginHumanChannelInfo {
  label: LocalizedText
  icon?: string
  description?: LocalizedText
}
