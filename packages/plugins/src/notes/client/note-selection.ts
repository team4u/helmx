import type { TreeSelectNode } from '@helmx/ui'
import type { NoteChoice, NotesVaultInfo, NoteTreeNode } from '../contracts.js'
import { buildNoteTarget, formatNoteReferenceId, NOTES_DEFAULT_VAULT_ID, NOTES_PLUGIN_ID } from '../navigation.js'

export function choiceVaultId({ reference }: NoteChoice) {
  const separator = reference.id.indexOf(':')
  return separator < 0 ? NOTES_DEFAULT_VAULT_ID : reference.id.slice(0, separator)
}

export function unavailableChoices(value: readonly NoteChoice[], vaults?: NotesVaultInfo[], initial?: NotesVaultInfo[]) {
  const unavailable = new Set<NoteChoice>()
  if (!vaults) return unavailable
  for (const choice of value) {
    if (choice.reference.provider !== NOTES_PLUGIN_ID) continue
    const id = choiceVaultId(choice)
    const vault = vaults.find(v => v.id === id)
    // A persisted reference has no picker coordinates. Bind it to the first observed source for this edit.
    const original = initial?.find(v => v.id === id)
    if (!vault?.online || !vault.exists || vault.nodeId !== (choice.nodeId ?? original?.nodeId)
      || vault.path !== (choice.vaultPath ?? original?.path)) unavailable.add(choice)
  }
  return unavailable
}

function compact(text: string, limit: number) {
  const line = text.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('').trimEnd()}…` : line
}

// Derive whole-note links from the vault target. Search targets can point at a specific line and revision.
export function noteBranches(vault: NotesVaultInfo, nodes: NoteTreeNode[], options: {
  disabled: ReadonlySet<string>; disabledReason: string; invalid: string; vaultLabel: string; initialPath?: string; matches?: ReadonlySet<string>
}): TreeSelectNode<NoteChoice>[] {
  const { disabled, disabledReason, invalid, vaultLabel, initialPath, matches } = options
  const branches: TreeSelectNode<NoteChoice>[] = []
  for (const node of nodes) {
    const { path } = node
    const title = `${vaultLabel} · ${path}`
    if (node.kind === 'dir') {
      const children = noteBranches(vault, node.children ?? [], options)
      if (children.length) branches.push({ id: path, label: node.name, title, icon: 'folder', children, defaultExpanded: initialPath?.startsWith(`${path}/`) })
      continue
    }
    if (matches && !matches.has(path)) continue
    const id = formatNoteReferenceId(vault.id, path)
    const label = compact(node.title ?? '', 256) || compact(node.name, 256)
    const hint = compact(vault.isDefault ? path : `${vault.label} · ${path}`, 512)
    const link = buildNoteTarget(path, vault.id)
    const reference = { provider: NOTES_PLUGIN_ID, id, label, hint, icon: 'file-text', target: link }
    const invalidPath = link.length > 512 || /[\x00-\x1f\x7f#]/.test(path) || (vault.isDefault && path.includes(':'))
    const file = path.split('/').at(-1)!
    branches.push({
      label, title, icon: 'file-text', value: { reference, nodeId: vault.nodeId, vaultPath: vault.path },
      detail: label !== file && label !== file.replace(/\.md$/i, '') ? file : undefined,
      disabledReason: disabled.has(id) ? disabledReason : invalidPath ? invalid : undefined,
    })
  }
  return branches
}
