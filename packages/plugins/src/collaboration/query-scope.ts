import { s, type ConversationSummary, type HelmxPluginContext } from '@helmx/protocol'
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
export function collectTrees(ctx: HelmxPluginContext, roots: number[] | ((root: ConversationSummary) => boolean)) {
  const conversations = ctx.host.listConversations()
  const byId = new Map(conversations.map((c) => [c.id, c]))
  const children = new Map<number, ConversationSummary[]>()
  for (const conv of conversations) {
    if (conv.parentConversationId === undefined) continue
    const siblings = children.get(conv.parentConversationId) ?? []
    siblings.push(conv)
    children.set(conv.parentConversationId, siblings)
  }
  const ids = new Set<number>()
  const trees: Array<{ root: ConversationSummary; members: ConversationSummary[] }> = []
  const selected = typeof roots === 'function' ? conversations.filter(c => c.parentConversationId === undefined && roots(c)).map(c => c.id) : roots
  for (const id of selected) {
    const root = byId.get(id)
    if (!root || ids.has(id)) continue
    const members = [root]
    ids.add(id)
    for (const member of members) {
      for (const child of children.get(member.id) ?? []) {
        if (ids.has(child.id)) continue
        ids.add(child.id)
        members.push(child)
      }
    }
    trees.push({ root, members })
  }
  return { ids, trees }
}
