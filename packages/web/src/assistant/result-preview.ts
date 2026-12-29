import type { ConversationEntry } from '@helmx/protocol/browser'
import { presentAssistantTurn } from '../conversation/turn-presentation.js'
import { buildTimelineItems } from '../conversation/timeline-model.js'
import { resolveUnreadFinalResultTarget } from '../overview/overview-actions-model.js'
import type { ActivityItem } from './activity-model.js'

export function resultPreview({ source }: Pick<ActivityItem, 'source'>, entries: ConversationEntry[]) {
  const target = resolveUnreadFinalResultTarget(source, { entries })
  if (!target.hasAssistantResult || !target.highlightEntryId || !entries.length) return
  const turn = buildTimelineItems(entries).findLast(item => item.kind === 'assistant')
  if (turn?.kind !== 'assistant' || turn.endedWithFailure || !turn.entryIds.includes(target.highlightEntryId)) return
  const text = presentAssistantTurn(turn).copyText.trim()
  if (text) return { text, entryId: target.highlightEntryId }
}
