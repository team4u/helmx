import type { ReactNode } from 'react'
import type { FoldableStep, TimelineItem } from '../../src/conversation/timeline-model.js'
import { AssistantTurnView, type AssistantTurnViewProps } from '../../src/conversation/AssistantTurn.js'
import { presentAssistantTurn } from '../../src/conversation/tool-execution-model.js'
import { useTimelineView } from '../../src/conversation/use-timeline-view.js'
import { TurnDetails } from '../../src/conversation/TurnDetails.js'
import { TurnProcess } from '../../src/conversation/TurnProcess.js'
import { ConversationTimeline, type ConversationTimelineProps } from '../../src/conversation/ConversationTimeline.js'
import { useTimelineItems } from '../../src/conversation/conversation-pane/pane-hooks.js'
import { isConversationTailTrimmed } from '../../src/conversation/entry-window-model.js'
import { useConversationDetail } from '../../src/lib/store-context.js'

type TimelineFixtureProps = Omit<ConversationTimelineProps, 'view'> & { timelineItems?: readonly TimelineItem[] }

export function TimelineFixture({ timelineItems, ...props }: TimelineFixtureProps): ReactNode {
  const { conversation, detailEntries, live } = props
  const detail = useConversationDetail(conversation.id)
  const trimmed = isConversationTailTrimmed(detail)
  const projected = useTimelineItems({
    conversationId: conversation.id,
    summary: conversation,
    detail,
    detailEntries,
    live: trimmed ? undefined : live,
    working: !trimmed && conversation.status === 'working',
    compacting: !trimmed && conversation.contextUsage?.compacting === true,
  })
  const view = useTimelineView(timelineItems ?? projected, conversation, {
    forkedFrom: conversation.forkedFrom ?? detail?.forkedFrom, tailTrimmed: trimmed, sendingPending: props.sendingPending,
  })
  return <ConversationTimeline {...props} view={view} />
}

export function AssistantFixture(props: Omit<AssistantTurnViewProps, 'presentation'>) {
  return <AssistantTurnView {...props} presentation={presentAssistantTurn(props.turn)} />
}

export function ProcessFixture({ steps, active, conversationId }: { steps: FoldableStep[]; active: boolean; conversationId: number }) {
  const records = steps.map(step => ({ ...step, key: step.kind === 'tool' ? step.tool.key : step.thinking.key }))
  const presentation = presentAssistantTurn({ kind: 'assistant', key: 'process', entryIds: [], live: active, segments: records })
  return <TurnDetails steps={presentation.steps} conversationId={conversationId}>
    {open => <TurnProcess presentation={presentation} conversationId={conversationId} renderBlock={() => null} onOpenDetail={open} />}
  </TurnDetails>
}
