/**
 * Multi-Vault source validation, cross-node/cross-OS overlap detection, and canonical
 * note reference ID helpers for `builtin:notes`.
 */
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import {
  HelmxError,
  normalizeTargetPath,
  pathRulesForShape,
  targetPathShape,
  targetPlatformOf,
} from '@helmx/protocol'
import { hasControlChar } from '../shared-helpers.js'
import {
  NOTES_DEFAULT_VAULT_ID,
  NOTES_PLUGIN_ID,
  NOTES_SCREEN_ID,
  NOTES_VAULT_ID_RE,
  NOTES_VAULT_LABEL_MAX_LENGTH,
  type NotesSourcesDoc,
  type NotesVaultSource,
} from './contracts.js'
import { normalizeNoteRelPath } from './vault.js'

const isErrnoCode = (err: unknown, code: string): boolean =>
  typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code

export function stripNonRootTrailingSeparator(targetPath: string, shape: 'posix' | 'win32'): string {
  if (shape === 'posix') {
    return targetPath === '/' ? '/' : targetPath.replace(/\/+$/, '') || '/'
  }
  if (targetPath === '\\') return '\\'
  if (/^[A-Za-z]:[\\/]?$/.test(targetPath)) return `${targetPath[0]!.toUpperCase()}:\\`
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(targetPath)) return `${targetPath.replace(/[\\/]+$/, '')}\\`
  return targetPath.replace(/[\\/]+$/, '') || '\\'
}

export function crossOsBasename(rawPath: string): string {
  const parts = rawPath.trim().replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? ''
}

export function resolveVaultPathShape(
  nodeId: string,
  pathHint: string,
  nodePlatform?: string,
): 'posix' | 'win32' {
  if (nodePlatform !== undefined && nodePlatform.trim() !== '') return targetPlatformOf(nodePlatform)
  const detected = targetPathShape(pathHint)
  if (detected !== undefined) return detected
  return nodeId === 'local' && process.platform === 'win32' ? 'win32' : 'posix'
}

export function normalizeNodeIdParam(raw?: string): string {
  if (raw === undefined) return 'local'
  if (typeof raw !== 'string') throw new HelmxError('validation_error', 'Node ID must be a string', 400)
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'local') return 'local'
  if (hasControlChar(trimmed) || /\s/.test(trimmed) || trimmed.length > 128) {
    throw new HelmxError('validation_error', `Invalid node ID: '${raw}'`, 400, { nodeId: raw })
  }
  return trimmed
}

export function normalizeVaultIdParam(raw?: string): string {
  if (raw === undefined) return NOTES_DEFAULT_VAULT_ID
  if (typeof raw !== 'string') throw new HelmxError('validation_error', 'Vault ID must be a string', 400)
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === NOTES_DEFAULT_VAULT_ID) return NOTES_DEFAULT_VAULT_ID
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

export function validateExternalVaultId(raw: string): string {
  if (typeof raw !== 'string') throw new HelmxError('validation_error', 'External Vault ID must be a string', 400)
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

export function deriveVaultIdFromPath(dirPath: string, existingIds: ReadonlySet<string>): string {
  let slug = crossOsBasename(dirPath)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')

  if (slug === '' || slug === NOTES_DEFAULT_VAULT_ID) slug = 'vault'
  else if (!/^[a-z0-9]/.test(slug)) slug = `v-${slug}`
  if (slug.length < 2) slug = `vault-${slug}`

  const boundedBase = slug.slice(0, 32).replace(/[-_]+$/, '')
  const safeBase =
    NOTES_VAULT_ID_RE.test(boundedBase) && boundedBase !== NOTES_DEFAULT_VAULT_ID ? boundedBase : 'vault'

  if (!existingIds.has(safeBase)) return safeBase
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const suffixText = `-${suffix}`
    const prefix = safeBase.slice(0, 32 - suffixText.length).replace(/[-_]+$/, '') || 'v'
    const candidate = `${prefix}${suffixText}`
    if (!existingIds.has(candidate) && NOTES_VAULT_ID_RE.test(candidate)) return candidate
  }
  throw new HelmxError('conflict', `Unable to derive a unique Vault ID for '${dirPath}'`, 409, { path: dirPath })
}

export function validateVaultLabel(raw: string | undefined, fallbackDirPath?: string): string {
  if (raw === undefined) {
    const chosen = (fallbackDirPath !== undefined ? crossOsBasename(fallbackDirPath).trim() : '') || fallbackDirPath?.trim() || 'Vault'
    const chars = Array.from(chosen)
    return chars.length > NOTES_VAULT_LABEL_MAX_LENGTH ? chars.slice(0, NOTES_VAULT_LABEL_MAX_LENGTH).join('') : chosen
  }
  if (typeof raw !== 'string') throw new HelmxError('validation_error', 'Vault label must be a string', 400)
  const trimmed = raw.trim()
  if (trimmed === '' || hasControlChar(trimmed)) {
    throw new HelmxError('validation_error', 'Vault label must be a non-empty single-line string', 400, { label: raw })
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

export function validateAbsoluteDirPathForNode(
  rawPath: string,
  nodeId: string,
  nodePlatform?: string,
): { normalizedPath: string; shape: 'posix' | 'win32' } {
  if (typeof rawPath !== 'string') throw new HelmxError('validation_error', 'Vault path must be a string', 400)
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
  return { normalizedPath: stripNonRootTrailingSeparator(res.path, shape), shape }
}

export async function resolveCanonicalPathBestEffort(targetPath: string): Promise<string> {
  const abs = path.resolve(targetPath)
  const tail: string[] = []
  let cursor = abs
  for (;;) {
    try {
      const real = await realpath(cursor)
      return tail.length === 0 ? real : path.join(real, ...tail.reverse())
    } catch (err) {
      if (!isErrnoCode(err, 'ENOENT') && !isErrnoCode(err, 'ENOTDIR')) return abs
      const parent = path.dirname(cursor)
      if (parent === cursor) return abs
      tail.push(path.basename(cursor))
      cursor = parent
    }
  }
}

export function isCrossOsPathInsideRoot(rootAbs: string, candidateAbs: string, shape: 'posix' | 'win32'): boolean {
  const rules = pathRulesForShape(shape)
  const normRoot = stripNonRootTrailingSeparator(rules.normalize(rootAbs), shape)
  const normCand = stripNonRootTrailingSeparator(rules.normalize(candidateAbs), shape)
  const r = shape === 'win32' ? normRoot.toLowerCase() : normRoot
  const c = shape === 'win32' ? normCand.toLowerCase() : normCand
  if (c === r) return true
  const sep = shape === 'win32' ? '\\' : '/'
  return c.startsWith(r.endsWith(sep) ? r : `${r}${sep}`)
}

export function vaultsOverlapCrossOs(canonA: string, canonB: string, shape: 'posix' | 'win32'): boolean {
  return isCrossOsPathInsideRoot(canonA, canonB, shape) || isCrossOsPathInsideRoot(canonB, canonA, shape)
}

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
      existingCanon = await resolveCanonical(existing.nodeId, trimmed).catch(() => undefined)
    }
    if (existingCanon === undefined) {
      const normalized = normalizeTargetPath(trimmed, candidate.shape)
      existingCanon = stripNonRootTrailingSeparator(
        normalized.ok ? normalized.path : pathRulesForShape(candidate.shape).normalize(trimmed),
        candidate.shape,
      )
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

export function readVaultSources(doc: NotesSourcesDoc | undefined): NotesVaultSource[] {
  if (doc === undefined || !Array.isArray(doc.vaults)) return []
  const out: NotesVaultSource[] = []
  const seen = new Set<string>()
  for (const raw of doc.vaults) {
    if (raw === null || typeof raw !== 'object') continue
    const partial = raw as Partial<NotesVaultSource>
    const id = typeof partial.id === 'string' ? partial.id.trim() : ''
    const label = typeof partial.label === 'string' ? partial.label.trim() : ''
    const nodeId = (typeof partial.nodeId === 'string' ? partial.nodeId.trim() : '') || 'local'
    const p = typeof partial.path === 'string' ? partial.path.trim() : ''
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
    out.push({ id, label, nodeId, path: p, autoCommit: partial.autoCommit === true })
  }
  return out
}

export function formatNoteReferenceId(vaultId: string, relPath: string): string {
  return vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultId}:${relPath}`
}

export function parseNoteReferenceId(rawRefId: string): { vaultId: string; relPath: string } {
  if (typeof rawRefId !== 'string' || rawRefId.trim() === '') {
    throw new HelmxError('validation_error', 'Note reference ID must be a non-empty string', 400)
  }
  const trimmed = rawRefId.trim()
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx === -1) return { vaultId: NOTES_DEFAULT_VAULT_ID, relPath: normalizeNoteRelPath(trimmed) }
  return {
    vaultId: normalizeVaultIdParam(trimmed.slice(0, colonIdx)),
    relPath: normalizeNoteRelPath(trimmed.slice(colonIdx + 1)),
  }
}

const NOTE_LINE_FRAGMENT_RE = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/

export interface ParsedNoteReferenceWithLines {
  vaultId: string
  relPath: string
  lineRange?: { startLine: number; endLine: number }
}

export function parseNoteReferenceIdWithLines(rawRefId: string): ParsedNoteReferenceWithLines {
  if (typeof rawRefId !== 'string' || rawRefId.trim() === '') {
    throw new HelmxError('validation_error', 'Note reference ID must be a non-empty string', 400)
  }
  const trimmed = rawRefId.trim()
  const hashIdx = trimmed.indexOf('#')
  if (hashIdx === -1) return parseNoteReferenceId(trimmed)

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
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) {
    throw new HelmxError(
      'validation_error',
      `Invalid note line range '#${fragment}': end line must be >= start line`,
      400,
      { referenceId: rawRefId, startLine, endLine },
    )
  }
  return { ...parseNoteReferenceId(trimmed.slice(0, hashIdx)), lineRange: { startLine, endLine } }
}

const NOTES_SCREEN_BASE = `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`

export function buildVaultDeepLinkTarget(vaultId: string = NOTES_DEFAULT_VAULT_ID): string {
  return vaultId === NOTES_DEFAULT_VAULT_ID
    ? NOTES_SCREEN_BASE
    : `${NOTES_SCREEN_BASE}?vault=${encodeURIComponent(vaultId)}`
}

export function buildNoteDeepLinkTarget(relPath: string, vaultId: string = NOTES_DEFAULT_VAULT_ID): string {
  const qs =
    vaultId === NOTES_DEFAULT_VAULT_ID
      ? `path=${encodeURIComponent(relPath)}`
      : `vault=${encodeURIComponent(vaultId)}&path=${encodeURIComponent(relPath)}`
  return `${NOTES_SCREEN_BASE}?${qs}`
}
