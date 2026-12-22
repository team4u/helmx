import { memo, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Button, CopyButton, Dialog, DialogTitle, DialogTrigger, DropdownMenuItem, HelmxIcon, IconButton, KvGrid, MobileSheet,
  PopoverContent, PopoverRoot, PopoverTrigger,
  TimelineRow, useContextMenuTrigger,
} from '@helmx/ui'
import { ToolActivityContext, useSharedNowMs } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatFullTimestamp, formatMessageTime, resolveConversationTiming } from '../lib/format.js'
import { useConversationTreeWorkspaces } from '../lib/store-context.js'
import { TurnFailureHistoryRow } from './TimelineAuxRows.js'
import { TimelineMessageActions } from './TimelineMessageActions.js'
import { ignoreNonMessageMenuSurfaceTarget } from './timeline-message-meta.js'
import { useMessageCopyNotice } from './use-message-copy.js'
import { useTouchContextMenu } from './use-touch-context-menu.js'
import { MarkdownView } from './MarkdownView.js'
import { StepGroup, SubtaskBatchGroup, TraceRow } from './TimelineRows.js'
import { TurnLiveIndicator } from './TurnLiveIndicator.js'
import { ToolActivityProvider } from './ToolActivityProvider.js'
import { TurnTouchedFilesBar } from './TurnTouchedFilesBar.js'
import {
  assistantModelFullLabel,
  assistantModelShortLabel,
  isAssistantTurnBusy,
  type AssistantModelIdentity,
  type AssistantTurn,
  type ProcessShortcutCommand,
} from './timeline-model.js'
import { presentAssistantTurn, type TurnRenderBlock } from './tool-execution-model.js'
import { extractTurnTouchedFiles } from './turn-touched-files.js'
import { TurnTouchedFilesContext } from './turn-touched-files-context.js'

export function AssistantModelBoundary({ model, label }: { model: AssistantModelIdentity; label?: string }) {
  const { t } = useWebLocale()
  const full = assistantModelFullLabel(model, t)
  return (
    <div className="model-boundary" role="separator" aria-label={t('conv.model.boundarySwitchedTo', { model: full })} title={t('conv.model.boundarySwitched', { model: full })}>
      <span className="model-boundary-label">
        <HelmxIcon name="cpu" size={11} />
        <span className="mono">{label ?? assistantModelShortLabel(model)}</span>
      </span>
    </div>
  )
}

export interface AssistantTurnViewProps {
  turn: AssistantTurn
  conversation: ConversationSummary
  isLatestTurn?: boolean
  isTrailingTurn?: boolean
  isMobile?: boolean
  isLatestProcessTurn?: boolean
  /**
   * Whether this turn keeps a resident model tag. The timeline only sets it on the first turn with a known model
   * (switches are announced by `AssistantModelBoundary`); the full model is always in the footer meta popover.
   */
  modelTagVisible?: boolean
  activeFailure?: { key: string; notice: ReactNode }
  processShortcut?: ProcessShortcutCommand
  onInspectTool?: () => void
  onForkFromHere: (entryId: number) => Promise<void>
  onRegenerate?: () => Promise<void>
}

export const AssistantTurnView = memo(function AssistantTurnView(props: AssistantTurnViewProps) {
  return <ToolActivityProvider><AssistantTurnContent {...props} /></ToolActivityProvider>
})

function AssistantTurnContent({
  turn,
  conversation,
  isLatestTurn = false,
  isTrailingTurn = isLatestTurn,
  isMobile = false,
  isLatestProcessTurn = false,
  modelTagVisible = true,
  activeFailure,
  processShortcut,
  onInspectTool,
  onForkFromHere,
  onRegenerate,
}: AssistantTurnViewProps) {
  const { t } = useWebLocale()
  const activeToolCallIds = useContext(ToolActivityContext)?.activeToolCallIds
  const treeWorkspaces = useConversationTreeWorkspaces(conversation.id)
  const [forking, setForking] = useState(false)
  const forkingRef = useRef(false)
  const [regenerating, setRegenerating] = useState(false)
  const copyWithNotice = useMessageCopyNotice()
  const touchedFiles = useMemo(() => extractTurnTouchedFiles(turn, { conversationId: conversation.id, conversationCwd: conversation.cwd, treeWorkspaces }), [turn, conversation.id, conversation.cwd, treeWorkspaces])

  const lastTextSegIndex = useMemo(() => {
    for (let i = turn.segments.length - 1; i >= 0; i--) if (turn.segments[i]!.kind === 'text') return i
    return -1
  }, [turn.segments])
  const hasPendingAsk = typeof conversation.pendingAskCount === 'number' && Number.isFinite(conversation.pendingAskCount) && conversation.pendingAskCount > 0
  const isBlocked = (turn.live || isTrailingTurn) && (conversation.status === 'blocked' || hasPendingAsk)
  const presentation = useMemo(() => presentAssistantTurn(turn, { blocked: isBlocked }), [turn, isBlocked])
  // Copy always takes the final reply only: the interim text before tool calls is process, not the answer.
  const lastText = useMemo(() => presentation.answerBlocks.at(-1)?.text ?? '', [presentation.answerBlocks])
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

  const isGenerating = isAssistantTurnBusy(turn, conversation, { isLatestTurn: isTrailingTurn })
  const hasBgActivity = !isGenerating && isAssistantTurnBusy(turn, conversation, { activeToolCallIds })

  const timeMs = turn.settledAt ?? turn.startedAt
  const displayTime = formatMessageTime(timeMs)
  const durationText = turn.durationMs && turn.durationMs > 0 ? formatDurationMs(turn.durationMs) : ''
  const hasTimeInfo = !isGenerating && (displayTime !== '' || durationText !== '')
  const fullTimestamp = formatFullTimestamp(timeMs)
  const hasModelMs = Boolean(turn.modelDurationMs && turn.modelDurationMs > 0)
  const hasToolMs = Boolean(turn.toolDurationMs && turn.toolDurationMs > 0)
  const hasRetryMs = Boolean(turn.retryDurationMs && turn.retryDurationMs > 0)
  const effToolMs = turn.toolWallDurationMs ?? turn.toolDurationMs
  const hasEffToolMs = Boolean(effToolMs && effToolMs > 0)
  const hasOverlap = turn.toolWallDurationMs !== undefined && turn.toolDurationMs !== undefined && turn.toolDurationMs > turn.toolWallDurationMs
  const showBreakdown = hasEffToolMs || hasRetryMs || (hasModelMs && turn.durationMs !== undefined && turn.durationMs !== turn.modelDurationMs)

  const breakdownParts: string[] = []
  if (showBreakdown) {
    if (hasModelMs) breakdownParts.push(t('conv.turn.modelDuration', { duration: formatDurationMs(turn.modelDurationMs) }))
    if (hasRetryMs) breakdownParts.push(t('conv.turn.retryDuration', { duration: formatDurationMs(turn.retryDurationMs) }))
    if (hasEffToolMs) {
      if (hasOverlap) breakdownParts.push(t('conv.turn.toolsWallWithCumulative', { wall: formatDurationMs(turn.toolWallDurationMs), cumulative: formatDurationMs(turn.toolDurationMs) }))
      else if (turn.toolWallDurationMs !== undefined) breakdownParts.push(t('conv.turn.toolsWallDuration', { duration: formatDurationMs(turn.toolWallDurationMs) }))
      else if (hasToolMs) breakdownParts.push(t('conv.turn.toolsDuration', { duration: formatDurationMs(turn.toolDurationMs) }))
    }
  }
  const baseTooltip = fullTimestamp && durationText ? t('conv.turn.completedAtTook', { time: fullTimestamp, duration: durationText }) : fullTimestamp ? t('conv.turn.completedAt', { time: fullTimestamp }) : durationText ? t('conv.turn.took', { duration: durationText }) : ''
  const tooltipText = [baseTooltip, breakdownParts.join(' · ')].filter(Boolean).join('\n')

  const showHoverBar = !isGenerating && (lastText !== '' || turn.entryIds.length > 0)
  const modelFull = turn.model ? assistantModelFullLabel(turn.model, t) : ''
  const modelShort = turn.model ? assistantModelShortLabel(turn.model) : ''
  const showModelTag = !isGenerating && modelShort !== '' && modelTagVisible
  const liveStatus = liveTrackActive && isBlocked ? 'awaitingApproval' : turn.live ? 'generating' : undefined
  const hasLiveProgress = liveStatus !== undefined
  const liveGroup = useMemo(() => hasLiveProgress
    ? presentation.processBlocks.findLast((block) => block.kind === 'step-group' && block.segment.active)
      ?? presentation.processBlocks.findLast((block) => block.kind === 'step-group')
    : undefined, [hasLiveProgress, presentation.processBlocks])
  const processBodyId = useId()
  const defaultProcessOpen = turn.live || presentation.hasOpenProcess || presentation.answerState === 'interrupted' || activeFailure !== undefined
  const hasOnlyPluginRows = presentation.processBlocks.length > 0 && presentation.processBlocks.every((block) => block.kind === 'tool' && block.tool.toolView !== undefined)
  const showProcessShell = presentation.hasProcess && !hasOnlyPluginRows
  const processInFooter = showProcessShell && !isGenerating && presentation.answerState === 'complete'
  const processAtTop = showProcessShell && !processInFooter
  const processInSheet = processInFooter && isMobile
  const [processOverride, setProcessOverride] = useState<boolean | null>(null)
  const [sheetOpen, setSheetOpen] = useState(false)
  useEffect(() => { setProcessOverride(null); setSheetOpen(false) }, [turn.key])
  useEffect(() => {
    if (!processInSheet) setSheetOpen(false)
  }, [processInSheet])
  useEffect(() => {
    if (processShortcut === undefined) return
    if (processInSheet) setSheetOpen(processShortcut.open)
    else setProcessOverride(processShortcut.open)
  }, [processShortcut?.seq])
  const processOpen = processOverride ?? defaultProcessOpen
  const toggleProcess = () => setProcessOverride(!processOpen)
  const showFooterTime = hasTimeInfo && !processInFooter
  // The latest turn keeps its quick actions inline; history folds them into one `...` menu.
  const historyMenuActive = showHoverBar && !isLatestTurn

  const metaPopoverItems: Array<{ key: string; value: string }> = []
  if (modelShort !== '') metaPopoverItems.push({ key: t('common.model'), value: modelFull })
  if (fullTimestamp) metaPopoverItems.push({ key: t('conv.turn.metaCompletedAt'), value: fullTimestamp })
  if (durationText) metaPopoverItems.push({ key: t('conv.turn.metaDuration'), value: durationText })
  if (showBreakdown && hasModelMs) metaPopoverItems.push({ key: t('conv.turn.metaModelTime'), value: formatDurationMs(turn.modelDurationMs) })
  if (hasRetryMs) metaPopoverItems.push({ key: t('conv.turn.metaRetryTime'), value: formatDurationMs(turn.retryDurationMs) })
  if (showBreakdown && hasEffToolMs) {
    if (turn.toolWallDurationMs !== undefined) {
      metaPopoverItems.push({
        key: t('conv.turn.metaToolsWallTime'),
        value: hasOverlap ? t('conv.turn.metaToolsWallValueWithCumulative', { wall: formatDurationMs(turn.toolWallDurationMs), cumulative: formatDurationMs(turn.toolDurationMs) }) : formatDurationMs(turn.toolWallDurationMs),
      })
    } else if (hasToolMs) metaPopoverItems.push({ key: t('conv.turn.metaToolsTime'), value: formatDurationMs(turn.toolDurationMs) })
  }

  const forkFromTail = async () => {
    const entryId = turn.entryIds.at(-1)
    if (!entryId || forkingRef.current) return
    forkingRef.current = true
    setForking(true)
    try { await onForkFromHere(entryId) } finally { forkingRef.current = false; setForking(false) }
  }

  const contextMenu = useContextMenuTrigger({ disabled: !historyMenuActive, returnFocusSelector: '.msg-more-trigger', shouldIgnoreTarget: ignoreNonMessageMenuSurfaceTarget })
  const touchMenu = useTouchContextMenu({ enabled: historyMenuActive, isMenuOpen: contextMenu.open, onContextMenu: contextMenu.triggerProps.onContextMenu })

  const historyMenuItems = historyMenuActive ? (
    <>
      {lastText ? <DropdownMenuItem icon="copy" onSelect={() => copyWithNotice(lastText)}>{t('conv.turn.copyReply')}</DropdownMenuItem> : null}
      <DropdownMenuItem icon="git-fork" disabled={forking || turn.entryIds.length === 0} onSelect={() => void forkFromTail()}>{t('conv.turn.forkFromHere')}</DropdownMenuItem>
    </>
  ) : null

  const renderBlock = (block: TurnRenderBlock): ReactNode => {
    if (block.kind === 'text') {
      return <MarkdownView key={block.key} text={block.text} conversationId={conversation.id} streaming={turn.live && block.segmentIndex === lastTextSegIndex} interrupted={turn.interrupted === true && block.segmentIndex === lastTextSegIndex} />
    }
    if (block.kind === 'step-group') {
      return <StepGroup key={block.key} steps={block.segment.steps} active={block.segment.active === true} conversationId={conversation.id} shortcutToggle={processShortcut} showShortcutHint={isLatestProcessTurn} autoOpen={block === liveGroup} onInspect={onInspectTool} />
    }
    if (block.kind === 'failure') {
      return <div key={block.key}>{block.key === activeFailure?.key ? activeFailure.notice : <TurnFailureHistoryRow failure={block} />}</div>
    }
    if (block.kind === 'tool-batch') {
      return <SubtaskBatchGroup key={block.key} batchKind={block.batchKind} tools={block.tools} summary={block.summary} conversationId={conversation.id} activeToolCallIds={activeToolCallIds} />
    }
    return <TraceRow key={block.key} tool={block.tool} conversationId={conversation.id} />
  }

  const processTitle = t('conv.turn.process')
  const renderMetaPopover = (trigger: ReactNode) => (
    <PopoverRoot>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent portalled side="top" align="start" sideOffset={6} className="msg-meta-popover">
        <KvGrid className="msg-meta-kv" items={metaPopoverItems} />
      </PopoverContent>
    </PopoverRoot>
  )
  const processBody = showProcessShell ? (
    <div key="process-body" id={processBodyId} hidden={!(processInSheet ? sheetOpen : processOpen)} className="msg-ai-process-body">
      {presentation.processBlocks.map(renderBlock)}
      {processInFooter && !showModelTag && metaPopoverItems.length > 0 ? (
        <div className="msg-ai-process-meta">
          {renderMetaPopover(<Button variant="inline" size="xs">{t('conv.turn.metaDetails')}</Button>)}
        </div>
      ) : null}
    </div>
  ) : null
  const footerTrigger = processInFooter ? (
    <Button
      variant="inline"
      size="xs"
      className="msg-ai-process-trigger"
      data-process-toggle="shell"
      title={tooltipText || undefined}
      aria-expanded={processInSheet ? undefined : processOpen}
      aria-controls={processInSheet ? undefined : processBodyId}
      onClick={processInSheet ? undefined : () => {
        if (!processOpen) onInspectTool?.()
        toggleProcess()
      }}
    >
      <span>{processTitle}{durationText ? <span className="tabular-nums"> · {durationText}</span> : null}</span>
      <HelmxIcon name={!processInSheet && processOpen ? 'chevron-down' : 'chevron-right'} size={12} />
    </Button>
  ) : null

  return (
    <TurnTouchedFilesContext.Provider value={touchedFiles}>
      <div className="msg-ai-block" {...contextMenu.triggerProps} onContextMenu={touchMenu.onContextMenu} {...touchMenu.pointerProps}>
        {processAtTop ? (
          <div className="msg-ai-process">
            <TimelineRow
              data-process-toggle="shell"
              title={turn.live ? t('conv.turn.processRunning') : processTitle}
              disclosure={{
                open: processOpen,
                controls: processBodyId,
                label: t(processOpen ? 'conv.turn.processCollapse' : 'conv.turn.processExpand'),
                onToggle: toggleProcess,
              }}
            />
          </div>
        ) : null}
        {processAtTop ? processBody : null}
        {presentation.hasProcess && !showProcessShell ? presentation.processBlocks.map(renderBlock) : null}
        {presentation.answerBlocks.map(renderBlock)}
        <TurnTouchedFilesBar files={touchedFiles} conversation={conversation} turnEntryId={turn.entryIds[0]} />
        {processInFooter || showFooterTime || showHoverBar || showModelTag ? (
          <div className="msg-ai-footer" data-msg-menu-surface="true">
            {processInSheet ? (
              <Dialog open={sheetOpen} onOpenChange={setSheetOpen}>
                <DialogTrigger asChild>{footerTrigger}</DialogTrigger>
                <MobileSheet heading={<DialogTitle>{processTitle}</DialogTitle>} className="msg-ai-process-sheet">
                  {sheetOpen ? processBody : null}
                </MobileSheet>
              </Dialog>
            ) : footerTrigger}
            {showModelTag || showFooterTime ? renderMetaPopover(
              <button type="button" className="msg-meta-trigger" aria-label={t('conv.turn.metaDetailsAria')}>
                {showModelTag ? (
                  <span className="msg-time-meta" title={t('conv.model.effective', { model: modelFull })}>
                    <HelmxIcon name="cpu" size={11} />
                    <span className="mono">{modelShort}</span>
                  </span>
                ) : null}
                {showFooterTime ? (
                  <span className="msg-time-meta" title={tooltipText || undefined}>
                    {durationText ? <span className="tabular-nums">{t('conv.turn.took', { duration: durationText })}</span> : displayTime ? <span>{displayTime}</span> : null}
                  </span>
                ) : null}
              </button>,
            ) : null}
            {showHoverBar ? (
              <span className="msg-hover-bar">
                {historyMenuActive ? (
                  <TimelineMessageActions label={t('conv.message.moreActions')} items={historyMenuItems} align="start" contextMenu={contextMenu.menuProps} />
                ) : (
                  <>
                    {lastText ? <CopyButton text={lastText} className="btn btn-ghost btn-icon-xs" /> : null}
                    {isLatestTurn && onRegenerate && !hasBgActivity ? (
                      <IconButton
                        icon={<HelmxIcon name="rotate-cw" size={12} />}
                        variant="ghost"
                        size="xs"
                        pending={regenerating}
                        label={t('conv.turn.regenerate')}
                        onClick={() => {
                          if (regenerating) return
                          setRegenerating(true)
                          void onRegenerate().finally(() => setRegenerating(false))
                        }}
                      />
                    ) : null}
                    <IconButton
                      icon={<HelmxIcon name="git-fork" size={12} />}
                      variant="ghost"
                      size="xs"
                      pending={forking}
                      disabled={turn.entryIds.length === 0}
                      label={t('conv.turn.forkFromHere')}
                      onClick={() => void forkFromTail()}
                    />
                  </>
                )}
              </span>
            ) : null}
          </div>
        ) : null}
        {processInFooter && !(processInSheet && sheetOpen) ? processBody : null}
        {liveStatus ? <TurnLiveIndicator status={liveStatus} elapsedMs={liveStatus === 'awaitingApproval' ? liveTiming?.waitingMs : liveTiming?.currentRunMs} /> : null}
      </div>
    </TurnTouchedFilesContext.Provider>
  )
}
