import { Fragment, memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { isJsonObject, readToolChange, type ConversationSummary } from '@helmx/protocol/browser'
import {
  Button, HelmxIcon, KvGrid, PopoverContent, PopoverRoot, PopoverTrigger,
  useModelDisplay, type OpenTimelineDetail,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { turnMetadata } from './timeline-message-meta.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { contentTextOf } from './timeline-entries.js'
import { useConversationTreeWorkspaces, useGroupedUi, useStoreActions } from '../lib/store-context.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { TurnFailureHistoryRow } from './TimelineAuxRows.js'
import { TimelineMessageActions } from './TimelineMessageActions.js'
import { useMessageMenu } from './use-touch-context-menu.js'
import { MarkdownView } from './MarkdownView.js'
import { TraceRow } from './TimelineRows.js'
import { TurnDetails } from './TurnDetails.js'
import { TurnProcess } from './TurnProcess.js'
import { TurnElapsed, TimedTurnIndicator } from './TurnLiveIndicator.js'
import { TurnTouchedFilesBar } from './TurnTouchedFilesBar.js'
import { assistantModelFullLabel, assistantModelShortLabel, type AssistantModelIdentity } from './timeline-model-identity.js'
import type { AssistantTurn } from './timeline-model.js'
import type { AssistantTurnPresentation, TurnBlock } from './turn-presentation.js'
import { extractTurnTouchedFiles } from './turn-touched-files.js'
import { TurnTouchedFilesContext } from './turn-touched-files-context.js'
import { useConversationVisibility } from './conversation-visibility-context.js'
import { conversationScreenRoute } from './context-references.js'
import { turnTools } from './timeline-tools.js'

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
  isLatestProcessTurn?: boolean
  processEntryId?: number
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
  isLatestProcessTurn = false,
  processEntryId,
  modelTagVisible = true,
  activeFailure,
  onInspectTool,
  onForkFromHere,
  onRegenerate,
}: AssistantTurnViewProps) {
  const { t } = useWebLocale()
  const treeWorkspaces = useConversationTreeWorkspaces(conversation.id)
  const ui = useGroupedUi()
  const [regenerating, setRegenerating] = useState(false)
  const touchedFiles = useMemo(() => extractTurnTouchedFiles(turn, { conversationId: conversation.id, conversationCwd: conversation.cwd, treeWorkspaces, ui }), [turn, conversation.id, conversation.cwd, treeWorkspaces, ui])

  const workspaceFiles = useMemo(() => touchedFiles.filter(file => !file.reference), [touchedFiles])
  const pane = useConversationVisibility()
  const reveal = pane?.conversationId === conversation.id && pane.staged ? pane.revealScreen : undefined
  // A step can be collapsed or outside the activity window when its result arrives.
  useEffect(() => {
    if (!reveal) return
    for (const tool of turnTools(turn.segments)) {
      const entryId = tool.resultEntryId ?? tool.traceEntryId
      if (!entryId || tool.status !== 'done' || tool.isError || tool.toolView?.spec.change !== 'create') continue
      const change = readToolChange(tool.presentationMeta, tool.toolView)
      if (change && 'openInWorkbench' in change && change.openInWorkbench && change.reference.target) {
        reveal(entryId, tool.toolView.pluginId, conversationScreenRoute(change.reference.target, conversation.id, ui))
      }
    }
  }, [reveal, turn.segments, conversation.id, ui])

  const { process: records, answer, lastText, busy, processState } = presentation
  const { pushNotice } = useStoreActions()
  const [expanded, setExpanded] = useState<ReadonlyMap<number, string>>()
  const [loading, setLoading] = useState<number>()
  const loadText = async (entryId: number) => {
    setLoading(entryId)
    try {
      const entry = await conversationsApi.getEntry(conversation.id, entryId)
      const text = entry.model?.filter(isJsonObject).map(message => contentTextOf(message.content)).join('\n')
      if (!text || entry.kind !== 'pi.assistant' || entry.id !== entryId) throw new Error(`Invalid answer #${entryId}`)
      setExpanded(previous => new Map(previous).set(entryId, text))
    } catch (error) {
      pushNotice({ type: 'notification', level: 'error', title: t('conv.human.loadFullMessageFailed'), body: errorText(error) })
    } finally { setLoading(undefined) }
  }
  const textOf = (block: Extract<TurnBlock, { kind: 'text' }>) =>
    block.entryId && block.response.truncated ? expanded?.get(block.entryId) ?? block.text : block.text
  const copyText = expanded ? answer.filter(block => block.kind === 'text').map(textOf).join('\n\n') : presentation.copyText
  const isBlocked = processState === 'blocked'
  const liveStatus = isBlocked ? 'awaitingApproval' : turn.live ? 'generating' : undefined
  const displayModel = useModelDisplay()
  const { displayTime, durationText, modelFull, modelShort, metaPopoverItems, tooltipText } = turnMetadata(turn, t, displayModel)
  const hasTimeInfo = !busy && !!(displayTime || durationText)
  const showHoverBar = !busy && (copyText !== '' || turn.entryIds.length > 0)
  const showModelTag = !busy && !!modelShort && modelTagVisible
  const menu = useMessageMenu(showHoverBar, turn.entryIds.at(-1) || undefined, onForkFromHere)

  const renderText = (block: Extract<TurnBlock, { kind: 'text' }>, answerKey?: string) => {
    const { entryId } = block
    return <Fragment key={answerKey ?? block.key}>
      <MarkdownView answerBlock={answerKey} text={textOf(block)} conversationId={conversation.id} streaming={block.response.state === 'streaming' && block === lastText} interrupted={block.response.state === 'failed' && block === lastText} />
      {entryId && block.response.truncated && !expanded?.has(entryId) && <Button size="xs" variant="inline" pending={loading === entryId} onClick={() => void loadText(entryId)}>
        {t('conv.human.expandLongMessage')}
      </Button>}
    </Fragment>
  }
  const renderBlock = (block: TurnBlock, openDetail: OpenTimelineDetail, answerKey?: string): ReactNode => {
    if (block.kind === 'text') return renderText(block, answerKey)
    if (block.kind === 'failure') {
      return <div key={block.key} data-answer-block={answerKey}>{block.key === activeFailure?.key ? activeFailure.notice : <TurnFailureHistoryRow failure={block} />}</div>
    }
    const row = <TraceRow key={block.key} tool={block.tool} placement={block.placement} conversationId={conversation.id} onOpenDetail={openDetail} />
    return answerKey === undefined ? row : <div key={block.key} data-answer-block={answerKey}>{row}</div>
  }

  const renderAnswer = (openDetail: OpenTimelineDetail) => {
    // Source ordinals include process notes. Archiving them must not remount the answer or change its reading anchor.
    let textIndex = 0
    return answer.map(block => renderBlock(block, openDetail, block.kind === 'text' ? `text:${textIndex++}` : block.key))
  }

  return (
    <TurnTouchedFilesContext.Provider value={workspaceFiles}>
      <div className="msg-ai-block" {...menu.triggerProps}>
        {turn.replySource && (turn.replyRenderer ? (
          <PluginUiView pluginId={turn.replyRenderer.pluginId} spec={turn.replyRenderer.spec} conversationId={conversation.id}
            label={turn.replySource.label} slotProps={{ conversationId: conversation.id,
              entry: { kind: 'pi.assistant', id: turn.entryIds[0], replySource: turn.replySource } }} />
        ) : (
          <span className="msg-origin-tag" data-msg-menu-surface="true" title={turn.replySource.label}>
            <HelmxIcon name="bot" size={11} />
            <span className="truncate">{turn.replySource.label}</span>
          </span>
        ))}
        <TurnDetails processEntryId={processEntryId} conversationId={conversation.id} presentation={presentation} renderNote={renderText}>
          {(openDetail, pages) => <>
            <TurnProcess pages={pages} presentation={presentation} elapsed={isBlocked ? undefined : turn.live ? <TurnElapsed conversation={conversation} /> : durationText}
              conversationId={conversation.id} showShortcutHint={isLatestProcessTurn} onInspect={onInspectTool}
              renderBlock={renderBlock} onOpenDetail={openDetail} />
            {renderAnswer(openDetail)}
          </>}
        </TurnDetails>
        <TurnTouchedFilesBar files={touchedFiles} conversation={conversation} turnEntryId={turn.steerEntryId ?? turn.entryIds[0]} />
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
              <TimelineMessageActions key={`${conversation.id}:${lastText?.entryId ?? turn.key}`} kind="reply" menu={menu} copyText={copyText}
                answerConversationId={presentation.answerState === 'complete' && !answer.some(block =>
                  block.kind === 'text' && block.response.truncated && (!block.entryId || !expanded?.has(block.entryId))) ? conversation.id : undefined}
                trailing={isLatestTurn && !turn.replySource && onRegenerate ? {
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
          <TimedTurnIndicator status={liveStatus} conversation={isBlocked || !records.length ? conversation : undefined} />
        )}
      </div>
    </TurnTouchedFilesContext.Provider>
  )
})
