import type { ReactNode } from 'react'
import type { FoldableStep } from '../../src/conversation/timeline-model.js'
import { TurnDetails } from '../../src/conversation/TurnDetails.js'
import { TurnProcess } from '../../src/conversation/TurnProcess.js'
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

export function ProcessFixture({ steps, active, conversationId }: { steps: FoldableStep[]; active: boolean; conversationId: number }) {
  return <TurnDetails steps={steps} conversationId={conversationId}>
    {open => <TurnProcess steps={steps} records={[{ kind: 'step-group', key: 'process', steps, stepCount: steps.length }]}
      state={active ? 'running' : 'settled'} conversationId={conversationId} renderBlock={() => null} onOpenDetail={open} />}
  </TurnDetails>
}
