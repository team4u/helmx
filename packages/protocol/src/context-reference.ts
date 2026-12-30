/** Unified `@` Context References contract (browser-safe). */
import { hash as sha256 } from 'fast-sha256'
import { isValidNodeId } from './agent-exec.js'
import { HelmxError } from './error.js'
import { validateMiniSchemaNode } from './mini-schema.js'
import { parseNavigationTarget } from './navigation-target.js'
import { resourceKey, type ResourceRef } from './resource-contract.js'
import { pathRulesForShape, stripNonRootTrailingSep, targetPathShape } from './target-path.js'
import type { ConversationSummary } from './conversation.js'
import { SCHEMA_PRIMITIVES, s, type Infer } from './schema-builder.js'

export const CORE_SELECTION_REF_PROVIDER = 'core:selection' as const
export const CORE_WORKSPACE_REF_PROVIDER = 'core:workspace' as const
export const CORE_CONVERSATION_REF_PROVIDER = 'core:conversation' as const
export const HELMX_CONTEXT_RESOLVER_CAPABILITY_ID = 'helmx.context-resolver' as const
export const MAX_CONTEXT_REFERENCES_PER_INPUT = 20 as const
export const CONTEXT_REF_MAX_TARGET_CHARS = 512 as const
export const CONTEXT_REF_MAX_SINGLE_BYTES = 24_576 as const
export const CONTEXT_REF_MAX_TOTAL_BYTES = 65_536 as const

const TrimmedNoControl = /^[^\s\x00-\x1f\x7f](?:[^\x00-\x1f\x7f]*[^\s\x00-\x1f\x7f])?$/
const NoControlChars = /^[^\x00-\x1f\x7f]*$/

export const contextReferenceSchema = s.object({
  provider: s.string({ pattern: TrimmedNoControl, minLength: 1, maxLength: 128 }),
  kind: s.string({ pattern: TrimmedNoControl, minLength: 1, maxLength: 128 }),
  id: s.string({ pattern: TrimmedNoControl, minLength: 1, maxLength: 4096 }),
  range: s.optional(s.object({ startLine: SCHEMA_PRIMITIVES.safePositiveInt, endLine: s.optional(SCHEMA_PRIMITIVES.safePositiveInt) })),
  expectedRevision: s.optional(s.string({ pattern: TrimmedNoControl, minLength: 1, maxLength: 256 })),
  label: s.string({ pattern: TrimmedNoControl, minLength: 1, maxLength: 256 }),
  hint: s.optional(s.string({ pattern: NoControlChars, maxLength: 512 })),
  icon: s.optional(s.string({ pattern: NoControlChars, maxLength: 64 })),
  quote: s.optional(s.object({
    text: s.string({ pattern: /\S/, maxLength: CONTEXT_REF_MAX_SINGLE_BYTES }),
    sourceProvider: s.optional(s.string({ pattern: TrimmedNoControl, minLength: 1, maxLength: 128 })),
    conversationId: s.optional(SCHEMA_PRIMITIVES.safePositiveInt),
    column: s.optional(SCHEMA_PRIMITIVES.safePositiveInt),
  })),
  target: s.optional(s.string({ pattern: NoControlChars, maxLength: CONTEXT_REF_MAX_TARGET_CHARS })),
})

export interface ContextReference extends Infer<typeof contextReferenceSchema> {}

/** A frozen selection can outlive the provider. Only a live reference requires a resource read. */
export function contextResource({ provider, kind, id, quote }: ContextReference): ResourceRef | undefined {
  return quote ? undefined : { provider, kind, id }
}

export type WorkspaceLocation = { nodeId?: string; cwd: string }

/** A binding is a comparison key, never authority to open a caller-supplied root. */
export function workspaceBinding({ nodeId = 'local', cwd }: WorkspaceLocation): string {
  const shape = targetPathShape(cwd)
  if (!shape || !isValidNodeId(nodeId) || !TrimmedNoControl.test(cwd)) throw new HelmxError('invalid_path', 'Invalid workspace location', 400)
  const root = stripNonRootTrailingSep(pathRulesForShape(shape).normalize(cwd), shape).replace(/^[a-z]:/, drive => drive.toUpperCase())
  const bytes = sha256(new TextEncoder().encode(root))
  return `${nodeId}:${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
}

export function isWorkspaceBinding(value: string): boolean {
  const [nodeId, digest, extra] = value.split(':')
  return isValidNodeId(nodeId) && !!digest && /^[a-f0-9]{64}$/.test(digest) && extra === undefined
}

export function isWorkspaceRelativePath(path: string): boolean {
  return path.length <= 1024 && TrimmedNoControl.test(path) && !/^(?:[a-zA-Z]:|~(?:\/|$))/.test(path) &&
    !path.includes('\\') && !path.split('/').some(part => !part || part === '.' || part === '..')
}

export function workspaceFileRef(location: WorkspaceLocation, relativePath: string) {
  const path = targetPathShape(location.cwd) === 'win32' ? relativePath.replaceAll('\\', '/') : relativePath
  return boundWorkspaceFileRef(workspaceBinding(location), path)
}

export function boundWorkspaceFileRef(binding: string, path: string) {
  if (!isWorkspaceBinding(binding) || !isWorkspaceRelativePath(path)) throw new HelmxError('invalid_path', 'Expected a bound workspace-relative file path', 400)
  return { provider: CORE_WORKSPACE_REF_PROVIDER, kind: 'file', id: JSON.stringify([binding, path]) } as const satisfies ResourceRef
}

export function workspaceRootRef(binding: string): ResourceRef {
  if (!isWorkspaceBinding(binding)) throw new HelmxError('invalid_path', 'Invalid workspace binding', 400)
  return { provider: CORE_WORKSPACE_REF_PROVIDER, kind: 'root', id: binding }
}

export function workspaceFileAddress(ref: ResourceRef) {
  if (ref.provider !== CORE_WORKSPACE_REF_PROVIDER || ref.kind !== 'file') return
  let pair: unknown
  try { pair = JSON.parse(ref.id) } catch { return }
  if (!Array.isArray(pair) || pair.length !== 2 || JSON.stringify(pair) !== ref.id) return
  const [binding, path] = pair
  if (typeof binding !== 'string' || !isWorkspaceBinding(binding) || typeof path !== 'string' || !isWorkspaceRelativePath(path)) return
  return { binding, path, nodeId: binding.split(':')[0]! }
}

export function isContextReference(raw: unknown): raw is ContextReference {
  if (validateMiniSchemaNode(contextReferenceSchema, raw, 'reference')) return false
  const ref = raw as ContextReference
  if (ref.range?.endLine !== undefined && ref.range.endLine < ref.range.startLine) return false
  if (ref.quote) return ref.provider === CORE_SELECTION_REF_PROVIDER
  if (ref.provider === CORE_SELECTION_REF_PROVIDER) return false
  if (ref.provider === CORE_WORKSPACE_REF_PROVIDER) return !!workspaceFileAddress(ref) &&
    (ref.expectedRevision === undefined ? !ref.range : /^[a-f0-9]{64}$/.test(ref.expectedRevision))
  if (ref.provider === CORE_CONVERSATION_REF_PROVIDER) {
    const target = ref.target === undefined ? undefined : parseNavigationTarget(ref.target)
    return ref.kind === 'conversation' && /^[1-9]\d*$/.test(ref.id) && Number.isSafeInteger(Number(ref.id)) && !ref.range && !ref.expectedRevision &&
      (target === undefined || (target?.kind === 'conversation' && String(target.conversationId) === ref.id))
  }
  return true
}

/** A quote freezes the selected text. Its source is only a preview address. */
export function selectionReference(text: string, source: Omit<ContextReference, 'provider' | 'kind' | 'quote'> & ({ provider: string; kind: string } | { provider?: never; kind?: never }), conversationId?: number): ContextReference {
  const { provider, ...address } = source
  return { ...address, ...(address.range && { range: { ...address.range } }), kind: source.kind ?? 'text', provider: CORE_SELECTION_REF_PROVIDER,
    quote: { text, ...(provider && { sourceProvider: provider }), ...(conversationId && { conversationId }) } }
}

export function contextReferenceKey(ref: ResourceRef & Pick<ContextReference, 'range' | 'quote'>): string {
  const { range, quote } = ref
  return JSON.stringify([resourceKey(ref), range?.startLine, range?.endLine ?? range?.startLine,
    quote?.sourceProvider, quote?.conversationId, quote?.column, quote?.text])
}

export function selectionSizeIssue(ref: ContextReference, locale: string): string | undefined {
  if (!ref.quote) return
  if (new TextEncoder().encode(ref.quote.text).length > CONTEXT_REF_MAX_SINGLE_BYTES) {
    return locale === 'zh-CN' ? '选区超过 24 KiB，请缩小选区后重试。' : 'Selection exceeds 24 KiB. Select a shorter passage.'
  }
  if (!isContextReference(ref)) {
    return locale === 'zh-CN' ? '选区来源过长或包含无效字符，无法引用。' : 'Selection source is too long or contains invalid characters.'
  }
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
  assertBeforeCommit?(input: { reference: ContextReference; conversationId?: number }): undefined
  resolve(input: PluginContextResolverInput): Promise<ResolvedContextReferenceContent>
}
