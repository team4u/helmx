/** Unified `@` Context References contract (browser-safe). */
import type { ConversationSummary } from './conversation.js'
import { SCHEMA_PRIMITIVES, s, type Infer } from './schema-builder.js'

export const CORE_SELECTION_REF_PROVIDER = 'core:selection' as const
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
  quote: s.optional(s.object({
    text: s.string({ pattern: /\S/, maxLength: CONTEXT_REF_MAX_SINGLE_BYTES }),
    sourceProvider: s.optional(s.string({ pattern: TrimmedNoControl, minLength: 1, maxLength: 128 })),
    conversationId: s.optional(SCHEMA_PRIMITIVES.safePositiveInt),
  })),
  target: s.optional(s.string({ pattern: NoControlChars, maxLength: 512 })),
})

export interface ContextReference extends Infer<typeof contextReferenceSchema> {}

/** A quote freezes the selected text. Its source is only a preview address. */
export function selectionReference(text: string, source: Omit<ContextReference, 'provider' | 'quote'> & { provider?: string }, conversationId?: number): ContextReference {
  const { provider, ...address } = source
  return { ...address, provider: CORE_SELECTION_REF_PROVIDER,
    quote: { text, ...(provider && { sourceProvider: provider }), ...(conversationId && { conversationId }) } }
}

export function contextReferenceKey(ref: Pick<ContextReference, 'provider' | 'id' | 'quote' | 'target'>): string {
  return ref.quote ? JSON.stringify([ref.provider, ref.id, ref.target, ref.quote.sourceProvider, ref.quote.conversationId, ref.quote.text])
    : `${ref.provider}\u0000${ref.id}`
}

export function selectionSizeIssue(ref: ContextReference, locale: string): string | undefined {
  if (!ref.quote) return
  if (!TrimmedNoControl.test(ref.id) || ref.id.length > 1024 || !TrimmedNoControl.test(ref.label) || ref.label.length > 256 ||
    [ref.hint, ref.target].some(value => value !== undefined && (!NoControlChars.test(value) || value.length > 512))) {
    return locale === 'zh-CN' ? '选区来源过长或包含无效字符，无法引用。' : 'Selection source is too long or contains invalid characters.'
  }
  if (new TextEncoder().encode(ref.quote.text).length <= CONTEXT_REF_MAX_SINGLE_BYTES) return
  return locale === 'zh-CN' ? '选区超过 24 KiB，请缩小选区后重试。' : 'Selection exceeds 24 KiB. Select a shorter passage.'
}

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
  /** Reject the input if truncation would omit required instructions. */
  requireFullContent?: boolean
  /** Recheck mutable constraints synchronously. May run repeatedly, even for references beyond the byte budget. Throw to reject. */
  assertBeforeCommit?(input: { reference: ContextReference; conversationId: number }): undefined
  resolve(input: PluginContextResolverInput): Promise<ResolvedContextReferenceContent>
}
