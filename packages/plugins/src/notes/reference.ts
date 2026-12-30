import type { ContextReference } from '@helmx/protocol/browser'
import { buildNoteTarget, NOTES_DEFAULT_VAULT_ID, NOTES_PLUGIN_ID, NOTES_VAULT_ID_RE, noteLineAnchor, readNoteTargetParams, validateNoteRevision, withNoteBinding } from './navigation.js'

type NoteVault = { id: string; nodeId: string; bindingId: string }
type NoteRange = { startLine: number; endLine: number }

// The registry rotates bindingId on a root change or remount. Keep host directories out of messages.
export function noteResource({ nodeId, id, bindingId }: NoteVault, path: string) {
  return { provider: NOTES_PLUGIN_ID, kind: 'note', id: JSON.stringify([nodeId, id, bindingId, path]) } as const
}

export function noteReference(vault: NoteVault, path: string, slice?: { range: NoteRange; expectedRevision: string }) {
  const anchor = slice && noteLineAnchor(slice.range.startLine, slice.range.endLine)
  return {
    ...noteResource(vault, path), ...slice,
    target: withNoteBinding(buildNoteTarget(path, vault.id, anchor, slice?.expectedRevision), vault.bindingId),
  }
}

/** A navigation link can corroborate a reference. It cannot supply missing identity or revision fields. */
export function readNoteReference(ref: ContextReference) {
  if (ref.provider !== NOTES_PLUGIN_ID || ref.kind !== 'note' || ref.quote) return null
  let parts: unknown
  try { parts = JSON.parse(ref.id) } catch { return null }
  if (!Array.isArray(parts) || parts.length !== 4 || JSON.stringify(parts) !== ref.id) return null
  const [nodeId, vaultId, bindingId, relPath] = parts as unknown[]
  if (typeof nodeId !== 'string' || !nodeId || nodeId.length > 128 || /[\s\x00-\x1f\x7f]/.test(nodeId) ||
      typeof vaultId !== 'string' || !NOTES_VAULT_ID_RE.test(vaultId) ||
      typeof bindingId !== 'string' || !/^[0-9a-f]{32}$/.test(bindingId) || typeof relPath !== 'string' ||
      relPath !== relPath.trim() || relPath.length > 512 || !/\.md$/i.test(relPath) || /[\\\x00-\x1f\x7f]|^[a-z]:/i.test(relPath) ||
      relPath.split('/').some(part => !part || part.startsWith('.'))) return null
  const { range, expectedRevision } = ref
  if (range !== undefined && (!range || typeof range !== 'object')) return null
  const lineRange = range && { startLine: range.startLine, endLine: range.endLine ?? range.startLine }
  if (lineRange && (!Number.isSafeInteger(lineRange.startLine) || !Number.isSafeInteger(lineRange.endLine) ||
      lineRange.startLine < 1 || lineRange.endLine < lineRange.startLine || !expectedRevision)) return null
  if (expectedRevision !== undefined && !validateNoteRevision(expectedRevision)) return null
  const params = ref.target === undefined ? undefined : readNoteTargetParams(ref.target)
  if (ref.target !== undefined && (!params || ref.target.includes('#') || [...params.keys()].some(k => params.getAll(k).length !== 1) ||
      (params.get('vault') ?? NOTES_DEFAULT_VAULT_ID) !== vaultId || params.get('path') !== relPath || params.get('binding') !== bindingId ||
      (params.get('anchor') ?? undefined) !== noteLineAnchor(lineRange?.startLine, lineRange?.endLine) ||
      (params.get('revision') ?? undefined) !== expectedRevision)) return null
  const locationOnly = params?.get('context') === 'location'
  if (params?.has('context') && (!locationOnly || !lineRange)) return null
  return { vaultId, nodeId, bindingId, relPath, lineRange, expectedRevision, locationOnly }
}
