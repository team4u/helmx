import { CoreRpcError, parseNavigationTarget, type ConversationListQuery, type OmniboxPluginHit } from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'

export async function readOmniboxConversationPage(input: ConversationListQuery, signal: AbortSignal) {
  const page = await coreRpc.call('conversations.list', input, { signal })
  if (!Array.isArray(page?.conversations)) {
    throw new CoreRpcError('invalid_response', 'Expected a conversation list page', 502)
  }
  return page
}

export function collectConversationAliases(hits: readonly OmniboxPluginHit[]): string[] {
  const aliases = new Set<string>()
  const collect = (target: string) => {
    const parsed = parseNavigationTarget(target.trim())
    if (parsed?.kind === 'conversation_profile' || parsed?.kind === 'conversation_tag') aliases.add(target.trim())
  }
  for (const hit of hits) {
    collect(hit.target)
    const secondary = hit.secondaryAction
    if (typeof secondary?.target === 'string') collect(secondary.target)
  }
  return [...aliases].sort()
}

export async function readConversationAlias(alias: string, signal: AbortSignal): Promise<string | undefined> {
  const target = parseNavigationTarget(alias)
  // Match the live catalog's pinned-first, most recently updated order.
  const first = async (filter: Pick<ConversationListQuery, 'profileId' | 'tag' | 'level'>) => {
    const pinned = await readOmniboxConversationPage({ ...filter, pinned: true, limit: 1 }, signal)
    signal.throwIfAborted()
    return pinned.conversations[0] ?? (await readOmniboxConversationPage({ ...filter, pinned: false, limit: 1 }, signal)).conversations[0]
  }
  const summary = target?.kind === 'conversation_profile'
    ? await first({ profileId: target.profileId, level: 'top' }) ?? await first({ profileId: target.profileId })
    : target?.kind === 'conversation_tag' ? await first({ tag: target.tag }) : undefined
  return summary ? `conversation:${summary.id}` : undefined
}

export function resolvePluginConversationAliases(hits: OmniboxPluginHit[], targets: ReadonlyMap<string, string>): OmniboxPluginHit[] {
  if (!targets.size) return hits
  return hits.map(hit => {
    const target = targets.get(hit.target.trim()) ?? hit.target
    const secondary = hit.secondaryAction
    if (typeof secondary?.target === 'string') {
      const secondaryTarget = targets.get(secondary.target.trim())
      if (secondaryTarget) return { ...hit, target, secondaryAction: { ...secondary, target: secondaryTarget } }
    }
    return target === hit.target ? hit : { ...hit, target }
  })
}
