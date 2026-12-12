/**
 * Workspace file scanning, short-lived caching, and query ranking for `builtin:mentions`.
 *
 * Uses the shared cross-node `scanNodeTree` primitive (`envScanTree` single-RPC snapshot
 * on remote nodes, failing explicitly with redacted `501 node_capability_unsupported` when
 * unsupported) so completion works uniformly across POSIX, Windows, and remote nodes without
 * requiring `rg` or shell tools.
 */
import {
  CORE_WORKSPACE_REF_PROVIDER,
  HelmxError,
  cwdNotFoundError,
  type ComposerCompletionItem,
  type ContextReference,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
} from '@helmx/protocol'

export const WORKSPACE_FILES_MAX_SCAN = 2500
export const WORKSPACE_FILES_MAX_RESULTS = 30
export const WORKSPACE_FILES_CACHE_TTL_MS = 3000
export const WORKSPACE_FILES_MAX_DEPTH = 12
const WORKSPACE_CACHE_MAX_ENTRIES = 64
const MAX_REF_ID_LENGTH = 1024
const MAX_REF_LABEL_LENGTH = 256
const MAX_REF_HINT_LENGTH = 512
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

export const IGNORED_WORKSPACE_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  'vendor',
  '__pycache__',
  '.next',
  'coverage',
  '.turbo',
  '.helmx-worktrees',
])

const TEXT_FILE_EXT_RE = /\.(?:md|mdx|txt|rst)$/i
const SOURCE_FILE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|c|cc|cpp|cxx|h|hpp|cs|rb|php|swift|scala|vue|svelte|css|scss|less|html|htm|sql|sh|bash|zsh|ps1)$/i
const CONFIG_FILE_EXT_RE = /\.(?:json|jsonc|yaml|yml|toml|ini|env)$/i
const LOCKFILE_RE = /(?:^|\/)(?:pnpm-lock\.ya?ml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/i

export function isIgnoredWorkspaceDir(name: string): boolean {
  return name.startsWith('.') || IGNORED_WORKSPACE_DIRS.has(name)
}

export function normalizeWorkspaceRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/')
}

export function posixBasename(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx >= 0 ? relPath.slice(idx + 1) : relPath
}

export function workspaceFileIcon(relPath: string): 'file-text' | 'file-code' {
  return TEXT_FILE_EXT_RE.test(posixBasename(relPath)) ? 'file-text' : 'file-code'
}

export function isValidWorkspaceRelPath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.length > MAX_REF_ID_LENGTH) return false
  if (relPath !== relPath.trim() || CONTROL_CHAR_RE.test(relPath)) return false
  const base = posixBasename(relPath)
  if (base.length === 0 || base.length > MAX_REF_LABEL_LENGTH || base !== base.trim()) return false
  return true
}

function clampHint(relPath: string): string {
  if (relPath.length <= MAX_REF_HINT_LENGTH) return relPath
  return `...${relPath.slice(-(MAX_REF_HINT_LENGTH - 3))}`
}

export interface WorkspaceFileCompletionItem extends ComposerCompletionItem {
  hint: string
  icon: 'file-text' | 'file-code'
  reference: ContextReference & {
    provider: typeof CORE_WORKSPACE_REF_PROVIDER
    hint: string
    icon: 'file-text' | 'file-code'
  }
}

export function toWorkspaceFileCompletionItem(relPath: string): WorkspaceFileCompletionItem {
  const normalized = normalizeWorkspaceRelPath(relPath)
  const label = posixBasename(normalized)
  const hint = clampHint(normalized)
  const icon = workspaceFileIcon(normalized)
  return {
    id: normalized,
    label,
    insertText: '',
    hint,
    icon,
    reference: {
      provider: CORE_WORKSPACE_REF_PROVIDER,
      id: normalized,
      label,
      hint,
      icon,
    },
  }
}

function basenameStemLower(baseLower: string): string {
  const dot = baseLower.lastIndexOf('.')
  return dot > 0 ? baseLower.slice(0, dot) : baseLower
}

function depthOf(relPath: string): number {
  let depth = 0
  for (let i = 0; i < relPath.length; i += 1) {
    if (relPath.charCodeAt(i) === 47) depth += 1
  }
  return depth
}

function isDeprioritizedEmptyFile(relPath: string, base: string): boolean {
  return base.startsWith('.') || LOCKFILE_RE.test(relPath)
}

function emptyFileKindPriority(base: string): number {
  if (TEXT_FILE_EXT_RE.test(base)) return 0
  if (SOURCE_FILE_EXT_RE.test(base)) return 1
  if (CONFIG_FILE_EXT_RE.test(base)) return 2
  return 3
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Score a normalized POSIX relative path against lower-cased whitespace tokens.
 * Returns `undefined` when any token fails to match; lower scores rank higher.
 */
function scoreMatch(relLower: string, baseLower: string, tokens: readonly string[], fullQuery: string): number | undefined {
  for (const token of tokens) {
    if (!relLower.includes(token)) return undefined
  }
  const stemLower = basenameStemLower(baseLower)
  if (tokens.length === 1) {
    const token = tokens[0]!
    if (baseLower === token) return 0
    if (stemLower === token) return 1
    if (baseLower.startsWith(token)) return 2
    if (baseLower.includes(token)) return 3
    return 4
  }

  let allInBase = true
  let anyBaseExactOrPrefix = false
  let anyBaseSubstring = false
  for (const token of tokens) {
    if (baseLower.includes(token)) {
      anyBaseSubstring = true
      if (baseLower === token || stemLower === token || baseLower.startsWith(token)) {
        anyBaseExactOrPrefix = true
      }
    } else {
      allInBase = false
    }
  }

  if (allInBase) {
    if (baseLower === fullQuery) return 0
    if (stemLower === fullQuery) return 1
    if (baseLower.startsWith(tokens[0]!)) return 2
    return 3
  }
  if (anyBaseExactOrPrefix) return 4
  if (anyBaseSubstring) return 5
  return 6
}

export function rankWorkspaceFiles(
  files: readonly string[],
  query: string,
  limit = WORKSPACE_FILES_MAX_RESULTS,
): string[] {
  if (limit <= 0 || files.length === 0) return []
  const normalized = files.map(normalizeWorkspaceRelPath).filter((p) => p.length > 0)
  const trimmed = query.trim().toLowerCase()
  const tokens = trimmed === '' ? [] : trimmed.split(/\s+/).filter((t) => t.length > 0)

  if (tokens.length === 0) {
    return normalized
      .map((relPath) => {
        const base = posixBasename(relPath)
        return {
          relPath,
          relLower: relPath.toLowerCase(),
          deprioritized: isDeprioritizedEmptyFile(relPath, base) ? 1 : 0,
          depth: depthOf(relPath),
          kindPriority: emptyFileKindPriority(base),
        }
      })
      .sort(
        (a, b) =>
          a.deprioritized - b.deprioritized ||
          a.depth - b.depth ||
          a.kindPriority - b.kindPriority ||
          compareStrings(a.relLower, b.relLower) ||
          compareStrings(a.relPath, b.relPath),
      )
      .slice(0, limit)
      .map((entry) => entry.relPath)
  }

  const fullQuery = tokens.join(' ')
  const scored: Array<{
    relPath: string
    relLower: string
    baseLength: number
    depth: number
    tier: number
  }> = []

  for (const relPath of normalized) {
    const relLower = relPath.toLowerCase()
    const baseLower = posixBasename(relLower)
    const tier = scoreMatch(relLower, baseLower, tokens, fullQuery)
    if (tier === undefined) continue
    scored.push({
      relPath,
      relLower,
      baseLength: baseLower.length,
      depth: depthOf(relPath),
      tier,
    })
  }

  scored.sort(
    (a, b) =>
      a.tier - b.tier ||
      a.depth - b.depth ||
      a.baseLength - b.baseLength ||
      a.relLower.length - b.relLower.length ||
      compareStrings(a.relLower, b.relLower) ||
      compareStrings(a.relPath, b.relPath),
  )

  return scored.slice(0, limit).map((entry) => entry.relPath)
}

export interface ScanWorkspaceFilesOptions {
  maxFiles?: number
  signal?: AbortSignal
  redact?: (text: string) => string
}

export type WorkspaceTreeScanner = (
  nodeId: string,
  rootPath: string,
  opts?: EnvScanTreeOptions,
  signal?: AbortSignal,
) => Promise<EnvScanTreeResult>

const ENV_SCAN_TREE_CAPABILITY = 'envScanTree'

function sanitizeCapabilityUnsupportedError(
  error: HelmxError,
  nodeId: string,
  safeMsg: string,
  redact: (text: string) => string,
): HelmxError {
  const rawDetails =
    error.details !== null && typeof error.details === 'object' && !Array.isArray(error.details)
      ? (error.details as Record<string, unknown>)
      : undefined
  const rawCause =
    rawDetails !== undefined && Object.hasOwn(rawDetails, 'cause') && typeof rawDetails['cause'] === 'string'
      ? rawDetails['cause']
      : undefined
  // Redact before trimming so registered secrets with leading/trailing whitespace still match SecretStash exactly.
  const cause = rawCause !== undefined ? redact(rawCause).trim() : ''
  const message = safeMsg.trim() || `node ${nodeId} daemon does not support ${ENV_SCAN_TREE_CAPABILITY}`
  return new HelmxError('node_capability_unsupported', message, 501, {
    nodeId,
    capability: ENV_SCAN_TREE_CAPABILITY,
    ...(cause !== '' ? { cause } : {}),
  })
}

function mapScanTreeError(error: unknown, nodeId: string, cwd: string, redact: (text: string) => string): HelmxError {
  const safeCwd = redact(cwd)
  if (error instanceof HelmxError) {
    if (error.code === 'aborted') return new HelmxError('aborted', 'workspace file listing cancelled', 499, { nodeId })
    if (error.code === 'node_offline' || error.code === 'cwd_not_found') return error
    const safeMsg = redact(error.message ?? '')
    if (error.code === 'node_capability_unsupported') {
      return sanitizeCapabilityUnsupportedError(error, nodeId, safeMsg, redact)
    }
    if (error.code === 'not_found' || error.code === 'not_a_directory') {
      return cwdNotFoundError(nodeId, cwd, { ...(safeMsg ? { reason: safeMsg } : {}), redact })
    }
    if (error.code === 'permission_denied') {
      return new HelmxError('permission_denied', `permission denied listing workspace '${safeCwd}' on node '${nodeId}': ${safeMsg}`, 403, { nodeId, cwd: safeCwd })
    }
    return new HelmxError('workspace_scan_failed', `failed to list workspace '${safeCwd}' on node '${nodeId}': ${safeMsg}`, 502, { nodeId, cwd: safeCwd })
  }
  const detail = redact(error instanceof Error ? error.message : String(error))
  return new HelmxError('workspace_scan_failed', `failed to list workspace '${safeCwd}' on node '${nodeId}': ${detail}`, 502, { nodeId, cwd: safeCwd })
}

function assertNotAborted(signal: AbortSignal | undefined, nodeId: string): void {
  if (signal?.aborted) {
    throw new HelmxError('aborted', 'workspace file listing cancelled', 499, { nodeId })
  }
}

export async function scanWorkspaceFiles(
  scanNodeTree: WorkspaceTreeScanner,
  nodeId: string,
  cwd: string,
  options: ScanWorkspaceFilesOptions = {},
): Promise<string[]> {
  const maxFiles = options.maxFiles ?? WORKSPACE_FILES_MAX_SCAN
  const signal = options.signal
  const redact = options.redact ?? ((text: string) => text)
  assertNotAborted(signal, nodeId)

  let scanned: EnvScanTreeResult
  try {
    scanned = await scanNodeTree(
      nodeId,
      cwd,
      {
        ignoreDirs: [...IGNORED_WORKSPACE_DIRS],
        ignoreHidden: true,
        maxEntries: maxFiles,
      },
      signal,
    )
  } catch (error) {
    assertNotAborted(signal, nodeId)
    throw mapScanTreeError(error, nodeId, cwd, redact)
  }

  assertNotAborted(signal, nodeId)
  const files: string[] = []
  for (const entry of scanned.entries) {
    if (files.length >= maxFiles) break
    const relPath = normalizeWorkspaceRelPath(entry.relPath)
    if (relPath === '' || !isValidWorkspaceRelPath(relPath)) continue
    files.push(relPath)
  }
  return files
}

export interface WorkspaceFileCache {
  get(nodeId: string, cwd: string): readonly string[] | undefined
  set(nodeId: string, cwd: string, files: readonly string[]): void
  clear(): void
}

export function createWorkspaceFileCache(options: {
  ttlMs?: number
  maxEntries?: number
  now?: () => number
} = {}): WorkspaceFileCache {
  const ttlMs = options.ttlMs ?? WORKSPACE_FILES_CACHE_TTL_MS
  const maxEntries = options.maxEntries ?? WORKSPACE_CACHE_MAX_ENTRIES
  const now = options.now ?? Date.now
  const store = new Map<string, { files: readonly string[]; expiresAt: number }>()

  const cacheKey = (nodeId: string, cwd: string): string => `${nodeId}\u0000${cwd}`

  return {
    get(nodeId, cwd) {
      const key = cacheKey(nodeId, cwd)
      const hit = store.get(key)
      if (hit === undefined) return undefined
      if (hit.expiresAt <= now()) {
        store.delete(key)
        return undefined
      }
      return hit.files
    },
    set(nodeId, cwd, files) {
      const key = cacheKey(nodeId, cwd)
      store.delete(key)
      store.set(key, { files, expiresAt: now() + ttlMs })
      while (store.size > maxEntries) {
        const oldest = store.keys().next().value
        if (oldest === undefined) break
        store.delete(oldest)
      }
    },
    clear() {
      store.clear()
    },
  }
}
