/**
 * Generic cross-node scoped filesystem (`ScopedNodeFs`) and read-only Git history
 * (`HelmxHostReadOnlyGitHistoryApi`) protocol contracts.
 *
 * Pure mechanism contracts with zero business semantics and zero Node-only dependencies
 * (browser-safe so `@helmx/protocol` stays bundleable on Web).
 */
import type { EnvScanTreeOptions, EnvScanTreeResult, RpcFileKind } from './env-rpc.js'

/** Logical target reference `(nodeId, path)` for cross-node resource locking. */
export interface TargetPathRef {
  nodeId: string
  path: string
}

/** Target root directory `(nodeId, rootPath)` for a `ScopedNodeFs` handle. */
export interface ScopedFsTarget {
  nodeId: string
  rootPath: string
}

/** Metadata returned by `ScopedNodeFs.stat`. */
export interface ScopedFsStat {
  name: string
  /** POSIX `/`-normalized path relative to the scoped root (`''` for root itself). */
  relPath: string
  /** Normalized absolute path on the target node. */
  path: string
  kind: RpcFileKind
  size: number
  mtimeMs: number
}

/** Directory entry returned by `ScopedNodeFs.listDir`. */
export interface ScopedFsDirEntry {
  name: string
  /** POSIX `/`-normalized path relative to the scoped root. */
  relPath: string
  /** Normalized absolute path on the target node. */
  path: string
  kind: RpcFileKind
  size: number
  mtimeMs: number
}

/** Options for `ScopedNodeFs.readText`. */
export interface ScopedFsReadTextOptions {
  /** Reject files larger than `maxBytes` with `413` before reading full contents. */
  maxBytes?: number
  signal?: AbortSignal
}

/** Result of `ScopedNodeFs.readText`. */
export interface ScopedFsReadTextResult {
  content: string
  size: number
  mtimeMs: number
  sha256: string
}

/** Options for `ScopedNodeFs.writeTextCas`. */
export interface ScopedFsWriteTextCasOptions {
  /** When set, require existing file UTF-8 SHA-256 to match before overwriting (`409 conflict` on mismatch). */
  expectedSha256?: string
  /** Reject content larger than `maxBytes` with `413`. */
  maxBytes?: number
  /** Create missing parent directories inside the scoped root before writing. */
  mkdirParents?: boolean
  signal?: AbortSignal
}

/** Options for `ScopedNodeFs.createExclusive`. */
export interface ScopedFsCreateExclusiveOptions {
  /** Reject content larger than `maxBytes` with `413`. */
  maxBytes?: number
  /** Create missing parent directories inside the scoped root before writing. */
  mkdirParents?: boolean
  signal?: AbortSignal
}

/** Options for `ScopedNodeFs.writeBinary`. */
export interface ScopedFsWriteBinaryOptions {
  /** Reject payloads larger than `maxBytes` with `413`. */
  maxBytes?: number
  /** Create missing parent directories inside the scoped root before writing. */
  mkdirParents?: boolean
  signal?: AbortSignal
}

/** Result of `ScopedNodeFs.writeTextCas`, `createExclusive`, and `writeBinary`. */
export interface ScopedFsWriteResult {
  size: number
  mtimeMs: number
  sha256: string
}

/** Options for `ScopedNodeFs.openBinaryStream`. */
export interface ScopedFsOpenBinaryStreamOptions {
  /** Reject files larger than `maxBytes` with `413`. */
  maxBytes?: number
  /** Streaming chunk size in bytes (defaults to `1 MiB`). */
  chunkBytes?: number
  signal?: AbortSignal
}

/** Chunked binary file stream with magic-byte MIME classification and explicit reader cleanup. */
export interface ScopedFsBinaryStreamResult {
  size: number
  mtimeMs: number
  mimeType: string
  inlineSafe: boolean
  /** Initial head bytes already read for MIME sniffing (also replayed first by `stream`). */
  headBytes: Uint8Array
  stream: ReadableStream<Uint8Array>
  /** Idempotently release the underlying file/RPC binary reader handle. */
  close: () => Promise<void>
}

/** Options for `ScopedNodeFs.removeFile`. */
export interface ScopedFsRemoveFileOptions {
  /** Reject deleting a symbolic link leaf (`403 path_escape`); defaults to `true`. */
  rejectSymlink?: boolean
  signal?: AbortSignal
}

/** Options for `ScopedNodeFs.renameFile`. */
export interface ScopedFsRenameFileOptions {
  /** Create missing parent directories for `toRelPath`; defaults to `false`. */
  mkdirParents?: boolean
  /** Allow overwriting an existing file at `toRelPath`; defaults to `false` (`409 already_exists`). */
  overwrite?: boolean
  /** Reject renaming a symbolic link leaf (`403 path_escape`); defaults to `true`. */
  rejectSymlink?: boolean
  signal?: AbortSignal
}

/** Metadata returned after `ScopedNodeFs.renameFile`. */
export interface ScopedFsRenameFileResult {
  size: number
  mtimeMs: number
}

/** Options for `ScopedNodeFs.createDir`. */
export interface ScopedFsCreateDirOptions {
  /** Create missing parent directories and succeed idempotently when the directory already exists; defaults to `false`. */
  recursive?: boolean
  signal?: AbortSignal
}

/** Options for `ScopedNodeFs.renameDir`. */
export interface ScopedFsRenameDirOptions {
  /** Create missing parent directories for `toRelPath`; defaults to `false`. */
  mkdirParents?: boolean
  /** Reject renaming a symbolic link leaf (`403 path_escape`); defaults to `true`. */
  rejectSymlink?: boolean
  signal?: AbortSignal
}

/** Options for `ScopedNodeFs.removeDir`. */
export interface ScopedFsRemoveDirOptions {
  /** Recursively remove a non-empty directory; defaults to `false` (`409 directory_not_empty` when non-empty). */
  recursive?: boolean
  /** Reject deleting a symbolic link leaf (`403 path_escape`); defaults to `true`. */
  rejectSymlink?: boolean
  signal?: AbortSignal
}

/**
 * Generic cross-node scoped filesystem rooted at `(nodeId, rootPath)`:
 * - 0ms offline fail-fast (`409 node_offline`);
 * - Cross-OS path rules (POSIX and Windows targets);
 * - Strict canonical symlink containment inside `canonicalRoot` (`403 path_escape`);
 * - Logical target locking for CAS / exclusive / binary writes and removals.
 */
export interface ScopedNodeFs {
  readonly nodeId: string
  readonly rootPath: string
  /** Resolve and verify `rootPath` is an existing directory (`404 not_found` / `400 not_a_directory`). */
  canonicalRoot(signal?: AbortSignal): Promise<string>
  /** Stat a relative path inside the scoped root (empty string `''` stats root itself). */
  stat(relPath: string, signal?: AbortSignal): Promise<ScopedFsStat>
  /** Read UTF-8 text file with optional upfront `maxBytes` guard (`413`) and SHA-256 digest. */
  readText(relPath: string, opts?: ScopedFsReadTextOptions): Promise<ScopedFsReadTextResult>
  /** Atomically write UTF-8 text inside `withTargetLock`, enforcing optional `expectedSha256` CAS (`409 conflict`). */
  writeTextCas(relPath: string, content: string, opts?: ScopedFsWriteTextCasOptions): Promise<ScopedFsWriteResult>
  /** Atomically create a brand-new UTF-8 text file inside `withTargetLock` (`409 already_exists` if present). */
  createExclusive(relPath: string, content: string, opts?: ScopedFsCreateExclusiveOptions): Promise<ScopedFsWriteResult>
  /** Atomically write binary bytes inside `withTargetLock`. */
  writeBinary(relPath: string, bytes: Uint8Array, opts?: ScopedFsWriteBinaryOptions): Promise<ScopedFsWriteResult>
  /** Open a chunked binary reader (`noFollow: true`), sniff magic-byte MIME on head bytes, and stream chunks. */
  openBinaryStream(relPath: string, opts?: ScopedFsOpenBinaryStreamOptions): Promise<ScopedFsBinaryStreamResult>
  /** Verify containment, reject symlink leaves by default, and remove a file inside `withTargetLock`. */
  removeFile(relPath: string, opts?: ScopedFsRemoveFileOptions): Promise<void>
  /** Verify containment on both paths and atomically rename/move a file inside `withTargetLock`. */
  renameFile(fromRelPath: string, toRelPath: string, opts?: ScopedFsRenameFileOptions): Promise<ScopedFsRenameFileResult>
  /** Verify containment and create a directory inside `withTargetLock` (`409 already_exists` unless `recursive: true` on existing dir). */
  createDir(relPath: string, opts?: ScopedFsCreateDirOptions): Promise<void>
  /** Verify containment on both paths, reject descendant cycles, and atomically rename/move a directory inside `withTargetLock`. */
  renameDir(fromRelPath: string, toRelPath: string, opts?: ScopedFsRenameDirOptions): Promise<void>
  /** Verify containment, reject symlink leaves by default, and remove a directory (`409 directory_not_empty` unless `recursive: true`). */
  removeDir(relPath: string, opts?: ScopedFsRemoveDirOptions): Promise<void>
  /** List immediate entries of a directory relative to the scoped root (defaults to root `''`). */
  listDir(relDirPath?: string, signal?: AbortSignal): Promise<ScopedFsDirEntry[]>
  /** Single-RPC bounded tree snapshot rooted at `canonicalRoot`. */
  scanTree(opts?: EnvScanTreeOptions, signal?: AbortSignal): Promise<EnvScanTreeResult>
}

// ---------------------------------------------------------------------------
// Generic Cross-Node Read-Only Git History Primitive
// ---------------------------------------------------------------------------

/** Repository detection result returned by `readOnlyGitHistory.detectRepo`. */
export interface ReadOnlyGitRepoInfo {
  gitAvailable: boolean
  repoRoot?: string
  isOwnRepo: boolean
  canInitGit: boolean
}

/** Single commit entry returned by `readOnlyGitHistory.listFileHistory`. */
export interface ReadOnlyGitHistoryEntry {
  rev: string
  shortRev: string
  date: string
  timestamp: number
  author: string
  subject: string
  /** Vault-relative POSIX path of the file at this commit when resolved via `git log --follow`. */
  path?: string
}

/** Commit history listing returned by `readOnlyGitHistory.listFileHistory`. */
export interface ReadOnlyGitHistoryResult {
  gitAvailable: boolean
  entries: ReadOnlyGitHistoryEntry[]
}

/** Historical file contents returned by `readOnlyGitHistory.readFileRevision`. */
export interface ReadOnlyGitRevisionResult {
  rev: string
  path: string
  content: string
}

/** Result of safe opt-in `readOnlyGitHistory.initRepo`. */
export interface ReadOnlyGitInitResult {
  initialized: true
  repoRoot: string
}

/** Options for append-only `readOnlyGitHistory.commitPaths`. */
export interface ReadOnlyGitCommitPathsOptions {
  authorName?: string
  authorEmail?: string
  signal?: AbortSignal
}

/** Result of append-only `readOnlyGitHistory.commitPaths`. */
export interface ReadOnlyGitCommitPathsResult {
  committed: boolean
  rev?: string
}

/**
 * Generic cross-node read-only Git history inspection (`rev-parse`, `log --follow`, `show`),
 * safe opt-in `git init` (strictly when `canInitGit === true`), and append-only own-repo snapshot
 * commits (`commitPaths`, strictly when `isOwnRepo === true`).
 * Never runs `git checkout`, `git reset`, or any working-tree-mutating command.
 */
export interface HelmxHostReadOnlyGitHistoryApi {
  detectRepo(nodeId: string, rootPath: string, signal?: AbortSignal): Promise<ReadOnlyGitRepoInfo>
  listFileHistory(
    nodeId: string,
    rootPath: string,
    relPath: string,
    opts?: { limit?: number; signal?: AbortSignal },
  ): Promise<ReadOnlyGitHistoryResult>
  readFileRevision(
    nodeId: string,
    rootPath: string,
    relPath: string,
    rev: string,
    opts?: { maxBytes?: number; signal?: AbortSignal },
  ): Promise<ReadOnlyGitRevisionResult>
  initRepo(nodeId: string, rootPath: string, signal?: AbortSignal): Promise<ReadOnlyGitInitResult>
  commitPaths(
    nodeId: string,
    rootPath: string,
    relPaths: ReadonlyArray<string>,
    message: string,
    opts?: ReadOnlyGitCommitPathsOptions,
  ): Promise<ReadOnlyGitCommitPathsResult>
}
