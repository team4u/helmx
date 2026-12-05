/**
 * Multi-Vault source validation, cross-node/cross-OS overlap detection, canonical
 * note reference ID helpers, and bounded per-vault in-memory scan cache for `builtin:notes`.
 */
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  HelmxError,
  normalizeTargetPath,
  pathRulesForShape,
  targetPathShape,
  targetPlatformOf,
} from '@helmx/protocol'
import {
  NOTES_DEFAULT_VAULT_ID,
  NOTES_PLUGIN_ID,
  NOTES_SCREEN_ID,
  NOTES_VAULT_ID_RE,
  NOTES_VAULT_LABEL_MAX_LENGTH,
  type NotesSourcesDoc,
  type NotesVaultSource,
} from './contracts.js'
import {
  isPathInsideRoot,
  normalizeNoteRelPath,
  scanVaultNotes,
  type ScannedVaultResult,
} from './vault.js'
import { hasControlChar } from '../shared-helpers.js'

const SCAN_CACHE_TTL_MS = 2_000
const SCAN_CACHE_MAX_ENTRIES = 32

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code
}

/** Strip trailing non-root separators while preserving `/`, `C:\`, and `\\server\share\`. */
export function stripNonRootTrailingSeparator(targetPath: string, shape: 'posix' | 'win32'): string {
  if (shape === 'posix') {
    if (targetPath === '/') return '/'
    const trimmed = targetPath.replace(/\/+$/, '')
    return trimmed === '' ? '/' : trimmed
  }
  if (targetPath === '\\') return '\\'
  if (/^[A-Za-z]:[\\/]?$/.test(targetPath)) {
    return `${targetPath[0]!.toUpperCase()}:\\`
  }
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(targetPath)) {
    return `${targetPath.replace(/[\\/]+$/, '')}\\`
  }
  const trimmed = targetPath.replace(/[\\/]+$/, '')
  return trimmed === '' ? '\\' : trimmed
}

/** Extract folder basename across both POSIX (`/a/b`) and Windows (`D:\Work\Docs`) paths. */
export function crossOsBasename(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '')
  if (trimmed === '') return ''
  const parts = trimmed.split(/[\\/]/).filter((seg) => seg !== '')
  return parts[parts.length - 1] ?? ''
}

/** Resolve target OS path shape from reported node platform or path syntax hint. */
export function resolveVaultPathShape(
  nodeId: string,
  pathHint: string,
  nodePlatform?: string,
): 'posix' | 'win32' {
  if (nodePlatform !== undefined && nodePlatform.trim() !== '') {
    return targetPlatformOf(nodePlatform)
  }
  const detected = targetPathShape(pathHint)
  if (detected !== undefined) return detected
  if (nodeId === 'local') {
    return process.platform === 'win32' ? 'win32' : 'posix'
  }
  return 'posix'
}

/** Normalize an optional `nodeId` parameter to `'local'` or a validated non-empty node ID. */
export function normalizeNodeIdParam(raw?: string): string {
  if (raw === undefined) return 'local'
  if (typeof raw !== 'string') {
    throw new HelmxError('validation_error', 'Node ID must be a string', 400)
  }
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'local') return 'local'
  if (hasControlChar(trimmed) || /\s/.test(trimmed) || trimmed.length > 128) {
    throw new HelmxError('validation_error', `Invalid node ID: '${raw}'`, 400, { nodeId: raw })
  }
  return trimmed
}

/**
 * Normalize an optional `vault` parameter to `'default'` or a validated external vault ID.
 * Throws `400 validation_error` on malformed vault IDs.
 */
export function normalizeVaultIdParam(raw?: string): string {
  if (raw === undefined) return NOTES_DEFAULT_VAULT_ID
  if (typeof raw !== 'string') {
    throw new HelmxError('validation_error', 'Vault ID must be a string', 400)
  }
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === NOTES_DEFAULT_VAULT_ID) {
    return NOTES_DEFAULT_VAULT_ID
  }
  if (!NOTES_VAULT_ID_RE.test(trimmed)) {
    throw new HelmxError(
      'validation_error',
      `Invalid Vault ID '${raw}': expected "default" or /^[a-z0-9][a-z0-9_-]{1,31}$/`,
      400,
      { vault: raw },
    )
  }
  return trimmed
}

/** Validate an explicit external vault ID (must not be `'default'` and must match `NOTES_VAULT_ID_RE`). */
export function validateExternalVaultId(raw: string): string {
  if (typeof raw !== 'string') {
    throw new HelmxError('validation_error', 'External Vault ID must be a string', 400)
  }
  const trimmed = raw.trim()
  if (trimmed === NOTES_DEFAULT_VAULT_ID) {
    throw new HelmxError(
      'validation_error',
      `Vault ID '${NOTES_DEFAULT_VAULT_ID}' is reserved for the built-in primary Vault`,
      400,
      { id: raw },
    )
  }
  if (!NOTES_VAULT_ID_RE.test(trimmed)) {
    throw new HelmxError(
      'validation_error',
      `Invalid external Vault ID '${raw}': must match /^[a-z0-9][a-z0-9_-]{1,31}$/`,
      400,
      { id: raw },
    )
  }
  return trimmed
}

/** Derive a unique external vault ID matching `NOTES_VAULT_ID_RE` from a folder basename (POSIX or Windows). */
export function deriveVaultIdFromPath(
  dirPath: string,
  existingIds: ReadonlySet<string>,
): string {
  const baseName = crossOsBasename(dirPath)
  let slug = baseName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')

  if (slug === '' || slug === NOTES_DEFAULT_VAULT_ID) {
    slug = 'vault'
  } else if (!/^[a-z0-9]/.test(slug)) {
    slug = `v-${slug}`
  }
  if (slug.length < 2) {
    slug = `vault-${slug}`
  }
  const boundedBase = slug.slice(0, 32).replace(/[-_]+$/, '')
  const safeBase =
    NOTES_VAULT_ID_RE.test(boundedBase) && boundedBase !== NOTES_DEFAULT_VAULT_ID
      ? boundedBase
      : 'vault'

  if (!existingIds.has(safeBase)) {
    return safeBase
  }
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const suffixText = `-${suffix}`
    const prefixMax = 32 - suffixText.length
    const prefix = safeBase.slice(0, prefixMax).replace(/[-_]+$/, '') || 'v'
    const candidate = `${prefix}${suffixText}`
    if (!existingIds.has(candidate) && NOTES_VAULT_ID_RE.test(candidate)) {
      return candidate
    }
  }
  throw new HelmxError(
    'conflict',
    `Unable to derive a unique Vault ID for '${dirPath}'`,
    409,
    { path: dirPath },
  )
}

/** Validate and normalize a Vault display label (`1..80` chars, single-line, defaults to folder basename). */
export function validateVaultLabel(raw: string | undefined, fallbackDirPath?: string): string {
  if (raw === undefined) {
    const fallback = fallbackDirPath !== undefined ? crossOsBasename(fallbackDirPath).trim() : ''
    const chosen = fallback !== '' ? fallback : (fallbackDirPath?.trim() || 'Vault')
    const chars = Array.from(chosen)
    return chars.length > NOTES_VAULT_LABEL_MAX_LENGTH
      ? chars.slice(0, NOTES_VAULT_LABEL_MAX_LENGTH).join('')
      : chosen
  }
  if (typeof raw !== 'string') {
    throw new HelmxError('validation_error', 'Vault label must be a string', 400)
  }
  const trimmed = raw.trim()
  if (trimmed === '' || hasControlChar(trimmed)) {
    throw new HelmxError(
      'validation_error',
      'Vault label must be a non-empty single-line string',
      400,
      { label: raw },
    )
  }
  if (Array.from(trimmed).length > NOTES_VAULT_LABEL_MAX_LENGTH) {
    throw new HelmxError(
      'validation_error',
      `Vault label exceeds the ${NOTES_VAULT_LABEL_MAX_LENGTH}-character limit`,
      400,
      { label: raw, maxLength: NOTES_VAULT_LABEL_MAX_LENGTH },
    )
  }
  return trimmed
}

/**
 * Validate an absolute directory path for `nodeId` using cross-OS path rules
 * (NEVER calls local `path.resolve` on remote Windows paths).
 */
export function validateAbsoluteDirPathForNode(
  rawPath: string,
  nodeId: string,
  nodePlatform?: string,
): { normalizedPath: string; shape: 'posix' | 'win32' } {
  if (typeof rawPath !== 'string') {
    throw new HelmxError('validation_error', 'Vault path must be a string', 400)
  }
  const trimmed = rawPath.trim()
  if (trimmed === '' || hasControlChar(trimmed)) {
    throw new HelmxError(
      'validation_error',
      `Vault path must be an absolute directory path on node '${nodeId}': '${rawPath}'`,
      400,
      { nodeId, path: rawPath },
    )
  }
  const shape = resolveVaultPathShape(nodeId, trimmed, nodePlatform)
  const res = normalizeTargetPath(trimmed, shape)
  if (!res.ok) {
    throw new HelmxError(
      'validation_error',
      `Vault path must be an absolute directory path on node '${nodeId}': '${rawPath}'`,
      400,
      { nodeId, path: rawPath, reason: res.reason },
    )
  }
  return {
    normalizedPath: stripNonRootTrailingSeparator(res.path, shape),
    shape,
  }
}

/** Validate a local absolute directory path string before any filesystem IO. */
export function validateAbsoluteLocalDirPath(rawPath: string): string {
  return validateAbsoluteDirPathForNode(rawPath, 'local', process.platform).normalizedPath
}

/**
 * Resolve `targetPath` to a canonical realpath when it exists on disk, or walk up
 * to the nearest existing ancestor so symlinked system prefixes (e.g. `/var` -> `/private/var`)
 * normalize consistently even if the leaf directory has not been created yet.
 */
export async function resolveCanonicalPathBestEffort(targetPath: string): Promise<string> {
  const abs = path.resolve(targetPath)
  const tail: string[] = []
  let cursor = abs
  for (;;) {
    try {
      const real = await realpath(cursor)
      return tail.length === 0 ? real : path.join(real, ...tail.reverse())
    } catch (err) {
      if (!isErrnoCode(err, 'ENOENT') && !isErrnoCode(err, 'ENOTDIR')) {
        return abs
      }
      const parent = path.dirname(cursor)
      if (parent === cursor) return abs
      tail.push(path.basename(cursor))
      cursor = parent
    }
  }
}

/** Verify a local external vault directory exists on disk and is a real directory, returning its realpath. */
export async function resolveExistingVaultDirectory(absPath: string): Promise<string> {
  let real: string
  try {
    real = await realpath(absPath)
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      throw new HelmxError('not_found', `Directory does not exist: '${absPath}'`, 404, {
        path: absPath,
      })
    }
    if (isErrnoCode(err, 'ENOTDIR')) {
      throw new HelmxError('validation_error', `Path is not a directory: '${absPath}'`, 400, {
        path: absPath,
      })
    }
    throw err
  }
  const info = await stat(real)
  if (!info.isDirectory()) {
    throw new HelmxError('validation_error', `Path is not a directory: '${absPath}'`, 400, {
      path: absPath,
    })
  }
  return real
}

/** Cross-OS containment check (`candidate` equal to or nested inside `root`, case-insensitive on `win32`). */
export function isCrossOsPathInsideRoot(
  rootAbs: string,
  candidateAbs: string,
  shape: 'posix' | 'win32',
): boolean {
  const rules = pathRulesForShape(shape)
  const normRoot = stripNonRootTrailingSeparator(rules.normalize(rootAbs), shape)
  const normCand = stripNonRootTrailingSeparator(rules.normalize(candidateAbs), shape)
  const r = shape === 'win32' ? normRoot.toLowerCase() : normRoot
  const c = shape === 'win32' ? normCand.toLowerCase() : normCand
  if (c === r) return true
  const sep = shape === 'win32' ? '\\' : '/'
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`
  return c.startsWith(prefix)
}

/** True iff two canonical paths on the same OS shape are identical or one is a parent/child of the other. */
export function vaultsOverlapCrossOs(
  canonA: string,
  canonB: string,
  shape: 'posix' | 'win32',
): boolean {
  return (
    isCrossOsPathInsideRoot(canonA, canonB, shape) ||
    isCrossOsPathInsideRoot(canonB, canonA, shape)
  )
}

/** True iff two local canonical paths are identical or one is a parent/child of the other. */
export function vaultsOverlap(realA: string, realB: string): boolean {
  return isPathInsideRoot(realA, realB) || isPathInsideRoot(realB, realA)
}

/**
 * Reject duplicates or parent/child directory nesting against all existing vaults
 * on the **same `nodeId`** (same path on two different nodes is allowed!).
 */
export async function assertNoVaultOverlapOnNode(
  candidate: { nodeId: string; canonicalPath: string; shape: 'posix' | 'win32' },
  existingVaults: ReadonlyArray<{ id: string; nodeId: string; path: string }>,
  resolveCanonical?: (nodeId: string, dirPath: string) => Promise<string | undefined>,
): Promise<void> {
  for (const existing of existingVaults) {
    if (existing.nodeId !== candidate.nodeId) continue
    const trimmed = existing.path.trim()
    if (trimmed === '') continue
    let existingCanon: string | undefined
    if (resolveCanonical !== undefined) {
      try {
        existingCanon = await resolveCanonical(existing.nodeId, trimmed)
      } catch {
        existingCanon = undefined
      }
    }
    if (existingCanon === undefined) {
      const normalized = normalizeTargetPath(trimmed, candidate.shape)
      existingCanon = normalized.ok
        ? stripNonRootTrailingSeparator(normalized.path, candidate.shape)
        : stripNonRootTrailingSeparator(pathRulesForShape(candidate.shape).normalize(trimmed), candidate.shape)
    }
    if (vaultsOverlapCrossOs(candidate.canonicalPath, existingCanon, candidate.shape)) {
      throw new HelmxError(
        'notes_vault_overlap',
        `Directory '${candidate.canonicalPath}' on node '${candidate.nodeId}' overlaps with existing Notes Vault '${existing.id}' (${existingCanon})`,
        409,
        {
          nodeId: candidate.nodeId,
          path: candidate.canonicalPath,
          conflictingVaultId: existing.id,
          conflictingPath: existingCanon,
        },
      )
    }
  }
}

/**
 * Reject duplicates or parent/child directory nesting against all existing local vaults
 * (including `'default'` and all external mounted vaults) with `409 notes_vault_overlap`.
 */
export async function assertNoVaultOverlap(
  candidateReal: string,
  existingVaults: ReadonlyArray<{ id: string; path: string }>,
): Promise<void> {
  const localShape: 'posix' | 'win32' = process.platform === 'win32' ? 'win32' : 'posix'
  await assertNoVaultOverlapOnNode(
    { nodeId: 'local', canonicalPath: candidateReal, shape: localShape },
    existingVaults.map((v) => ({ id: v.id, nodeId: 'local', path: v.path })),
    (_nodeId, dirPath) => resolveCanonicalPathBestEffort(dirPath),
  )
}

/** Safely read normalized external vaults (local or remote POSIX/Windows) from the durable `sources` plugin doc. */
export function readVaultSources(doc: NotesSourcesDoc | undefined): NotesVaultSource[] {
  if (doc === undefined || !Array.isArray(doc.vaults)) return []
  const out: NotesVaultSource[] = []
  const seen = new Set<string>()
  for (const raw of doc.vaults) {
    if (raw === null || typeof raw !== 'object') continue
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const label = typeof raw.label === 'string' ? raw.label.trim() : ''
    const rawNodeId = typeof (raw as Partial<NotesVaultSource>).nodeId === 'string'
      ? (raw as Partial<NotesVaultSource>).nodeId!.trim()
      : ''
    const nodeId = rawNodeId !== '' ? rawNodeId : 'local'
    const p = typeof raw.path === 'string' ? raw.path.trim() : ''
    if (
      id === '' ||
      id === NOTES_DEFAULT_VAULT_ID ||
      !NOTES_VAULT_ID_RE.test(id) ||
      seen.has(id) ||
      label === '' ||
      p === '' ||
      hasControlChar(nodeId) ||
      /\s/.test(nodeId) ||
      hasControlChar(p) ||
      targetPathShape(p) === undefined
    ) {
      continue
    }
    seen.add(id)
    out.push({ id, label, nodeId, path: p })
  }
  return out
}

/** Format canonical note context reference ID: `relPath` for default vault, `${vaultId}:${relPath}` for external vaults. */
export function formatNoteReferenceId(vaultId: string, relPath: string): string {
  return vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultId}:${relPath}`
}

/**
 * Parse a canonical note context reference ID (`<relPath>` or `<vaultId>:<relPath>`)
 * into `{ vaultId, relPath }`, enforcing strict vault ID and note relative path validation.
 */
export function parseNoteReferenceId(rawRefId: string): { vaultId: string; relPath: string } {
  if (typeof rawRefId !== 'string' || rawRefId.trim() === '') {
    throw new HelmxError('validation_error', 'Note reference ID must be a non-empty string', 400)
  }
  const trimmed = rawRefId.trim()
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx === -1) {
    return {
      vaultId: NOTES_DEFAULT_VAULT_ID,
      relPath: normalizeNoteRelPath(trimmed),
    }
  }
  const rawVault = trimmed.slice(0, colonIdx)
  const rawPath = trimmed.slice(colonIdx + 1)
  const vaultId = normalizeVaultIdParam(rawVault)
  const relPath = normalizeNoteRelPath(rawPath)
  return { vaultId, relPath }
}

const NOTE_LINE_FRAGMENT_RE = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/

export interface ParsedNoteReferenceWithLines {
  vaultId: string
  relPath: string
  lineRange?: {
    startLine: number
    endLine: number
  }
}

/**
 * Parse a note context reference ID with optional `#L<start>(-L?<end>)?` line range
 * (e.g. `topics/overview.md#L10-L25` or `work-docs:specs/api.md#L10-25`).
 */
export function parseNoteReferenceIdWithLines(rawRefId: string): ParsedNoteReferenceWithLines {
  if (typeof rawRefId !== 'string' || rawRefId.trim() === '') {
    throw new HelmxError('validation_error', 'Note reference ID must be a non-empty string', 400)
  }
  const trimmed = rawRefId.trim()
  const hashIdx = trimmed.indexOf('#')
  if (hashIdx === -1) {
    return parseNoteReferenceId(trimmed)
  }

  const baseId = trimmed.slice(0, hashIdx)
  const fragment = trimmed.slice(hashIdx + 1)
  const match = NOTE_LINE_FRAGMENT_RE.exec(fragment)
  if (match === null) {
    throw new HelmxError(
      'validation_error',
      `Invalid note line range fragment '#${fragment}': expected #L<start> or #L<start>-L<end>`,
      400,
      { referenceId: rawRefId },
    )
  }

  const startLine = Number(match[1])
  const endLine = match[2] !== undefined ? Number(match[2]) : startLine
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    throw new HelmxError(
      'validation_error',
      `Invalid note line range '#${fragment}': end line must be >= start line`,
      400,
      { referenceId: rawRefId, startLine, endLine },
    )
  }

  const parsedBase = parseNoteReferenceId(baseId)
  return {
    ...parsedBase,
    lineRange: { startLine, endLine },
  }
}

/** Build the Notes Library deep-link screen target, omitting `vault` when default. */
export function buildNoteDeepLinkTarget(relPath: string, vaultId: string = NOTES_DEFAULT_VAULT_ID): string {
  if (vaultId === NOTES_DEFAULT_VAULT_ID) {
    return `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?path=${encodeURIComponent(relPath)}`
  }
  return `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?vault=${encodeURIComponent(vaultId)}&path=${encodeURIComponent(relPath)}`
}

interface CachedVaultScan {
  vaultReal: string
  metaRev: number
  rootMtimeMs: number
  cachedAtMs: number
  hasBody: boolean
  result: ScannedVaultResult
}

/**
 * Lightweight bounded per-vault in-memory scan cache for Omnibox search/suggest and
 * `@` note completion. Invalidated automatically whenever `meta.rev` changes, after
 * a short TTL, or if the vault root directory `mtimeMs` advances on disk.
 */
export class VaultScanCache {
  private readonly entries = new Map<string, CachedVaultScan>()
  private readonly ttlMs: number
  private readonly maxEntries: number

  constructor(options: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = options.ttlMs ?? SCAN_CACHE_TTL_MS
    this.maxEntries = options.maxEntries ?? SCAN_CACHE_MAX_ENTRIES
  }

  async getOrScan(
    vaultDir: string,
    options: {
      metaRev: number
      includeBody?: boolean
      signal?: AbortSignal
      forceRefresh?: boolean
    },
  ): Promise<ScannedVaultResult> {
    const includeBody = options.includeBody === true
    let vaultReal: string
    let rootMtimeMs: number
    try {
      vaultReal = await realpath(vaultDir)
      const st = await stat(vaultReal)
      if (!st.isDirectory()) {
        return { vaultDir, notes: [], tree: [], tags: [], allNotes: [] }
      }
      rootMtimeMs = Math.round(st.mtimeMs)
    } catch {
      return { vaultDir, notes: [], tree: [], tags: [], allNotes: [] }
    }

    const now = Date.now()
    if (options.forceRefresh !== true) {
      const cached = this.entries.get(vaultReal)
      if (
        cached !== undefined &&
        cached.metaRev === options.metaRev &&
        cached.rootMtimeMs === rootMtimeMs &&
        now - cached.cachedAtMs <= this.ttlMs &&
        (!includeBody || cached.hasBody)
      ) {
        return cached.result
      }
    }

    const result = await scanVaultNotes(vaultDir, {
      signal: options.signal,
      includeBody,
    })
    if (options.signal?.aborted) {
      return result
    }

    // Refresh insertion order for simple bounded LRU eviction.
    this.entries.delete(vaultReal)
    this.entries.set(vaultReal, {
      vaultReal,
      metaRev: options.metaRev,
      rootMtimeMs,
      cachedAtMs: Date.now(),
      hasBody: includeBody,
      result,
    })
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
    return result
  }

  clear(): void {
    this.entries.clear()
  }
}
