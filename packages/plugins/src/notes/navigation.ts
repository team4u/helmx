import type { NotesVaultSource } from './contracts.js'

export const NOTES_PLUGIN_ID = 'builtin:notes' as const
export const NOTES_PROFILE_ID = 'notes' as const
export const NOTES_SCREEN_ID = 'library' as const
export const NOTES_META_DOC = 'meta' as const
export const NOTES_SOURCES_DOC = 'sources' as const
export const NOTES_DEFAULT_VAULT_ID = 'default' as const
export const NOTES_VAULT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/

export const NOTES_SCREEN_TARGET = `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`
export const NOTES_DOCUMENT_PREFIX = `${NOTES_SCREEN_TARGET}?`

export const formatNoteKey = (vaultId: string, path: string): string =>
  vaultId === NOTES_DEFAULT_VAULT_ID && !path.includes(':') ? path : `${vaultId}:${path}`

export const buildVaultDeepLinkTarget = (vaultId: string = NOTES_DEFAULT_VAULT_ID): string =>
  vaultId === NOTES_DEFAULT_VAULT_ID ? NOTES_SCREEN_TARGET : `${NOTES_DOCUMENT_PREFIX}vault=${encodeURIComponent(vaultId)}`

export function buildNoteTarget(path: string, vaultId: string = NOTES_DEFAULT_VAULT_ID, anchor?: string, revision?: string): string {
  const vault = buildVaultDeepLinkTarget(vaultId)
  return `${vault}${vaultId === NOTES_DEFAULT_VAULT_ID ? '?' : '&'}path=${encodeURIComponent(path)}${anchor ? `&anchor=${encodeURIComponent(anchor)}` : ''}${revision ? `&revision=${encodeURIComponent(revision)}` : ''}`
}

export const withNoteBinding = (target: string, bindingId: string): string => `${target}&binding=${bindingId}`

/** Attach provenance to a freshly built document link without changing its vault/path identity. */
export function withNoteSource(target: string, conversationId?: number): string {
  return conversationId !== undefined && Number.isSafeInteger(conversationId) && conversationId > 0
    ? `${target}&sourceConversationId=${conversationId}` : target
}

export function readNoteTargetParams(target: string): URLSearchParams | null {
  if (!target.startsWith(NOTES_DOCUMENT_PREFIX)) return null
  return new URLSearchParams(target.slice(NOTES_DOCUMENT_PREFIX.length).split('#', 1)[0])
}

/** Keep the location inside a single context element even for external Vault filenames. */
export function noteLocationContent(vault: string, path: string, sha256: string): string {
  return JSON.stringify({ vault, path, sha256 }).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
}

export const validateNoteRevision = (revision: string | undefined): string | undefined =>
  revision && /^[a-f0-9]{64}$/.test(revision) ? revision : undefined

export function noteLineAnchor(line: number | undefined, endLine?: number): string | undefined {
  if (line === undefined || !Number.isSafeInteger(line) || line < 1) return undefined
  return endLine !== undefined && Number.isSafeInteger(endLine) && endLine > line ? `L${line}-L${endLine}` : `L${line}`
}

export const NOTE_LINE_FRAGMENT_RE = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/

export function readVaultSources(doc: unknown, acceptsPath: (path: string) => boolean = () => true): NotesVaultSource[] {
  const vaults = doc && typeof doc === 'object' && 'vaults' in doc ? doc.vaults : undefined
  if (!Array.isArray(vaults)) return []
  const sources: NotesVaultSource[] = []
  const seen = new Set<string>()
  const trimmed = (value: unknown) => typeof value === 'string' ? value.trim() : ''
  for (const raw of vaults) {
    if (!raw || typeof raw !== 'object') continue
    const { id: sourceId, label: sourceLabel, nodeId: sourceNode, path: sourcePath } = raw as Partial<NotesVaultSource>
    const id = trimmed(sourceId)
    const label = trimmed(sourceLabel)
    const nodeId = trimmed(sourceNode)
    const bindingId = trimmed(raw.bindingId)
    if (!nodeId || !/^[0-9a-f]{32}$/.test(bindingId)) continue
    const path = trimmed(sourcePath)
    if (id === NOTES_DEFAULT_VAULT_ID || !NOTES_VAULT_ID_RE.test(id) || seen.has(id) || !label || !path || /[\s\x00-\x1f\x7f]/.test(nodeId) || /[\x00-\x1f\x7f]/.test(path) || !acceptsPath(path)) continue
    seen.add(id)
    sources.push({ id, label, nodeId, path, bindingId })
  }
  return sources
}
