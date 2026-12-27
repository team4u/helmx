import type { ReactNode } from 'react'
import type { ThinkingTrace, TimelineItem, ToolTrace } from '../../src/conversation/timeline-model.js'
import { AssistantTurnView, type AssistantTurnViewProps } from '../../src/conversation/AssistantTurn.js'
import { presentAssistantTurn } from '../../src/conversation/turn-presentation.js'
import { useTimelineView } from '../../src/conversation/use-timeline-view.js'
import { TraceRow } from '../../src/conversation/TimelineRows.js'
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
  const current = props.turn.live || props.isLatestTurn
  const presentation = presentAssistantTurn(props.turn, {
    working: current && props.conversation.status === 'working', blocked: current && props.conversation.status === 'blocked',
  })
  return <AssistantTurnView {...props} presentation={presentation} />
}

export type StepFixture = { kind: 'thinking'; thinking: ThinkingTrace } | { kind: 'tool'; tool: ToolTrace }

export function ProcessFixture({ steps, active, conversationId }: { steps: StepFixture[]; active: boolean; conversationId: number }) {
  const records = steps.map(step => ({ ...step, key: step.kind === 'tool' ? step.tool.key : step.thinking.key }))
  const presentation = presentAssistantTurn({ kind: 'assistant', key: 'process', entryIds: [], live: active, segments: records })
  return <TurnDetails presentation={presentation} renderNote={() => null} conversationId={conversationId}>
    {(open, pages) => <TurnProcess pages={pages} presentation={presentation} conversationId={conversationId} renderBlock={() => null} onOpenDetail={open} />}
  </TurnDetails>
}

export function TraceRowFixture({ tool, conversationId }: { tool: ToolTrace; conversationId: number }) {
  const presentation = presentAssistantTurn({ kind: 'assistant', key: 'single', entryIds: [], live: false,
    segments: [{ kind: 'tool', tool, key: tool.key }] })
  const record = presentation.process[0] ?? presentation.answer[0]
  if (record?.kind !== 'tool') throw Error('Missing tool record')
  return <TurnDetails key={conversationId} presentation={presentation} conversationId={conversationId} renderNote={() => null}>
    {open => <TraceRow tool={tool} placement={record.placement} conversationId={conversationId} onOpenDetail={open} />}
  </TurnDetails>
}
