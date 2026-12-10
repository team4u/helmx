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
import { formatDefaultInboxFolder } from './capture.js'
import {
  NOTES_MAX_FILE_BYTES,
  type ImportNoteInput,
} from './contracts.js'
import { assertConversationCwdGuard } from './cwd-guard.js'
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
}

const KNOWN_TEXT_EXT_RE = /\.(?:md|markdown|txt)$/i

function stripKnownTextExtension(filename: string): string {
  const trimmed = filename.trim()
  const stripped = trimmed.replace(KNOWN_TEXT_EXT_RE, '').trim()
  return stripped !== '' ? stripped : trimmed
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
  }
}

export async function importVaultNoteWithFs(
  fs: ScopedNodeFs,
  source: ResolvedImportSource,
  input: Pick<ImportNoteInput, 'folder' | 'title'>,
  deps: {
    redact: (text: string) => string
    now?: () => Date
    defaultToRoot?: boolean
    signal?: AbortSignal
  },
): Promise<RawNoteReadResult> {
  const now = deps.now ? deps.now() : new Date()
  const requestedFolder = input.folder !== undefined ? normalizeNoteFolderRelPath(input.folder) : ''
  const targetFolder = requestedFolder !== '' ? requestedFolder : deps.defaultToRoot === true ? '' : formatDefaultInboxFolder(now)

  const explicitTitle = typeof input.title === 'string' ? input.title.trim() : ''
  const effectiveTitle = explicitTitle !== '' ? explicitTitle : source.defaultTitle

  return writeUniqueMarkdownNoteWithFs(
    fs,
    {
      folder: targetFolder,
      title: effectiveTitle,
      fullContent: source.rawContent,
      now,
      emptySlugFallback: 'Untitled',
    },
    deps,
  )
}
