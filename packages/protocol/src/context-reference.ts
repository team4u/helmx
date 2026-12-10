/**
 * Unified `@` Context References contract (browser-safe: zero `node:*`, zero `typebox`,
 * zero `@earendil-works/pi-*` dependencies).
 *
 * Exported jointly by `@helmx/protocol` and `@helmx/protocol/browser`.
 */
import type { ConversationSummary } from './conversation.js'

/** Built-in provider ID for workspace file references resolved by the kernel from `(nodeId, cwd)`. */
export const CORE_WORKSPACE_REF_PROVIDER = 'core:workspace' as const

/** Built-in provider ID for cross-conversation pointer references resolved by the kernel (`#123` -> metadata + self-read guidance). */
export const CORE_CONVERSATION_REF_PROVIDER = 'core:conversation' as const

/** Capability ID registered via `ctx.provide(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, resolver)` for plugin-backed context references. */
export const HELMX_CONTEXT_RESOLVER_CAPABILITY_ID = 'helmx.context-resolver' as const

/** Maximum number of context references accepted on a single conversation input. */
export const MAX_CONTEXT_REFERENCES_PER_INPUT = 20 as const

/** Maximum UTF-8 byte budget allocated to a single resolved context reference (24 KiB). */
export const CONTEXT_REF_MAX_SINGLE_BYTES = 24_576 as const

/** Maximum aggregate UTF-8 byte budget across all resolved context references on a single input (64 KiB). */
export const CONTEXT_REF_MAX_TOTAL_BYTES = 65_536 as const

/** Lightweight structured reference attached to a conversation input or composer completion item. */
export interface ContextReference {
  /** Provider identity: `'core:workspace'` for kernel workspace files, or the owning plugin ID (e.g. `'builtin:notes'`). */
  provider: string
  /** Provider-scoped resource identifier (e.g. workspace-relative path with optional `#L<start>(-L?<end>)?` or note path). */
  id: string
  /** Single-line human-readable display label shown on composer capsules and timeline chips. */
  label: string
  /** Optional secondary single-line hint (e.g. directory path, vault name, or summary). */
  hint?: string
  /** Optional `HelmxIcon` name. */
  icon?: string
  /** Optional UI navigation target (e.g. `screen:builtin:notes/library?path=...`). */
  target?: string
}

/** Resolved text content returned by a context reference resolver within its `maxBytes` budget. */
export interface ResolvedContextReferenceContent {
  /** UTF-8 text content injected into the turn prompt. */
  content: string
  /** Original full byte length before truncation, when known. */
  totalBytes?: number
  /** Optional guidance telling the agent how to inspect the remainder when truncated. */
  readMoreHint?: string
  /** Optional neutral context annotation emitted when not truncated (e.g. excerpt line range). */
  contextHint?: string
}

/** Input passed to `PluginContextResolver.resolve`. */
export interface PluginContextResolverInput {
  reference: ContextReference
  conversation: ConversationSummary
  maxBytes: number
  signal?: AbortSignal
}

/** Capability implemented by plugins providing `@` context references (`ctx.provide(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, resolver)`). */
export interface PluginContextResolver {
  resolve(input: PluginContextResolverInput): Promise<ResolvedContextReferenceContent>
}
