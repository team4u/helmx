import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge, Button, HelmxIcon, LoadingState,
  resolveLocalizedText, StatusLight, TimelineDetail, TimelineRow, TimelineRowAction, useIsomorphicLayoutEffect, type BadgeTone,
} from '@helmx/ui'
import { isRecord } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { activityTarget, hasToolTiming, isCommand } from './conversation-activity-model.js'
import { ToolElapsed } from './ToolElapsed.js'
import { formatDurationMs } from '../lib/format.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { MarkdownView } from './MarkdownView.js'
import { ToolExpandedBody } from './ToolExpandedBody.js'
import {
  buildToolViewProps,
  toolAnswerPlacement,
  toolRowView,
  toolSummaryText,
  type FoldableStep,
  type ToolTrace,
} from './timeline-model.js'
import {
  formatAskUserInlineSummary,
  parseAskUserToolMeta,
  toolRowStats,
  type AskUserToolOutcome,
} from './tool-body-model.js'
import {
  toolLinePresentation,
  type ToolBatch,
  type ToolCollectionSummary,
} from './tool-execution-model.js'

function renderToolElapsed(tool: ToolTrace): ReactNode {
  if (!hasToolTiming(tool)) return undefined
  return <ToolElapsed tool={tool} />
}

function buildCollectionTimingTooltip(s: Pick<ToolCollectionSummary, 'cumulativeDurationMs' | 'wallDurationMs'>, t: WebMessageTranslator): string | undefined {
  if (s.wallDurationMs !== undefined && s.cumulativeDurationMs !== undefined && s.cumulativeDurationMs > s.wallDurationMs) {
    return t('conv.exec.parallelTimeHint', { wall: formatDurationMs(s.wallDurationMs), cumulative: formatDurationMs(s.cumulativeDurationMs) })
  }
  return s.wallDurationMs === undefined && s.cumulativeDurationMs !== undefined ? t('conv.thinking.totalTimeTitle') : undefined
}

const ASK_OUTCOME_BADGE: Partial<Record<AskUserToolOutcome, { key: 'conv.ask.replied' | 'conv.ask.skipped' | 'conv.ask.outcomeSuperseded'; tone: BadgeTone }>> = {
  answered: { key: 'conv.ask.replied', tone: 'ok' },
  cancelled: { key: 'conv.ask.skipped', tone: 'neutral' },
  superseded: { key: 'conv.ask.outcomeSuperseded', tone: 'neutral' },
}

export interface DetailSelection {
  key: string
  trigger: HTMLButtonElement
}

type OpenStepDetail = (key: string, trigger: HTMLButtonElement) => void

function foldableStepKey(step: FoldableStep): string {
  return step.kind === 'thinking' ? step.thinking.key : step.tool.key
}

export function TraceDetails({ steps, selected, onSelect, conversationId }: {
  steps: ReadonlyArray<FoldableStep>
  selected: DetailSelection | null
  onSelect: (selection: DetailSelection | null) => void
  conversationId: number
}) {
  const { t } = useWebLocale()
  const index = selected === null ? -1 : steps.findIndex((step) => foldableStepKey(step) === selected.key)
  const step = steps[index]
  useEffect(() => {
    if (step === undefined && selected !== null) onSelect(null)
  }, [step, selected, onSelect])
  if (step === undefined || selected === null) return null

  const line = step.kind === 'tool' ? toolLinePresentation(step.tool) : undefined
  const isAsk = step.kind === 'tool' && toolRowView(step.tool) === undefined && step.tool.toolName === 'ask_user'
  const ask = isAsk ? parseAskUserToolMeta(step.tool.presentationMeta) : undefined
  const running = step.kind === 'thinking' ? step.thinking.active === true : step.tool.status === 'running'
  const failed = line?.error === true || ask?.outcome === 'error'
  const title = step.kind === 'thinking' ? t(running ? 'status.thinking' : 'conv.thinking.label') : isAsk ? t('conv.ask.questionRowTitle') : line!.title
  const close = () => onSelect(null)
  const iconName = failed ? 'x' : running ? 'loader' : isAsk ? ask?.outcome === 'answered' ? 'check' : 'message-circle' : line?.icon
  const elapsed = step.kind === 'tool' ? renderToolElapsed(step.tool) : undefined

  return (
    <TimelineDetail
      trigger={selected.trigger}
      onClose={close}
      title={title}
      icon={iconName ? <HelmxIcon name={iconName} size={14} className={failed ? 'trace-detail-icon-err' : running ? 'spin-slow' : undefined} aria-hidden="true" /> : undefined}
      meta={failed || elapsed !== undefined ? <span className="trace-detail-meta tabular-nums">{failed ? <span className="helmx-sr-only">{t('status.failed')}</span> : null}{elapsed}</span> : undefined}
      navigation={steps.length > 1 ? {
        index, count: steps.length,
        previousLabel: t('conv.exec.prevStep'), nextLabel: t('conv.exec.nextStep'),
        onChange: (nextIndex) => onSelect({ ...selected, key: foldableStepKey(steps[nextIndex]!) }),
      } : undefined}
    >
      {step.kind === 'thinking' ? (
        <ThinkingBody key={selected.key} text={step.thinking.text} conversationId={conversationId} active={running} />
      ) : (
        <div key={selected.key} className="trace-expanded-body"><ToolExpandedBody tool={step.tool} conversationId={conversationId} onClose={close} /></div>
      )}
    </TimelineDetail>
  )
}

interface TraceRowProps {
  tool: ToolTrace
  conversationId: number
  activity?: { compact: boolean; fileCount?: number }
  onOpenDetail?: OpenStepDetail
}

export const TraceRow = memo(function TraceRow(props: TraceRowProps) {
  const { tool, conversationId } = props
  if (tool.inputTruncated && tool.inputEntryId && tool.callId && toolAnswerPlacement(tool)) {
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

function ToolRow({ tool, conversationId, activity, onOpenDetail }: TraceRowProps) {
  const [selected, setSelected] = useState<DetailSelection | null>(null)
  const { t } = useWebLocale()
  const target = activity?.fileCount ? t('conv.exec.files', { count: activity.fileCount })
    : activity ? activityTarget(tool, true) : undefined
  const line = toolLinePresentation(tool, target)
  const rowFailed = line.error
  const toolView = activity?.compact ? undefined : toolRowView(tool)
  const isAskUserRow = toolView === undefined && tool.toolName === 'ask_user'
  const askMeta = useMemo(() => (isAskUserRow ? parseAskUserToolMeta(tool.presentationMeta) : undefined), [isAskUserRow, tool.presentationMeta])
  const elapsed = activity?.fileCount ? undefined : renderToolElapsed(tool)
  const settledStatus = activity || tool.status === 'running' || rowFailed ? undefined : elapsed === undefined && tool.status === 'done' ? t('status.completed') : undefined
  const stats = useMemo(() => activity?.fileCount || activity?.compact ? undefined : toolRowStats(tool, t), [tool, t, activity?.fileCount, activity?.compact])
  const toolViewSpec = toolView?.spec
  const replaceRow = toolViewSpec?.replaceRow === true
  const outlineCardId = toolView !== undefined && toolViewSpec?.foldable !== true ? tool.key : undefined
  const detail = {
    label: t('conv.tool.showIoAria', { name: tool.toolName }),
    onOpen: (trigger: HTMLButtonElement) => {
      if (onOpenDetail !== undefined) onOpenDetail(tool.key, trigger)
      else setSelected({ key: tool.key, trigger })
    },
  }
  const standaloneDetail = selected !== null ? <TraceDetails steps={[{ kind: 'tool', tool }]} selected={selected} onSelect={setSelected} conversationId={conversationId} /> : null

  if (isAskUserRow) {
    const isRunning = tool.status === 'running'
    const askFailed = rowFailed || askMeta?.outcome === 'error'
    const outcome = !isRunning && !askFailed && askMeta ? ASK_OUTCOME_BADGE[askMeta.outcome] : undefined
    const title = t('conv.ask.questionRowTitle')
    return (
      <div>
        <TimelineRow
          title={title}
          icon={askFailed ? 'x' : isRunning ? 'loader' : askMeta?.outcome === 'answered' ? 'check' : 'message-circle'}
          spinning={isRunning && !askFailed}
          error={askFailed}
          errorLabel={askFailed ? t('status.failed') : undefined}
          summary={formatAskUserInlineSummary(askMeta, toolSummaryText(tool.toolName, tool.input))}
          detail={{ ...detail, label: title }}
          status={
            isRunning && !askFailed ? <Badge tone="accent">{t('composer.ask.awaitingQuestion')}</Badge>
              : outcome ? <Badge tone={outcome.tone}>{t(outcome.key)}</Badge>
              : !askFailed && settledStatus ? <Badge tone="neutral">{settledStatus}</Badge> : undefined
          }
          trailing={elapsed}
        />
        {standaloneDetail}
      </div>
    )
  }

  const hostRow = (
    <TimelineRow
      {...line}
      hideTitle={!!activity && isCommand(tool)}
      errorLabel={rowFailed ? t('status.failed') : undefined}
      detail={detail}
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
  const view = toolView ? (
    <PluginUiView
      pluginId={toolView.pluginId}
      spec={toolView.spec}
      conversationId={conversationId}
      label={t('conv.tool.viewLabel', { name: tool.toolName })}
      slotProps={{ ...buildToolViewProps(tool, conversationId), ...(replaceRow ? { detail } : {}) }}
      errorContent={replaceRow ? hostRow : undefined}
    />
  ) : null

  return (
    <div {...(outlineCardId !== undefined ? { 'data-outline-card-id': outlineCardId } : {})}>
      {replaceRow ? view : (
        <>
          {hostRow}
          {view !== null ? <div className="trace-toolview">{view}</div> : null}
        </>
      )}
      {standaloneDetail}
    </div>
  )
}

export const ToolBatchGroup = memo(function ToolBatchGroup({
  batch,
  answerKey,
  tools,
  summary,
  conversationId,
  activeToolCallIds,
}: {
  batch: ToolBatch
  answerKey?: string
  tools: ReadonlyArray<ToolTrace>
  summary: ToolCollectionSummary
  conversationId: number
  activeToolCallIds?: ReadonlySet<string>
}): ReactNode {
  const { locale, t } = useWebLocale()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const bodyId = useId()
  const [selected, setSelected] = useState<DetailSelection | null>(null)
  const steps = useMemo(() => tools.map((tool): FoldableStep => ({ kind: 'tool', tool })), [tools])
  const runningCount = useMemo(
    () => (activeToolCallIds?.size ? tools.filter((tool) => tool.status === 'running' || (tool.callId !== undefined && activeToolCallIds.has(tool.callId))).length : summary.runningCount),
    [tools, summary.runningCount, activeToolCallIds],
  )
  const hasActive = runningCount > 0
  // 批次分组不向上报失败：不因失败自动展开，人工收起跨结算/再次活动保持，状态灯只在全部结算成功时给出 done，部分失败仅保留中性 n/total 进度。
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const onReveal = (ev: Event) => {
      const cardId = ev instanceof CustomEvent ? (ev.detail as { cardId?: unknown } | null)?.cardId : undefined
      if (typeof cardId === 'string' && tools.some((tool) => tool.key === cardId)) setOpen(true)
    }
    el.addEventListener('helmx:reveal-outline-card', onReveal)
    return () => el.removeEventListener('helmx:reveal-outline-card', onReveal)
  }, [tools, setOpen])

  const title = `${resolveLocalizedText(batch.title, locale)} (${tools.length})`
  const settledDone = tools.filter((tool) => tool.status === 'done' && !tool.isError && !(tool.callId && activeToolCallIds?.has(tool.callId))).length
  const allSettledDone = !hasActive && settledDone >= tools.length && tools.length > 0
  const effectiveMs = summary.wallDurationMs ?? summary.cumulativeDurationMs
  const lightLabel = hasActive ? t('conv.exec.runningOnlyCount', { running: runningCount }) : t('status.completed')

  return (
    <div ref={rootRef} className="trace-group trace-tool-batch" data-answer-block={answerKey}>
      <TimelineRow
        title={title}
        icon={hasActive ? 'loader' : batch.icon}
        spinning={hasActive}
        summary={summary.targetsPreview || undefined}
        disclosure={{ open, controls: bodyId, label: t('conv.exec.batchToggle', { title }), onToggle: () => setOpen(!open) }}
        tooltip={buildCollectionTimingTooltip(summary, t)}
        status={hasActive ? undefined : <Badge tone={allSettledDone ? 'ok' : 'neutral'} mono>{`${settledDone}/${tools.length}`}</Badge>}
        statusLight={hasActive || allSettledDone ? <StatusLight tone={hasActive ? 'working' : 'done'} label={lightLabel} /> : undefined}
        trailing={!hasActive && effectiveMs && effectiveMs > 0 ? formatDurationMs(effectiveMs) : undefined}
      />
      <div id={bodyId} hidden={!open}>
        <div className="trace-group-steps">
          {tools.map((tool) => <TraceRow key={tool.key} tool={tool} conversationId={conversationId} onOpenDetail={(key, trigger) => setSelected({ key, trigger })} />)}
        </div>
      </div>
      <TraceDetails steps={steps} selected={selected} onSelect={setSelected} conversationId={conversationId} />
    </div>
  )
})

function ThinkingBody({ text, active, conversationId }: { text: string; active: boolean; conversationId?: number }) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)
  useIsomorphicLayoutEffect(() => {
    if (!active) return
    const scroll = bodyRef.current?.closest<HTMLElement>('.helmx-modal-body, .helmx-mobile-sheet-body')
    if (!scroll) return
    const onScroll = () => { stickToBottom.current = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 24 }
    scroll.addEventListener('scroll', onScroll, { passive: true })
    return () => scroll.removeEventListener('scroll', onScroll)
  }, [active])
  useIsomorphicLayoutEffect(() => {
    const scroll = bodyRef.current?.closest<HTMLElement>('.helmx-modal-body, .helmx-mobile-sheet-body')
    if (active && stickToBottom.current && scroll) scroll.scrollTop = scroll.scrollHeight
  }, [text, active])

  return (
    <div ref={bodyRef} className="trace-expanded-body selectable thinking-expanded-body">
      <MarkdownView text={text} conversationId={conversationId} streaming={active} />
    </div>
  )
}
