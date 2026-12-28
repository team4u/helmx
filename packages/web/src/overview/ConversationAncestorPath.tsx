import type { ConversationSummary, ConversationTreeRow } from '@helmx/protocol/browser'
import { MAX_ANCESTRY_DEPTH } from '../conversation/ancestry-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxSelector } from '../lib/store-context.js'
import { conversationItemTitle } from './conversation-item-model.js'

// Resolve titles only for mounted hits, including ancestors outside the result window.
export function ConversationAncestorPath({ conversation, id, serverPath }: {
  conversation: ConversationSummary; id: string; serverPath?: ConversationTreeRow['ancestorPath']
}) {
  const { t } = useWebLocale()
  const path = useHelmxSelector(({ summaryById }) => {
    if (serverPath) return serverPath.map(parent => conversationItemTitle(summaryById.get(parent.id) ?? parent, t)).join(' / ')
    const titles: string[] = []
    const seen = new Set([conversation.id])
    let parentId = conversation.parentConversationId
    while (parentId !== undefined && !seen.has(parentId) && titles.length < MAX_ANCESTRY_DEPTH) {
      const parent = summaryById.get(parentId)
      if (!parent) break
      titles.push(conversationItemTitle(parent, t))
      seen.add(parentId)
      parentId = parent.parentConversationId
    }
    return titles.reverse().join(' / ')
  })
  return <span id={id} className="conversation-ancestor-path truncate" title={path}>{path}</span>
}
