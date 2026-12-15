/**
 * Lossless Markdown/text file and conversation artifact importer for `builtin:notes`.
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
import { NOTES_MAX_FILE_BYTES, type ImportNoteInput } from './contracts.js'
import {
  assertConversationCwdGuard,
  normalizeNodeIdParam,
  resolveVaultPathShape,
  stripNonRootTrailingSeparator,
} from './sources.js'
import { normalizeNoteFolderRelPath, writeUniqueMarkdownNoteWithFs, type RawNoteReadResult } from './vault.js'

export type ImportNoteHost = Pick<
  HelmxHostApi,
  'getConversation' | 'profiles' | 'nodeIpc' | 'executionEnv' | 'scopedFs' | 'readArtifact'
>
export interface ResolvedImportSource {
  readonly sourceKind: 'artifact' | 'file'
  readonly rawContent: string
  readonly defaultTitle: string
}

const stripKnownTextExt = (filename: string): string => {
  const trimmed = filename.trim()
  return trimmed.replace(/\.(?:md|markdown|txt)$/i, '').trim() || trimmed
}

export function decodeStrictUtf8NoteText(bytes: Uint8Array, sourceLabel: string): string {
  if (bytes.byteLength > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError('notes_file_too_large', `Source '${sourceLabel}' (${bytes.byteLength} bytes) exceeds the ${NOTES_MAX_FILE_BYTES}-byte note limit`, 413, {
      source: sourceLabel, size: bytes.byteLength, maxBytes: NOTES_MAX_FILE_BYTES,
    })
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new HelmxError('validation_error', `Source '${sourceLabel}' is not valid UTF-8 text and cannot be imported as a note`, 400, { source: sourceLabel })
  }
  if (text.includes('\0')) {
    throw new HelmxError('validation_error', `Source '${sourceLabel}' appears to be binary (contains NUL bytes) and cannot be imported as a note`, 400, { source: sourceLabel })
  }
  return text
}

async function readStreamToBytes(stream: ReadableStream<Uint8Array>, maxBytes: number, sourceLabel: string): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        throw new HelmxError('notes_file_too_large', `Source '${sourceLabel}' exceeds the ${maxBytes}-byte note limit`, 413, { source: sourceLabel, size: total, maxBytes })
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
  return out
}

function mapSourceReadError(err: unknown, sourceLabel: string): never {
  if (err instanceof HelmxError) {
    const extra = typeof err.details === 'object' && err.details !== null ? (err.details as Record<string, unknown>) : {}
    if (err.code === 'payload_too_large') throw new HelmxError('notes_file_too_large', err.message, 413, { source: sourceLabel, ...extra })
    if (err.code === 'path_escape') throw new HelmxError('notes_path_escape', err.message, 403, { source: sourceLabel, ...extra })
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
  if (rawSourcePath && rawArtifactId) throw new HelmxError('validation_error', 'Specify either sourcePath or artifactId, not both', 400)
  if (!rawSourcePath && !rawArtifactId) throw new HelmxError('validation_error', 'Either sourcePath or artifactId is required', 400)
  if (rawArtifactId && input.nodeId !== undefined) throw new HelmxError('validation_error', 'nodeId cannot be combined with artifactId', 400)

  const effConvId = input.conversationId ?? context.conversationId
  if (rawArtifactId) {
    if (effConvId === undefined) {
      throw new HelmxError('validation_error', 'conversationId is required when importing an artifact outside a conversation context', 400, { artifactId: rawArtifactId })
    }
    const { metadata, bytes } = await host.readArtifact(effConvId, rawArtifactId)
    return {
      sourceKind: 'artifact',
      rawContent: decodeStrictUtf8NoteText(bytes, metadata.name || rawArtifactId),
      defaultTitle: stripKnownTextExt(metadata.name || rawArtifactId),
    }
  }

  if (hasControlChar(rawSourcePath) || rawSourcePath.includes('\0')) {
    throw new HelmxError('validation_error', `Invalid sourcePath: '${input.sourcePath}'`, 400, { sourcePath: input.sourcePath })
  }
  const conv = effConvId !== undefined ? getConversationOrUndefined(host, effConvId) : undefined
  const convNodeId = conv?.nodeId?.trim() || 'local'
  const targetNodeId = input.nodeId !== undefined ? normalizeNodeIdParam(input.nodeId) : conv !== undefined ? convNodeId : 'local'
  const pathIsAbs = isAbsoluteTargetPath(rawSourcePath)
  const shape = resolveVaultPathShape(targetNodeId, pathIsAbs ? rawSourcePath : (conv?.cwd ?? rawSourcePath), host.nodeIpc.nodePlatform?.(targetNodeId))
  const rules = pathRulesForShape(shape)

  let candidate = rawSourcePath
  if (!pathIsAbs) {
    const convCwd = conv?.cwd?.trim() ?? ''
    if (!conv || !convCwd || targetNodeId !== convNodeId) {
      throw new HelmxError('validation_error', `Relative sourcePath '${rawSourcePath}' requires a conversation working directory on node '${targetNodeId}'; pass an absolute path`, 400, {
        nodeId: targetNodeId, sourcePath: rawSourcePath,
      })
    }
    candidate = rules.join(convCwd, rawSourcePath)
  }
  const norm = normalizeTargetPath(candidate, shape)
  if (!norm.ok) {
    throw new HelmxError('validation_error', `Invalid sourcePath on node '${targetNodeId}': ${norm.reason}`, 400, { nodeId: targetNodeId, sourcePath: rawSourcePath })
  }
  const resolvedPath = stripNonRootTrailingSeparator(norm.path, shape)

  await assertConversationCwdGuard(host, targetNodeId, resolvedPath, context.conversationId, context.signal)

  const baseName = rules.basename(resolvedPath)
  const parentDir = rules.dirname(resolvedPath)
  if (!baseName || baseName === '.' || baseName === '..' || resolvedPath === parentDir) {
    throw new HelmxError('validation_error', `sourcePath must point to a regular file: '${resolvedPath}'`, 400, { nodeId: targetNodeId, sourcePath: resolvedPath })
  }

  const opened = await host
    .scopedFs({ nodeId: targetNodeId, rootPath: parentDir })
    .openBinaryStream(baseName, { maxBytes: NOTES_MAX_FILE_BYTES, signal: context.signal })
    .catch((err) => mapSourceReadError(err, resolvedPath))

  let bytes: Uint8Array
  try {
    bytes = await readStreamToBytes(opened.stream, NOTES_MAX_FILE_BYTES, resolvedPath)
  } catch (err) {
    mapSourceReadError(err, resolvedPath)
  } finally {
    await opened.close().catch(() => undefined)
  }

  return { sourceKind: 'file', rawContent: decodeStrictUtf8NoteText(bytes, resolvedPath), defaultTitle: stripKnownTextExt(baseName) }
}

export async function importVaultNoteWithFs(
  fs: ScopedNodeFs,
  source: ResolvedImportSource,
  input: Pick<ImportNoteInput, 'folder' | 'title'>,
  deps: { redact: (text: string) => string; now?: () => Date; defaultToRoot?: boolean; signal?: AbortSignal },
): Promise<RawNoteReadResult> {
  const now = deps.now ? deps.now() : new Date()
  const requestedFolder = input.folder !== undefined ? normalizeNoteFolderRelPath(input.folder) : ''
  const targetFolder = requestedFolder || (deps.defaultToRoot ? '' : formatDefaultInboxFolder(now))
  const explicitTitle = typeof input.title === 'string' ? input.title.trim() : ''
  return writeUniqueMarkdownNoteWithFs(
    fs,
    { folder: targetFolder, title: explicitTitle || source.defaultTitle, fullContent: source.rawContent, now, emptySlugFallback: 'Untitled' },
    deps,
  )
}
