/**
 * Conversation artifact completion & bounded context-reference resolution for `builtin:mentions`.
 *
 * Security & honesty invariants:
 * - Only current conversation artifacts are suggested in `@` completion (`list_artifacts`),
 *   with display names redacted and disk paths (`metadata.path`) never exposed;
 * - Context resolution (`HELMX_CONTEXT_RESOLVER_CAPABILITY_ID`) strictly validates `artifact:<id>`
 *   syntax (rejecting traversal/control chars/invalid line ranges with `400 validation_error`),
 *   verifies real conversation lineage (`self` + `parentConversationId` / `forkedFrom` up to 32 hops)
 *   before reading bytes (`403 artifact_forbidden` on unrelated conversations, `404 not_found` when absent),
 *   and bounds inline reads to `ARTIFACT_MAX_RESOLVE_READ_BYTES` (1 MiB);
 * - Binary payloads and oversized artifacts never emit garbled text or load unbounded buffers; they
 *   report verified metadata and actionable Web preview (`artifact:<id>`) / CLI pull guidance honestly.
 */
import {
  HelmxError,
  sniffBinaryMime,
  type ArtifactMetadata,
  type ComposerCompletionItem,
  type ContextReference,
  type ConversationSummary,
  type ResolvedContextReferenceContent,
} from '@helmx/protocol'

export const ARTIFACT_MENTIONS_MAX_RESULTS = 30 as const
export const ARTIFACT_MAX_RESOLVE_READ_BYTES = 1024 * 1024 // 1 MiB
const ARTIFACT_LINEAGE_MAX_DEPTH = 32
const MAX_LABEL_LENGTH = 256
const MAX_HINT_LENGTH = 512
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const ARTIFACT_REF_RE = /^artifact:([A-Za-z0-9][A-Za-z0-9._:-]{0,127})(?:#L(\d+)(?:-L?(\d+))?)?$/
const SAFE_PLAIN_FILENAME_RE = /^[A-Za-z0-9._-]+$/
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'])
const ARCHIVE_MIMES = new Set([
  'application/zip',
  'application/gzip',
  'application/x-tar',
  'application/x-7z-compressed',
  'application/vnd.rar',
])
const TEXT_LIKE_EXT_RE = /\.(?:md|mdx|markdown|txt|rst|log)$/i
const EXTRA_TEXT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'application/typescript',
  'application/x-typescript',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/x-toml',
  'application/x-ndjson',
  'application/graphql',
  'application/sql',
  'application/x-sh',
])

export type ArtifactCompletionIcon = 'file-text' | 'file-code' | 'archive' | 'file'

export interface ArtifactCompletionItem extends ComposerCompletionItem {
  hint: string
  icon: ArtifactCompletionIcon
  reference: ContextReference & {
    hint: string
    icon: ArtifactCompletionIcon
    target: string
  }
}

export interface ParsedArtifactReferenceId {
  readonly artifactId: string
  readonly startLine?: number
  readonly endLine?: number
}

function normalizeBaseMime(mimeType: string): string {
  return mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

export function isArtifactTextMime(mimeType: string): boolean {
  const base = normalizeBaseMime(mimeType)
  return (
    base.startsWith('text/') ||
    base.endsWith('+json') ||
    base.endsWith('+xml') ||
    EXTRA_TEXT_MIMES.has(base)
  )
}

export function artifactCompletionIcon(mimeType: string, name: string): ArtifactCompletionIcon {
  const base = normalizeBaseMime(mimeType)
  if (base === 'text/markdown' || base === 'text/plain' || (isArtifactTextMime(base) && TEXT_LIKE_EXT_RE.test(name))) {
    return 'file-text'
  }
  if (isArtifactTextMime(base)) {
    return 'file-code'
  }
  if (ARCHIVE_MIMES.has(base)) {
    return 'archive'
  }
  return 'file'
}

export function formatArtifactByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.trunc(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function sanitizeDisplayLabel(rawName: string, fallbackId: string): string {
  const cleaned = rawName.replace(/[\x00-\x1f\x7f]/g, '').trim()
  const base = cleaned !== '' ? cleaned : fallbackId
  if (base.length <= MAX_LABEL_LENGTH) return base
  return `${base.slice(0, MAX_LABEL_LENGTH - 3)}...`
}

function clampHint(hint: string): string {
  if (hint.length <= MAX_HINT_LENGTH) return hint
  return `${hint.slice(0, MAX_HINT_LENGTH - 3)}...`
}

function formatArtifactPullCommand(artifactId: string, fileName: string): string {
  const safeFile = fileName.replace(/[\\/\x00-\x1f\x7f]/g, '_').trim() || artifactId
  const outputArg = SAFE_PLAIN_FILENAME_RE.test(safeFile)
    ? `./${safeFile}`
    : `'./${safeFile.replaceAll("'", "'\\''")}'`
  const cmd = `helmx artifacts get ${artifactId} --output ${outputArg}`
  return cmd.includes('`') ? `\`\` ${cmd} \`\`` : `\`${cmd}\``
}

/**
 * Strictly parse a `builtin:mentions` artifact reference ID (`artifact:<id>` with optional
 * `#L<start>(-L?<end>)?`). Rejects path traversal, control characters, and inverted/zero line ranges.
 */
export function parseArtifactReferenceId(rawId: string): ParsedArtifactReferenceId {
  if (typeof rawId !== 'string' || CONTROL_CHAR_RE.test(rawId)) {
    throw new HelmxError(
      'validation_error',
      `invalid artifact reference id '${String(rawId)}': expected 'artifact:<id>'`,
      400,
      { id: rawId },
    )
  }
  const trimmed = rawId.trim()
  const match = ARTIFACT_REF_RE.exec(trimmed)
  if (match === null) {
    throw new HelmxError(
      'validation_error',
      `invalid artifact reference id '${rawId}': expected 'artifact:<id>' without paths or control characters`,
      400,
      { id: rawId },
    )
  }
  const artifactId = match[1]!
  if (artifactId.includes('..')) {
    throw new HelmxError(
      'validation_error',
      `invalid artifact reference id '${rawId}': '..' is forbidden in artifact IDs`,
      400,
      { id: rawId },
    )
  }
  if (match[2] === undefined) {
    return { artifactId }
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
      `invalid line range in artifact reference '${rawId}': startLine must be >= 1 and endLine >= startLine`,
      400,
      { id: rawId, startLine, endLine },
    )
  }
  return { artifactId, startLine, endLine }
}

export function toArtifactCompletionItem(
  artifact: ArtifactMetadata,
  pluginId: string,
  redact: (text: string) => string = (text) => text,
): ArtifactCompletionItem {
  const safeName = sanitizeDisplayLabel(redact(artifact.name), artifact.id)
  const hint = clampHint(
    redact(`${artifact.kind} · ${artifact.mimeType} · ${formatArtifactByteSize(artifact.size)}`),
  )
  const icon = artifactCompletionIcon(artifact.mimeType, safeName)
  const refId = `artifact:${artifact.id}`
  return {
    id: artifact.id,
    label: safeName,
    insertText: '',
    hint,
    icon,
    reference: {
      provider: pluginId,
      id: refId,
      label: safeName,
      hint,
      icon,
      target: refId,
    },
  }
}

export function rankAndFilterArtifacts(
  artifacts: readonly ArtifactMetadata[],
  conversationId: number,
  query: string,
  limit: number = ARTIFACT_MENTIONS_MAX_RESULTS,
  redact: (text: string) => string = (text) => text,
): ArtifactMetadata[] {
  if (limit <= 0) return []
  const normalized = query.trim().toLowerCase().replace(/^@+/, '')
  const tokens = normalized === '' ? [] : normalized.split(/\s+/).filter((t) => t.length > 0)

  const own = artifacts
    .filter((a) => a.conversationId === conversationId)
    .sort((a, b) => (b.createdAt - a.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  if (tokens.length === 0) {
    return own.slice(0, limit)
  }

  const matched: ArtifactMetadata[] = []
  for (const artifact of own) {
    const safeName = sanitizeDisplayLabel(redact(artifact.name), artifact.id)
    const haystack = `${safeName}\n${artifact.id}\n${artifact.kind}\n${artifact.mimeType}`.toLowerCase()
    if (tokens.every((token) => haystack.includes(token))) {
      matched.push(artifact)
      if (matched.length >= limit) break
    }
  }
  return matched
}

function tryDecodeStrictUtf8(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return undefined
  }
}

function truncateUtf8Safe(text: string, maxBytes: number): string {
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

function sliceOneBasedLines(text: string, startLine: number, endLine: number): { sliced: string; totalLines: number } {
  const lines = text.split(/\r?\n/)
  return {
    sliced: lines.slice(startLine - 1, endLine).join('\n'),
    totalLines: lines.length,
  }
}

function formatBinaryArtifactSummary(
  metadata: ArtifactMetadata,
  safeName: string,
  redact: (text: string) => string,
): ResolvedContextReferenceContent {
  const baseMime = normalizeBaseMime(metadata.mimeType)
  const lines = [
    `Binary Artifact: ${safeName}`,
    `Artifact ID: ${metadata.id}`,
    `Kind: ${metadata.kind}`,
    `MIME Type: ${metadata.mimeType}`,
    `Size: ${metadata.size} bytes (${formatArtifactByteSize(metadata.size)})`,
    '',
    'Content is binary and not inlined as text.',
    `- Web preview / link: [${safeName}](artifact:${metadata.id})`,
    `- Pull locally via CLI in bash: ${formatArtifactPullCommand(metadata.id, safeName)}`,
    ...(IMAGE_MIMES.has(baseMime)
      ? ['- To inspect this image visually in the turn, attach it directly to the message rather than only referencing it.']
      : []),
  ]
  return {
    content: redact(lines.join('\n')),
    contextHint: redact(
      `Binary artifact metadata only; preview via artifact:${metadata.id} or pull with helmx artifacts get ${metadata.id}.`,
    ),
  }
}

function formatOversizedArtifactSummary(
  metadata: ArtifactMetadata,
  safeName: string,
  maxReadBytes: number,
  redact: (text: string) => string,
): ResolvedContextReferenceContent {
  const lines = [
    `Oversized Text Artifact: ${safeName}`,
    `Artifact ID: ${metadata.id}`,
    `Kind: ${metadata.kind}`,
    `MIME Type: ${metadata.mimeType}`,
    `Size: ${metadata.size} bytes (${formatArtifactByteSize(metadata.size)})`,
    '',
    `Artifact exceeds the ${maxReadBytes}-byte inline resolution limit and was not loaded in full.`,
    `- Paginate or search via tool: read_artifact({ id: "${metadata.id}", offset: 0, limit: 16384 }) or read_artifact({ id: "${metadata.id}", query: "<keyword>" })`,
    `- Web preview / link: [${safeName}](artifact:${metadata.id})`,
    `- Pull locally via CLI in bash: ${formatArtifactPullCommand(metadata.id, safeName)}`,
  ]
  return {
    content: redact(lines.join('\n')),
    totalBytes: metadata.size,
    readMoreHint: redact(
      `Artifact exceeds ${maxReadBytes} bytes (${metadata.size} bytes total); inspect with read_artifact({ id: "${metadata.id}", offset: 0, limit: 16384 }).`,
    ),
  }
}

export interface ArtifactContextResolverHost {
  getConversation(id: number): ConversationSummary
  listConversations(filter?: { sort?: 'updatedAt'; limit?: number }): ConversationSummary[]
  listArtifacts(conversationId: number): Promise<ArtifactMetadata[]>
  readArtifact(conversationId: number, artifactId: string): Promise<{ metadata: ArtifactMetadata; bytes: Uint8Array }>
  redact(text: string): string
}

/**
 * Collect the verified conversation IDs accessible to `conversationId`:
 * itself plus its `parentConversationId` and `forkedFrom.conversationId` lineage (32-hop cycle-safe).
 */
export function collectAccessibleArtifactLineageIds(
  getConversation: (id: number) => ConversationSummary,
  conversationId: number,
): { orderedIds: number[]; seen: Set<number> } {
  const root = getConversation(conversationId)
  const orderedIds: number[] = []
  const seen = new Set<number>([root.id])
  const queue: Array<{ conv: ConversationSummary | undefined; id: number; depth: number }> = [
    { conv: root, id: root.id, depth: 0 },
  ]

  for (let i = 0; i < queue.length; i += 1) {
    const entry = queue[i]!
    orderedIds.push(entry.id)
    if (entry.depth >= ARTIFACT_LINEAGE_MAX_DEPTH || entry.conv === undefined) continue
    for (const nextId of [entry.conv.parentConversationId, entry.conv.forkedFrom?.conversationId]) {
      if (typeof nextId !== 'number' || !Number.isSafeInteger(nextId) || nextId <= 0 || seen.has(nextId)) {
        continue
      }
      seen.add(nextId)
      let nextConv: ConversationSummary | undefined
      try {
        nextConv = getConversation(nextId)
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'not_found') {
          nextConv = undefined
        } else {
          throw err
        }
      }
      queue.push({ conv: nextConv, id: nextId, depth: entry.depth + 1 })
    }
  }
  return { orderedIds, seen }
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new HelmxError('aborted', 'Artifact context resolution aborted', 499)
  }
}

export async function resolveArtifactContextReference(input: {
  reference: ContextReference
  conversation: ConversationSummary
  maxBytes: number
  signal?: AbortSignal
  host: ArtifactContextResolverHost
}): Promise<ResolvedContextReferenceContent> {
  const { reference, conversation, maxBytes, signal, host } = input
  assertNotAborted(signal)

  const parsed = parseArtifactReferenceId(reference.id)
  const { orderedIds, seen } = collectAccessibleArtifactLineageIds(
    (id) => host.getConversation(id),
    conversation.id,
  )

  let matchedMeta: ArtifactMetadata | undefined
  for (const cid of orderedIds) {
    assertNotAborted(signal)
    const items = await host.listArtifacts(cid)
    const hit = items.find((item) => item.id === parsed.artifactId && item.conversationId === cid)
    if (hit !== undefined) {
      matchedMeta = hit
      break
    }
  }

  if (matchedMeta === undefined) {
    // Distinguish cross-conversation forbidden (403) from missing (404) via metadata-only lookup,
    // without reading disk bytes for unauthorized conversations.
    const others = host.listConversations({ sort: 'updatedAt', limit: 200 })
    for (const conv of others) {
      if (seen.has(conv.id)) continue
      assertNotAborted(signal)
      const otherArtifacts = await host.listArtifacts(conv.id)
      if (otherArtifacts.some((item) => item.id === parsed.artifactId)) {
        throw new HelmxError(
          'artifact_forbidden',
          `artifact '${parsed.artifactId}' belongs to conversation ${conv.id} and is not accessible from conversation ${conversation.id}`,
          403,
          { conversationId: conversation.id, artifactId: parsed.artifactId },
        )
      }
    }
    throw new HelmxError('not_found', `artifact not found: ${parsed.artifactId}`, 404, {
      artifactId: parsed.artifactId,
    })
  }

  const redact = (text: string): string => host.redact(text)
  const safeName = sanitizeDisplayLabel(redact(matchedMeta.name), matchedMeta.id)
  const baseMime = normalizeBaseMime(matchedMeta.mimeType)

  if (!isArtifactTextMime(baseMime) && baseMime !== 'application/octet-stream') {
    return formatBinaryArtifactSummary(matchedMeta, safeName, redact)
  }

  if (matchedMeta.size > ARTIFACT_MAX_RESOLVE_READ_BYTES) {
    return formatOversizedArtifactSummary(matchedMeta, safeName, ARTIFACT_MAX_RESOLVE_READ_BYTES, redact)
  }

  const { metadata, bytes } = await host.readArtifact(matchedMeta.conversationId, matchedMeta.id)
  assertNotAborted(signal)

  if (!seen.has(metadata.conversationId)) {
    throw new HelmxError(
      'artifact_forbidden',
      `artifact '${parsed.artifactId}' is outside conversation ${conversation.id}'s accessible lineage`,
      403,
      { conversationId: conversation.id, artifactId: parsed.artifactId },
    )
  }

  if (bytes.byteLength > ARTIFACT_MAX_RESOLVE_READ_BYTES) {
    return formatOversizedArtifactSummary(metadata, safeName, ARTIFACT_MAX_RESOLVE_READ_BYTES, redact)
  }

  const decoded = tryDecodeStrictUtf8(bytes)
  const sniffedBinary =
    baseMime === 'application/octet-stream' && sniffBinaryMime(bytes, metadata.name).inlineSafe
  if (decoded === undefined || sniffedBinary) {
    return formatBinaryArtifactSummary(metadata, safeName, redact)
  }

  let selectedText = decoded
  let lineNote: string | undefined
  if (parsed.startLine !== undefined) {
    const endLine = parsed.endLine ?? parsed.startLine
    const sliced = sliceOneBasedLines(decoded, parsed.startLine, endLine)
    selectedText = sliced.sliced
    lineNote =
      endLine === parsed.startLine
        ? `Line ${parsed.startLine} of ${sliced.totalLines}`
        : `Lines ${parsed.startLine}-${endLine} of ${sliced.totalLines}`
  }

  const redactedText = redact(selectedText)
  const fullBytes = Buffer.byteLength(redactedText, 'utf8')
  const effectiveMaxBytes = Math.max(0, maxBytes)
  const safeMetaName = sanitizeDisplayLabel(redact(metadata.name), metadata.id)

  if (fullBytes > effectiveMaxBytes) {
    const truncated = truncateUtf8Safe(redactedText, effectiveMaxBytes)
    return {
      content: truncated,
      totalBytes: fullBytes,
      readMoreHint: redact(
        `Truncated from ${fullBytes} bytes${lineNote ? ` (${lineNote})` : ''}; use read_artifact({ id: "${metadata.id}", offset: 0, limit: 16384 }) or read_artifact({ id: "${metadata.id}", query: "<keyword>" }) to inspect the remainder.`,
      ),
    }
  }

  return {
    content: redactedText,
    totalBytes: fullBytes,
    contextHint: redact(
      `${lineNote ? `${lineNote} of ` : ''}Artifact ${metadata.id} (${safeMetaName}, ${metadata.mimeType}, ${metadata.size} bytes); preview via artifact:${metadata.id} or inspect with read_artifact({ id: "${metadata.id}" }).`,
    ),
  }
}
