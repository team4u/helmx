/**
 * Conversation artifact completion & bounded context-reference resolution for `builtin:mentions`.
 *
 * Security & honesty invariants:
 * - Only current conversation artifacts are suggested in `@` completion (`list_artifacts`),
 *   with display names redacted and disk paths (`metadata.path`) never exposed;
 * - Context resolution (`HELMX_CONTEXT_RESOLVER_CAPABILITY_ID`) strictly validates `artifact:<id>`
 *   syntax (rejecting traversal/control chars/invalid or out-of-range line specs with `400 validation_error`),
 *   verifies live conversation lineage (`self` + `parentConversationId` / `forkedFrom` up to 32 hops,
 *   skipping deleted/tombstoned ancestors) before reading bytes (returning scope-bounded `404 not_found`
 *   without scanning unrelated conversations or leaking artifact existence), and bounds inline reads
 *   to `ARTIFACT_MAX_RESOLVE_READ_BYTES` (1 MiB);
 * - Binary payloads and oversized artifacts never emit garbled text or load unbounded buffers; they
 *   report verified metadata within `maxBytes` and actionable Web preview (`artifact:<id>`) / CLI pull guidance honestly.
 */
import {
  HelmxError,
  sniffBinaryMime,
  type ArtifactMetadata,
  type ComposerCompletionItem,
  type ContextReference,
  type ConversationSummary,
  type ReadArtifactOptions,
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

function fitSummaryToBudget(input: {
  fullText: string
  compactText: string
  totalBytes: number
  hint: string
  maxBytes: number
  redact: (text: string) => string
  preserveFullAsNonTruncated: boolean
}): ResolvedContextReferenceContent {
  const { fullText, compactText, totalBytes, hint, maxBytes, redact, preserveFullAsNonTruncated } = input
  const safeHint = redact(hint)
  const redactedFull = redact(fullText)
  if (Buffer.byteLength(redactedFull, 'utf8') <= maxBytes) {
    if (preserveFullAsNonTruncated) {
      return {
        content: redactedFull,
        contextHint: safeHint,
      }
    }
    return {
      content: redactedFull,
      totalBytes,
      readMoreHint: safeHint,
    }
  }

  const redactedCompact = redact(compactText)
  const boundedContent =
    Buffer.byteLength(redactedCompact, 'utf8') <= maxBytes
      ? redactedCompact
      : truncateUtf8Safe(redactedCompact, maxBytes)
  return {
    content: boundedContent,
    totalBytes: Math.max(totalBytes, Buffer.byteLength(redactedFull, 'utf8')),
    readMoreHint: safeHint,
  }
}

function formatBinaryArtifactSummary(
  metadata: ArtifactMetadata,
  safeName: string,
  maxBytes: number,
  redact: (text: string) => string,
): ResolvedContextReferenceContent {
  const baseMime = normalizeBaseMime(metadata.mimeType)
  const pullCmd = formatArtifactPullCommand(metadata.id, safeName)
  const lines = [
    `Binary Artifact: ${safeName}`,
    `Artifact ID: ${metadata.id}`,
    `Kind: ${metadata.kind}`,
    `MIME Type: ${metadata.mimeType}`,
    `Size: ${metadata.size} bytes (${formatArtifactByteSize(metadata.size)})`,
    '',
    'Content is binary and not inlined as text.',
    `- Web preview / link: [${safeName}](artifact:${metadata.id})`,
    `- Pull locally via CLI in bash: ${pullCmd}`,
    ...(IMAGE_MIMES.has(baseMime)
      ? ['- To inspect this image visually in the turn, attach it directly to the message rather than only referencing it.']
      : []),
  ]
  return fitSummaryToBudget({
    fullText: lines.join('\n'),
    compactText: `Binary Artifact ${metadata.id} (${safeName}, ${metadata.mimeType}, ${formatArtifactByteSize(metadata.size)}); pull: ${pullCmd}`,
    totalBytes: metadata.size,
    hint: `Binary artifact metadata only; preview via artifact:${metadata.id} or pull with helmx artifacts get ${metadata.id}.`,
    maxBytes,
    redact,
    preserveFullAsNonTruncated: true,
  })
}

function formatOversizedArtifactSummary(
  metadata: ArtifactMetadata,
  safeName: string,
  maxReadBytes: number,
  maxBytes: number,
  redact: (text: string) => string,
): ResolvedContextReferenceContent {
  const baseMime = normalizeBaseMime(metadata.mimeType)
  const heading = isArtifactTextMime(baseMime)
    ? `Oversized Text Artifact: ${safeName}`
    : `Oversized Artifact: ${safeName}`
  const compactHeading = isArtifactTextMime(baseMime) ? 'Oversized Text Artifact' : 'Oversized Artifact'
  const lines = [
    heading,
    `Artifact ID: ${metadata.id}`,
    `Kind: ${metadata.kind}`,
    `MIME Type: ${metadata.mimeType}`,
    `Size: ${metadata.size} bytes (${formatArtifactByteSize(metadata.size)})`,
    '',
    `Artifact exceeds the ${maxReadBytes}-byte inline resolution limit and was not loaded in full.`,
    ...(isArtifactTextMime(baseMime)
      ? [`- Paginate or search via tool: read_artifact({ id: "${metadata.id}", offset: 0, limit: 16384 }) or read_artifact({ id: "${metadata.id}", query: "<keyword>" })`]
      : []),
    `- Web preview / link: [${safeName}](artifact:${metadata.id})`,
    `- Pull locally via CLI in bash: ${formatArtifactPullCommand(metadata.id, safeName)}`,
  ]
  const actionHint = isArtifactTextMime(baseMime)
    ? `inspect with read_artifact({ id: "${metadata.id}", offset: 0, limit: 16384 })`
    : `preview via artifact:${metadata.id} or pull with helmx artifacts get ${metadata.id}`
  return fitSummaryToBudget({
    fullText: lines.join('\n'),
    compactText: `${compactHeading} ${metadata.id} (${safeName}, ${formatArtifactByteSize(metadata.size)} > ${maxReadBytes}B limit); ${actionHint}.`,
    totalBytes: metadata.size,
    hint: `Artifact exceeds ${maxReadBytes} bytes (${metadata.size} bytes total); ${actionHint}.`,
    maxBytes,
    redact,
    preserveFullAsNonTruncated: false,
  })
}

export interface ArtifactContextResolverHost {
  getConversation(id: number): ConversationSummary
  listArtifacts(conversationId: number): Promise<ArtifactMetadata[]>
  readArtifact(
    conversationId: number,
    artifactId: string,
    options?: ReadArtifactOptions,
  ): Promise<{ metadata: ArtifactMetadata; bytes: Uint8Array }>
  redact(text: string): string
}

/**
 * Collect the verified live conversation IDs accessible to `conversationId`:
 * itself plus its non-deleted `parentConversationId` and `forkedFrom.conversationId` lineage (32-hop cycle-safe).
 */
export function collectAccessibleArtifactLineageIds(
  getConversation: (id: number) => ConversationSummary,
  conversationId: number,
): { orderedIds: number[]; accessibleIds: Set<number> } {
  const root = getConversation(conversationId)
  const orderedIds: number[] = []
  const accessibleIds = new Set<number>()
  const visited = new Set<number>([root.id])
  const queue: Array<{ conv: ConversationSummary; depth: number }> = [
    { conv: root, depth: 0 },
  ]

  for (let i = 0; i < queue.length; i += 1) {
    const entry = queue[i]!
    orderedIds.push(entry.conv.id)
    accessibleIds.add(entry.conv.id)
    if (entry.depth >= ARTIFACT_LINEAGE_MAX_DEPTH) continue
    for (const nextId of [entry.conv.parentConversationId, entry.conv.forkedFrom?.conversationId]) {
      if (typeof nextId !== 'number' || !Number.isSafeInteger(nextId) || nextId <= 0 || visited.has(nextId)) {
        continue
      }
      visited.add(nextId)
      let nextConv: ConversationSummary
      try {
        nextConv = getConversation(nextId)
      } catch (err) {
        // Deleted/tombstoned ancestor or fork-source conversations cannot contribute artifacts.
        if (err instanceof HelmxError && err.code === 'not_found') {
          continue
        }
        throw err
      }
      queue.push({ conv: nextConv, depth: entry.depth + 1 })
    }
  }
  return { orderedIds, accessibleIds }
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

  const effectiveMaxBytes = Math.max(0, maxBytes)
  const parsed = parseArtifactReferenceId(reference.id)
  const { orderedIds, accessibleIds } = collectAccessibleArtifactLineageIds(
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
    // Do not scan unrelated conversations or leak existence outside accessible conversation scope.
    throw new HelmxError(
      'not_found',
      `artifact '${parsed.artifactId}' not found in accessible conversation scope`,
      404,
      { conversationId: conversation.id, artifactId: parsed.artifactId },
    )
  }

  const redact = (text: string): string => host.redact(text)
  const safeName = sanitizeDisplayLabel(redact(matchedMeta.name), matchedMeta.id)
  const baseMime = normalizeBaseMime(matchedMeta.mimeType)

  if (!isArtifactTextMime(baseMime) && baseMime !== 'application/octet-stream') {
    return formatBinaryArtifactSummary(matchedMeta, safeName, effectiveMaxBytes, redact)
  }

  if (matchedMeta.size > ARTIFACT_MAX_RESOLVE_READ_BYTES) {
    return formatOversizedArtifactSummary(matchedMeta, safeName, ARTIFACT_MAX_RESOLVE_READ_BYTES, effectiveMaxBytes, redact)
  }

  let readResult: { metadata: ArtifactMetadata; bytes: Uint8Array }
  try {
    readResult = await host.readArtifact(matchedMeta.conversationId, matchedMeta.id, {
      maxBytes: ARTIFACT_MAX_RESOLVE_READ_BYTES,
    })
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'artifact_too_large') {
      const rawActual = (err.details as { actualBytes?: unknown } | undefined)?.actualBytes
      const actualBytes =
        typeof rawActual === 'number' && Number.isSafeInteger(rawActual) && rawActual > matchedMeta.size
          ? rawActual
          : Math.max(matchedMeta.size, ARTIFACT_MAX_RESOLVE_READ_BYTES + 1)
      return formatOversizedArtifactSummary(
        { ...matchedMeta, size: actualBytes },
        safeName,
        ARTIFACT_MAX_RESOLVE_READ_BYTES,
        effectiveMaxBytes,
        redact,
      )
    }
    throw err
  }
  const { metadata, bytes } = readResult
  assertNotAborted(signal)

  if (!accessibleIds.has(metadata.conversationId)) {
    throw new HelmxError(
      'not_found',
      `artifact '${parsed.artifactId}' not found in accessible conversation scope`,
      404,
      { conversationId: conversation.id, artifactId: parsed.artifactId },
    )
  }

  if (bytes.byteLength > ARTIFACT_MAX_RESOLVE_READ_BYTES) {
    return formatOversizedArtifactSummary(metadata, safeName, ARTIFACT_MAX_RESOLVE_READ_BYTES, effectiveMaxBytes, redact)
  }

  const decoded = tryDecodeStrictUtf8(bytes)
  const sniffedBinary =
    baseMime === 'application/octet-stream' && sniffBinaryMime(bytes, metadata.name).inlineSafe
  if (decoded === undefined || sniffedBinary) {
    return formatBinaryArtifactSummary(metadata, safeName, effectiveMaxBytes, redact)
  }

  let selectedText = decoded
  let lineNote: string | undefined
  if (parsed.startLine !== undefined) {
    const endLine = parsed.endLine ?? parsed.startLine
    const sliced = sliceOneBasedLines(decoded, parsed.startLine, endLine)
    if (parsed.startLine > sliced.totalLines) {
      throw new HelmxError(
        'validation_error',
        `line range ${parsed.startLine}${endLine !== parsed.startLine ? `-${endLine}` : ''} is out of bounds for artifact '${metadata.id}' (${sliced.totalLines} lines total)`,
        400,
        {
          artifactId: metadata.id,
          startLine: parsed.startLine,
          endLine,
          totalLines: sliced.totalLines,
        },
      )
    }
    const clampedEnd = Math.min(endLine, sliced.totalLines)
    const clampedSuffix = endLine > sliced.totalLines ? ` (clamped from requested ${endLine})` : ''
    selectedText = sliced.sliced
    lineNote =
      clampedEnd === parsed.startLine
        ? `Line ${parsed.startLine} of ${sliced.totalLines}${clampedSuffix}`
        : `Lines ${parsed.startLine}-${clampedEnd} of ${sliced.totalLines}${clampedSuffix}`
  }

  const redactedText = redact(selectedText)
  const fullBytes = Buffer.byteLength(redactedText, 'utf8')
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
