import { memo, useContext, useMemo, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Badge, Button, CopyButton, HelmxIcon, IconButton, KvGrid, PopoverContent, PopoverRoot, PopoverTrigger, type CopyOption } from '@helmx/ui'
import { ToolActivityContext, useSharedNowMs } from '@helmx/plugin-client'
import { useConversationTreeWorkspaces, useGroupedUi, usePlugins, useStoreActions } from '../lib/store-context.js'
import { MarkdownView } from './MarkdownView.js'
import { StepGroup, SubtaskBatchGroup, TraceRow } from './TimelineRows.js'
import { ToolActivityProvider } from './ToolActivityProvider.js'
import { AppliedDiffView } from './ToolExpandedBody.js'
import { useWorkspaceFileOpener, workspaceFileRequestKey } from './preview-modal/workspace-file-opener.js'
import { groupTurnRenderSegments, summarizeTurnTouchedFiles } from './tool-execution-model.js'
import { findWorkspaceChangesWorkbenchTab } from './workbench-model.js'
import { extractTurnTouchedFiles, type TurnTouchedFile } from './turn-touched-files.js'
import { TurnTouchedFilesContext } from './turn-touched-files-context.js'
import { isAssistantTurnBusy, assistantModelFullLabel, assistantModelShortLabel, type AssistantModelIdentity, type AssistantTurn, type ProcessShortcutCommand } from './timeline-model.js'
import {
  formatDurationMs,
  formatFullTimestamp,
  formatMessageTime,
  formatStopwatchMs,
  resolveConversationTiming,
} from '../lib/format.js'
import { useWebLocale } from '../i18n/use-web-locale.js'

// ---------------------------------------------------------------------------
// 实际生成模型边界（回看最近 assistant 回合模型不同时，锚定新模型 entry 之前；
// 判定纯函数见 timeline-model.ts 的 buildAssistantModelBoundaries）
// ---------------------------------------------------------------------------

export function AssistantModelBoundary({ model, label }: { model: AssistantModelIdentity; label?: string }) {
  const { t } = useWebLocale()
  const full = assistantModelFullLabel(model, t)
  const displayLabel = label ?? assistantModelShortLabel(model)
  return (
    <div
      className="model-boundary"
      role="separator"
      aria-label={t('conv.model.boundarySwitchedTo', { model: full })}
      title={t('conv.model.boundarySwitched', { model: full })}
    >
      <span className="model-boundary-label">
        <HelmxIcon name="cpu" size={11} />
        <span className="mono">{displayLabel}</span>
      </span>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Assistant 回合（自 ConversationTimeline 拆出的子组件）
// ---------------------------------------------------------------------------

export interface AssistantTurnViewProps {
  turn: AssistantTurn
  conversation: ConversationSummary
  isLatestTurn?: boolean
  /** 是否为当前时间线末尾（忽略排队输入）的助手回合，用于在 blocked 态承接等待审批秒表。 */
  isTrailingTurn?: boolean
  /** 是否为最新含过程步骤回合（用于标注 Ctrl+O 折叠快捷键提示）。 */
  isLatestProcessTurn?: boolean
  /** Ctrl+O 过程步骤折叠指令（仅最新含过程步骤回合传入）。 */
  processShortcut?: ProcessShortcutCommand
  /** 从回合末条目分叉新会话（ConversationTimeline 统一实例化的动作服务）。 */
  onForkFromHere: (entryId: string) => Promise<void>
  /** 一键重新生成最新已完成助手回合（重发其对应的最后一条可编辑人类消息）。 */
  onRegenerate?: () => Promise<void>
}

export const AssistantTurnView = memo(function AssistantTurnView(props: AssistantTurnViewProps) {
  return <ToolActivityProvider><AssistantTurnContent {...props} /></ToolActivityProvider>
})

const MAX_VISIBLE_TOUCHED_FILES = 6

function TurnTouchedFilesBar({
  files,
  conversation,
  turnEntryId,
}: {
  files: readonly TurnTouchedFile[]
  conversation: ConversationSummary
  turnEntryId?: string
}) {
  const { t } = useWebLocale()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const conversationId = conversation.id
  const { openArtifactPreview, openRightWorkbench } = useStoreActions()
  const { openFile, openingKey } = useWorkspaceFileOpener()
  const [expanded, setExpanded] = useState(false)
  const [activeKey, setActiveKey] = useState<string | null>(null)
  if (files.length === 0) return null

  const changesTabId = findWorkspaceChangesWorkbenchTab({
    groupedUi,
    plugins,
    targetConversationId: conversationId,
    conversation,
  })
  const hiddenCount = expanded ? 0 : Math.max(0, files.length - MAX_VISIBLE_TOUCHED_FILES)
  const visible = expanded ? files : files.slice(0, MAX_VISIBLE_TOUCHED_FILES)
  const aggregate = summarizeTurnTouchedFiles(files)
  const activeFile =
    activeKey !== null
      ? files.find(
          (file) =>
            `${file.conversationId}:${file.path}` === activeKey &&
            file.edits !== undefined &&
            file.edits.length > 0,
        )
      : undefined
  const activeOpening =
    activeFile !== undefined &&
    openingKey === workspaceFileRequestKey({ conversationId: activeFile.conversationId, path: activeFile.path })

  const openTouchedFile = (file: TurnTouchedFile): void => {
    if (file.artifactId !== undefined) {
      openArtifactPreview({ artifactId: file.artifactId, conversationId: file.conversationId })
      return
    }
    void openFile({
      conversationId: file.conversationId,
      path: file.path,
      ...(file.startLine !== undefined ? { startLine: file.startLine } : {}),
    })
  }

  return (
    <div
      className="turn-touched-files-wrap"
      onKeyDown={(ev) => {
        if (ev.key === 'Escape' && activeFile !== undefined) {
          ev.stopPropagation()
          setActiveKey(null)
        }
      }}
    >
      <div className="turn-touched-files-head">
        <span className="turn-touched-files-title">
          <HelmxIcon name="file-diff" size={11} aria-hidden="true" />
          <span>{t('conv.turn.modifiedFilesTitle', { count: aggregate.fileCount })}</span>
        </span>
        {aggregate.hasDiffStats && (aggregate.totalAddedLines > 0 || aggregate.totalRemovedLines > 0) ? (
          <span className="turn-touched-file-stats mono tabular-nums">
            {aggregate.totalAddedLines > 0 ? (
              <span className="trace-row-stats-add">+{aggregate.totalAddedLines}</span>
            ) : null}
            {aggregate.totalRemovedLines > 0 ? (
              <span className="trace-row-stats-remove">−{aggregate.totalRemovedLines}</span>
            ) : null}
          </span>
        ) : null}
        {changesTabId !== undefined && turnEntryId !== undefined ? (
          <Button
            variant="inline"
            size="xs"
            icon="git-compare"
            onClick={() =>
              openRightWorkbench({
                tab: changesTabId,
                conversationId,
                params: { scope: 'turn', turnEntryId },
              })
            }
          >
            {t('conv.turn.viewInChanges')}
          </Button>
        ) : null}
      </div>
      <div className="turn-touched-files" aria-label={t('conv.turn.modifiedFilesAria')}>
        {visible.map((file) => {
          const key = `${file.conversationId}:${file.path}`
          const hasInlineDiff = file.edits !== undefined && file.edits.length > 0
          const isActive = activeFile !== undefined && key === activeKey
          const isOpening =
            !hasInlineDiff &&
            openingKey === workspaceFileRequestKey({ conversationId: file.conversationId, path: file.path })
          const hasDiffStats = file.addedLines !== undefined || file.removedLines !== undefined
          const iconName = isOpening ? 'loader' : hasInlineDiff || file.kind === 'edit' ? 'file-diff' : 'file-text'
          const titlePath = file.outsideCwd
            ? `${file.path} (${t('conv.workspaceFile.outsideCwdBadge')})`
            : file.path
          const title = hasInlineDiff
            ? file.edits!.length > 1
              ? t('conv.turn.clickToInspectDiffMulti', { count: file.edits!.length, path: titlePath })
              : t('conv.turn.clickToInspectDiff', { path: titlePath })
            : t('conv.attachment.clickToPreviewWorkspaceFile', { path: titlePath })
          return (
            <button
              key={key}
              type="button"
              className={isActive ? 'turn-touched-file-chip is-active' : 'turn-touched-file-chip'}
              aria-busy={isOpening || undefined}
              aria-expanded={hasInlineDiff ? isActive : undefined}
              title={title}
              onClick={() => {
                if (hasInlineDiff) {
                  setActiveKey((prev) => (prev === key ? null : key))
                  return
                }
                openTouchedFile(file)
              }}
            >
              <HelmxIcon name={iconName} size={11} className={isOpening ? 'spin' : undefined} aria-hidden="true" />
              <span className="turn-touched-file-path mono">{file.displayPath}</span>
              {hasDiffStats ? (
                <span className="turn-touched-file-stats mono tabular-nums">
                  {file.addedLines !== undefined && file.addedLines > 0 ? (
                    <span className="trace-row-stats-add">+{file.addedLines}</span>
                  ) : null}
                  {file.removedLines !== undefined && file.removedLines > 0 ? (
                    <span className="trace-row-stats-remove">−{file.removedLines}</span>
                  ) : null}
                </span>
              ) : file.kind === 'write' && file.lineCount !== undefined ? (
                <span className="turn-touched-file-stats mono tabular-nums">
                  {t('conv.stats.linesCount', { count: file.lineCount })}
                </span>
              ) : null}
            </button>
          )
        })}
        {hiddenCount > 0 ? (
          <Button
            variant="inline"
            size="xs"
            onClick={() => setExpanded(true)}
          >
            {t('conv.turn.moreModifiedFiles', { count: hiddenCount })}
          </Button>
        ) : expanded && files.length > MAX_VISIBLE_TOUCHED_FILES ? (
          <Button
            variant="inline"
            size="xs"
            onClick={() => setExpanded(false)}
          >
            {t('common.collapse')}
          </Button>
        ) : null}
      </div>
      {activeFile !== undefined && activeFile.edits !== undefined ? (
        <div
          className="turn-touched-diff-panel"
          role="region"
          aria-label={t('conv.turn.diffPreviewAria', { path: activeFile.path })}
        >
          <div className="turn-touched-diff-head">
            <div className="turn-touched-diff-title">
              <HelmxIcon name="file-diff" size={12} aria-hidden="true" />
              <span className="turn-touched-diff-path mono" title={activeFile.path}>
                {activeFile.path}
              </span>
              {activeFile.outsideCwd ? (
                <Badge tone="warn">{t('conv.workspaceFile.outsideCwdBadge')}</Badge>
              ) : null}
              {activeFile.edits.length > 1 ? (
                <Badge tone="neutral" className="tabular-nums">
                  {t('conv.turn.editStepsCount', { count: activeFile.edits.length })}
                </Badge>
              ) : null}
            </div>
            <div className="turn-touched-diff-actions">
              {changesTabId !== undefined ? (
                <Button
                  variant="ghost"
                  size="xs"
                  icon="git-compare"
                  onClick={() =>
                    openRightWorkbench({
                      tab: changesTabId,
                      conversationId: activeFile.conversationId,
                      params: {
                        scope: 'turn',
                        ...(turnEntryId !== undefined ? { turnEntryId } : {}),
                        file: activeFile.path,
                      },
                    })
                  }
                >
                  {t('conv.turn.viewInChanges')}
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="xs"
                icon="external-link"
                pending={activeOpening}
                onClick={() => openTouchedFile(activeFile)}
              >
                {t('conv.turn.openFullFile')}
              </Button>
              <IconButton
                variant="ghost"
                size="xs"
                icon="x"
                label={t('common.close')}
                onClick={() => setActiveKey(null)}
              />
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
                    {entry.diff.addedLines > 0 ? (
                      <span className="trace-row-stats-add">+{entry.diff.addedLines}</span>
                    ) : null}
                    {entry.diff.removedLines > 0 ? (
                      <span className="trace-row-stats-remove">−{entry.diff.removedLines}</span>
                    ) : null}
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
  processShortcut,
  onForkFromHere,
  onRegenerate,
}: AssistantTurnViewProps) {
  const { t } = useWebLocale()
  const activeToolCallIds = useContext(ToolActivityContext)?.activeToolCallIds
  const treeWorkspaces = useConversationTreeWorkspaces(conversation.id)
  const [forking, setForking] = useState(false)
  const [regenerating, setRegenerating] = useState(false)
  const touchedFiles = useMemo(
    () =>
      extractTurnTouchedFiles(turn, {
        conversationId: conversation.id,
        conversationCwd: conversation.cwd,
        treeWorkspaces,
      }),
    [turn, conversation.id, conversation.cwd, treeWorkspaces],
  )
  const renderBlocks = useMemo(() => groupTurnRenderSegments(turn.segments), [turn.segments])
  // 流式正文提示：live 回合的最后一个文本段是仍在增长的真 live 文本（流式增量
  // 总并入末段），传 streaming 启用 MarkdownView 流式渲染路径；已结算回合与
  // 其他静态 Markdown 不启用。
  const lastTextSegIndex = useMemo(() => {
    for (let i = turn.segments.length - 1; i >= 0; i--) {
      if (turn.segments[i]!.kind === 'text') return i
    }
    return -1
  }, [turn.segments])
  // 回合末尾复制按钮仅复制最后一个助手文本回复，避免把工具调用前的过程旁白混入剪贴板。
  const lastText = useMemo(() => {
    if (lastTextSegIndex < 0) return ''
    const seg = turn.segments[lastTextSegIndex]
    return seg?.kind === 'text' ? seg.text : ''
  }, [turn.segments, lastTextSegIndex])
  const textSegments = useMemo(
    () =>
      turn.segments.filter(
        (seg): seg is Extract<typeof seg, { kind: 'text' }> => seg.kind === 'text' && seg.text.trim() !== '',
      ),
    [turn.segments],
  )
  const fullTurnText = useMemo(
    () => (textSegments.length >= 2 ? textSegments.map((seg) => seg.text).join('\n\n') : ''),
    [textSegments],
  )
  const copyOptions = useMemo<ReadonlyArray<CopyOption> | undefined>(
    () =>
      lastText !== '' && fullTurnText !== ''
        ? [
            {
              id: 'last',
              icon: 'message-square',
              label: t('conv.turn.copyFinalReply'),
              description: t('conv.turn.copyFinalReplyDesc'),
              text: lastText,
            },
            {
              id: 'all',
              icon: 'file-text',
              label: t('conv.turn.copyFullResponse'),
              description: t('conv.turn.copyFullResponseDesc', { count: textSegments.length }),
              text: fullTurnText,
            },
          ]
        : undefined,
    [lastText, fullTurnText, textSegments.length, t],
  )

  const forkFromHere = async (): Promise<void> => {
    const entryId = turn.entryIds.length > 0 ? turn.entryIds[turn.entryIds.length - 1]! : undefined
    if (entryId === undefined) return
    setForking(true)
    try {
      await onForkFromHere(entryId)
    } finally {
      setForking(false)
    }
  }

  const regenerateTurn = async (): Promise<void> => {
    if (onRegenerate === undefined || regenerating) return
    setRegenerating(true)
    try {
      await onRegenerate()
    } finally {
      setRegenerating(false)
    }
  }

  const effectiveTrailing = isTrailingTurn ?? isLatestTurn
  const hasPendingAsk =
    typeof conversation.pendingAskCount === 'number' &&
    Number.isFinite(conversation.pendingAskCount) &&
    conversation.pendingAskCount > 0
  const isConversationBlocked = conversation.status === 'blocked' || hasPendingAsk
  const liveTrackActive = turn.live || (effectiveTrailing && isConversationBlocked)
  const needsLiveClock =
    liveTrackActive &&
    (isConversationBlocked
      ? (conversation.pendingAskCount === undefined || hasPendingAsk) &&
        typeof conversation.pendingAskSince === 'number' &&
        Number.isFinite(conversation.pendingAskSince) &&
        conversation.pendingAskSince >= 0
      : conversation.status === 'working' &&
        typeof conversation.runStartedAt === 'number' &&
        Number.isFinite(conversation.runStartedAt) &&
        conversation.runStartedAt >= 0)
  const liveNowMs = useSharedNowMs(needsLiveClock)
  const liveTiming = liveTrackActive ? resolveConversationTiming(conversation, liveNowMs) : undefined

  // 生成中（live / 父会话 working|blocked / 在途工具 / 激活步骤组）的页脚由实时秒表替代。
  // 插件登记的后台活动（如 subagent 后台句柄）只说明该回合的工具仍在后台运行，父回合自身
  // 已结算：其时间、耗时与模型标签是已确定的事实，若一并隐藏会让消息下方整行空白且没有
  // 秒表兜底；复制与分叉是只读操作（分叉在服务端复制出新会话，不改动原会话），同样照常
  // 显示。后台活动期间唯一收起的是“重新生成”：它经 replaceFromEntryId 回退历史，而服务端
  // 只校验父会话自身的活动回合，不知道仍在运行的后台任务，回退会让子代理的回报落进一个
  // 已不记得派工的上下文。
  const isGenerating = isAssistantTurnBusy(turn, conversation, { isLatestTurn })
  const hasBackgroundActivity =
    !isGenerating && isAssistantTurnBusy(turn, conversation, { activeToolCallIds })

  const timeMs = turn.settledAt ?? turn.startedAt
  const displayTime = formatMessageTime(timeMs)
  const durationText = turn.durationMs !== undefined && turn.durationMs > 0 ? formatDurationMs(turn.durationMs) : ''
  const hasTimeInfo = !isGenerating && (displayTime !== '' || durationText !== '')
  const fullTimestamp = formatFullTimestamp(timeMs)
  let baseTooltipText = ''
  if (fullTimestamp !== '' && durationText !== '') {
    baseTooltipText = t('conv.turn.completedAtTook', { time: fullTimestamp, duration: durationText })
  } else if (fullTimestamp !== '') {
    baseTooltipText = t('conv.turn.completedAt', { time: fullTimestamp })
  } else if (durationText !== '') {
    baseTooltipText = t('conv.turn.took', { duration: durationText })
  }
  const hasModelDuration = turn.modelDurationMs !== undefined && turn.modelDurationMs > 0
  const hasToolDuration = turn.toolDurationMs !== undefined && turn.toolDurationMs > 0
  const retryCount = turn.retryCount !== undefined && turn.retryCount > 0 ? turn.retryCount : 0
  const hasRetry = retryCount > 0
  const hasRetryDuration = turn.retryDurationMs !== undefined && turn.retryDurationMs > 0
  const effectiveToolMs = turn.toolWallDurationMs ?? turn.toolDurationMs
  const hasEffectiveToolDuration = effectiveToolMs !== undefined && effectiveToolMs > 0
  const hasToolOverlap =
    turn.toolWallDurationMs !== undefined &&
    turn.toolDurationMs !== undefined &&
    turn.toolDurationMs > turn.toolWallDurationMs
  const showRetryFooter = !isGenerating && hasRetry
  const showBreakdown =
    hasEffectiveToolDuration ||
    hasRetry ||
    (hasModelDuration && turn.durationMs !== undefined && turn.durationMs !== turn.modelDurationMs)
  const breakdownParts: string[] = []
  if (showBreakdown) {
    if (hasModelDuration) {
      breakdownParts.push(t('conv.turn.modelDuration', { duration: formatDurationMs(turn.modelDurationMs) }))
    }
    if (hasRetry) {
      breakdownParts.push(
        hasRetryDuration
          ? t('conv.turn.retryDuration', {
              count: retryCount,
              duration: formatDurationMs(turn.retryDurationMs),
            })
          : t('conv.turn.retriedBadge', { count: retryCount }),
      )
    }
    if (hasEffectiveToolDuration) {
      if (hasToolOverlap) {
        breakdownParts.push(
          t('conv.turn.toolsWallWithCumulative', {
            wall: formatDurationMs(turn.toolWallDurationMs),
            cumulative: formatDurationMs(turn.toolDurationMs),
          }),
        )
      } else if (turn.toolWallDurationMs !== undefined) {
        breakdownParts.push(t('conv.turn.toolsWallDuration', { duration: formatDurationMs(turn.toolWallDurationMs) }))
      } else if (hasToolDuration) {
        breakdownParts.push(t('conv.turn.toolsDuration', { duration: formatDurationMs(turn.toolDurationMs) }))
      }
    }
  }
  const tooltipLines = [baseTooltipText, breakdownParts.join(' · ')].filter((line) => line !== '')
  const tooltipText = tooltipLines.join('\n')

  const showHoverBar = !isGenerating && (lastText !== '' || turn.entryIds.length > 0)
  // 实际生成模型标签：仅来自本回合已落库 pi.assistant 的可信身份；生成中回合不展示，
  // 避免把待生成内容归到任何模型；缺失则不显示。
  const modelFull = turn.model !== undefined ? assistantModelFullLabel(turn.model, t) : ''
  const modelShort = turn.model !== undefined ? assistantModelShortLabel(turn.model) : ''
  const showModelTag = !isGenerating && modelShort !== ''

  const showBlockedStopwatch = liveTiming?.isBlocked === true && liveTiming.waitingMs !== undefined
  const showWorkingStopwatch =
    !showBlockedStopwatch && turn.live && liveTiming?.currentRunMs !== undefined

  const metaPopoverItems: Array<{ key: string; value: string }> = []
  if (showModelTag) metaPopoverItems.push({ key: t('conv.turn.metaModel'), value: modelFull })
  if (fullTimestamp !== '') metaPopoverItems.push({ key: t('conv.turn.metaCompletedAt'), value: fullTimestamp })
  if (durationText !== '') metaPopoverItems.push({ key: t('conv.turn.metaDuration'), value: durationText })
  if (showBreakdown && hasModelDuration) {
    metaPopoverItems.push({ key: t('conv.turn.metaModelTime'), value: formatDurationMs(turn.modelDurationMs) })
  }
  if (showBreakdown && hasRetry) {
    metaPopoverItems.push({
      key: t('conv.turn.metaRetryTime'),
      value: hasRetryDuration
        ? t('conv.turn.metaRetryValueWithDuration', {
            duration: formatDurationMs(turn.retryDurationMs),
            count: retryCount,
          })
        : t('conv.turn.metaRetryValueCountOnly', { count: retryCount }),
    })
    if (turn.lastRetryReason !== undefined && turn.lastRetryReason !== '') {
      metaPopoverItems.push({ key: t('conv.turn.metaRetryReason'), value: turn.lastRetryReason })
    }
  }
  if (showBreakdown && hasEffectiveToolDuration) {
    if (turn.toolWallDurationMs !== undefined) {
      metaPopoverItems.push({
        key: t('conv.turn.metaToolsWallTime'),
        value: hasToolOverlap
          ? t('conv.turn.metaToolsWallValueWithCumulative', {
              wall: formatDurationMs(turn.toolWallDurationMs),
              cumulative: formatDurationMs(turn.toolDurationMs),
            })
          : formatDurationMs(turn.toolWallDurationMs),
      })
    } else if (hasToolDuration) {
      metaPopoverItems.push({ key: t('conv.turn.metaToolsTime'), value: formatDurationMs(turn.toolDurationMs) })
    }
  }

  return (
    <TurnTouchedFilesContext.Provider value={touchedFiles}>
      <div className="msg-ai-block">
        {renderBlocks.map((block) => {
          if (block.kind === 'text') {
            return (
              <MarkdownView
                key={block.key}
                text={block.text}
                conversationId={conversation.id}
                streaming={turn.live && block.segmentIndex === lastTextSegIndex}
              />
            )
          }
          if (block.kind === 'step-group') {
            return (
              <StepGroup
                key={block.key}
                steps={block.segment.steps}
                active={block.segment.active === true}
                conversationId={conversation.id}
                shortcutToggle={processShortcut}
                showShortcutHint={isLatestProcessTurn}
              />
            )
          }
          if (block.kind === 'tool-batch') {
            return (
              <SubtaskBatchGroup
                key={block.key}
                batchKind={block.batchKind}
                tools={block.tools}
                summary={block.summary}
                conversationId={conversation.id}
                activeToolCallIds={activeToolCallIds}
              />
            )
          }
          return (
            <TraceRow
              key={block.key}
              tool={block.tool}
              conversationId={conversation.id}
              defaultOpen={block.tool.isError || block.tool.status === 'error'}
            />
          )
        })}
        <TurnTouchedFilesBar
          files={touchedFiles}
          conversation={conversation}
          turnEntryId={turn.entryIds[0]}
        />
      {showBlockedStopwatch ? (
        <span
          className="msg-origin-tag msg-live-indicator msg-live-indicator-warn"
          aria-label={t('conv.turn.awaitingApproval')}
          role="status"
        >
          <HelmxIcon name="clock" size={11} />
          <span className="msg-live-meta">
            <span className="msg-live-label">{t('conv.turn.awaitingApproval')}</span>
            <span className="msg-live-sep" aria-hidden="true">{' · '}</span>
            <span className="msg-live-elapsed mono tabular-nums">{formatStopwatchMs(liveTiming.waitingMs)}</span>
          </span>
        </span>
      ) : turn.live ? (
        <span className="msg-origin-tag msg-live-indicator" aria-label={t('conv.timeline.generating')} role="status">
          <span className="msg-live-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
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
        <div className="msg-ai-footer">
          {showModelTag || hasTimeInfo || showRetryFooter ? (
            <PopoverRoot>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="msg-meta-trigger"
                  aria-label={t('conv.turn.metaDetailsAria')}
                >
                  {showModelTag ? (
                    <span className="msg-time-meta" title={t('conv.model.effective', { model: modelFull })}>
                      <HelmxIcon name="cpu" size={11} />
                      <span className="mono">{modelShort}</span>
                    </span>
                  ) : null}
                  {hasTimeInfo || showRetryFooter ? (
                    <span className="msg-time-meta" title={tooltipText || undefined}>
                      {displayTime !== '' ? <span>{displayTime}</span> : null}
                      {displayTime !== '' && durationText !== '' ? <span className="msg-time-sep">·</span> : null}
                      {durationText !== '' ? <span className="tabular-nums">{t('conv.turn.took', { duration: durationText })}</span> : null}
                      {(displayTime !== '' || durationText !== '') && showRetryFooter ? (
                        <span className="msg-time-sep">·</span>
                      ) : null}
                      {showRetryFooter ? (
                        <span className="tabular-nums">{t('conv.turn.retriedBadge', { count: retryCount })}</span>
                      ) : null}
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
              {lastText !== '' ? (
                <CopyButton
                  text={lastText}
                  options={copyOptions}
                  menuSide="top"
                  menuAlign="start"
                  className="btn btn-ghost btn-icon-xs"
                />
              ) : null}
              {isLatestTurn && onRegenerate !== undefined && !hasBackgroundActivity ? (
                <IconButton
                  icon={<HelmxIcon name="rotate-cw" size={12} />}
                  variant="ghost"
                  size="xs"
                  pending={regenerating}
                  label={t('conv.turn.regenerate')}
                  onClick={() => void regenerateTurn()}
                />
              ) : null}
              <IconButton
                icon={<HelmxIcon name="git-fork" size={12} />}
                variant="ghost"
                size="xs"
                pending={forking}
                disabled={turn.entryIds.length === 0}
                label={t('conv.turn.forkFromHere')}
                onClick={() => void forkFromHere()}
              />
            </span>
          ) : null}
        </div>
      ) : null}
      </div>
    </TurnTouchedFilesContext.Provider>
  )
}
