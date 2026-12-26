/** Unified `@` Context References contract (browser-safe). */
import type { ConversationSummary } from './conversation.js'
import type { ConversationDto } from './conversation-schemas.js'

export const CORE_WORKSPACE_REF_PROVIDER = 'core:workspace' as const
export const CORE_CONVERSATION_REF_PROVIDER = 'core:conversation' as const
export const HELMX_CONTEXT_RESOLVER_CAPABILITY_ID = 'helmx.context-resolver' as const
export const MAX_CONTEXT_REFERENCES_PER_INPUT = 20 as const
export const CONTEXT_REF_MAX_SINGLE_BYTES = 24_576 as const
export const CONTEXT_REF_MAX_TOTAL_BYTES = 65_536 as const

export interface ContextReference extends ConversationDto<'contextReference'> {}

export interface ResolvedContextReferenceContent {
  content: string
  totalBytes?: number
  readMoreHint?: string
  contextHint?: string
}

export interface PluginContextResolverInput {
  reference: ContextReference
  conversation: ConversationSummary
  maxBytes: number
  signal?: AbortSignal
}

export interface PluginContextResolver {
  /** Recheck mutable constraints synchronously. May run repeatedly, even for references beyond the byte budget. Throw to reject. */
  assertBeforeCommit?(input: { reference: ContextReference; conversationId: number }): undefined
  resolve(input: PluginContextResolverInput): Promise<ResolvedContextReferenceContent>
}
