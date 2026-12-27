/** Unified `@` Context References contract (browser-safe). */
import type { ConversationSummary } from './conversation.js'
import { s, type Infer } from './schema-builder.js'

export const CORE_WORKSPACE_REF_PROVIDER = 'core:workspace' as const
export const CORE_CONVERSATION_REF_PROVIDER = 'core:conversation' as const
export const HELMX_CONTEXT_RESOLVER_CAPABILITY_ID = 'helmx.context-resolver' as const
export const MAX_CONTEXT_REFERENCES_PER_INPUT = 20 as const
export const CONTEXT_REF_MAX_SINGLE_BYTES = 24_576 as const
export const CONTEXT_REF_MAX_TOTAL_BYTES = 65_536 as const

const TrimmedNoControl = /^[^\s\x00-\x1f\x7f](?:[^\x00-\x1f\x7f]*[^\s\x00-\x1f\x7f])?$/
const NoControlChars = /^[^\x00-\x1f\x7f]*$/

export const contextReferenceSchema = s.object({
  provider: s.string({ pattern: TrimmedNoControl, minLength: 1, maxLength: 128 }),
  id: s.string({ pattern: TrimmedNoControl, minLength: 1, maxLength: 1024 }),
  label: s.string({ pattern: TrimmedNoControl, minLength: 1, maxLength: 256 }),
  hint: s.optional(s.string({ pattern: NoControlChars, maxLength: 512 })),
  icon: s.optional(s.string({ pattern: NoControlChars, maxLength: 64 })),
  target: s.optional(s.string({ pattern: NoControlChars, maxLength: 512 })),
})

export interface ContextReference extends Infer<typeof contextReferenceSchema> {}

export interface ResolvedContextReferenceContent {
  content: string
  totalBytes?: number
  readMoreHint?: string
  contextHint?: string
}

export interface PluginContextResolverInput {
  /** Persisted resource reads must not imply a new user request. */
  purpose: 'input' | 'resource'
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
