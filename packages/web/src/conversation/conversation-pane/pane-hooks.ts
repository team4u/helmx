/** Consolidated hooks for ConversationPane: actions, outline, and timeline normalization. */
import { matchesUiScope } from '../../lib/types.js'
import { isQuiet } from '../../lib/quiet-turn.js'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { ConversationDetail, ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { conversationsApi } from '../../lib/api.js'
import {
  useConversationLive, useConversationSummary, useGroupedUi, useHelmxExternalStore, useStoreActions,
} from '../../lib/store-context.js'
import { useStableCallback } from '../../lib/use-stable-callback.js'
import { executeSingleArchiveWithUndo } from '../../shell/archive-ops.js'
import { isConversationArchived } from '../archive-model.js'
import { isConversationTailTrimmed } from '../entry-window-model.js'
import type { TimelineView } from '../use-timeline-view.js'
import type { OutlineScrollRequest } from '../ConversationTimeline.js'
import {
  buildConversationOutline, resolveOutlineNodeKey, type OutlineAnchor, type OutlineNode,
} from '../outline-model.js'
import {
  buildSettledTimelinePrefix, projectTimeline, type TimelineItem,
} from '../timeline-model.js'
import { useExternalTurnTraces } from '../use-external-turn-traces.js'

// ── Actions ───────────────────────────────────────────────────────────────────

const PANE_ACTION_FEEDBACK = {
  rename: { level: 'success', done: 'conv.pane.conversationRenamed', failed: 'conv.pane.renameFailed' },
  reset: { level: 'success', done: 'conv.context.resetDone', failed: 'composer.compaction.resetFailed' },
  compact: { level: 'info', done: 'conv.context.compactionSubmitted', failed: 'conv.context.compactionFailed' },
} as const

type PaneAction = keyof typeof PANE_ACTION_FEEDBACK

export type ConversationPaneActions = Readonly<ReturnType<typeof useConversationPaneActions>>

export function useConversationPaneActions(conversationId: number, conversation: ConversationSummary | undefined) {
  const externalStore = useHelmxExternalStore()
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const [actionPending, setActionPending] = useState<string | null>(null)
  const inFlightRef = useRef<string | null>(null)

  const withPending = async (name: string, task: () => Promise<void>): Promise<void> => {
    if (inFlightRef.current !== null) return
    inFlightRef.current = name
    setActionPending(name)
    try { await task() } finally { inFlightRef.current = null; setActionPending(null) }
  }

  const runAction = (name: PaneAction, fn: () => Promise<unknown>): Promise<void> =>
    withPending(name, async () => {
      const feedback = PANE_ACTION_FEEDBACK[name]
      try {
        await fn()
        pushNotice({ type: 'notification', level: feedback.level, title: t(feedback.done) })
      } catch (err) {
        pushNotice({ type: 'notification', level: 'error', title: t(feedback.failed), body: err instanceof Error ? err.message : String(err), target: { kind: 'conversation', conversationId } })
      }
    })

  const saveTitle = async (draft: string): Promise<void> => {
    const next = draft.trim()
    if (conversation !== undefined && next !== '' && next !== conversation.title) {
      await runAction('rename', () => conversationsApi.patch(conversationId, { title: next }))
    }
  }

  const toggleArchive = async (): Promise<void> => {
    if (conversation === undefined) return
    const targetArchived = !isConversationArchived(conversation)
    await withPending(targetArchived ? 'archive' : 'restore-archive', async () => {
      try {
        await executeSingleArchiveWithUndo({ conversation, targetArchived, getConversation: externalStore?.getConversationSummary, undoHistory: externalStore?.archiveUndoHistory, pushNotice, t })
      } catch (err) {
        pushNotice({ type: 'notification', level: 'error', title: t(targetArchived ? 'conv.row.archiveFailed' : 'conv.row.restoreFailed'), body: t('conv.row.errorBody', { id: conversationId, error: err instanceof Error ? err.message : String(err) }) })
      }
    })
  }

  const resetContext = (): Promise<void> => runAction('reset', () => conversationsApi.reset(conversationId))

  const deleteConversation = (): Promise<void> =>
    withPending('delete', async () => {
      try {
        await conversationsApi.remove(conversationId)
        pushNotice({ type: 'notification', level: 'success', title: t('conv.pane.conversationDeleted', { id: conversationId }) })
      } catch (err) {
        pushNotice({ type: 'notification', level: 'error', title: t('conv.pane.deleteFailed'), body: err instanceof Error ? err.message : String(err) })
      }
    })

  return { actionPending, runAction, saveTitle, toggleArchive, resetContext, deleteConversation }
}

// ── Outline ───────────────────────────────────────────────────────────────────

const EMPTY_OUTLINE_NODES: ReadonlyArray<OutlineNode> = []

export type ConversationPaneOutline = Readonly<ReturnType<typeof useConversationPaneOutline>>

export function useConversationPaneOutline(
  conversationId: number, view: TimelineView, hasEarlier: boolean, conversationStatus: string | undefined,
) {
  const { visibleItems: timelineItems, presentationFor } = view
  const hasEarlierHistory = hasEarlier && !view.isForkFolded
  const { loadEarlierEntries } = useStoreActions()
  const { t, locale } = useWebLocale()
  const [open, setOpen] = useState(false)
  const [scrollRequest, setScrollRequest] = useState<OutlineScrollRequest | null>(null)
  const [activeAnchor, setActiveAnchor] = useState<OutlineAnchor | undefined>(undefined)
  const [loadingEarlierHistory, setLoadingEarlierHistory] = useState(false)
  const tickRef = useRef(0)

  const nodes = useMemo(
    () => (open ? buildConversationOutline(timelineItems, { locale, presentationFor, latestAssistantTurnFailed: !view.tailTrimmed && conversationStatus === 'error' }, t) : EMPTY_OUTLINE_NODES),
    [open, timelineItems, presentationFor, view.tailTrimmed, conversationStatus, t, locale],
  )
  const activeNodeKey = useMemo(() => (!open || activeAnchor === undefined ? undefined : resolveOutlineNodeKey(nodes, activeAnchor)), [open, nodes, activeAnchor])

  const onSelectTarget = useCallback((target: OutlineAnchor): void => {
    setScrollRequest({ ...target, tick: ++tickRef.current })
  }, [])

  const loadEarlierHistory = useStableCallback((): void => {
    if (loadingEarlierHistory || !hasEarlierHistory) return
    setLoadingEarlierHistory(true)
    void loadEarlierEntries(conversationId).finally(() => setLoadingEarlierHistory(false))
  })

  const close = useStableCallback((): void => { setOpen(false); setScrollRequest(null); setActiveAnchor(undefined) })

  return {
    open, onOpenChange: (next: boolean) => { if (!next) setActiveAnchor(undefined); setOpen(next) }, nodes, activeNodeKey, scrollRequest, onActiveAnchorChange: setActiveAnchor,
    hasEarlierHistory, loadingEarlierHistory, loadEarlierHistory, onSelectTarget, close,
  }
}

// ── Timeline Normalization ────────────────────────────────────────────────────

const EMPTY_ENTRIES: ReadonlyArray<ConversationEntry> = []

export type ConversationPaneTimeline = Readonly<ReturnType<typeof useConversationPaneTimeline>>

export function useConversationPaneTimeline(
  conversationId: number, detail: ConversationDetail | undefined, staged: boolean, isWorking: boolean, isCompacting: boolean,
) {
  const streamedLive = useConversationLive(conversationId, staged)
  const summary = useConversationSummary(conversationId)
  const detailEntries = detail?.entries ?? EMPTY_ENTRIES
  // Deep paging trims the live end until the user jumps to the latest page.
  const tailTrimmed = isConversationTailTrimmed(detail)
  const live = tailTrimmed ? undefined : streamedLive
  const timelineItems = useTimelineItems({
    conversationId, detailEntries, summary, detail, live,
    working: !tailTrimmed && isWorking, compacting: !tailTrimmed && isCompacting, staged,
  })
  return { detailEntries, hasEarlierHistory: Boolean(detail?.nextCursor), tailTrimmed, timelineItems, live: isQuiet(summary ?? detail) ? undefined : live }
}

export function useTimelineItems({ conversationId, detailEntries, summary, detail, live, working, compacting, staged = false }: {
  conversationId: number
  detailEntries: ReadonlyArray<ConversationEntry>
  summary?: ConversationSummary
  detail?: ConversationDetail
  live?: ConversationLive
  working: boolean
  compacting: boolean
  staged?: boolean
}): ReadonlyArray<TimelineItem> {
  const { timelineRenderers, toolViews: views } = useGroupedUi()
  const target = summary ?? detail
  const quiet = isQuiet(target)
  const toolViews = useMemo(() => views.some(view => view.spec.scope)
    ? views.filter(view => matchesUiScope(target, view.spec.scope)) : views,
  [views, target?.id, target?.tags, target?.model, target?.ownedBy, target?.profileId, target?.parentConversationId])
  const externalTraces = useExternalTurnTraces({
    conversationId, detailEntries,
    modelRefs: [summary?.model, summary?.effectiveModelRef, summary?.modelOverride, detail?.model, detail?.effectiveModelRef, detail?.modelOverride],
    liveActive: !quiet && (working || live !== undefined || staged),
    liveTaskId: live?.generation?.taskId,
  })
  const { settled, live: externalLive } = externalTraces
  const settledPrefix = useMemo(() => buildSettledTimelinePrefix(detailEntries, {
    timelineRenderers, toolViews, externalTraces: { settled },
  }), [detailEntries, timelineRenderers, toolViews, settled])
  return useMemo(() => projectTimeline(settledPrefix, { live, working, compacting, externalLive, quiet }),
    [settledPrefix, live, working, compacting, externalLive, quiet])
}
