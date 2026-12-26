import { useCallback, useMemo, useState } from 'react'
import type { ConversationForkSource, ConversationSummary } from '@helmx/protocol/browser'
import { canCollapseForkContext, defaultForkContextCollapsed, partitionForkTimelineItems } from './fork-context-model.js'
import { isQueuedTimelineItem, type AssistantTurn, type TimelineItem, type TurnFailureSegment } from './timeline-model.js'
import { findLatestProcessTurnKey, presentAssistantTurn, type AssistantTurnPresentation } from './tool-execution-model.js'

export type TimelineView = ReturnType<typeof useTimelineView>

/** Sharing this view keeps the log, outline and scroll targets on the same side of a fork boundary. */
export function useTimelineView(items: readonly TimelineItem[], conversation: ConversationSummary | undefined, options: {
  forkedFrom?: ConversationForkSource
  tailTrimmed: boolean
  sendingPending?: boolean
}) {
  const { forkedFrom, tailTrimmed, sendingPending } = options
  const id = conversation?.id
  // Promotion changes ownership, but the reader keeps the initial fold until switching conversations.
  const initialFold = () => ({ id, collapsed: defaultForkContextCollapsed(conversation) })
  const [fold, setFold] = useState(initialFold)
  if (fold.id !== id) setFold(initialFold())
  const setForkCollapsed = useCallback((collapsed: boolean) => setFold({ id, collapsed }), [id])
  const forkPartition = useMemo(() => partitionForkTimelineItems(items, forkedFrom), [items, forkedFrom])
  const status = tailTrimmed ? undefined : conversation?.status
  const canCollapseFork = canCollapseForkContext(forkPartition, { isWorking: status === 'working', sendingPending })
  const isForkFolded = canCollapseFork && fold.collapsed
  const visibleItems = isForkFolded ? forkPartition.branchItems : items
  const blocked = status === 'blocked' || (!tailTrimmed && (conversation?.pendingAskCount ?? 0) > 0)
  const failureId = status === 'error' ? conversation?.failureTaskId : undefined

  // Normalized history retains object identity across live frames. Do not keep trimmed turns alive.
  const [history] = useState(() => new WeakMap<AssistantTurn, AssistantTurnPresentation>())
  const view = useMemo(() => {
    const tail = tailTrimmed ? undefined : items.findLast(item => !isQueuedTimelineItem(item))
    const trailing = tail?.kind === 'assistant' ? tail : undefined
    const failureTurn = failureId === undefined ? undefined : visibleItems.findLast(item => item.kind === 'assistant' &&
      item.segments.some(s => s.kind === 'failure' && s.attempts.at(-1)?.taskId === failureId))
    const activeFailure = failureTurn?.kind === 'assistant' ? failureTurn.segments.findLast((s): s is TurnFailureSegment =>
      s.kind === 'failure' && s.attempts.at(-1)?.taskId === failureId) : undefined
    const current = new Map<AssistantTurn, AssistantTurnPresentation>()
    const presentationFor = (turn: AssistantTurn) => {
      const waiting = blocked && (turn.live || turn === trailing)
      const activeFailureKey = turn === failureTurn ? activeFailure?.key : undefined
      const cache = waiting || activeFailureKey ? current : history
      let projection = cache.get(turn)
      if (!projection) {
        projection = presentAssistantTurn(turn, { blocked: waiting, activeFailureKey })
        cache.set(turn, projection)
      }
      return projection
    }
    return {
      presentationFor, activeFailure, failureTurn, trailing,
      latestProcessTurnKey: findLatestProcessTurnKey(visibleItems, presentationFor),
      lastAssistantKey: tailTrimmed ? undefined : items.findLast(item => item.kind === 'assistant')?.key,
      lastHumanKey: items.findLast(item => item.kind === 'human' && item.origin === 'human')?.key,
      hasLiveTurn: items.some(item => item.kind === 'assistant' && item.live),
      queuedCount: items.reduce((count, item) => isQueuedTimelineItem(item) ? count + 1 : count, 0),
    }
  }, [items, visibleItems, history, blocked, failureId, tailTrimmed])
  return { ...view, items, visibleItems, forkPartition, canCollapseFork, isForkFolded, setForkCollapsed, tailTrimmed }
}
