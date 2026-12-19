import type { ReactNode } from 'react'
import { ConversationTimeline, type ConversationTimelineProps } from '../../src/conversation/ConversationTimeline.js'
import { useTimelineItems } from '../../src/conversation/conversation-pane/pane-hooks.js'
import { isConversationTailTrimmed } from '../../src/conversation/entry-window-model.js'
import { useConversationDetail } from '../../src/lib/store-context.js'

type TimelineFixtureProps = Omit<ConversationTimelineProps, 'timelineItems'> & Partial<Pick<ConversationTimelineProps, 'timelineItems'>>

function ProjectedTimeline(props: Omit<ConversationTimelineProps, 'timelineItems'>): ReactNode {
  const { conversation, detailEntries, live } = props
  const detail = useConversationDetail(conversation.id)
  const trimmed = isConversationTailTrimmed(detail)
  const timelineItems = useTimelineItems({
    conversationId: conversation.id,
    summary: conversation,
    detail,
    detailEntries,
    live: trimmed ? undefined : live,
    working: !trimmed && conversation.status === 'working',
    compacting: !trimmed && conversation.contextUsage?.compacting === true,
  })
  return <ConversationTimeline {...props} timelineItems={timelineItems} />
}

export function TimelineFixture({ timelineItems, ...props }: TimelineFixtureProps): ReactNode {
  return timelineItems === undefined ? <ProjectedTimeline {...props} /> : <ConversationTimeline {...props} timelineItems={timelineItems} />
}
