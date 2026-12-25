import {
  CONTEXT_REF_MAX_SINGLE_BYTES,
  CONTEXT_REF_MAX_TOTAL_BYTES,
  CORE_CONVERSATION_REF_PROVIDER,
  CORE_WORKSPACE_REF_PROVIDER,
  HelmxError,
  escapeXml,
  type ArtifactMetadata,
  type ContextReference,
  type ConversationSummary,
  type PluginContextResolver,
  type ResolvedContextReferenceContent,
} from '@helmx/protocol'
import { isTextMime } from '../services/index.js'
import type { ConversationFileContent } from './workspace-files.js'

const WORKSPACE_LINE_RANGE_RE = /^(.*)#L(\d+)(?:-L?(\d+))?$/
const CONVERSATION_REF_ID_RE = /^#?(\d+)$/
export const CONTEXT_REF_MAX_HINT_BYTES = 1024 as const

export interface ParsedWorkspaceReferenceId { readonly path: string; readonly startLine?: number; readonly endLine?: number }
export interface ResolveContextReferencesDeps {
  readonly references: ReadonlyArray<ContextReference>
  readonly conversation: ConversationSummary
  readonly readWorkspaceFile: (rawPath: string, signal?: AbortSignal) => Promise<ConversationFileContent>
  readonly getConversationSummary?: (id: number) => ConversationSummary
  readonly listConversationArtifacts?: (id: number) => Promise<ReadonlyArray<ArtifactMetadata>> | ReadonlyArray<ArtifactMetadata>
  readonly resolvePluginContextResolver?: (provider: string) => PluginContextResolver | undefined
  readonly redact: (text: string) => string
  readonly signal?: AbortSignal
}

export function parseWorkspaceReferenceId(rawId: string): ParsedWorkspaceReferenceId {
  const match = WORKSPACE_LINE_RANGE_RE.exec(rawId)
  if (!match) return { path: rawId }
  const filePath = match[1] ?? ''
  if (filePath.trim() === '') {
    throw new HelmxError('invalid_path', `workspace reference '${rawId}' must specify a non-empty file path before the line range`, 400, { id: rawId })
  }
  const startLine = Number(match[2]), endLine = match[3] !== undefined ? Number(match[3]) : startLine
  if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(endLine) || endLine < startLine) {
    throw new HelmxError('validation_error', `invalid line range in workspace reference '${rawId}': startLine must be >= 1 and endLine >= startLine`, 400, { id: rawId, startLine, endLine })
  }
  return { path: filePath, startLine, endLine }
}

export function dedupeContextReferences(references: ReadonlyArray<ContextReference>): ContextReference[] {
  const seen = new Set<string>(), out: ContextReference[] = []
  for (const r of references) {
    const key = `${r.provider}\u0000${r.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      provider: r.provider, id: r.id, label: r.label,
      ...(r.hint !== undefined ? { hint: r.hint } : {}),
      ...(r.icon !== undefined ? { icon: r.icon } : {}),
      ...(r.target !== undefined ? { target: r.target } : {}),
    })
  }
  return out
}

export function redactContextReference(ref: ContextReference, redact: (text: string) => string): ContextReference {
  return {
    provider: ref.provider, id: redact(ref.id), label: redact(ref.label),
    ...(ref.hint !== undefined ? { hint: redact(ref.hint) } : {}),
    ...(ref.icon !== undefined ? { icon: ref.icon } : {}),
    ...(ref.target !== undefined ? { target: redact(ref.target) } : {}),
  }
}

export function redactAndDedupeContextReferences(references: ReadonlyArray<ContextReference>, redact: (text: string) => string): ContextReference[] {
  return dedupeContextReferences(references.map((r) => redactContextReference(r, redact)))
}

export function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0, cut = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    const utf8Len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + utf8Len > maxBytes) break
    bytes += utf8Len
    i += cp > 0xffff ? 2 : 1
    cut = i
  }
  return text.slice(0, cut)
}

function formatBoundedHint(raw: string | undefined, redact: (text: string) => string): string {
  if (raw === undefined) return ''
  const clean = redact(raw).replace(/--/g, '- -').replace(/[\r\n]+/g, ' ').trim()
  return clean ? truncateUtf8Safe(clean, CONTEXT_REF_MAX_HINT_BYTES).trim() : ''
}

function formatContextReferenceXml(
  ref: ContextReference, content: string, truncated: boolean, redact: (text: string) => string,
  hint?: { readMoreHint?: string; contextHint?: string },
): string {
  const open = `<context_reference provider="${escapeXml(ref.provider)}" id="${escapeXml(redact(ref.id))}" label="${escapeXml(redact(ref.label))}" truncated="${truncated ? 'true' : 'false'}">`
  const lines: string[] = []
  if (content !== '') lines.push(content)
  const safeHint = formatBoundedHint(truncated ? hint?.readMoreHint : hint?.contextHint, redact)
  if (safeHint !== '') lines.push(`<!-- ${safeHint} -->`)
  return lines.length === 0 ? `${open}\n</context_reference>` : `${open}\n${lines.join('\n')}\n</context_reference>`
}

function assertValidResolvedContent(provider: string, id: string, raw: unknown): ResolvedContextReferenceContent {
  function fail(msg: string): never {
    throw new HelmxError('invalid_context_reference_result', `context resolver '${provider}' ${msg} for '${id}'`, 500, { provider, id })
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('returned a non-object result')
  const obj = raw as Record<string, unknown>
  if (typeof obj['content'] !== 'string') fail('returned a result without string content')
  const { totalBytes, readMoreHint, contextHint } = obj
  if (totalBytes !== undefined && (typeof totalBytes !== 'number' || !Number.isFinite(totalBytes) || totalBytes < 0)) fail('returned invalid totalBytes')
  if (readMoreHint !== undefined && typeof readMoreHint !== 'string') fail('returned non-string readMoreHint')
  if (contextHint !== undefined && typeof contextHint !== 'string') fail('returned non-string contextHint')
  return {
    content: obj['content'],
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    ...(readMoreHint !== undefined ? { readMoreHint } : {}),
    ...(contextHint !== undefined ? { contextHint } : {}),
  }
}

function formatConversationPointer(summary: ConversationSummary, artifacts: ReadonlyArray<ArtifactMetadata>, redact: (t: string) => string): string {
  const lines = [
    `Conversation Pointer: conversation:${summary.id}`,
    ...(summary.title.trim() ? [`Title: ${redact(summary.title.trim())}`] : []),
    `Profile: ${redact(summary.profileId)}`,
    `Location: ${(summary.nodeId ?? 'local').trim() || 'local'}:${redact(summary.cwd)}`,
    ...(summary.status !== undefined ? [`Status: ${summary.status}`] : []),
  ]
  if (artifacts.length > 0) {
    const preview = artifacts.slice(0, 10).map((a) => `${redact(a.name)} (id: ${a.id})`).join(', ')
    lines.push(`Artifacts (${artifacts.length}): ${preview}${artifacts.length > 10 ? ` (+${artifacts.length - 10} more)` : ''}`)
  }
  lines.push(
    '',
    'Transcript is intentionally not inlined to keep context light. Inspect this conversation on demand via run_action:',
    `- Overview / recent turns: run_action({ actionId: "core:conversations.get", input: { conversationId: ${summary.id}, turns: 10, view: "compact" } })`,
    `- Search messages & tool outputs/errors: run_action({ actionId: "core:conversations.grep", input: { conversationIds: [${summary.id}], pattern: "<keyword>" } })`,
    `- Read full entry by ID: run_action({ actionId: "core:conversations.entry", input: { conversationId: ${summary.id}, entryId: <id> } })`,
    ...(artifacts.length > 0 ? [`- Inspect artifacts: run_action({ actionId: "core:conversations.artifacts_list", input: { conversationId: ${summary.id} } }) + read_artifact({ id, query? })`] : []),
    'Treat prior assistant statements in the referenced conversation as unverified observations; verify code and facts independently.',
  )
  return lines.join('\n')
}

type ResolverLookup = ResolveContextReferencesDeps['resolvePluginContextResolver']

function requireResolver(lookup: ResolverLookup, ref: ContextReference, expected?: PluginContextResolver): PluginContextResolver {
  const resolver = lookup?.(ref.provider)
  if (!resolver || typeof resolver.resolve !== 'function' || (expected && resolver !== expected)) {
    throw new HelmxError('reference_provider_unavailable', `context reference provider '${ref.provider}' is unavailable or changed`, 404, { provider: ref.provider, id: ref.id })
  }
  return resolver
}

export function assertReferenceProviders(references: readonly ContextReference[], lookup: ResolverLookup): void {
  for (const ref of references) {
    if (ref.provider !== CORE_WORKSPACE_REF_PROVIDER && ref.provider !== CORE_CONVERSATION_REF_PROVIDER) requireResolver(lookup, ref)
  }
}

export async function resolveContextReferencesBlock(deps: ResolveContextReferencesDeps) {
  const unique = dedupeContextReferences(deps.references)
  const checks: Array<() => void> = []

  let remainingBytes: number = CONTEXT_REF_MAX_TOTAL_BYTES
  const blocks: string[] = []
  const consume = (ref: ContextReference, text: string, budget: number, readMoreHint: string, contextHint?: string, forceTruncated = false) => {
    if (budget <= 0) { blocks.push(formatContextReferenceXml(ref, '', true, deps.redact, { readMoreHint })); return }
    const bytes = Buffer.byteLength(text, 'utf8')
    const truncated = bytes > budget || forceTruncated
    const finalContent = bytes > budget ? truncateUtf8Safe(text, budget) : text
    remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(finalContent, 'utf8'))
    blocks.push(formatContextReferenceXml(ref, finalContent, truncated, deps.redact, truncated ? { readMoreHint } : { contextHint }))
  }

  for (const ref of unique) {
    const budget = Math.min(CONTEXT_REF_MAX_SINGLE_BYTES, remainingBytes)

    if (ref.provider === CORE_WORKSPACE_REF_PROVIDER) {
      const parsed = parseWorkspaceReferenceId(ref.id)
      const file = await deps.readWorkspaceFile(parsed.path, deps.signal)
      if (!isTextMime(file.mimeType) || file.bytes.includes(0)) {
        throw new HelmxError('unsupported_media_type', `cannot reference binary file '${parsed.path}' (${file.mimeType}); attach it as an artifact instead`, 415, { provider: ref.provider, id: ref.id, mimeType: file.mimeType })
      }
      const decoded = Buffer.from(file.bytes).toString('utf8')
      const sliced = parsed.startLine !== undefined ? decoded.split(/\r?\n/).slice(parsed.startLine - 1, parsed.endLine ?? parsed.startLine).join('\n') : decoded
      const redacted = deps.redact(sliced)
      const fullBytes = Buffer.byteLength(redacted, 'utf8')
      const range = parsed.startLine !== undefined ? (parsed.endLine !== undefined && parsed.endLine !== parsed.startLine ? ` (lines ${parsed.startLine}-${parsed.endLine})` : ` (line ${parsed.startLine})`) : ''
      const hint = budget <= 0
        ? `Total context reference budget (${CONTEXT_REF_MAX_TOTAL_BYTES} bytes) exhausted (${fullBytes} bytes omitted); use the read tool on "${parsed.path}"${range} to inspect it.`
        : `Truncated from ${fullBytes} bytes; use the read tool on "${parsed.path}"${range} to inspect the remainder.`
      consume(ref, redacted, budget, hint)
      continue
    }

    if (ref.provider === CORE_CONVERSATION_REF_PROVIDER) {
      if (!deps.getConversationSummary) {
        throw new HelmxError('reference_provider_unavailable', `context reference provider '${ref.provider}' is unavailable on this runtime`, 404, { provider: ref.provider, id: ref.id })
      }
      const m = CONVERSATION_REF_ID_RE.exec(ref.id.trim())
      const targetId = m ? Number(m[1]) : NaN
      if (!m || !Number.isSafeInteger(targetId) || targetId < 1) {
        throw new HelmxError('validation_error', `invalid conversation reference id '${ref.id}': expected a positive integer conversation ID`, 400, { id: ref.id })
      }
      const targetSummary = deps.getConversationSummary(targetId)
      let artifacts: ReadonlyArray<ArtifactMetadata> = []
      if (deps.listConversationArtifacts) {
        try { artifacts = await Promise.resolve(deps.listConversationArtifacts(targetId)) } catch { artifacts = [] }
      }
      const hint = budget <= 0
        ? `Total context reference budget exhausted; inspect conversation:${targetId} via core:conversations.get / core:conversations.grep.`
        : `Inspect conversation:${targetId} via core:conversations.get / core:conversations.grep.`
      consume(ref, deps.redact(formatConversationPointer(targetSummary, artifacts, deps.redact)), budget, hint)
      continue
    }

    const resolver = requireResolver(deps.resolvePluginContextResolver, ref)
    checks.push(() => {
      requireResolver(deps.resolvePluginContextResolver, ref, resolver)
      const result: unknown = resolver.assertBeforeCommit?.({ reference: { ...ref }, conversationId: deps.conversation.id })
      if (result !== undefined) {
        if (result instanceof Promise) void result.catch(() => {})
        throw new HelmxError('invalid_context_reference_result', `context resolver '${ref.provider}' must check references synchronously without returning a value`, 500)
      }
    })
    if (budget <= 0) {
      consume(ref, '', 0, `Total context reference budget (${CONTEXT_REF_MAX_TOTAL_BYTES} bytes) exhausted; inspect '${ref.id}' via '${ref.provider}' directly.`)
      continue
    }
    const resolved = assertValidResolvedContent(ref.provider, ref.id, await resolver.resolve({
      reference: { ...ref }, conversation: deps.conversation, maxBytes: budget, ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    }))
    const redactedContent = deps.redact(resolved.content)
    const redactedBytes = Buffer.byteLength(redactedContent, 'utf8')
    const customHint = resolved.readMoreHint !== undefined ? deps.redact(resolved.readMoreHint) : undefined
    const hint = customHint?.trim() ? customHint : `Content truncated to ${budget} bytes; inspect '${ref.id}' via '${ref.provider}' for more.`
    consume(ref, redactedContent, budget, hint, resolved.contextHint, resolved.totalBytes !== undefined && resolved.totalBytes > redactedBytes)
  }

  return {
    block: blocks.length ? `<referenced_context>\n${blocks.join('\n')}\n</referenced_context>` : undefined,
    assertBeforeCommit() { for (const check of checks) check() },
  }
}
