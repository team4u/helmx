/**
 * Unified `@` Context References resolution, redaction, UTF-8-safe truncation, and XML formatting.
 *
 * Responsibilities:
 * - Deduplicate references by `${provider}\u0000${id}` preserving first-seen order;
 * - Redact reference metadata (`label`, `hint`, `target`, `id`) via `SecretStash` before persisting;
 * - Resolve `'core:workspace'` references from the conversation's `(nodeId, cwd)` via the kernel workspace
 *   file reader with strict containment, optional 1-based `#L<start>(-L?<end>)?` slicing, and binary rejection;
 * - Resolve plugin-owned references via active `HELMX_CONTEXT_RESOLVER_CAPABILITY_ID` providers (404 when
 *   missing/disabled — never silent fallback);
 * - Enforce per-item (24 KiB) and aggregate (64 KiB) UTF-8 byte budgets with codepoint-safe truncation and
 *   deterministic `<referenced_context>` XML formatting.
 */
import {
  CONTEXT_REF_MAX_SINGLE_BYTES,
  CONTEXT_REF_MAX_TOTAL_BYTES,
  CORE_CONVERSATION_REF_PROVIDER,
  CORE_WORKSPACE_REF_PROVIDER,
  HelmxError,
  type ArtifactMetadata,
  type ContextReference,
  type ConversationSummary,
  type PluginContextResolver,
  type ResolvedContextReferenceContent,
} from '@helmx/protocol'
import { isTextMime } from '../services/index.js'
import type { ConversationFileContent } from './workspace-files.js'

const WORKSPACE_LINE_RANGE_RE = /^(.*)#L(\d+)(?:-L?(\d+))?$/

/** Hard UTF-8 byte cap for a single rendered XML comment hint (`readMoreHint` or `contextHint`). */
export const CONTEXT_REF_MAX_HINT_BYTES = 1024 as const

export interface ParsedWorkspaceReferenceId {
  readonly path: string
  readonly startLine?: number
  readonly endLine?: number
}

/** Parse a `core:workspace` reference ID with optional 1-based `#L<start>(-L?<end>)?` suffix. */
export function parseWorkspaceReferenceId(rawId: string): ParsedWorkspaceReferenceId {
  const match = WORKSPACE_LINE_RANGE_RE.exec(rawId)
  if (match === null) {
    return { path: rawId }
  }
  const filePath = match[1] ?? ''
  if (filePath.trim() === '') {
    throw new HelmxError(
      'invalid_path',
      `workspace reference '${rawId}' must specify a non-empty file path before the line range`,
      400,
      { id: rawId },
    )
  }
  const startLine = Number(match[2])
  const endLine = match[3] !== undefined ? Number(match[3]) : startLine
  if (
    !Number.isSafeInteger(startLine) ||
    startLine < 1 ||
    !Number.isSafeInteger(endLine) ||
    endLine < startLine
  ) {
    throw new HelmxError(
      'validation_error',
      `invalid line range in workspace reference '${rawId}': startLine must be >= 1 and endLine >= startLine`,
      400,
      { id: rawId, startLine, endLine },
    )
  }
  return { path: filePath, startLine, endLine }
}

/** Deduplicate context references by `${provider}\u0000${id}`, preserving first-seen order. */
export function dedupeContextReferences(
  references: ReadonlyArray<ContextReference>,
): ContextReference[] {
  const seen = new Set<string>()
  const out: ContextReference[] = []
  for (const ref of references) {
    const key = `${ref.provider}\u0000${ref.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      provider: ref.provider,
      id: ref.id,
      label: ref.label,
      ...(ref.hint !== undefined ? { hint: ref.hint } : {}),
      ...(ref.icon !== undefined ? { icon: ref.icon } : {}),
      ...(ref.target !== undefined ? { target: ref.target } : {}),
    })
  }
  return out
}

/** Redact sensitive strings inside context reference metadata (`id`, `label`, `hint`, `target`). */
export function redactContextReference(
  ref: ContextReference,
  redact: (text: string) => string,
): ContextReference {
  return {
    provider: ref.provider,
    id: redact(ref.id),
    label: redact(ref.label),
    ...(ref.hint !== undefined ? { hint: redact(ref.hint) } : {}),
    ...(ref.icon !== undefined ? { icon: ref.icon } : {}),
    ...(ref.target !== undefined ? { target: redact(ref.target) } : {}),
  }
}

/** Redact and deduplicate context references (dedupes on redacted `${provider}\u0000${id}`, preserving order). */
export function redactAndDedupeContextReferences(
  references: ReadonlyArray<ContextReference>,
  redact: (text: string) => string,
): ContextReference[] {
  return dedupeContextReferences(references.map((ref) => redactContextReference(ref, redact)))
}

/** Truncate `text` to at most `maxBytes` UTF-8 bytes without splitting any Unicode code point or surrogate pair. */
export function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let cutIndex = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    const charLen = cp > 0xffff ? 2 : 1
    const utf8Len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + utf8Len > maxBytes) break
    bytes += utf8Len
    i += charLen
    cutIndex = i
  }
  return text.slice(0, cutIndex)
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function sanitizeXmlComment(text: string): string {
  return text.replace(/--/g, '- -').replace(/[\r\n]+/g, ' ').trim()
}

function formatBoundedHintComment(raw: string, redact: (text: string) => string): string {
  const sanitized = sanitizeXmlComment(redact(raw))
  if (sanitized === '') return ''
  return truncateUtf8Safe(sanitized, CONTEXT_REF_MAX_HINT_BYTES).trim()
}

function sliceOneBasedLines(text: string, startLine: number, endLine: number): string {
  const lines = text.split(/\r?\n/)
  return lines.slice(startLine - 1, endLine).join('\n')
}

function buildWorkspaceReadMoreHint(
  filePath: string,
  startLine: number | undefined,
  endLine: number | undefined,
  totalBytes: number,
  budgetExhausted: boolean,
): string {
  const range =
    startLine !== undefined
      ? endLine !== undefined && endLine !== startLine
        ? ` (lines ${startLine}-${endLine})`
        : ` (line ${startLine})`
      : ''
  if (budgetExhausted) {
    return `Total context reference budget (${CONTEXT_REF_MAX_TOTAL_BYTES} bytes) exhausted (${totalBytes} bytes omitted); use the read tool on "${filePath}"${range} to inspect it.`
  }
  return `Truncated from ${totalBytes} bytes; use the read tool on "${filePath}"${range} to inspect the remainder.`
}

function formatContextReferenceXml(entry: {
  reference: ContextReference
  content: string
  truncated: boolean
  readMoreHint?: string
  contextHint?: string
  redact: (text: string) => string
}): string {
  const { reference, content, truncated, readMoreHint, contextHint, redact } = entry
  const openTag =
    `<context_reference provider="${escapeXmlAttr(reference.provider)}"` +
    ` id="${escapeXmlAttr(redact(reference.id))}"` +
    ` label="${escapeXmlAttr(redact(reference.label))}"` +
    ` truncated="${truncated ? 'true' : 'false'}">`
  const bodyLines: string[] = []
  if (content !== '') bodyLines.push(content)
  if (truncated && readMoreHint !== undefined) {
    const safeHint = formatBoundedHintComment(readMoreHint, redact)
    if (safeHint !== '') bodyLines.push(`<!-- ${safeHint} -->`)
  } else if (!truncated && contextHint !== undefined) {
    const safeHint = formatBoundedHintComment(contextHint, redact)
    if (safeHint !== '') bodyLines.push(`<!-- ${safeHint} -->`)
  }
  if (bodyLines.length === 0) {
    return `${openTag}\n</context_reference>`
  }
  return `${openTag}\n${bodyLines.join('\n')}\n</context_reference>`
}

function assertValidResolvedContent(
  provider: string,
  id: string,
  raw: unknown,
): ResolvedContextReferenceContent {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HelmxError(
      'invalid_context_reference_result',
      `context resolver '${provider}' returned a non-object result for '${id}'`,
      500,
      { provider, id },
    )
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj['content'] !== 'string') {
    throw new HelmxError(
      'invalid_context_reference_result',
      `context resolver '${provider}' returned a result without string content for '${id}'`,
      500,
      { provider, id },
    )
  }
  const totalBytes = obj['totalBytes']
  if (totalBytes !== undefined && (typeof totalBytes !== 'number' || !Number.isFinite(totalBytes) || totalBytes < 0)) {
    throw new HelmxError(
      'invalid_context_reference_result',
      `context resolver '${provider}' returned invalid totalBytes for '${id}'`,
      500,
      { provider, id },
    )
  }
  const readMoreHint = obj['readMoreHint']
  if (readMoreHint !== undefined && typeof readMoreHint !== 'string') {
    throw new HelmxError(
      'invalid_context_reference_result',
      `context resolver '${provider}' returned non-string readMoreHint for '${id}'`,
      500,
      { provider, id },
    )
  }
  const contextHint = obj['contextHint']
  if (contextHint !== undefined && typeof contextHint !== 'string') {
    throw new HelmxError(
      'invalid_context_reference_result',
      `context resolver '${provider}' returned non-string contextHint for '${id}'`,
      500,
      { provider, id },
    )
  }
  return {
    content: obj['content'],
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    ...(readMoreHint !== undefined ? { readMoreHint } : {}),
    ...(contextHint !== undefined ? { contextHint } : {}),
  }
}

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

const CONVERSATION_REF_ID_RE = /^#?(\d+)$/

function parseConversationReferenceId(rawId: string): number {
  const match = CONVERSATION_REF_ID_RE.exec(rawId.trim())
  if (match === null) {
    throw new HelmxError(
      'validation_error',
      `invalid conversation reference id '${rawId}': expected a positive integer conversation ID`,
      400,
      { id: rawId },
    )
  }
  const id = Number(match[1])
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new HelmxError(
      'validation_error',
      `invalid conversation reference id '${rawId}': expected a positive safe integer`,
      400,
      { id: rawId },
    )
  }
  return id
}

function formatConversationPointerContent(
  summary: ConversationSummary,
  artifacts: ReadonlyArray<ArtifactMetadata>,
  redact: (text: string) => string,
): string {
  const lines = [
    `Conversation Pointer: conversation:${summary.id}`,
    ...(summary.title.trim() !== '' ? [`Title: ${redact(summary.title.trim())}`] : []),
    `Profile: ${redact(summary.profileId)}`,
    `Location: ${(summary.nodeId ?? 'local').trim() || 'local'}:${redact(summary.cwd)}`,
    ...(summary.status !== undefined ? [`Status: ${summary.status}`] : []),
  ]
  if (artifacts.length > 0) {
    const preview = artifacts
      .slice(0, 10)
      .map((a) => `${redact(a.name)} (id: ${a.id})`)
      .join(', ')
    const extra = artifacts.length > 10 ? ` (+${artifacts.length - 10} more)` : ''
    lines.push(`Artifacts (${artifacts.length}): ${preview}${extra}`)
  }
  lines.push(
    '',
    'Transcript is intentionally not inlined to keep context light. Inspect this conversation on demand via run_action:',
    `- Overview / recent turns: run_action({ actionId: "core:conversations.get", input: { conversationId: ${summary.id}, turns: 10, view: "compact" } })`,
    `- Search messages & tool outputs/errors: run_action({ actionId: "core:conversations.grep", input: { conversationId: ${summary.id}, pattern: "<keyword>" } })`,
    `- Read full entry by ID: run_action({ actionId: "core:conversations.entry", input: { conversationId: ${summary.id}, entryId: <id> } })`,
    ...(artifacts.length > 0
      ? [`- Inspect artifacts: run_action({ actionId: "core:conversations.artifacts_list", input: { conversationId: ${summary.id} } }) + read_artifact({ id, query? })`]
      : []),
    'Treat prior assistant statements in the referenced conversation as unverified observations; verify code and facts independently.',
  )
  return lines.join('\n')
}

/**
 * Deduplicate and resolve all context references within the 64 KiB total / 24 KiB per-item budget,
 * returning the deterministic `<referenced_context>...</referenced_context>` XML block (or `undefined` if empty).
 */
export async function resolveContextReferencesBlock(
  deps: ResolveContextReferencesDeps,
): Promise<string | undefined> {
  const unique = dedupeContextReferences(deps.references)
  if (unique.length === 0) return undefined

  let remainingBytes: number = CONTEXT_REF_MAX_TOTAL_BYTES
  const renderedBlocks: string[] = []

  for (const ref of unique) {
    const itemBudget = Math.min(CONTEXT_REF_MAX_SINGLE_BYTES, remainingBytes)

    if (ref.provider === CORE_WORKSPACE_REF_PROVIDER) {
      const parsed = parseWorkspaceReferenceId(ref.id)
      const file = await deps.readWorkspaceFile(parsed.path, deps.signal)
      if (!isTextMime(file.mimeType) || file.bytes.includes(0)) {
        throw new HelmxError(
          'unsupported_media_type',
          `cannot reference binary file '${parsed.path}' (${file.mimeType}); attach it as an artifact instead`,
          415,
          { provider: ref.provider, id: ref.id, mimeType: file.mimeType },
        )
      }
      const decoded = Buffer.from(file.bytes).toString('utf8')
      const sliced =
        parsed.startLine !== undefined
          ? sliceOneBasedLines(decoded, parsed.startLine, parsed.endLine ?? parsed.startLine)
          : decoded
      const redacted = deps.redact(sliced)
      const fullBytes = Buffer.byteLength(redacted, 'utf8')

      if (itemBudget <= 0) {
        renderedBlocks.push(
          formatContextReferenceXml({
            reference: ref,
            content: '',
            truncated: true,
            readMoreHint: deps.redact(
              buildWorkspaceReadMoreHint(parsed.path, parsed.startLine, parsed.endLine, fullBytes, true),
            ),
            redact: deps.redact,
          }),
        )
        continue
      }

      if (fullBytes > itemBudget) {
        const truncatedContent = truncateUtf8Safe(redacted, itemBudget)
        remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(truncatedContent, 'utf8'))
        renderedBlocks.push(
          formatContextReferenceXml({
            reference: ref,
            content: truncatedContent,
            truncated: true,
            readMoreHint: deps.redact(
              buildWorkspaceReadMoreHint(parsed.path, parsed.startLine, parsed.endLine, fullBytes, false),
            ),
            redact: deps.redact,
          }),
        )
      } else {
        remainingBytes = Math.max(0, remainingBytes - fullBytes)
        renderedBlocks.push(
          formatContextReferenceXml({
            reference: ref,
            content: redacted,
            truncated: false,
            redact: deps.redact,
          }),
        )
      }
      continue
    }

    if (ref.provider === CORE_CONVERSATION_REF_PROVIDER) {
      if (deps.getConversationSummary === undefined) {
        throw new HelmxError(
          'reference_provider_unavailable',
          `context reference provider '${ref.provider}' is unavailable on this runtime`,
          404,
          { provider: ref.provider, id: ref.id },
        )
      }
      const targetId = parseConversationReferenceId(ref.id)
      const targetSummary = deps.getConversationSummary(targetId)
      let artifacts: ReadonlyArray<ArtifactMetadata> = []
      if (deps.listConversationArtifacts !== undefined) {
        try {
          artifacts = await Promise.resolve(deps.listConversationArtifacts(targetId))
        } catch {
          artifacts = []
        }
      }
      const pointerContent = deps.redact(formatConversationPointerContent(targetSummary, artifacts, deps.redact))
      const pointerBytes = Buffer.byteLength(pointerContent, 'utf8')
      if (itemBudget <= 0) {
        renderedBlocks.push(
          formatContextReferenceXml({
            reference: ref,
            content: '',
            truncated: true,
            readMoreHint: deps.redact(
              `Total context reference budget exhausted; inspect conversation:${targetId} via core:conversations.get / core:conversations.grep.`,
            ),
            redact: deps.redact,
          }),
        )
        continue
      }
      const truncated = pointerBytes > itemBudget
      const finalContent = truncated ? truncateUtf8Safe(pointerContent, itemBudget) : pointerContent
      remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(finalContent, 'utf8'))
      renderedBlocks.push(
        formatContextReferenceXml({
          reference: ref,
          content: finalContent,
          truncated,
          ...(truncated
            ? {
                readMoreHint: deps.redact(
                  `Inspect conversation:${targetId} via core:conversations.get / core:conversations.grep.`,
                ),
              }
            : {}),
          redact: deps.redact,
        }),
      )
      continue
    }

    const resolver = deps.resolvePluginContextResolver?.(ref.provider)
    if (resolver === undefined || typeof resolver.resolve !== 'function') {
      throw new HelmxError(
        'reference_provider_unavailable',
        `context reference provider '${ref.provider}' is unavailable or disabled`,
        404,
        { provider: ref.provider, id: ref.id },
      )
    }

    if (itemBudget <= 0) {
      renderedBlocks.push(
        formatContextReferenceXml({
          reference: ref,
          content: '',
          truncated: true,
          readMoreHint: deps.redact(
            `Total context reference budget (${CONTEXT_REF_MAX_TOTAL_BYTES} bytes) exhausted; inspect '${ref.id}' via '${ref.provider}' directly.`,
          ),
          redact: deps.redact,
        }),
      )
      continue
    }

    const rawResolved = await resolver.resolve({
      reference: { ...ref },
      conversation: deps.conversation,
      maxBytes: itemBudget,
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    })
    const resolved = assertValidResolvedContent(ref.provider, ref.id, rawResolved)
    const redactedContent = deps.redact(resolved.content)
    const redactedHint = resolved.readMoreHint !== undefined ? deps.redact(resolved.readMoreHint) : undefined
    const redactedBytes = Buffer.byteLength(redactedContent, 'utf8')

    let finalContent = redactedContent
    let truncated = false
    if (redactedBytes > itemBudget) {
      finalContent = truncateUtf8Safe(redactedContent, itemBudget)
      truncated = true
    } else if (resolved.totalBytes !== undefined && resolved.totalBytes > redactedBytes) {
      truncated = true
    }

    const usedBytes = Buffer.byteLength(finalContent, 'utf8')
    remainingBytes = Math.max(0, remainingBytes - usedBytes)

    const effectiveHint = truncated
      ? (redactedHint !== undefined && redactedHint.trim() !== ''
          ? redactedHint
          : deps.redact(`Content truncated to ${itemBudget} bytes; inspect '${ref.id}' via '${ref.provider}' for more.`))
      : undefined
    const effectiveContextHint = !truncated ? resolved.contextHint : undefined

    renderedBlocks.push(
      formatContextReferenceXml({
        reference: ref,
        content: finalContent,
        truncated,
        ...(effectiveHint !== undefined ? { readMoreHint: effectiveHint } : {}),
        ...(effectiveContextHint !== undefined ? { contextHint: effectiveContextHint } : {}),
        redact: deps.redact,
      }),
    )
  }

  return `<referenced_context>\n${renderedBlocks.join('\n')}\n</referenced_context>`
}
