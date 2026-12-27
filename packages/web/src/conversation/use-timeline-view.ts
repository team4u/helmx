import { useCallback, useMemo, useState } from 'react'
import type { ConversationForkSource, ConversationSummary } from '@helmx/protocol/browser'
import { useModelDisplay } from '@helmx/ui'
import { isQuiet } from '../lib/quiet-turn.js'
import { timelineModelLabels } from './timeline-message-meta.js'
import { canCollapseForkContext, defaultForkContextCollapsed, partitionForkTimelineItems } from './fork-context-model.js'
import { isQueuedTimelineItem } from './timeline-input.js'
import type { AssistantTurn, TimelineItem, TurnFailureSegment } from './timeline-model.js'
import { findLatestProcessTurnKey, presentAssistantTurn, type AssistantTurnPresentation } from './turn-presentation.js'

export type TimelineView = ReturnType<typeof useTimelineView>

// Before the first history page arrives a live turn has no preceding input to key it by.
// Bind that provisional mount once, without changing the persisted anchors or reusing IDs across turns.
function useInitialLiveTurn(items: readonly TimelineItem[], id?: number) {
  const [mount, setMount] = useState<{ id?: number; call?: string; turn?: string }>({ id })
  if (mount.id !== id) { setMount({ id }); return }
  if (mount.turn) return mount.turn
  const first = items[0]
  if (first?.kind === 'assistant' && first.live && !first.entryIds.length) {
    const call = first.segments.find(s => s.kind === 'tool')?.tool.key
    if (call !== mount.call) setMount({ id, call })
    return first.key
  }
  if (mount.call) {
    const tail = items.findLast(item => item.kind === 'assistant')
    const matched = tail?.segments.some(s => s.kind === 'tool' && s.tool.key === mount.call)
    setMount({ id, turn: matched ? tail?.key : undefined })
  }
}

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
  const quiet = isQuiet(conversation)
  const blocked = status === 'blocked' || (!tailTrimmed && (conversation?.pendingAskCount ?? 0) > 0)
  const failureId = status === 'error' ? conversation?.failureTaskId : undefined

  const display = useModelDisplay()
  const modelLabels = useMemo(() => timelineModelLabels(items, display), [items, display])
  const initialLiveTurn = useInitialLiveTurn(items, id)
  // Normalized history retains object identity across live frames. Do not keep trimmed turns alive.
  const [history] = useState(() => new WeakMap<AssistantTurn, AssistantTurnPresentation>())
  const view = useMemo(() => {
    const tail = tailTrimmed ? undefined : items.findLast(item => !isQueuedTimelineItem(item))
    const trailing = !quiet && tail?.kind === 'assistant' && !tail.replySource ? tail : undefined
    const failureTurn = failureId === undefined ? undefined : visibleItems.findLast(item => item.kind === 'assistant' &&
      item.segments.some(s => s.kind === 'failure' && s.attempts.at(-1)?.taskId === failureId))
    const activeFailure = failureTurn?.kind === 'assistant' ? failureTurn.segments.findLast((s): s is TurnFailureSegment =>
      s.kind === 'failure' && s.attempts.at(-1)?.taskId === failureId) : undefined
    const current = new Map<AssistantTurn, AssistantTurnPresentation>()
    const presentationFor = (turn: AssistantTurn) => {
      const waiting = blocked && (turn.live || turn === trailing)
      const working = status === 'working' && turn === trailing
      const activeFailureKey = turn === failureTurn ? activeFailure?.key : undefined
      const cache = waiting || working || activeFailureKey ? current : history
      let projection = cache.get(turn)
      if (!projection) {
        projection = presentAssistantTurn(turn, { blocked: waiting, working, activeFailureKey })
        cache.set(turn, projection)
      }
      return projection
    }
    return {
      presentationFor, activeFailure, failureTurn,
      latestProcessTurnKey: findLatestProcessTurnKey(visibleItems, presentationFor),
      lastAssistantKey: tailTrimmed ? undefined : items.findLast(item => item.kind === 'assistant')?.key,
      lastHumanKey: items.findLast(item => item.kind === 'human' && item.origin === 'human')?.key,
      hasLiveTurn: items.some(item => item.kind === 'assistant' && item.live),
      queuedCount: items.reduce((count, item) => isQueuedTimelineItem(item) ? count + 1 : count, 0),
    }
  }, [items, visibleItems, history, status, quiet, blocked, failureId, tailTrimmed])
  return { ...view, items, modelLabels, initialLiveTurn, visibleItems, forkPartition, canCollapseFork, isForkFolded, setForkCollapsed, tailTrimmed }
}
