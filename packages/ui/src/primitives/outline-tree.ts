import { useMemo, useState } from 'react'

export function getOutlineHeadingParents<T extends { level: number }>(headings: readonly T[]): Array<{ heading: T; parent: T | undefined }> {
  const ancestors: T[] = []
  return headings.map((heading) => {
    while (ancestors.length > 0 && ancestors.at(-1)!.level >= heading.level) ancestors.pop()
    const parent = ancestors.at(-1)
    ancestors.push(heading)
    return { heading, parent }
  })
}

interface OutlineTreeNode { id: string; parentId?: string }

export interface OutlineTreeItem<T extends OutlineTreeNode = OutlineTreeNode> {
  node: T
  depth: number
  parentId?: string
  firstChildId?: string
  expanded?: boolean
}

/** Keep order supplied by the caller, including siblings interleaved with descendants. */
export function useOutlineTree<T extends OutlineTreeNode>(nodes: readonly T[], matches?: ReadonlySet<string>) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const { rows, byId, visibleById } = useMemo(() => {
    const byId = new Map<string, OutlineTreeItem<T>>()
    for (const node of nodes) {
      const parent = node.parentId === undefined ? undefined : byId.get(node.parentId)
      const depth = parent === undefined ? 0 : parent.depth + 1
      const item: OutlineTreeItem<T> = { node, depth, parentId: parent?.node.id }
      byId.set(node.id, item)
      if (parent !== undefined) parent.firstChildId ??= node.id
    }
    const parentOf = (item: OutlineTreeItem<T>) => item.parentId === undefined ? undefined : byId.get(item.parentId)
    const included = new Set<string>()
    if (matches !== undefined) {
      for (const id of matches) {
        for (let item = byId.get(id); item !== undefined && !included.has(item.node.id); item = parentOf(item)) {
          included.add(item.node.id)
        }
      }
    }
    const visibleById = new Map<string, OutlineTreeItem<T>>()
    for (const item of byId.values()) {
      const { node, parentId, firstChildId } = item
      const visibleParent = parentId === undefined ? undefined : visibleById.get(parentId)
      if (matches !== undefined ? !included.has(node.id) : parentId !== undefined && visibleParent?.expanded !== true) continue
      const expanded = matches !== undefined || firstChildId === undefined ? undefined : !collapsed.has(node.id)
      visibleById.set(node.id, { ...item, firstChildId: matches === undefined ? firstChildId : undefined, expanded })
      if (matches !== undefined && visibleParent !== undefined) {
        visibleParent.firstChildId ??= node.id
        visibleParent.expanded = true
      }
    }
    return { rows: [...visibleById.values()], byId, visibleById }
  }, [nodes, matches, collapsed])

  const resolveCurrentId = (id: string | undefined): string | undefined => {
    if (matches !== undefined) return id !== undefined && visibleById.has(id) ? id : undefined
    while (id !== undefined) {
      if (visibleById.has(id)) return id
      id = byId.get(id)?.parentId
    }
    return undefined
  }

  const toggle = (id: string): void => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  return { rows, resolveCurrentId, toggle }
}
