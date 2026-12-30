import { isConversationArchived, s, type HelmxPluginContext } from '@helmx/protocol'
import { cid } from './contracts.js'
import { topLevel } from './member.js'

export const conversationIds = s.array(cid, {
  minItems: 1, maxItems: 500,
  description: 'Top-level conversation IDs. Includes their execution descendants, excluding ordinary forks.',
})

export function explicitRoots(ctx: HelmxPluginContext, ids: number[]) {
  const roots = [...new Set(ids)]
  for (const id of roots) topLevel(ctx, id)
  return roots
}

/** Only execution ancestry participates. Ordinary forks are independent roots. */
export function collectTrees(ctx: HelmxPluginContext, roots: number[] | 'global' | { complete: number[] }, rootId?: number) {
  const children = new Map<number, number[]>()
  function parent(id: number, parentId: number) {
    const siblings = children.get(parentId)
    if (siblings) siblings.push(id)
    else children.set(parentId, [id])
  }
  const complete = typeof roots === 'object' && !Array.isArray(roots) ? roots.complete : undefined
  const selected = Array.isArray(roots) ? roots.filter(id => rootId === undefined || id === rootId) : complete ?? []
  if (roots === 'global') ctx.host.visitConversations({ visit(c) {
    if (c.parentConversationId !== undefined) parent(c.id, c.parentConversationId)
    else if ((rootId === undefined || c.id === rootId) && !isConversationArchived(c)) selected.push(c.id)
  } })
  else if (selected.length) ctx.host.visitConversations({ parent, requireCompleteTrees: complete })
  const ids = new Set<number>()
  const trees: [number, ...number[]][] = []
  for (const id of selected) {
    if (ids.has(id)) continue
    const members: [number, ...number[]] = [id]
    ids.add(id)
    for (const member of members) {
      for (const child of children.get(member) ?? []) {
        if (ids.has(child)) continue
        ids.add(child)
        members.push(child)
      }
    }
    trees.push(members)
  }
  return { ids, trees, global: roots === 'global' }
}
