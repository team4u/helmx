import { useContext } from 'react'
import { List } from '@helmx/ui'
import type { TrackedWork } from '../../overview/tracked-work.js'
import { ConversationActivityContext } from '../../overview/use-conversation-activity.js'
import { AskReminder } from './AskReminder.js'

export function WorkAskPrompt({ conversationId }: { conversationId: number }) {
  const activity = useContext(ConversationActivityContext)
  if (!activity || activity.scope && activity.scope.id !== conversationId) return null
  const requests = new Map<string, TrackedWork>()
  for (const row of activity.work) {
    if (row.ask && row.target.id !== conversationId && !requests.has(row.ask.id)) requests.set(row.ask.id, row)
  }
  const row = Array.from(requests.values()).find(r => r.ask?.kind === 'approval') ?? requests.values().next().value
  if (!row?.ask) return null
  return <List density="compact" className="ask-reminders">
    <AskReminder ask={row.ask} context={row.title} more={requests.size - 1} isCurrent={row.isCurrent} />
  </List>
}
