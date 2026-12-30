import type { TreeSelectNode } from '@helmx/ui'
import type { NoteScopeChoice, NoteSelection, NotesVaultInfo, NoteTreeNode } from '../contracts.js'
import { buildNoteTarget, withNoteBinding, formatNoteReferenceId, NOTE_LINE_FRAGMENT_RE, NOTES_DEFAULT_VAULT_ID, NOTES_PLUGIN_ID } from '../navigation.js'

export function choiceVaultId(choice: NoteSelection) {
  if ('kind' in choice) return choice.vault
  const { id } = choice.reference
  const separator = id.indexOf(':')
  return separator < 0 ? NOTES_DEFAULT_VAULT_ID : id.slice(0, separator)
}

export function choicePath(choice: NoteSelection) {
  if ('kind' in choice) return choice.folder
  const { id } = choice.reference
  const path = id.slice(id.indexOf(':') + 1)
  const hash = path.lastIndexOf('#')
  return hash >= 0 && NOTE_LINE_FRAGMENT_RE.test(path.slice(hash + 1)) ? path.slice(0, hash) : path
}

export function choiceId(choice: NoteSelection) {
  return 'kind' in choice ? JSON.stringify([choice.vault, choice.nodeId, choice.vaultPath, choice.folder]) : `note:${choice.reference.id}`
}

export function inVault(choice: NoteSelection, vault: NotesVaultInfo) {
  return choiceVaultId(choice) === vault.id && (choice.nodeId ?? vault.nodeId) === vault.nodeId && (choice.vaultPath ?? vault.path) === vault.path
}

export function unavailableChoices(value: readonly NoteSelection[], vaults?: NotesVaultInfo[], initial?: NotesVaultInfo[]) {
  const unavailable = new Set<NoteSelection>()
  if (!vaults) return unavailable
  for (const choice of value) {
    if ('reference' in choice && choice.reference.provider !== NOTES_PLUGIN_ID) continue
    const id = choiceVaultId(choice)
    const vault = vaults.find(v => v.id === id)
    // A persisted reference has no picker coordinates. Bind it to the first observed source for this edit.
    const original = initial?.find(v => v.id === id)
    if (!vault?.online || !vault.exists || vault.nodeId !== (choice.nodeId ?? original?.nodeId)
      || vault.path !== (choice.vaultPath ?? original?.path)) unavailable.add(choice)
  }
  return unavailable
}

// Filtered branches omit non-matching siblings, so validate against the complete index.
export function missingChoices(selected: readonly NoteSelection[], tree: NoteTreeNode[]) {
  const visible = new Map<string, NoteTreeNode['kind']>()
  const visit = (nodes: NoteTreeNode[]) => {
    for (const node of nodes) {
      visible.set(node.path, node.kind)
      if (node.children) visit(node.children)
    }
  }
  visit(tree)
  return selected.filter(c => visible.get(choicePath(c)) !== ('kind' in c ? 'dir' : 'file'))
}

function compact(text: string, limit: number) {
  const line = text.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('').trimEnd()}…` : line
}

export function scopeChoice(vault: NotesVaultInfo, vaultLabel: string, folder: string): NoteScopeChoice {
  return { kind: 'noteScope', vault: vault.id, nodeId: vault.nodeId, vaultPath: vault.path, folder, label: folder ? `${vaultLabel} · ${folder}` : vaultLabel }
}

// Derive whole-note links from the vault target. Search targets can point at a specific line and revision.
export function noteBranches(vault: NotesVaultInfo, nodes: NoteTreeNode[], options: {
  disabled: ReadonlySet<string>; disabledReason: string; invalid: string; vaultLabel: string; initialPath?: string; matches?: ReadonlySet<string>
  includeScopes: boolean; blockedFolders: ReadonlyMap<string, 'selected' | 'saved'>
}, inherited = options.blockedFolders.get('')): TreeSelectNode<NoteSelection>[] {
  const { disabled, disabledReason, invalid, vaultLabel, initialPath, matches, includeScopes, blockedFolders } = options
  const branches: TreeSelectNode<NoteSelection>[] = []
  for (const node of nodes) {
    const { path } = node
    const title = `${vaultLabel} · ${path}`
    if (node.kind === 'dir') {
      const state = inherited ?? blockedFolders.get(path)
      const children = noteBranches(vault, node.children ?? [], options, state)
      const selectable = includeScopes && !matches
      if (children.length || selectable) branches.push({
        id: path, label: node.name, title, icon: 'folder', children, defaultExpanded: initialPath?.startsWith(`${path}/`),
        included: state === 'selected', disabledReason: state === 'saved' ? disabledReason : undefined,
        ...(selectable ? { value: scopeChoice(vault, vaultLabel, path) } : {}),
      })
      continue
    }
    if (matches && !matches.has(path)) continue
    const id = formatNoteReferenceId(vault.id, path)
    const label = compact(node.title ?? '', 256) || compact(node.name, 256)
    const hint = compact(vault.isDefault ? path : `${vault.label} · ${path}`, 512)
    const link = withNoteBinding(buildNoteTarget(path, vault.id), vault.bindingId)
    const reference = { provider: NOTES_PLUGIN_ID, id, label, hint, icon: 'file-text', target: link }
    const invalidPath = link.length > 512 || /[\x00-\x1f\x7f#]/.test(path) || (vault.isDefault && path.includes(':'))
    const file = path.split('/').at(-1)!
    branches.push({
      label, title, icon: 'file-text', value: { reference, nodeId: vault.nodeId, vaultPath: vault.path },
      detail: label !== file && label !== file.replace(/\.md$/i, '') ? file : undefined,
      included: inherited === 'selected',
      disabledReason: inherited === 'saved' || disabled.has(id) ? disabledReason : invalidPath ? invalid : undefined,
    })
  }
  return branches
}
