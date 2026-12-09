/**
 * Lossless Markdown/text file and conversation artifact importer for `builtin:notes`.
 *
 * Supports two mutually exclusive origins:
 * - `artifactId` (+ conversationId): reads raw bytes via `ctx.host.readArtifact`
 * - `sourcePath` (+ optional nodeId): resolves relative paths against the calling
 *   conversation's `(nodeId, cwd)`, enforces `Profile.restrictToCwd`, and streams
 *   raw bytes via `ctx.host.scopedFs` (working identically on local and remote nodes).
 */
import {
  HelmxError,
  isAbsoluteTargetPath,
  normalizeTargetPath,
  pathRulesForShape,
  type HelmxHostApi,
  type ScopedNodeFs,
} from '@helmx/protocol'
import { getConversationOrUndefined, hasControlChar } from '../shared-helpers.js'
import {
  extractSourceConversationFromFields,
  formatDefaultInboxFolder,
  formatSourceConversationUrl,
} from './capture.js'
import {
  NOTES_MAX_FILE_BYTES,
  type ImportNoteInput,
  type NoteSourceConversation,
} from './contracts.js'
import { assertConversationCwdGuard } from './cwd-guard.js'
import { parseNoteMarkdown } from './frontmatter.js'
import {
  normalizeNodeIdParam,
  resolveVaultPathShape,
  stripNonRootTrailingSeparator,
} from './sources.js'
import {
  normalizeNoteFolderRelPath,
  writeUniqueMarkdownNoteWithFs,
  type RawNoteReadResult,
} from './vault.js'

export type ImportNoteHost = Pick<
  HelmxHostApi,
  'getConversation' | 'profiles' | 'nodeIpc' | 'executionEnv' | 'scopedFs' | 'readArtifact'
>

export interface ResolvedImportSource {
  readonly sourceKind: 'artifact' | 'file'
  readonly rawContent: string
  readonly defaultTitle: string
  readonly sourceConversationId?: number
}

const KNOWN_TEXT_EXT_RE = /\.(?:md|markdown|txt)$/i

function stripKnownTextExtension(filename: string): string {
  const trimmed = filename.trim()
  const stripped = trimmed.replace(KNOWN_TEXT_EXT_RE, '').trim()
  return stripped !== '' ? stripped : trimmed
}

function dedupeCleanTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags)) return []
  return [...new Set(tags.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean))]
}

/**
 * Strictly decode UTF-8 bytes and reject binary content (invalid UTF-8 sequences or NUL bytes).
 */
export function decodeStrictUtf8NoteText(bytes: Uint8Array, sourceLabel: string): string {
  if (bytes.byteLength > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError(
      'notes_file_too_large',
      `Source '${sourceLabel}' (${bytes.byteLength} bytes) exceeds the ${NOTES_MAX_FILE_BYTES}-byte note limit`,
      413,
      { source: sourceLabel, size: bytes.byteLength, maxBytes: NOTES_MAX_FILE_BYTES },
    )
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new HelmxError(
      'validation_error',
      `Source '${sourceLabel}' is not valid UTF-8 text and cannot be imported as a note`,
      400,
      { source: sourceLabel },
    )
  }
  if (text.includes('\0')) {
    throw new HelmxError(
      'validation_error',
      `Source '${sourceLabel}' appears to be binary (contains NUL bytes) and cannot be imported as a note`,
      400,
      { source: sourceLabel },
    )
  }
  return text
}

/**
 * Losslessly merge optional `tags` and/or `source` URL into Markdown content:
 * - Preserves existing YAML frontmatter fields verbatim (never creates duplicate `---` blocks);
 * - Preserves an existing `source:` key if already present;
 * - Preserves BOM, line endings (LF/CRLF), and body verbatim;
 * - Returns `rawContent` untouched when no metadata additions are needed.
 */
export function mergeImportedNoteFrontmatter(
  rawContent: string,
  options: { tags?: readonly string[]; sourceUrl?: string } = {},
): string {
  const extraTags = dedupeCleanTags(options.tags)
  const sourceUrl = typeof options.sourceUrl === 'string' && options.sourceUrl.trim() !== '' ? options.sourceUrl.trim() : undefined
  if (extraTags.length === 0 && sourceUrl === undefined) return rawContent

  const bom = rawContent.startsWith('\uFEFF') ? '\uFEFF' : ''
  const withoutBom = bom !== '' ? rawContent.slice(1) : rawContent
  const eol = withoutBom.includes('\r\n') ? '\r\n' : '\n'
  const normalized = withoutBom.replace(/\r\n?/g, '\n')

  let hasFrontmatter = false
  let fmLines: string[] = []
  let closeLine = '---'
  let rest = ''

  if (normalized.startsWith('---')) {
    const firstNewline = normalized.indexOf('\n')
    if (firstNewline !== -1 && normalized.slice(0, firstNewline).trim() === '---') {
      const afterOpen = normalized.slice(firstNewline + 1).split('\n')
      const closeIdx = afterOpen.findIndex((line) => {
        const t = line.trim()
        return t === '---' || t === '...'
      })
      if (closeIdx !== -1) {
        hasFrontmatter = true
        fmLines = afterOpen.slice(0, closeIdx)
        closeLine = afterOpen[closeIdx]!
        rest = afterOpen.slice(closeIdx + 1).join('\n')
      }
    }
  }

  if (!hasFrontmatter) {
    const headerLines = [
      '---',
      ...(extraTags.length > 0 ? [`tags: ${JSON.stringify(extraTags)}`] : []),
      ...(sourceUrl !== undefined ? [`source: ${JSON.stringify(sourceUrl)}`] : []),
      '---',
    ]
    const bodyOut = withoutBom
    if (bodyOut === '') return `${bom}${headerLines.join(eol)}${eol}${eol}`
    const leadingSep = bodyOut.startsWith('\r\n') || bodyOut.startsWith('\n') ? eol : `${eol}${eol}`
    return `${bom}${headerLines.join(eol)}${leadingSep}${bodyOut}`
  }

  const parsed = parseNoteMarkdown(rawContent, 'imported.md')
  const mergedTags = dedupeCleanTags([...parsed.tags, ...extraTags])
  const needsTagUpdate = extraTags.length > 0 && mergedTags.length > parsed.tags.length
  const hasExistingSource = fmLines.some((line) => /^[ \t]*source\s*:/i.test(line) && !/^[ \t]+/.test(line))
  const needsSourceInsert = sourceUrl !== undefined && !hasExistingSource

  if (!needsTagUpdate && !needsSourceInsert) return rawContent

  const nextFmLines: string[] = []
  let tagsReplaced = false
  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i]!
    if (needsTagUpdate && !tagsReplaced && /^tags\s*:/i.test(line)) {
      nextFmLines.push(`tags: ${JSON.stringify(mergedTags)}`)
      tagsReplaced = true
      const rawValue = line.slice(line.indexOf(':') + 1).trim()
      if (rawValue === '') {
        // Consume contiguous block-list items belonging to the existing `tags:` key.
        while (i + 1 < fmLines.length) {
          const peek = fmLines[i + 1]!
          const peekTrim = peek.trim()
          if (peekTrim === '' || peekTrim.startsWith('#')) {
            i += 1
            continue
          }
          if (/^\s*-\s+/.test(peek)) {
            i += 1
            continue
          }
          break
        }
      }
      continue
    }
    nextFmLines.push(line)
  }

  if (needsTagUpdate && !tagsReplaced) {
    nextFmLines.push(`tags: ${JSON.stringify(mergedTags)}`)
  }
  if (needsSourceInsert) {
    nextFmLines.push(`source: ${JSON.stringify(sourceUrl)}`)
  }

  const reassembledRest = rest === '' ? '' : `${eol}${rest.replace(/\n/g, eol)}`
  return `${bom}---${eol}${nextFmLines.join(eol)}${eol}${closeLine}${reassembledRest}`
}

async function readStreamToBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  sourceLabel: string,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        throw new HelmxError(
          'notes_file_too_large',
          `Source '${sourceLabel}' exceeds the ${maxBytes}-byte note limit`,
          413,
          { source: sourceLabel, size: total, maxBytes },
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function mapSourceReadError(err: unknown, sourceLabel: string): never {
  if (err instanceof HelmxError) {
    const extraDetails =
      typeof err.details === 'object' && err.details !== null ? (err.details as Record<string, unknown>) : {}
    if (err.code === 'payload_too_large') {
      throw new HelmxError('notes_file_too_large', err.message, 413, { source: sourceLabel, ...extraDetails })
    }
    if (err.code === 'path_escape') {
      throw new HelmxError('notes_path_escape', err.message, 403, { source: sourceLabel, ...extraDetails })
    }
  }
  throw err
}

export async function readImportNoteSource(
  host: ImportNoteHost,
  input: ImportNoteInput,
  context: { conversationId?: number; signal?: AbortSignal },
): Promise<ResolvedImportSource> {
  const rawSourcePath = typeof input.sourcePath === 'string' ? input.sourcePath.trim() : ''
  const rawArtifactId = typeof input.artifactId === 'string' ? input.artifactId.trim() : ''
  const hasSourcePath = rawSourcePath !== ''
  const hasArtifactId = rawArtifactId !== ''

  if (hasSourcePath && hasArtifactId) {
    throw new HelmxError('validation_error', 'Specify either sourcePath or artifactId, not both', 400)
  }
  if (!hasSourcePath && !hasArtifactId) {
    throw new HelmxError('validation_error', 'Either sourcePath or artifactId is required', 400)
  }
  if (hasArtifactId && input.nodeId !== undefined) {
    throw new HelmxError('validation_error', 'nodeId cannot be combined with artifactId', 400)
  }

  const effectiveConversationId = input.conversationId ?? context.conversationId

  if (hasArtifactId) {
    if (effectiveConversationId === undefined) {
      throw new HelmxError(
        'validation_error',
        'conversationId is required when importing an artifact outside a conversation context',
        400,
        { artifactId: rawArtifactId },
      )
    }
    const { metadata, bytes } = await host.readArtifact(effectiveConversationId, rawArtifactId)
    const rawContent = decodeStrictUtf8NoteText(bytes, metadata.name || rawArtifactId)
    return {
      sourceKind: 'artifact',
      rawContent,
      defaultTitle: stripKnownTextExtension(metadata.name || rawArtifactId),
      sourceConversationId: effectiveConversationId,
    }
  }

  if (hasControlChar(rawSourcePath) || rawSourcePath.includes('\0')) {
    throw new HelmxError('validation_error', `Invalid sourcePath: '${input.sourcePath}'`, 400, {
      sourcePath: input.sourcePath,
    })
  }

  const conv = effectiveConversationId !== undefined ? getConversationOrUndefined(host, effectiveConversationId) : undefined
  const convNodeId = conv?.nodeId?.trim() || 'local'
  const targetNodeId = input.nodeId !== undefined ? normalizeNodeIdParam(input.nodeId) : conv !== undefined ? convNodeId : 'local'
  const nodePlatform = host.nodeIpc.nodePlatform?.(targetNodeId)

  const pathIsAbsolute = isAbsoluteTargetPath(rawSourcePath)
  const shapeHint = pathIsAbsolute ? rawSourcePath : (conv?.cwd ?? rawSourcePath)
  const shape = resolveVaultPathShape(targetNodeId, shapeHint, nodePlatform)
  const rules = pathRulesForShape(shape)

  let resolvedPath: string
  if (pathIsAbsolute) {
    const norm = normalizeTargetPath(rawSourcePath, shape)
    if (!norm.ok) {
      throw new HelmxError('validation_error', `Invalid sourcePath on node '${targetNodeId}': ${norm.reason}`, 400, {
        nodeId: targetNodeId,
        sourcePath: rawSourcePath,
      })
    }
    resolvedPath = stripNonRootTrailingSeparator(norm.path, shape)
  } else {
    const convCwd = conv?.cwd?.trim() ?? ''
    if (conv === undefined || convCwd === '' || targetNodeId !== convNodeId) {
      throw new HelmxError(
        'validation_error',
        `Relative sourcePath '${rawSourcePath}' requires a conversation working directory on node '${targetNodeId}'; pass an absolute path`,
        400,
        { nodeId: targetNodeId, sourcePath: rawSourcePath },
      )
    }
    const joined = rules.join(convCwd, rawSourcePath)
    const norm = normalizeTargetPath(joined, shape)
    if (!norm.ok) {
      throw new HelmxError('validation_error', `Invalid sourcePath on node '${targetNodeId}': ${norm.reason}`, 400, {
        nodeId: targetNodeId,
        sourcePath: rawSourcePath,
      })
    }
    resolvedPath = stripNonRootTrailingSeparator(norm.path, shape)
  }

  // Enforce caller conversation Profile.restrictToCwd BEFORE any filesystem IO.
  await assertConversationCwdGuard(host, targetNodeId, resolvedPath, context.conversationId, context.signal)

  const baseName = rules.basename(resolvedPath)
  const parentDir = rules.dirname(resolvedPath)
  if (!baseName || baseName === '.' || baseName === '..' || resolvedPath === parentDir) {
    throw new HelmxError('validation_error', `sourcePath must point to a regular file: '${resolvedPath}'`, 400, {
      nodeId: targetNodeId,
      sourcePath: resolvedPath,
    })
  }

  let opened
  try {
    opened = await host
      .scopedFs({ nodeId: targetNodeId, rootPath: parentDir })
      .openBinaryStream(baseName, { maxBytes: NOTES_MAX_FILE_BYTES, signal: context.signal })
  } catch (err) {
    mapSourceReadError(err, resolvedPath)
  }

  let bytes: Uint8Array
  try {
    bytes = await readStreamToBytes(opened.stream, NOTES_MAX_FILE_BYTES, resolvedPath)
  } catch (err) {
    mapSourceReadError(err, resolvedPath)
  } finally {
    await opened.close().catch(() => undefined)
  }

  const rawContent = decodeStrictUtf8NoteText(bytes, resolvedPath)
  return {
    sourceKind: 'file',
    rawContent,
    defaultTitle: stripKnownTextExtension(baseName),
    ...(effectiveConversationId !== undefined ? { sourceConversationId: effectiveConversationId } : {}),
  }
}

export async function importVaultNoteWithFs(
  fs: ScopedNodeFs,
  source: ResolvedImportSource,
  input: Pick<ImportNoteInput, 'folder' | 'title' | 'tags'>,
  deps: {
    redact: (text: string) => string
    now?: () => Date
    defaultToRoot?: boolean
    signal?: AbortSignal
  },
): Promise<{ note: RawNoteReadResult; sourceConversation?: NoteSourceConversation }> {
  const now = deps.now ? deps.now() : new Date()
  const requestedFolder = input.folder !== undefined ? normalizeNoteFolderRelPath(input.folder) : ''
  const targetFolder = requestedFolder !== '' ? requestedFolder : deps.defaultToRoot === true ? '' : formatDefaultInboxFolder(now)

  const explicitTitle = typeof input.title === 'string' ? input.title.trim() : ''
  const effectiveTitle = explicitTitle !== '' ? explicitTitle : source.defaultTitle
  const sourceUrl =
    source.sourceConversationId !== undefined
      ? formatSourceConversationUrl(source.sourceConversationId)
      : undefined

  const mergedContent = mergeImportedNoteFrontmatter(source.rawContent, {
    ...(input.tags !== undefined ? { tags: input.tags } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
  })

  const note = await writeUniqueMarkdownNoteWithFs(
    fs,
    {
      folder: targetFolder,
      title: effectiveTitle,
      fullContent: mergedContent,
      now,
      emptySlugFallback: 'Untitled',
    },
    deps,
  )

  const sourceConversation = extractSourceConversationFromFields(note.extraFields)
  return {
    note,
    ...(sourceConversation !== undefined ? { sourceConversation } : {}),
  }
}
