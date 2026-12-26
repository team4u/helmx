import { memo, useMemo, useState, type ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  HelmxIcon, KvGrid, PopoverContent, PopoverRoot, PopoverTrigger,
  useModelDisplay, type OpenTimelineDetail,
} from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatFullTimestamp, formatMessageTime, formatStopwatchMs, resolveConversationTiming } from '../lib/format.js'
import { useConversationTreeWorkspaces } from '../lib/store-context.js'
import { TurnFailureHistoryRow } from './TimelineAuxRows.js'
import { TimelineMessageActions } from './TimelineMessageActions.js'
import { useMessageMenu } from './use-touch-context-menu.js'
import { MarkdownView } from './MarkdownView.js'
import { TraceRow } from './TimelineRows.js'
import { TurnDetails } from './TurnDetails.js'
import { TurnProcess } from './TurnProcess.js'
import { TurnLiveIndicator } from './TurnLiveIndicator.js'
import { TurnTouchedFilesBar } from './TurnTouchedFilesBar.js'
import {
  assistantModelFullLabel,
  assistantModelShortLabel,
  isAssistantTurnBusy,
  type AssistantModelIdentity,
  type AssistantTurn,
} from './timeline-model.js'
import type { AssistantTurnPresentation, TurnBlock } from './tool-execution-model.js'
import { extractTurnTouchedFiles } from './turn-touched-files.js'
import { TurnTouchedFilesContext } from './turn-touched-files-context.js'

export function AssistantModelBoundary({ model, label }: { model: AssistantModelIdentity; label?: string }) {
  const { t } = useWebLocale()
  const displayModel = useModelDisplay()
  const full = assistantModelFullLabel(model, t, displayModel)
  return (
    <div className="model-boundary" role="separator" aria-label={t('conv.model.boundarySwitchedTo', { model: full })} title={t('conv.model.boundarySwitched', { model: full })}>
      <span className="model-boundary-label">
        <HelmxIcon name="cpu" size={11} />
        <span className="mono">{label ?? assistantModelShortLabel(model, displayModel)}</span>
      </span>
    </div>
  )
}

export interface AssistantTurnViewProps {
  turn: AssistantTurn
  presentation: AssistantTurnPresentation
  conversation: ConversationSummary
  isLatestTurn?: boolean
  isTrailingTurn?: boolean
  isLatestProcessTurn?: boolean
  /**
   * Whether this turn keeps a resident model tag. The timeline only sets it on the first turn with a known model
   * (switches are announced by `AssistantModelBoundary`); the full model is always in the footer meta popover.
   */
  modelTagVisible?: boolean
  activeFailure?: { key: string; notice: ReactNode }
  onInspectTool?: () => void
  onForkFromHere: (entryId: number) => Promise<void>
  onRegenerate?: () => Promise<void>
}

export const AssistantTurnView = memo(function AssistantTurnView({
  turn,
  presentation,
  conversation,
  isLatestTurn = false,
  isTrailingTurn,
  isLatestProcessTurn = false,
  modelTagVisible = true,
  activeFailure,
  onInspectTool,
  onForkFromHere,
  onRegenerate,
}: AssistantTurnViewProps) {
  const { t } = useWebLocale()
  const treeWorkspaces = useConversationTreeWorkspaces(conversation.id)
  const [regenerating, setRegenerating] = useState(false)
  const touchedFiles = useMemo(() => extractTurnTouchedFiles(turn, { conversationId: conversation.id, conversationCwd: conversation.cwd, treeWorkspaces }), [turn, conversation.id, conversation.cwd, treeWorkspaces])

  const hasPendingAsk = typeof conversation.pendingAskCount === 'number' && Number.isFinite(conversation.pendingAskCount) && conversation.pendingAskCount > 0
  const isCurrentTurn = turn.live || (isTrailingTurn ?? isLatestTurn)
  const isBlocked = presentation.processState === 'blocked'
  const { processBlocks: records, visibleBlocks, copyText } = presentation
  const lastTextSegment = useMemo(() => (turn.interrupted ? records : visibleBlocks).findLast(block => block.kind === 'text'), [turn.interrupted, visibleBlocks, records])
  // The waiting stopwatch is the single live timer for a pending ask (the composer drops its duplicate, see #16/#23).
  // It reads only this conversation's own summary: a sub-conversation's ask shown as a "from #id" card in a parent's
  // AskDock never marks the parent as waiting, so the parent keeps its generating timer and is never mislabelled.
  const liveTrackActive = turn.live || isBlocked
  const needsLiveClock =
    liveTrackActive &&
    (isBlocked
      ? (conversation.pendingAskCount === undefined || hasPendingAsk) && typeof conversation.pendingAskSince === 'number' && Number.isFinite(conversation.pendingAskSince) && conversation.pendingAskSince >= 0
      : conversation.status === 'working' && typeof conversation.runStartedAt === 'number' && Number.isFinite(conversation.runStartedAt) && conversation.runStartedAt >= 0)
  const liveNowMs = useSharedNowMs(needsLiveClock)
  const liveTiming = liveTrackActive ? resolveConversationTiming(conversation, liveNowMs) : undefined

  const isGenerating = isAssistantTurnBusy(turn, conversation, { isLatestTurn: isCurrentTurn })

  const timeMs = turn.settledAt ?? turn.startedAt
  const displayTime = formatMessageTime(timeMs)
  const durationText = turn.durationMs && turn.durationMs > 0 ? formatDurationMs(turn.durationMs) : ''
  const hasTimeInfo = !isGenerating && (displayTime !== '' || durationText !== '')
  const fullTimestamp = formatFullTimestamp(timeMs)
  const showHoverBar = !isGenerating && (copyText !== '' || turn.entryIds.length > 0)
  const displayModel = useModelDisplay()
  const modelFull = turn.model ? assistantModelFullLabel(turn.model, t, displayModel) : ''
  const modelShort = turn.model ? assistantModelShortLabel(turn.model, displayModel) : ''
  const showModelTag = !isGenerating && modelShort !== '' && modelTagVisible
  const liveStatus = isBlocked ? 'awaitingApproval' : turn.live ? 'generating' : undefined
  const processElapsed = turn.live ? formatStopwatchMs(liveTiming?.currentRunMs) : durationText
  const metaPopoverItems: Array<{ key: string; value: string }> = []
  if (modelShort !== '') metaPopoverItems.push({ key: t('common.model'), value: modelFull })
  if (fullTimestamp) metaPopoverItems.push({ key: t('conv.turn.metaCompletedAt'), value: fullTimestamp })
  if (durationText) metaPopoverItems.push({ key: t('conv.turn.metaDuration'), value: durationText })
  // Keep the tooltip and the metadata popover in the same order, including parallel tool time.
  const breakdown: string[] = []
  const addTime = (key: string, value: string, hint: string) => {
    metaPopoverItems.push({ key, value })
    breakdown.push(hint)
  }
  const { modelDurationMs, retryDurationMs, toolWallDurationMs, toolDurationMs } = turn
  const toolMs = toolWallDurationMs ?? toolDurationMs
  const showBreakdown = (toolMs ?? 0) > 0 || (retryDurationMs ?? 0) > 0 || (turn.durationMs !== undefined && turn.durationMs !== modelDurationMs)
  for (const [ms, key, hint] of [
    [showBreakdown ? modelDurationMs : undefined, 'conv.turn.metaModelTime', 'conv.turn.modelDuration'],
    [retryDurationMs, 'conv.turn.metaRetryTime', 'conv.turn.retryDuration'],
  ] as const) {
    if (!ms || ms <= 0) continue
    const duration = formatDurationMs(ms)
    addTime(t(key), duration, t(hint, { duration }))
  }
  if (toolMs && toolMs > 0) {
    const duration = formatDurationMs(toolMs)
    if (toolWallDurationMs === undefined) addTime(t('conv.turn.metaToolsTime'), duration, t('conv.turn.toolsDuration', { duration }))
    else if ((toolDurationMs ?? 0) > toolMs) {
      const times = { wall: duration, cumulative: formatDurationMs(toolDurationMs) }
      addTime(t('conv.turn.metaToolsWallTime'), t('conv.turn.metaToolsWallValueWithCumulative', times), t('conv.turn.toolsWallWithCumulative', times))
    } else addTime(t('conv.turn.metaToolsWallTime'), duration, t('conv.turn.toolsWallDuration', { duration }))
  }
  const baseTooltip = fullTimestamp && durationText ? t('conv.turn.completedAtTook', { time: fullTimestamp, duration: durationText }) : fullTimestamp ? t('conv.turn.completedAt', { time: fullTimestamp }) : durationText ? t('conv.turn.took', { duration: durationText }) : ''
  const tooltipText = [baseTooltip, breakdown.join(' · ')].filter(Boolean).join('\n')

  const menu = useMessageMenu(showHoverBar, turn.entryIds.at(-1) || undefined, onForkFromHere)

  const renderBlock = (block: TurnBlock, openDetail?: OpenTimelineDetail, answerKey?: string): ReactNode => {
    if (block.kind === 'text') {
      return <MarkdownView key={block.key} answerBlock={answerKey} text={block.text} conversationId={conversation.id} streaming={block.response.state === 'streaming' && block === lastTextSegment} interrupted={block.response.state === 'failed' && block === lastTextSegment} />
    }
    if (block.kind === 'failure') {
      return <div key={block.key} data-answer-block={answerKey}>{block.key === activeFailure?.key ? activeFailure.notice : <TurnFailureHistoryRow failure={block} />}</div>
    }
    const row = <TraceRow key={block.key} tool={block.tool} placement={block.placement} conversationId={conversation.id} onOpenDetail={openDetail} />
    return answerKey === undefined ? row : <div key={block.key} data-answer-block={answerKey}>{row}</div>
  }

  return (
    <TurnTouchedFilesContext.Provider value={touchedFiles}>
      <div className="msg-ai-block" {...menu.triggerProps}>
        <TurnDetails conversationId={conversation.id} steps={presentation.steps} blocks={turn.segments} renderNote={renderBlock}>
          {openDetail => <>
            <TurnProcess presentation={presentation} elapsed={isBlocked ? undefined : processElapsed}
              conversationId={conversation.id} showShortcutHint={isLatestProcessTurn} onInspect={onInspectTool}
              renderBlock={renderBlock} onOpenDetail={openDetail} />
            {visibleBlocks.map(block => renderBlock(block, openDetail, block.key))}
          </>}
        </TurnDetails>
        <TurnTouchedFilesBar files={touchedFiles} conversation={conversation} turnEntryId={turn.entryIds[0]} />
        {hasTimeInfo || showHoverBar || showModelTag ? (
          <div className="msg-ai-footer" data-msg-menu-surface="true">
            {showModelTag || hasTimeInfo ? (
              <PopoverRoot>
                <PopoverTrigger asChild>
                  <button type="button" className="msg-meta-trigger" aria-label={t('conv.turn.metaDetailsAria')}>
                    {showModelTag ? (
                      <span className="msg-time-meta" title={t('conv.model.effective', { model: modelFull })}>
                        <HelmxIcon name="cpu" size={11} />
                        <span className="mono">{modelShort}</span>
                      </span>
                    ) : null}
                    {hasTimeInfo ? (
                      // The clock time of the reply duplicates the human message right above it; the resident line
                      // keeps the duration and the popover/tooltip keeps the start time and retry details.
                      <span className="msg-time-meta" title={tooltipText || undefined}>
                        {durationText ? <span className="tabular-nums">{t('conv.turn.took', { duration: durationText })}</span> : displayTime ? <span>{displayTime}</span> : null}
                      </span>
                    ) : null}
                  </button>
                </PopoverTrigger>
                {metaPopoverItems.length > 0 ? (
                  <PopoverContent portalled side="top" align="start" sideOffset={6} className="msg-meta-popover">
                    <KvGrid className="msg-meta-kv" items={metaPopoverItems} />
                  </PopoverContent>
                ) : null}
              </PopoverRoot>
            ) : null}
            {showHoverBar ? (
              <TimelineMessageActions kind="reply" menu={menu} copyText={copyText}
                trailing={isLatestTurn && onRegenerate ? {
                  icon: 'rotate-cw', label: t('conv.turn.regenerate'), pending: regenerating,
                  run: () => {
                    if (regenerating) return
                    setRegenerating(true)
                    void onRegenerate().finally(() => setRegenerating(false))
                  },
                } : undefined}
              />
            ) : null}
          </div>
        ) : null}
        {liveStatus && (isBlocked || !records.length || presentation.answerState === 'provisional') && (
          <TurnLiveIndicator status={liveStatus} elapsedMs={isBlocked ? liveTiming?.waitingMs : records.length ? undefined : liveTiming?.currentRunMs} />
        )}
      </div>
    </TurnTouchedFilesContext.Provider>
  )
})
