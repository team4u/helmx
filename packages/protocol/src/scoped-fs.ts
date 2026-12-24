/** Generic cross-node scoped filesystem (`ScopedNodeFs`) and read-only Git history contracts (browser-safe). */
import type { EnvScanTreeOptions, EnvScanTreeResult, RpcFileKind } from './env-rpc.js'
import type { ToolEditDiff } from './tool-presentation.js'

export interface TargetPathRef { nodeId: string; path: string }
export interface ScopedFsTarget { nodeId: string; rootPath: string }

export interface ScopedFsStat {
  name: string
  relPath: string
  path: string
  kind: RpcFileKind
  size: number
  mtimeMs: number
}

export interface ScopedFsDirEntry extends ScopedFsStat {}

export interface ScopedFsReadTextOptions {
  maxBytes?: number
  signal?: AbortSignal
  requireExactUtf8?: boolean
}

export interface ScopedFsReadTextResult {
  canonicalPath: string
  content: string
  size: number
  mtimeMs: number
  sha256: string
}

export interface ScopedFsReadTextTailOptions extends ScopedFsReadTextOptions {}

export interface ScopedFsReadTextTailResult {
  content: string
  size: number
  mtimeMs: number
  truncated: boolean
}

export interface ScopedFsCreateExclusiveOptions extends ScopedFsReadTextOptions {
  mkdirParents?: boolean
}

export interface ScopedFsWriteBinaryOptions extends ScopedFsCreateExclusiveOptions {}

export interface ScopedFsWriteTextCasOptions extends ScopedFsCreateExclusiveOptions {
  expectedSha256?: string
}

export interface ScopedFsWriteResult {
  size: number
  mtimeMs: number
  sha256: string
}

export interface ScopedFsUpdateTextSnapshot extends ScopedFsReadTextResult {}

export interface ScopedFsUpdateTextCasOptions extends ScopedFsReadTextOptions {
  expectedSha256?: string
  revision?: string
  redact?: (text: string) => string
}

export interface ScopedFsUpdateTextResult extends ScopedFsWriteResult {
  canonicalPath: string
  content: string
  changed: boolean
}

interface ExactTextReplacement {
  readonly oldText: string
  readonly newText: string
  readonly replaceAll?: boolean
  readonly allowEmbeddedMatch?: boolean
}

type LineBounds = { readonly start: number; readonly end: number }
type LineReplacement = LineBounds & { readonly newText: string }
type Insertion = { readonly before: number; readonly text: string } | { readonly after: number; readonly text: string }

/** Line operations require a revision from the same canonical snapshot. */
export type ScopedFsTextEdit = ExactTextReplacement | (LineBounds & ExactTextReplacement) | LineReplacement | Insertion

export interface ScopedFsEditTextOptions extends ScopedFsUpdateTextCasOptions {
  transformContent?: (content: string) => string
}

export interface ScopedFsEditTextResult extends ScopedFsUpdateTextResult {
  totalReplacements: number
  diff: ToolEditDiff
}

export interface ScopedFsOpenBinaryStreamOptions extends ScopedFsReadTextOptions {
  chunkBytes?: number
}

export interface ScopedFsBinaryStreamResult {
  size: number
  mtimeMs: number
  mimeType: string
  inlineSafe: boolean
  headBytes: Uint8Array
  stream: ReadableStream<Uint8Array>
  close: () => Promise<void>
}

export interface ScopedFsRemoveFileOptions {
  rejectSymlink?: boolean
  signal?: AbortSignal
}

export interface ScopedFsRenameDirOptions extends ScopedFsRemoveFileOptions {
  mkdirParents?: boolean
}

export interface ScopedFsRenameFileOptions extends ScopedFsRenameDirOptions {
  overwrite?: boolean
}

export interface ScopedFsRenameFileResult {
  size: number
  mtimeMs: number
}

export interface ScopedFsCreateDirOptions {
  recursive?: boolean
  signal?: AbortSignal
}

export interface ScopedFsRemoveDirOptions extends ScopedFsRemoveFileOptions {
  recursive?: boolean
}

export interface ScopedWatchTarget {
  /** Relative to rootPath. Use the empty string for the root itself. */
  path: string
  recursive?: boolean
  exclude?: { hidden?: boolean; names?: readonly string[] }
}

/** Hints only. A directory invalidates its subtree. Reconcile after overflow. */
export type ScopedFileChange =
  | { kind: 'paths'; paths: readonly string[] }
  | { kind: 'overflow' }
  | { kind: 'failed'; error: { code: string; message: string } }

export interface ScopedFileWatcher {
  readonly mode: 'native' | 'polling'
  stop(): Promise<void>
}

export interface ScopedNodeFs {
  readonly nodeId: string
  readonly rootPath: string
  canonicalRoot(signal?: AbortSignal): Promise<string>
  watch(target: ScopedWatchTarget, onChange: (change: ScopedFileChange) => void, signal?: AbortSignal): Promise<ScopedFileWatcher>
  stat(relPath: string, signal?: AbortSignal): Promise<ScopedFsStat>
  readText(relPath: string, opts?: ScopedFsReadTextOptions): Promise<ScopedFsReadTextResult>
  readTextTail(relPath: string, opts?: ScopedFsReadTextTailOptions): Promise<ScopedFsReadTextTailResult>
  writeTextCas(relPath: string, content: string, opts?: ScopedFsWriteTextCasOptions): Promise<ScopedFsWriteResult>
  updateTextCas(
    relPath: string,
    updater: (snapshot: ScopedFsUpdateTextSnapshot) => string | Promise<string>,
    opts?: ScopedFsUpdateTextCasOptions,
  ): Promise<ScopedFsUpdateTextResult>
  editText(relPath: string, edits: readonly ScopedFsTextEdit[], opts?: ScopedFsEditTextOptions): Promise<ScopedFsEditTextResult>
  createExclusive(relPath: string, content: string, opts?: ScopedFsCreateExclusiveOptions): Promise<ScopedFsWriteResult>
  writeBinary(relPath: string, bytes: Uint8Array, opts?: ScopedFsWriteBinaryOptions): Promise<ScopedFsWriteResult>
  openBinaryStream(relPath: string, opts?: ScopedFsOpenBinaryStreamOptions): Promise<ScopedFsBinaryStreamResult>
  removeFile(relPath: string, opts?: ScopedFsRemoveFileOptions): Promise<void>
  renameFile(fromRelPath: string, toRelPath: string, opts?: ScopedFsRenameFileOptions): Promise<ScopedFsRenameFileResult>
  createDir(relPath: string, opts?: ScopedFsCreateDirOptions): Promise<void>
  renameDir(fromRelPath: string, toRelPath: string, opts?: ScopedFsRenameDirOptions): Promise<void>
  removeDir(relPath: string, opts?: ScopedFsRemoveDirOptions): Promise<void>
  listDir(relDirPath?: string, signal?: AbortSignal): Promise<ScopedFsDirEntry[]>
  scanTree(opts?: EnvScanTreeOptions, signal?: AbortSignal): Promise<EnvScanTreeResult>
}

export interface ReadOnlyGitRepoInfo {
  gitAvailable: boolean
  repoRoot?: string
  isOwnRepo: boolean
  canInitGit: boolean
}

export interface ReadOnlyGitHistoryEntry {
  rev: string
  shortRev: string
  date: string
  timestamp: number
  author: string
  subject: string
  path?: string
}

export interface ReadOnlyGitHistoryResult {
  gitAvailable: boolean
  entries: ReadOnlyGitHistoryEntry[]
}

export interface ReadOnlyGitRevisionResult {
  rev: string
  path: string
  content: string
}

export interface ReadOnlyGitInitResult {
  initialized: true
  repoRoot: string
}

export interface ReadOnlyGitCommitPathsOptions {
  authorName?: string
  authorEmail?: string
  signal?: AbortSignal
}

export interface ReadOnlyGitCommitPathsResult {
  committed: boolean
  rev?: string
}

export interface HelmxHostReadOnlyGitHistoryApi {
  detectRepo(nodeId: string, rootPath: string, signal?: AbortSignal): Promise<ReadOnlyGitRepoInfo>
  listFileHistory(nodeId: string, rootPath: string, relPath: string, opts?: { limit?: number; signal?: AbortSignal }): Promise<ReadOnlyGitHistoryResult>
  readFileRevision(nodeId: string, rootPath: string, relPath: string, rev: string, opts?: { maxBytes?: number; signal?: AbortSignal }): Promise<ReadOnlyGitRevisionResult>
  initRepo(nodeId: string, rootPath: string, signal?: AbortSignal): Promise<ReadOnlyGitInitResult>
  commitPaths(nodeId: string, rootPath: string, relPaths: ReadonlyArray<string>, message: string, opts?: ReadOnlyGitCommitPathsOptions): Promise<ReadOnlyGitCommitPathsResult>
}
