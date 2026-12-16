import { memo, useContext, useMemo, useRef, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, CopyButton, DropdownMenuItem, HelmxIcon, IconButton, KvGrid, PopoverContent, PopoverRoot, PopoverTrigger,
  useContextMenuTrigger, type CopyOption,
} from '@helmx/ui'
import { ToolActivityContext, useSharedNowMs } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatFullTimestamp, formatMessageTime, formatStopwatchMs, resolveConversationTiming } from '../lib/format.js'
import { useConversationTreeWorkspaces, useGroupedUi, usePlugins, useStoreActions } from '../lib/store-context.js'
import { TimelineMessageActions } from './TimelineMessageActions.js'
import { isMessageMenuSurfaceTarget } from './timeline-message-meta.js'
import { useMessageCopyNotice } from './use-message-copy.js'
import { useGestureDedupedContextMenu } from './use-context-menu-gesture.js'
import { useMessageLongPress } from './use-message-long-press.js'
import { MarkdownView } from './MarkdownView.js'
import { StepGroup, SubtaskBatchGroup, TraceRow } from './TimelineRows.js'
import { ToolActivityProvider } from './ToolActivityProvider.js'
import { AppliedDiffView } from './ToolExpandedBody.js'
import { useWorkspaceFileOpener, workspaceFileRequestKey } from './preview-modal/workspace-file-opener.js'
import {
  assistantModelFullLabel,
  assistantModelShortLabel,
  isAssistantTurnBusy,
  type AssistantModelIdentity,
  type AssistantTurn,
  type ProcessShortcutCommand,
} from './timeline-model.js'
import { groupTurnRenderSegments, summarizeTurnTouchedFiles } from './tool-execution-model.js'
import { extractTurnTouchedFiles, type TurnTouchedFile } from './turn-touched-files.js'
import { TurnTouchedFilesContext } from './turn-touched-files-context.js'
import { findWorkspaceChangesWorkbenchTab } from './workbench-model.js'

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
  isLatestProcessTurn?: boolean
  /**
   * Whether this turn keeps a resident model tag. The timeline only sets it on the first turn with a known model
   * (switches are announced by `AssistantModelBoundary`); the full model is always in the footer meta popover.
   */
  modelTagVisible?: boolean
  processShortcut?: ProcessShortcutCommand
  onForkFromHere: (entryId: string) => Promise<void>
  onRegenerate?: () => Promise<void>
}

export const AssistantTurnView = memo(function AssistantTurnView(props: AssistantTurnViewProps) {
  return <ToolActivityProvider><AssistantTurnContent {...props} /></ToolActivityProvider>
})

const MAX_VISIBLE_TOUCHED_FILES = 6
function DiffCounts({ added, removed }: { added?: number; removed?: number }) {
  return (
    <>
      {added !== undefined && added > 0 ? <span className="trace-row-stats-add">+{added}</span> : null}
      {removed !== undefined && removed > 0 ? <span className="trace-row-stats-remove">−{removed}</span> : null}
    </>
  )
}

function TurnTouchedFilesBar({ files, conversation, turnEntryId }: { files: readonly TurnTouchedFile[]; conversation: ConversationSummary; turnEntryId?: string }) {
  const { t } = useWebLocale()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const conversationId = conversation.id
  const { openArtifactPreview, openRightWorkbench } = useStoreActions()
  const { openFile, openingKey } = useWorkspaceFileOpener()
  const [expanded, setExpanded] = useState(false)
  const [activeKey, setActiveKey] = useState<string | null>(null)
  if (files.length === 0) return null

  const changesTabId = findWorkspaceChangesWorkbenchTab({ groupedUi, plugins, targetConversationId: conversationId, conversation })
  const hiddenCount = expanded ? 0 : Math.max(0, files.length - MAX_VISIBLE_TOUCHED_FILES)
  const visible = expanded ? files : files.slice(0, MAX_VISIBLE_TOUCHED_FILES)
  const agg = summarizeTurnTouchedFiles(files)
  const activeFile = activeKey ? files.find((f) => `${f.conversationId}:${f.path}` === activeKey && f.edits?.length) : undefined
  const activeOpening = Boolean(activeFile && openingKey === workspaceFileRequestKey({ conversationId: activeFile.conversationId, path: activeFile.path }))

  const openTouched = (file: TurnTouchedFile) => {
    if (file.artifactId) openArtifactPreview({ artifactId: file.artifactId, conversationId: file.conversationId })
    else void openFile({ conversationId: file.conversationId, path: file.path, ...(file.startLine !== undefined ? { startLine: file.startLine } : {}) })
  }

  return (
    <div className="turn-touched-files-wrap" onKeyDown={(ev) => { if (ev.key === 'Escape' && activeFile) { ev.stopPropagation(); setActiveKey(null) } }}>
      <div className="turn-touched-files-head">
        <span className="turn-touched-files-title">
          <HelmxIcon name="file-diff" size={11} aria-hidden="true" />
          <span>{t('conv.turn.modifiedFilesTitle', { count: agg.fileCount })}</span>
        </span>
        {agg.hasDiffStats && (agg.totalAddedLines > 0 || agg.totalRemovedLines > 0) ? (
          <span className="turn-touched-file-stats mono tabular-nums"><DiffCounts added={agg.totalAddedLines} removed={agg.totalRemovedLines} /></span>
        ) : null}
        {changesTabId && turnEntryId ? (
          <Button variant="inline" size="xs" icon="git-compare" onClick={() => openRightWorkbench({ tab: changesTabId, conversationId, params: { scope: 'turn', turnEntryId } })}>
            {t('conv.turn.viewInChanges')}
          </Button>
        ) : null}
      </div>
      <div className="turn-touched-files" aria-label={t('conv.turn.modifiedFilesAria')}>
        {visible.map((file) => {
          const key = `${file.conversationId}:${file.path}`
          const hasInlineDiff = Boolean(file.edits?.length)
          const isActive = activeFile !== undefined && key === activeKey
          const isOpening = !hasInlineDiff && openingKey === workspaceFileRequestKey({ conversationId: file.conversationId, path: file.path })
          const hasDiffStats = file.addedLines !== undefined || file.removedLines !== undefined
          const titlePath = file.outsideCwd ? `${file.path} (${t('conv.workspaceFile.outsideCwdBadge')})` : file.path
          const title = hasInlineDiff
            ? (file.edits!.length > 1 ? t('conv.turn.clickToInspectDiffMulti', { count: file.edits!.length, path: titlePath }) : t('conv.turn.clickToInspectDiff', { path: titlePath }))
            : t('conv.attachment.clickToPreviewWorkspaceFile', { path: titlePath })
          return (
            <button
              key={key}
              type="button"
              className={isActive ? 'turn-touched-file-chip is-active' : 'turn-touched-file-chip'}
              aria-busy={isOpening || undefined}
              aria-expanded={hasInlineDiff ? isActive : undefined}
              title={title}
              onClick={() => (hasInlineDiff ? setActiveKey((p) => (p === key ? null : key)) : openTouched(file))}
            >
              <HelmxIcon name={isOpening ? 'loader' : hasInlineDiff || file.kind === 'edit' ? 'file-diff' : 'file-text'} size={11} className={isOpening ? 'spin' : undefined} aria-hidden="true" />
              <span className="turn-touched-file-path mono">{file.displayPath}</span>
              {hasDiffStats ? (
                <span className="turn-touched-file-stats mono tabular-nums"><DiffCounts added={file.addedLines} removed={file.removedLines} /></span>
              ) : file.kind === 'write' && file.lineCount !== undefined ? (
                <span className="turn-touched-file-stats mono tabular-nums">{t('conv.stats.linesCount', { count: file.lineCount })}</span>
              ) : null}
            </button>
          )
        })}
        {hiddenCount > 0 ? (
          <Button variant="inline" size="xs" onClick={() => setExpanded(true)}>{t('conv.turn.moreModifiedFiles', { count: hiddenCount })}</Button>
        ) : expanded && files.length > MAX_VISIBLE_TOUCHED_FILES ? (
          <Button variant="inline" size="xs" onClick={() => setExpanded(false)}>{t('common.collapse')}</Button>
        ) : null}
      </div>
      {activeFile?.edits ? (
        <div className="turn-touched-diff-panel" role="region" aria-label={t('conv.turn.diffPreviewAria', { path: activeFile.path })}>
          <div className="turn-touched-diff-head">
            <div className="turn-touched-diff-title">
              <HelmxIcon name="file-diff" size={12} aria-hidden="true" />
              <span className="turn-touched-diff-path mono" title={activeFile.path}>{activeFile.path}</span>
              {activeFile.outsideCwd ? <Badge tone="warn">{t('conv.workspaceFile.outsideCwdBadge')}</Badge> : null}
              {activeFile.edits.length > 1 ? <Badge tone="neutral" className="tabular-nums">{t('conv.turn.editStepsCount', { count: activeFile.edits.length })}</Badge> : null}
            </div>
            <div className="turn-touched-diff-actions">
              {changesTabId ? (
                <Button variant="ghost" size="xs" icon="git-compare" onClick={() => openRightWorkbench({ tab: changesTabId, conversationId: activeFile.conversationId, params: { scope: 'turn', ...(turnEntryId ? { turnEntryId } : {}), file: activeFile.path } })}>
                  {t('conv.turn.viewInChanges')}
                </Button>
              ) : null}
              <Button variant="secondary" size="xs" icon="external-link" pending={activeOpening} onClick={() => openTouched(activeFile)}>{t('conv.turn.openFullFile')}</Button>
              <IconButton variant="ghost" size="xs" icon="x" label={t('common.close')} onClick={() => setActiveKey(null)} />
            </div>
          </div>
          <div className="turn-touched-diff-body">
            {activeFile.edits.length === 1 ? (
              <AppliedDiffView diff={activeFile.edits[0]!.diff} />
            ) : (
              activeFile.edits.map((entry, idx) => (
                <div key={idx} className="turn-touched-diff-step">
                  <div className="turn-touched-diff-step-head mono tabular-nums">
                    <span>{t('conv.turn.editStepHeading', { index: idx + 1 })}</span>
                    <DiffCounts added={entry.diff.addedLines} removed={entry.diff.removedLines} />
                  </div>
                  <AppliedDiffView diff={entry.diff} />
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function AssistantTurnContent({
  turn,
  conversation,
  isLatestTurn = false,
  isTrailingTurn,
  isLatestProcessTurn = false,
  modelTagVisible = true,
  processShortcut,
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
  const renderBlocks = useMemo(() => groupTurnRenderSegments(turn.segments), [turn.segments])

  const lastTextSegIndex = useMemo(() => {
    for (let i = turn.segments.length - 1; i >= 0; i--) if (turn.segments[i]!.kind === 'text') return i
    return -1
  }, [turn.segments])
  const lastText = lastTextSegIndex >= 0 && turn.segments[lastTextSegIndex]?.kind === 'text' ? (turn.segments[lastTextSegIndex] as { text: string }).text : ''
  const textSegments = useMemo(() => turn.segments.filter((s): s is Extract<typeof s, { kind: 'text' }> => s.kind === 'text' && s.text.trim() !== ''), [turn.segments])
  const fullTurnText = useMemo(() => (textSegments.length >= 2 ? textSegments.map((s) => s.text).join('\n\n') : ''), [textSegments])
  const copyOptions = useMemo<ReadonlyArray<CopyOption> | undefined>(
    () =>
      lastText && fullTurnText
        ? [
            { id: 'last', icon: 'message-square', label: t('conv.turn.copyFinalReply'), description: t('conv.turn.copyFinalReplyDesc'), text: lastText },
            { id: 'all', icon: 'file-text', label: t('conv.turn.copyFullResponse'), description: t('conv.turn.copyFullResponseDesc', { count: textSegments.length }), text: fullTurnText },
          ]
        : undefined,
    [lastText, fullTurnText, textSegments.length, t],
  )

  const hasPendingAsk = typeof conversation.pendingAskCount === 'number' && Number.isFinite(conversation.pendingAskCount) && conversation.pendingAskCount > 0
  const isBlocked = conversation.status === 'blocked' || hasPendingAsk
  // The waiting stopwatch is the single live timer for a pending ask (the composer drops its duplicate, see #16/#23).
  // It reads only this conversation's own summary: a sub-conversation's ask shown as a "from #id" card in a parent's
  // AskDock never marks the parent as waiting, so the parent keeps its generating timer and is never mislabelled.
  const liveTrackActive = turn.live || ((isTrailingTurn ?? isLatestTurn) && isBlocked)
  const needsLiveClock =
    liveTrackActive &&
    (isBlocked
      ? (conversation.pendingAskCount === undefined || hasPendingAsk) && typeof conversation.pendingAskSince === 'number' && Number.isFinite(conversation.pendingAskSince) && conversation.pendingAskSince >= 0
      : conversation.status === 'working' && typeof conversation.runStartedAt === 'number' && Number.isFinite(conversation.runStartedAt) && conversation.runStartedAt >= 0)
  const liveNowMs = useSharedNowMs(needsLiveClock)
  const liveTiming = liveTrackActive ? resolveConversationTiming(conversation, liveNowMs) : undefined

  const isGenerating = isAssistantTurnBusy(turn, conversation, { isLatestTurn })
  const hasBgActivity = !isGenerating && isAssistantTurnBusy(turn, conversation, { activeToolCallIds })

  const timeMs = turn.settledAt ?? turn.startedAt
  const displayTime = formatMessageTime(timeMs)
  const durationText = turn.durationMs && turn.durationMs > 0 ? formatDurationMs(turn.durationMs) : ''
  const hasTimeInfo = !isGenerating && (displayTime !== '' || durationText !== '')
  const fullTimestamp = formatFullTimestamp(timeMs)
  const hasModelMs = Boolean(turn.modelDurationMs && turn.modelDurationMs > 0)
  const hasToolMs = Boolean(turn.toolDurationMs && turn.toolDurationMs > 0)
  const retryCount = turn.retryCount && turn.retryCount > 0 ? turn.retryCount : 0
  const hasRetry = retryCount > 0
  const hasRetryMs = Boolean(turn.retryDurationMs && turn.retryDurationMs > 0)
  const effToolMs = turn.toolWallDurationMs ?? turn.toolDurationMs
  const hasEffToolMs = Boolean(effToolMs && effToolMs > 0)
  const hasOverlap = turn.toolWallDurationMs !== undefined && turn.toolDurationMs !== undefined && turn.toolDurationMs > turn.toolWallDurationMs
  const showRetryFooter = !isGenerating && hasRetry
  const showBreakdown = hasEffToolMs || hasRetry || (hasModelMs && turn.durationMs !== undefined && turn.durationMs !== turn.modelDurationMs)

  const breakdownParts: string[] = []
  if (showBreakdown) {
    if (hasModelMs) breakdownParts.push(t('conv.turn.modelDuration', { duration: formatDurationMs(turn.modelDurationMs) }))
    if (hasRetry) breakdownParts.push(hasRetryMs ? t('conv.turn.retryDuration', { count: retryCount, duration: formatDurationMs(turn.retryDurationMs) }) : t('conv.turn.retriedBadge', { count: retryCount }))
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
  const showBlockedStopwatch = liveTiming?.isBlocked === true && liveTiming.waitingMs !== undefined
  const showWorkingStopwatch = !showBlockedStopwatch && turn.live && liveTiming?.currentRunMs !== undefined
  // The latest turn keeps its quick actions inline; history folds them into one `...` menu.
  const historyMenuActive = showHoverBar && !isLatestTurn

  const metaPopoverItems: Array<{ key: string; value: string }> = []
  if (modelShort !== '') metaPopoverItems.push({ key: t('conv.turn.metaModel'), value: modelFull })
  if (fullTimestamp) metaPopoverItems.push({ key: t('conv.turn.metaCompletedAt'), value: fullTimestamp })
  if (durationText) metaPopoverItems.push({ key: t('conv.turn.metaDuration'), value: durationText })
  if (showBreakdown && hasModelMs) metaPopoverItems.push({ key: t('conv.turn.metaModelTime'), value: formatDurationMs(turn.modelDurationMs) })
  if (showBreakdown && hasRetry) {
    metaPopoverItems.push({
      key: t('conv.turn.metaRetryTime'),
      value: hasRetryMs ? t('conv.turn.metaRetryValueWithDuration', { duration: formatDurationMs(turn.retryDurationMs), count: retryCount }) : t('conv.turn.metaRetryValueCountOnly', { count: retryCount }),
    })
    if (turn.lastRetryReason) metaPopoverItems.push({ key: t('conv.turn.metaRetryReason'), value: turn.lastRetryReason })
  }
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

  const contextMenu = useContextMenuTrigger({
    disabled: !historyMenuActive,
    returnFocusSelector: '.msg-more-trigger',
    shouldIgnoreTarget: (target, currentTarget) => !isMessageMenuSurfaceTarget(target, currentTarget),
  })
  const longPress = useMessageLongPress({
    enabled: historyMenuActive,
    onLongPress: ({ x, y, target }) => {
      // Reuse the context-menu path (same guards, focus return and point anchoring) for the touch long-press.
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(x), clientY: Math.round(y), button: 0 }))
    },
  })
  const handleContextMenu = useGestureDedupedContextMenu(contextMenu.triggerProps.onContextMenu, contextMenu.open)

  const historyMenuItems = historyMenuActive ? (
    <>
      {copyOptions
        ? copyOptions.map((opt) => <DropdownMenuItem key={opt.id} icon={opt.icon} description={opt.description} onSelect={() => copyWithNotice(opt.text)}>{opt.label}</DropdownMenuItem>)
        : lastText ? <DropdownMenuItem icon="copy" onSelect={() => copyWithNotice(lastText)}>{t('conv.turn.copyReply')}</DropdownMenuItem> : null}
      <DropdownMenuItem icon="git-fork" disabled={forking || turn.entryIds.length === 0} onSelect={() => void forkFromTail()}>{t('conv.turn.forkFromHere')}</DropdownMenuItem>
    </>
  ) : null

  return (
    <TurnTouchedFilesContext.Provider value={touchedFiles}>
      <div
        className="msg-ai-block"
        {...contextMenu.triggerProps}
        onContextMenu={handleContextMenu}
        {...longPress}
      >
        {renderBlocks.map((block) =>
          block.kind === 'text' ? (
            <MarkdownView key={block.key} text={block.text} conversationId={conversation.id} streaming={turn.live && block.segmentIndex === lastTextSegIndex} interrupted={turn.interrupted === true && block.segmentIndex === lastTextSegIndex} />
          ) : block.kind === 'step-group' ? (
            <StepGroup key={block.key} steps={block.segment.steps} active={block.segment.active === true} conversationId={conversation.id} shortcutToggle={processShortcut} showShortcutHint={isLatestProcessTurn} />
          ) : block.kind === 'tool-batch' ? (
            <SubtaskBatchGroup key={block.key} batchKind={block.batchKind} tools={block.tools} summary={block.summary} conversationId={conversation.id} activeToolCallIds={activeToolCallIds} />
          ) : (
            <TraceRow key={block.key} tool={block.tool} conversationId={conversation.id} defaultOpen={block.tool.isError || block.tool.status === 'error'} />
          ),
        )}
        <TurnTouchedFilesBar files={touchedFiles} conversation={conversation} turnEntryId={turn.entryIds[0]} />
        {showBlockedStopwatch ? (
          <span className="msg-origin-tag msg-live-indicator msg-live-indicator-warn" data-msg-menu-surface="true" aria-label={t('conv.turn.awaitingApproval')} role="status">
            <HelmxIcon name="clock" size={11} />
            <span className="msg-live-meta">
              <span className="msg-live-label">{t('conv.turn.awaitingApproval')}</span>
              <span className="msg-live-sep" aria-hidden="true">{' · '}</span>
              <span className="msg-live-elapsed mono tabular-nums">{formatStopwatchMs(liveTiming.waitingMs)}</span>
            </span>
          </span>
        ) : turn.live ? (
          <span className="msg-origin-tag msg-live-indicator" data-msg-menu-surface="true" aria-label={t('conv.timeline.generating')} role="status">
            <span className="msg-live-dots" aria-hidden="true"><span /><span /><span /></span>
            {showWorkingStopwatch ? (
              <span className="msg-live-meta">
                <span className="msg-live-label">{t('conv.turn.generatingShort')}</span>
                <span className="msg-live-sep" aria-hidden="true">{' · '}</span>
                <span className="msg-live-elapsed mono tabular-nums">{formatStopwatchMs(liveTiming.currentRunMs)}</span>
              </span>
            ) : null}
          </span>
        ) : null}
        {hasTimeInfo || showHoverBar || showModelTag || showRetryFooter ? (
          <div className="msg-ai-footer" data-msg-menu-surface="true">
            {showModelTag || hasTimeInfo || showRetryFooter ? (
              <PopoverRoot>
                <PopoverTrigger asChild>
                  <button type="button" className="msg-meta-trigger" aria-label={t('conv.turn.metaDetailsAria')}>
                    {showModelTag ? (
                      <span className="msg-time-meta" title={t('conv.model.effective', { model: modelFull })}>
                        <HelmxIcon name="cpu" size={11} />
                        <span className="mono">{modelShort}</span>
                      </span>
                    ) : null}
                    {hasTimeInfo || showRetryFooter ? (
                      // The clock time of the reply duplicates the human message right above it; the resident line
                      // keeps what is specific to this turn (duration, retries) and the popover/tooltip keeps the time.
                      <span className="msg-time-meta" title={tooltipText || undefined}>
                        {durationText ? <span className="tabular-nums">{t('conv.turn.took', { duration: durationText })}</span> : displayTime ? <span>{displayTime}</span> : null}
                        {(durationText !== '' || displayTime !== '') && showRetryFooter ? <span className="msg-time-sep">·</span> : null}
                        {showRetryFooter ? <span className="tabular-nums">{t('conv.turn.retriedBadge', { count: retryCount })}</span> : null}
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
              <span className="msg-hover-bar">
                {historyMenuActive ? (
                  <TimelineMessageActions label={t('conv.message.moreActions')} items={historyMenuItems} align="start" contextMenu={contextMenu.menuProps} />
                ) : (
                  <>
                    {lastText ? <CopyButton text={lastText} options={copyOptions} menuSide="top" menuAlign="start" className="btn btn-ghost btn-icon-xs" /> : null}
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
      </div>
    </TurnTouchedFilesContext.Provider>
  )
}
