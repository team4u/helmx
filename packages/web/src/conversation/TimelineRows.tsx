import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Badge, Button, LoadingState, ModelBadge,
  TimelineDetailRow, TimelineRow, TimelineRowAction, type BadgeTone, type OpenTimelineDetail,
} from '@helmx/ui'
import { isRecord } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { hasToolTiming, isCommand, toolLinePresentation } from './tool-line.js'
import { ToolElapsed } from './ToolElapsed.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { ToolExpandedBody } from './ToolExpandedBody.js'
import { useConversationVisibility } from './conversation-visibility-context.js'
import { useDocumentChange } from './use-document-change.js'
import { buildToolViewProps } from './timeline-plugins.js'
import type { ToolTrace } from './timeline-model.js'
import {
  formatAskUserInlineSummary,
  parseAskUserToolMeta,
  toolRowStats,
  type AskUserToolOutcome,
} from './tool-body-model.js'
import { isAnswerPlacement, isStepPlacement, replacesToolRow, toolRowView, type ToolPlacement } from './tool-placement.js'

function renderToolElapsed(tool: ToolTrace): ReactNode {
  if (!hasToolTiming(tool)) return undefined
  return <ToolElapsed tool={tool} />
}

const ASK_OUTCOME_BADGE: Partial<Record<AskUserToolOutcome, { key: 'conv.ask.replied' | 'conv.ask.skipped' | 'conv.ask.outcomeSuperseded'; tone: BadgeTone }>> = {
  answered: { key: 'conv.ask.replied', tone: 'ok' },
  cancelled: { key: 'conv.ask.skipped', tone: 'neutral' },
  superseded: { key: 'conv.ask.outcomeSuperseded', tone: 'neutral' },
}

interface TraceRowProps {
  placement: ToolPlacement
  tool: ToolTrace
  conversationId: number
  activity?: 'expanded' | 'compact'
  onOpenDetail: OpenTimelineDetail
}

export const TraceRow = memo(function TraceRow(props: TraceRowProps) {
  const { tool, conversationId, placement } = props
  if (tool.inputTruncated && tool.inputEntryId && tool.callId && isAnswerPlacement(placement)) {
    return <FullAnswer key={`${conversationId}/${tool.inputEntryId}/${tool.callId}`} {...props} entryId={tool.inputEntryId} />
  }
  return <ToolRow {...props} />
})

// An answer renderer must never interpret a compact preview as a complete input.
function FullAnswer({ entryId, ...props }: TraceRowProps & { entryId: number }) {
  const { t } = useWebLocale()
  const { tool, conversationId } = props
  const actionId = isRecord(tool.input) ? tool.input.actionId : undefined
  const [attempt, retry] = useState(0)
  const [loaded, setLoaded] = useState<{ input: unknown } | { error: string }>()
  useEffect(() => {
    const controller = new AbortController()
    void conversationsApi.getEntry(conversationId, entryId, { signal: controller.signal }).then(entry => {
      if (controller.signal.aborted) return
      if (entry.id === entryId && entry.kind === 'pi.assistant') {
        for (const msg of entry.model ?? []) {
          if (!isRecord(msg) || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue
          for (const block of msg.content) {
            if (isRecord(block) && block.type === 'toolCall' && block.id === tool.callId && block.name === tool.toolName && isRecord(block.arguments) &&
                (actionId === undefined || actionId === block.arguments.actionId)) {
              setLoaded({ input: block.arguments })
              return
            }
          }
        }
      }
      throw new Error(t('conv.tool.missingInput'))
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setLoaded({ error: error instanceof Error ? error.message : String(error) })
    })
    return () => controller.abort()
  }, [attempt, conversationId, entryId, tool.callId, tool.toolName, actionId, t])
  if (!loaded) return <LoadingState label={t('common.loadingPreview')} />
  if ('error' in loaded) return <TimelineRow icon="x" error errorLabel={loaded.error} title={t('conv.tool.missingInput')} summary={loaded.error}
    actions={<TimelineRowAction><Button size="xs" variant="inline" onClick={() => { setLoaded(undefined); retry(i => i + 1) }}>{t('common.retry')}</Button></TimelineRowAction>} />
  return <ToolRow {...props} tool={{ ...tool, input: loaded.input }} />
}

function ToolRow({ tool, placement, conversationId, activity, onOpenDetail }: TraceRowProps) {
  const { t, locale } = useWebLocale()
  const { badge: model, ...line } = toolLinePresentation(tool, locale, activity ? 'compact' : 'full')
  const { open } = useDocumentChange(tool, conversationId)
  const rowFailed = line.error
  const pane = useConversationVisibility()
  const reveal = pane?.conversationId === conversationId && pane.staged ? pane.revealScreen : undefined
  const toolView = activity === 'compact' ? undefined : toolRowView(tool)
  const isAskUserRow = tool.toolName === 'ask_user'
  const askMeta = useMemo(() => (isAskUserRow ? parseAskUserToolMeta(tool.presentationMeta) : undefined), [isAskUserRow, tool.presentationMeta])
  const elapsed = renderToolElapsed(tool)
  const settledStatus = activity || tool.status === 'running' || rowFailed ? undefined : elapsed === undefined && tool.status === 'done' ? t('status.completed') : undefined
  const stats = useMemo(() => activity === 'compact' ? undefined : toolRowStats(tool, t), [tool, t, activity])
  const replaceRow = !!toolView && replacesToolRow(placement, tool)
  const detail = {
    label: t('conv.tool.showIoAria', { name: line.title }),
    onOpen: (trigger: HTMLButtonElement) => onOpenDetail(tool.key, trigger),
  }

  if (placement === 'decision') {
    const running = tool.status === 'running'
    const failed = rowFailed || askMeta?.outcome === 'error'
    const outcome = !running && !failed && askMeta ? ASK_OUTCOME_BADGE[askMeta.outcome] : undefined
    const askIcon = askMeta?.outcome === 'answered' ? 'check' : 'message-circle'
    return (
      <div className="timeline-decision" data-outline-card-id={tool.key}>
        <TimelineDetailRow
          title={isAskUserRow ? t('conv.ask.questionRowTitle') : line.title}
          icon={failed ? 'x' : running ? 'loader' : isAskUserRow ? askIcon : line.icon}
          spinning={running && !failed}
          error={failed}
          errorLabel={failed ? t('status.failed') : undefined}
          summary={isAskUserRow ? formatAskUserInlineSummary(askMeta, line.summary) : line.summary}
          badges={model && <ModelBadge {...model} />}
          status={running && !failed ? <Badge tone="accent">{t('composer.ask.awaitingQuestion')}</Badge>
            : outcome ? <Badge tone={outcome.tone}>{t(outcome.key)}</Badge> : undefined}
          trailing={elapsed}
        >
          {close => <div className="trace-expanded-body"><ToolExpandedBody tool={tool} conversationId={conversationId} onClose={close} /></div>}
        </TimelineDetailRow>
      </div>
    )
  }

  const hostRow = (
    <TimelineRow
      {...line}
      badges={model && <ModelBadge {...model} />}
      hideTitle={!!activity && isCommand(tool)}
      errorLabel={rowFailed ? t('status.failed') : undefined}
      detail={detail}
      navigation={open && activity !== 'compact' ? { label: t('common.openInWorkbench'), onClick: open } : undefined}
      status={
        !rowFailed && stats ? (
          <span className="trace-row-stats" title={stats.title}>
            {stats.removeCount !== undefined ? <span className="trace-row-stats-remove">−{stats.removeCount}</span> : null}
            {stats.addCount !== undefined ? <span className="trace-row-stats-add">+{stats.addCount}</span> : null}
            {stats.text !== undefined ? <span className="trace-row-stats-text">{stats.text}</span> : null}
          </span>
        ) : settledStatus ? <Badge tone="neutral">{settledStatus}</Badge> : undefined
      }
      trailing={elapsed}
    />
  )
  const resultEntryId = tool.resultEntryId ?? tool.traceEntryId
  const revealScreen = reveal && toolView && resultEntryId && tool.status === 'done' && !rowFailed && tool.presentationMeta
    ? (target: string) => reveal(resultEntryId, toolView.pluginId, target) : undefined
  const view = toolView ? (
    <PluginUiView
      pluginId={toolView.pluginId}
      spec={toolView.spec}
      conversationId={conversationId}
      label={t('conv.tool.viewLabel', { name: tool.toolName })}
      slotProps={{ ...buildToolViewProps(tool, conversationId), revealScreen, ...(replaceRow ? { detail } : {}) }}
      errorContent={replaceRow ? hostRow : undefined}
    />
  ) : null

  return (
    <div data-outline-card-id={isStepPlacement(placement) || activity ? undefined : tool.key}>
      {replaceRow ? view : (
        <>
          {hostRow}
          {view !== null ? <div className="trace-toolview">{view}</div> : null}
        </>
      )}
    </div>
  )
}
