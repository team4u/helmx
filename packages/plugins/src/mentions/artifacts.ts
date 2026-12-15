/** Conversation artifact completion & bounded context-reference resolution for `builtin:mentions`. */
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
const ARCHIVE_MIMES = new Set(['application/zip', 'application/gzip', 'application/x-tar', 'application/x-7z-compressed', 'application/vnd.rar'])
const TEXT_LIKE_EXT_RE = /\.(?:md|mdx|markdown|txt|rst|log)$/i
const EXTRA_TEXT_MIMES = new Set([
  'application/json', 'application/xml', 'application/javascript', 'application/x-javascript', 'application/ecmascript',
  'application/typescript', 'application/x-typescript', 'application/yaml', 'application/x-yaml', 'application/toml',
  'application/x-toml', 'application/x-ndjson', 'application/graphql', 'application/sql', 'application/x-sh',
])

export type ArtifactCompletionIcon = 'file-text' | 'file-code' | 'archive' | 'file'
export interface ArtifactCompletionItem extends ComposerCompletionItem {
  hint: string
  icon: ArtifactCompletionIcon
  reference: ContextReference & { hint: string; icon: ArtifactCompletionIcon; target: string }
}
export interface ParsedArtifactReferenceId {
  readonly artifactId: string
  readonly startLine?: number
  readonly endLine?: number
}
export interface ArtifactContextResolverHost {
  getConversation(id: number): ConversationSummary
  listArtifacts(conversationId: number): Promise<ArtifactMetadata[]>
  readArtifact(conversationId: number, artifactId: string, options?: ReadArtifactOptions): Promise<{ metadata: ArtifactMetadata; bytes: Uint8Array }>
  redact(text: string): string
}

const normalizeBaseMime = (mimeType: string): string => mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''

export function isArtifactTextMime(mimeType: string): boolean {
  const base = normalizeBaseMime(mimeType)
  return base.startsWith('text/') || base.endsWith('+json') || base.endsWith('+xml') || EXTRA_TEXT_MIMES.has(base)
}

export function artifactCompletionIcon(mimeType: string, name: string): ArtifactCompletionIcon {
  const base = normalizeBaseMime(mimeType)
  if (base === 'text/markdown' || base === 'text/plain' || (isArtifactTextMime(base) && TEXT_LIKE_EXT_RE.test(name))) return 'file-text'
  if (isArtifactTextMime(base)) return 'file-code'
  return ARCHIVE_MIMES.has(base) ? 'archive' : 'file'
}

export function formatArtifactByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.trunc(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function sanitizeDisplayLabel(rawName: string, fallbackId: string): string {
  const base = rawName.replace(/[\x00-\x1f\x7f]/g, '').trim() || fallbackId
  return base.length <= MAX_LABEL_LENGTH ? base : `${base.slice(0, MAX_LABEL_LENGTH - 3)}...`
}

const clampHint = (hint: string): string => (hint.length <= MAX_HINT_LENGTH ? hint : `${hint.slice(0, MAX_HINT_LENGTH - 3)}...`)

function formatArtifactPullCommand(artifactId: string, fileName: string): string {
  const safeFile = fileName.replace(/[\\/\x00-\x1f\x7f]/g, '_').trim() || artifactId
  const outputArg = SAFE_PLAIN_FILENAME_RE.test(safeFile) ? `./${safeFile}` : `'./${safeFile.replaceAll("'", "'\\''")}'`
  const cmd = `helmx artifacts get ${artifactId} --output ${outputArg}`
  return cmd.includes('`') ? `\`\` ${cmd} \`\`` : `\`${cmd}\``
}

/** Strictly parse `artifact:<id>` with optional `#L<start>(-L?<end>)?`. */
export function parseArtifactReferenceId(rawId: string): ParsedArtifactReferenceId {
  if (typeof rawId !== 'string' || CONTROL_CHAR_RE.test(rawId)) {
    throw new HelmxError('validation_error', `invalid artifact reference id '${String(rawId)}': expected 'artifact:<id>'`, 400, { id: rawId })
  }
  const match = ARTIFACT_REF_RE.exec(rawId.trim())
  if (!match) {
    throw new HelmxError('validation_error', `invalid artifact reference id '${rawId}': expected 'artifact:<id>' without paths or control characters`, 400, { id: rawId })
  }
  const artifactId = match[1]!
  if (artifactId.includes('..')) {
    throw new HelmxError('validation_error', `invalid artifact reference id '${rawId}': '..' is forbidden in artifact IDs`, 400, { id: rawId })
  }
  if (match[2] === undefined) return { artifactId }
  const startLine = Number(match[2])
  const endLine = match[3] !== undefined ? Number(match[3]) : startLine
  if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(endLine) || endLine < startLine) {
    throw new HelmxError('validation_error', `invalid line range in artifact reference '${rawId}': startLine must be >= 1 and endLine >= startLine`, 400, { id: rawId, startLine, endLine })
  }
  return { artifactId, startLine, endLine }
}

export function toArtifactCompletionItem(
  artifact: ArtifactMetadata, pluginId: string, redact: (text: string) => string = (t) => t,
): ArtifactCompletionItem {
  const label = sanitizeDisplayLabel(redact(artifact.name), artifact.id)
  const hint = clampHint(redact(`${artifact.kind} · ${artifact.mimeType} · ${formatArtifactByteSize(artifact.size)}`))
  const icon = artifactCompletionIcon(artifact.mimeType, label)
  const refId = `artifact:${artifact.id}`
  return {
    id: artifact.id, label, insertText: '', hint, icon,
    reference: { provider: pluginId, id: refId, label, hint, icon, target: refId },
  }
}

export function rankAndFilterArtifacts(
  artifacts: readonly ArtifactMetadata[], conversationId: number, query: string,
  limit: number = ARTIFACT_MENTIONS_MAX_RESULTS, redact: (text: string) => string = (t) => t,
): ArtifactMetadata[] {
  if (limit <= 0) return []
  const normalized = query.trim().toLowerCase().replace(/^@+/, '')
  const tokens = normalized === '' ? [] : normalized.split(/\s+/).filter(Boolean)
  const own = artifacts
    .filter((a) => a.conversationId === conversationId)
    .sort((a, b) => (b.createdAt - a.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  if (tokens.length === 0) return own.slice(0, limit)

  const matched: ArtifactMetadata[] = []
  for (const artifact of own) {
    const safeName = sanitizeDisplayLabel(redact(artifact.name), artifact.id)
    const haystack = `${safeName}\n${artifact.id}\n${artifact.kind}\n${artifact.mimeType}`.toLowerCase()
    if (tokens.every((t) => haystack.includes(t))) {
      matched.push(artifact)
      if (matched.length >= limit) break
    }
  }
  return matched
}

function tryDecodeStrictUtf8(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { return undefined }
}

function truncateUtf8Safe(text: string, maxBytes: number): string {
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

function fitSummaryToBudget(input: {
  fullText: string; compactText: string; totalBytes: number; hint: string
  maxBytes: number; redact: (text: string) => string; preserveFullAsNonTruncated: boolean
}): ResolvedContextReferenceContent {
  const { fullText, compactText, totalBytes, hint, maxBytes, redact, preserveFullAsNonTruncated } = input
  const safeHint = redact(hint)
  const redactedFull = redact(fullText)
  if (Buffer.byteLength(redactedFull, 'utf8') <= maxBytes) {
    return preserveFullAsNonTruncated
      ? { content: redactedFull, contextHint: safeHint }
      : { content: redactedFull, totalBytes, readMoreHint: safeHint }
  }
  const redactedCompact = redact(compactText)
  return {
    content: Buffer.byteLength(redactedCompact, 'utf8') <= maxBytes ? redactedCompact : truncateUtf8Safe(redactedCompact, maxBytes),
    totalBytes: Math.max(totalBytes, Buffer.byteLength(redactedFull, 'utf8')),
    readMoreHint: safeHint,
  }
}

const artifactMetaHeader = (heading: string, m: ArtifactMetadata): string[] => [
  heading,
  `Artifact ID: ${m.id}`,
  `Kind: ${m.kind}`,
  `MIME Type: ${m.mimeType}`,
  `Size: ${m.size} bytes (${formatArtifactByteSize(m.size)})`,
  '',
]

function formatBinaryArtifactSummary(
  metadata: ArtifactMetadata, safeName: string, maxBytes: number, redact: (text: string) => string,
): ResolvedContextReferenceContent {
  const pullCmd = formatArtifactPullCommand(metadata.id, safeName)
  const lines = [
    ...artifactMetaHeader(`Binary Artifact: ${safeName}`, metadata),
    'Content is binary and not inlined as text.',
    `- Web preview / link: [${safeName}](artifact:${metadata.id})`,
    `- Pull locally via CLI in bash: ${pullCmd}`,
    ...(IMAGE_MIMES.has(normalizeBaseMime(metadata.mimeType))
      ? ['- To inspect this image visually in the turn, attach it directly to the message rather than only referencing it.']
      : []),
  ]
  return fitSummaryToBudget({
    fullText: lines.join('\n'),
    compactText: `Binary Artifact ${metadata.id} (${safeName}, ${metadata.mimeType}, ${formatArtifactByteSize(metadata.size)}); pull: ${pullCmd}`,
    totalBytes: metadata.size,
    hint: `Binary artifact metadata only; preview via artifact:${metadata.id} or pull with helmx artifacts get ${metadata.id}.`,
    maxBytes, redact, preserveFullAsNonTruncated: true,
  })
}

function formatOversizedArtifactSummary(
  metadata: ArtifactMetadata, safeName: string, maxReadBytes: number, maxBytes: number, redact: (text: string) => string,
): ResolvedContextReferenceContent {
  const isText = isArtifactTextMime(normalizeBaseMime(metadata.mimeType))
  const label = isText ? 'Oversized Text Artifact' : 'Oversized Artifact'
  const lines = [
    ...artifactMetaHeader(`${label}: ${safeName}`, metadata),
    `Artifact exceeds the ${maxReadBytes}-byte inline resolution limit and was not loaded in full.`,
    ...(isText ? [`- Paginate or search via tool: read_artifact({ id: "${metadata.id}", offset: 0, limit: 16384 }) or read_artifact({ id: "${metadata.id}", query: "<keyword>" })`] : []),
    `- Web preview / link: [${safeName}](artifact:${metadata.id})`,
    `- Pull locally via CLI in bash: ${formatArtifactPullCommand(metadata.id, safeName)}`,
  ]
  const actionHint = isText
    ? `inspect with read_artifact({ id: "${metadata.id}", offset: 0, limit: 16384 })`
    : `preview via artifact:${metadata.id} or pull with helmx artifacts get ${metadata.id}`
  return fitSummaryToBudget({
    fullText: lines.join('\n'),
    compactText: `${label} ${metadata.id} (${safeName}, ${formatArtifactByteSize(metadata.size)} > ${maxReadBytes}B limit); ${actionHint}.`,
    totalBytes: metadata.size,
    hint: `Artifact exceeds ${maxReadBytes} bytes (${metadata.size} bytes total); ${actionHint}.`,
    maxBytes, redact, preserveFullAsNonTruncated: false,
  })
}

/** Collect verified live conversation IDs accessible to `conversationId` (self + parent/fork lineage, 32-hop cycle-safe). */
export function collectAccessibleArtifactLineageIds(
  getConversation: (id: number) => ConversationSummary, conversationId: number,
): { orderedIds: number[]; accessibleIds: Set<number> } {
  const root = getConversation(conversationId)
  const orderedIds: number[] = []
  const accessibleIds = new Set<number>()
  const visited = new Set<number>([root.id])
  const queue: Array<{ conv: ConversationSummary; depth: number }> = [{ conv: root, depth: 0 }]

  for (let i = 0; i < queue.length; i += 1) {
    const { conv, depth } = queue[i]!
    orderedIds.push(conv.id)
    accessibleIds.add(conv.id)
    if (depth >= ARTIFACT_LINEAGE_MAX_DEPTH) continue
    for (const nextId of [conv.parentConversationId, conv.forkedFrom?.conversationId]) {
      if (typeof nextId !== 'number' || !Number.isSafeInteger(nextId) || nextId <= 0 || visited.has(nextId)) continue
      visited.add(nextId)
      try {
        queue.push({ conv: getConversation(nextId), depth: depth + 1 })
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'not_found') continue
        throw err
      }
    }
  }
  return { orderedIds, accessibleIds }
}

const assertNotAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw new HelmxError('aborted', 'Artifact context resolution aborted', 499)
}

const artifactScopeNotFoundError = (conversationId: number, artifactId: string): HelmxError =>
  new HelmxError('not_found', `artifact '${artifactId}' not found in accessible conversation scope`, 404, { conversationId, artifactId })

export async function resolveArtifactContextReference(input: {
  reference: ContextReference; conversation: ConversationSummary; maxBytes: number
  signal?: AbortSignal; host: ArtifactContextResolverHost
}): Promise<ResolvedContextReferenceContent> {
  const { reference, conversation, maxBytes, signal, host } = input
  assertNotAborted(signal)

  const effectiveMaxBytes = Math.max(0, maxBytes)
  const parsed = parseArtifactReferenceId(reference.id)
  const { orderedIds, accessibleIds } = collectAccessibleArtifactLineageIds((id) => host.getConversation(id), conversation.id)

  let matchedMeta: ArtifactMetadata | undefined
  for (const cid of orderedIds) {
    assertNotAborted(signal)
    const hit = (await host.listArtifacts(cid)).find((item) => item.id === parsed.artifactId && item.conversationId === cid)
    if (hit) { matchedMeta = hit; break }
  }
  if (!matchedMeta) throw artifactScopeNotFoundError(conversation.id, parsed.artifactId)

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
    readResult = await host.readArtifact(matchedMeta.conversationId, matchedMeta.id, { maxBytes: ARTIFACT_MAX_RESOLVE_READ_BYTES })
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'artifact_too_large') {
      const rawActual = (err.details as { actualBytes?: unknown } | undefined)?.actualBytes
      const actualBytes =
        typeof rawActual === 'number' && Number.isSafeInteger(rawActual) && rawActual > matchedMeta.size
          ? rawActual
          : Math.max(matchedMeta.size, ARTIFACT_MAX_RESOLVE_READ_BYTES + 1)
      return formatOversizedArtifactSummary({ ...matchedMeta, size: actualBytes }, safeName, ARTIFACT_MAX_RESOLVE_READ_BYTES, effectiveMaxBytes, redact)
    }
    throw err
  }
  const { metadata, bytes } = readResult
  assertNotAborted(signal)
  if (!accessibleIds.has(metadata.conversationId)) throw artifactScopeNotFoundError(conversation.id, parsed.artifactId)
  if (bytes.byteLength > ARTIFACT_MAX_RESOLVE_READ_BYTES) {
    return formatOversizedArtifactSummary(metadata, safeName, ARTIFACT_MAX_RESOLVE_READ_BYTES, effectiveMaxBytes, redact)
  }

  const decoded = tryDecodeStrictUtf8(bytes)
  const sniffedBinary = baseMime === 'application/octet-stream' && sniffBinaryMime(bytes, metadata.name).inlineSafe
  if (decoded === undefined || sniffedBinary) return formatBinaryArtifactSummary(metadata, safeName, effectiveMaxBytes, redact)

  let selectedText = decoded
  let lineNote: string | undefined
  if (parsed.startLine !== undefined) {
    const endLine = parsed.endLine ?? parsed.startLine
    const lines = decoded.split(/\r?\n/)
    if (parsed.startLine > lines.length) {
      throw new HelmxError(
        'validation_error',
        `line range ${parsed.startLine}${endLine !== parsed.startLine ? `-${endLine}` : ''} is out of bounds for artifact '${metadata.id}' (${lines.length} lines total)`,
        400,
        { artifactId: metadata.id, startLine: parsed.startLine, endLine, totalLines: lines.length },
      )
    }
    const clampedEnd = Math.min(endLine, lines.length)
    const clampedSuffix = endLine > lines.length ? ` (clamped from requested ${endLine})` : ''
    selectedText = lines.slice(parsed.startLine - 1, endLine).join('\n')
    lineNote = clampedEnd === parsed.startLine
      ? `Line ${parsed.startLine} of ${lines.length}${clampedSuffix}`
      : `Lines ${parsed.startLine}-${clampedEnd} of ${lines.length}${clampedSuffix}`
  }

  const redactedText = redact(selectedText)
  const fullBytes = Buffer.byteLength(redactedText, 'utf8')
  const safeMetaName = sanitizeDisplayLabel(redact(metadata.name), metadata.id)

  if (fullBytes > effectiveMaxBytes) {
    return {
      content: truncateUtf8Safe(redactedText, effectiveMaxBytes),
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
