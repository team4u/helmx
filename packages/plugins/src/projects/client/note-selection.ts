import type { NotesVaultInfo, NoteTreeNode } from '../../notes/contracts.js'
import type { ProjectResource } from '../contracts.js'

export const notesId = 'builtin:notes'
export interface NoteChoice {
  reference: Extract<ProjectResource, { kind: 'reference' }>['reference']
  nodeId?: string
}

export interface NoteBranch {
  path: string
  label: string
  choices: NoteChoice[]
  children?: NoteBranch[]
  unavailable?: 'added' | 'invalid'
}

function compact(text: string, limit: number) {
  const line = text.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('').trimEnd()}…` : line
}

// Derive whole-note links from the vault target. Search targets can point at a specific line and revision.
export function noteBranches(vault: NotesVaultInfo, target: string, nodes: NoteTreeNode[], added: ReadonlySet<string>, matches?: ReadonlySet<string>): NoteBranch[] {
  const branches: NoteBranch[] = []
  for (const node of nodes) {
    const { path } = node
    if (node.kind === 'dir') {
      const children = noteBranches(vault, target, node.children ?? [], added, matches)
      if (children.length) branches.push({ path, label: node.name, children, choices: children.flatMap(child => child.choices) })
      continue
    }
    if (matches && !matches.has(path)) continue
    const id = vault.isDefault ? path : `${vault.id}:${path}`
    const label = compact(node.title ?? '', 256) || compact(node.name, 256)
    const hint = compact(vault.isDefault ? path : `${vault.label} · ${path}`, 512)
    const link = `${target}${target.includes('?') ? '&' : '?'}path=${encodeURIComponent(path)}`
    const reference = { provider: notesId, id, label, hint, icon: 'file-text', target: link }
    const invalid = link.length > 512 || /[\x00-\x1f\x7f#]/.test(path) || (vault.isDefault && path.includes(':'))
    const unavailable = added.has(id) ? 'added' : invalid ? 'invalid' : undefined
    branches.push({ path, label, unavailable, choices: unavailable ? [] : [{ reference, nodeId: vault.nodeId }] })
  }
  return branches
}
