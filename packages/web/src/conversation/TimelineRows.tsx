import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ToolViewSpec } from '@helmx/protocol/browser'
import {
  Badge, Button, HelmxIcon, IconButton,
  StatusLight, TimelineDetail, TimelineRow, TimelineRowAction, useIsomorphicLayoutEffect, type BadgeTone,
} from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatStopwatchMs } from '../lib/format.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { MarkdownView } from './MarkdownView.js'
import { useStepGroupScroll } from './use-step-group-scroll.js'
import { ToolExpandedBody, ToolIoBody, ToolRawBody } from './ToolExpandedBody.js'
import {
  buildToolViewProps,
  toolSummaryText,
  type FoldableStep,
  type ProcessShortcutCommand,
  type ToolTrace,
} from './timeline-model.js'
import {
  formatAskUserInlineSummary,
  parseAskUserToolMeta,
  toolRowStats,
  type AskUserToolOutcome,
  type StepGroupSummary,
} from './tool-body-model.js'
import {
  buildStepGroupNodes,
  describeStepGroup,
  toolLinePresentation,
  shouldFlattenSingleToolRun,
  type StandaloneTaskBatchKind,
  type StepGroupNode,
  type ToolCollectionSummary,
} from './tool-execution-model.js'

function RunningElapsed({ startedAt }: { startedAt: number }): ReactNode {
  const nowMs = useSharedNowMs(true)
  return nowMs === undefined ? null : <span className="tabular-nums">{formatStopwatchMs(Math.max(0, nowMs - startedAt))}</span>
}

function renderToolElapsed(tool: ToolTrace): ReactNode {
  if (tool.status !== 'running' || tool.isError) return formatDurationMs(tool.durationMs) || undefined
  const startedAt = tool.startedAt
  return startedAt !== undefined && Number.isFinite(startedAt) && startedAt > 0
    ? <RunningElapsed startedAt={startedAt} /> : undefined
}

function renderDiffStatsBadge(added: number | undefined, removed: number | undefined, title: string): ReactNode {
  if (added === undefined && removed === undefined) return undefined
  return (
    <span className="trace-row-stats" title={title}>
      {removed !== undefined && removed > 0 ? <span className="trace-row-stats-remove">−{removed}</span> : null}
      {added !== undefined && added > 0 ? <span className="trace-row-stats-add">+{added}</span> : null}
    </span>
  )
}

function buildStepTimingTooltip(
  s: Pick<StepGroupSummary, 'modelDurationMs' | 'toolDurationMs' | 'toolWallDurationMs'>,
  shortcutHint: string | undefined,
  t: WebMessageTranslator,
): string | undefined {
  const effTool = s.toolWallDurationMs ?? s.toolDurationMs
  const overlap = s.toolWallDurationMs !== undefined && s.toolDurationMs !== undefined && s.toolDurationMs > s.toolWallDurationMs
  const details = [
    s.modelDurationMs !== undefined ? t('conv.turn.modelDuration', { duration: formatDurationMs(s.modelDurationMs) }) : undefined,
    overlap
      ? t('conv.thinking.toolsWallWithCumulative', { wall: formatDurationMs(s.toolWallDurationMs), cumulative: formatDurationMs(s.toolDurationMs) })
      : effTool !== undefined ? t('conv.turn.toolsWallDuration', { duration: formatDurationMs(effTool) }) : undefined,
    s.toolWallDurationMs === undefined && s.toolDurationMs !== undefined ? t('conv.thinking.totalTimeTitle') : undefined,
  ].filter(Boolean).join('\n')
  return details && shortcutHint ? `${details}\n${shortcutHint}` : details || shortcutHint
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

/** Shared open-override tracker for shortcut-driven collapsible timeline groups. A manual expand/collapse is sticky: settling, new failures or the same group turning active again never override it. */
function useDisclosureOverride(opts: { defaultOpen: boolean; shortcutToggle?: ProcessShortcutCommand }) {
  const [override, setOverride] = useState<boolean | null>(null)
  const [prevSeq, setPrevSeq] = useState<number | undefined>(opts.shortcutToggle?.seq)

  if (opts.shortcutToggle !== undefined && opts.shortcutToggle.seq !== prevSeq) {
    setPrevSeq(opts.shortcutToggle.seq)
    setOverride(opts.shortcutToggle.open)
  }

  const open = override ?? opts.defaultOpen
  return { open, toggle: () => setOverride(!open), setOverride }
}

interface DetailSelection {
  key: string
  trigger: HTMLButtonElement
}

type OpenStepDetail = (key: string, trigger: HTMLButtonElement) => void

function foldableStepKey(step: FoldableStep): string {
  return step.kind === 'thinking' ? step.thinking.key : step.tool.key
}

function TraceDetailBody({ tool, conversationId }: { tool: ToolTrace; conversationId: number }): ReactNode {
  const toolView = tool.toolView?.spec as ToolViewSpec | undefined
  if (toolView?.replaceRow === true) return <ToolIoBody tool={tool} conversationId={conversationId} />
  if (toolView !== undefined) return <ToolRawBody tool={tool} conversationId={conversationId} />
  return <ToolExpandedBody tool={tool} conversationId={conversationId} />
}

function TraceDetails({ steps, selected, onSelect, conversationId }: {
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
  const isAsk = step.kind === 'tool' && step.tool.toolView === undefined && step.tool.toolName === 'ask_user'
  const ask = isAsk ? parseAskUserToolMeta(step.tool.presentationMeta) : undefined
  const running = step.kind === 'thinking' ? step.thinking.active === true : step.tool.status === 'running'
  const failed = line?.error === true || ask?.outcome === 'error'
  const title = step.kind === 'thinking' ? t(running ? 'status.thinking' : 'conv.thinking.label') : isAsk ? t('conv.ask.questionRowTitle') : line!.title
  const iconName = failed ? 'x' : running ? 'loader' : isAsk ? ask?.outcome === 'answered' ? 'check' : 'message-circle' : line?.icon
  const elapsed = step.kind === 'tool' ? renderToolElapsed(step.tool) : undefined

  return (
    <TimelineDetail
      trigger={selected.trigger}
      onClose={() => onSelect(null)}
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
        <div key={selected.key} className="trace-expanded-body"><TraceDetailBody tool={step.tool} conversationId={conversationId} /></div>
      )}
    </TimelineDetail>
  )
}

export const TraceRow = memo(function TraceRow({ tool, conversationId, onOpenDetail }: {
  tool: ToolTrace
  conversationId: number
  onOpenDetail?: OpenStepDetail
}) {
  const [selected, setSelected] = useState<DetailSelection | null>(null)
  const { t } = useWebLocale()
  const line = toolLinePresentation(tool)
  const rowFailed = line.error
  const toolView = tool.toolView
  const isAskUserRow = toolView === undefined && tool.toolName === 'ask_user'
  const askMeta = useMemo(() => (isAskUserRow ? parseAskUserToolMeta(tool.presentationMeta) : undefined), [isAskUserRow, tool.presentationMeta])
  const elapsed = renderToolElapsed(tool)
  const settledStatus = tool.status === 'running' || rowFailed ? undefined : elapsed === undefined && tool.status === 'done' ? t('status.completed') : undefined
  const stats = useMemo(() => toolRowStats(tool, t), [tool, t])
  const toolViewSpec = toolView?.spec as ToolViewSpec | undefined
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

  const view = toolView ? (
    <PluginUiView
      pluginId={toolView.pluginId}
      spec={toolView.spec}
      conversationId={conversationId}
      label={t('conv.tool.viewLabel', { name: tool.toolName })}
      slotProps={{ ...buildToolViewProps(tool, conversationId), ...(replaceRow ? { detail } : {}) }}
    />
  ) : null

  return (
    <div {...(outlineCardId !== undefined ? { 'data-outline-card-id': outlineCardId } : {})}>
      {replaceRow ? view : (
        <>
          <TimelineRow
            {...line}
            errorLabel={rowFailed ? t('status.failed') : undefined}
            detail={detail}
            status={
              !rowFailed && stats ? (
                <span className="trace-row-stats" title={stats.title}>
                  {stats.removeCount !== undefined ? <span className="trace-row-stats-remove">−{stats.removeCount}</span> : null}
                  {stats.addCount !== undefined ? <span className="trace-row-stats-add">+{stats.addCount}</span> : null}
                  {stats.text !== undefined ? <span>{stats.text}</span> : null}
                </span>
              ) : settledStatus ? <Badge tone="neutral">{settledStatus}</Badge> : undefined
            }
            trailing={elapsed}
          />
          {view !== null ? <div className="trace-toolview">{view}</div> : null}
        </>
      )}
      {standaloneDetail}
    </div>
  )
})

type ToolRunNode = Extract<StepGroupNode, { kind: 'tool-run' }>

function RepeatedToolRunRow({
  node,
  conversationId,
  open,
  onToggle,
  onOpenDetail,
}: {
  node: ToolRunNode
  conversationId: number
  open: boolean
  onToggle: () => void
  onOpenDetail: OpenStepDetail
}): ReactNode {
  const { t } = useWebLocale()
  const { toolName, tools, summary } = node
  // 分组行不向上报失败：无红叉、无失败计数，只有每一笔都真实 done 才给 check；部分失败或 unknown 保持无图标中性。
  const hasRunning = summary.runningCount > 0
  const allDone = summary.doneCount >= tools.length
  const bodyId = useId()
  const effectiveMs = summary.wallDurationMs ?? summary.cumulativeDurationMs

  return (
    <div className="trace-group trace-repeat-run">
      <TimelineRow
        title={toolName}
        icon={hasRunning ? 'loader' : allDone ? 'check' : undefined}
        spinning={hasRunning}
        badges={<span className="trace-repeat-count">{`×${tools.length}`}</span>}
        summary={summary.targetsPreview || undefined}
        disclosure={{ open, controls: bodyId, label: t('conv.exec.repeatRunToggle', { name: toolName, count: tools.length }), onToggle }}
        tooltip={buildCollectionTimingTooltip(summary, t)}
        status={!open && !hasRunning ? renderDiffStatsBadge(summary.diffAddedLines, summary.diffRemovedLines, t('conv.stats.appliedDiff')) : undefined}
        trailing={!hasRunning && effectiveMs && effectiveMs > 0 ? formatDurationMs(effectiveMs) : undefined}
      />
      <div id={bodyId} hidden={!open}>
        {open ? (
          <div className="trace-group-steps">
            {tools.map((tool) => (
              <TraceRow
                key={tool.key}
                tool={tool}
                conversationId={conversationId}
                onOpenDetail={onOpenDetail}
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export const SubtaskBatchGroup = memo(function SubtaskBatchGroup({
  batchKind,
  tools,
  summary,
  conversationId,
  activeToolCallIds,
}: {
  batchKind: StandaloneTaskBatchKind
  tools: ReadonlyArray<ToolTrace>
  summary: ToolCollectionSummary
  conversationId: number
  activeToolCallIds?: ReadonlySet<string>
}): ReactNode {
  const { t } = useWebLocale()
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
  const { open, toggle, setOverride } = useDisclosureOverride({ defaultOpen: hasActive })

  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const onReveal = (ev: Event) => {
      const cardId = ev instanceof CustomEvent ? (ev.detail as { cardId?: unknown } | null)?.cardId : undefined
      if (typeof cardId === 'string' && tools.some((tool) => tool.key === cardId)) setOverride(true)
    }
    el.addEventListener('helmx:reveal-outline-card', onReveal)
    return () => el.removeEventListener('helmx:reveal-outline-card', onReveal)
  }, [tools, setOverride])

  const isSubagent = batchKind === 'subagent'
  const title = t(isSubagent ? 'conv.exec.subtasksTitle' : 'conv.exec.swarmTasksTitle', { count: tools.length })
  const settledDone = tools.filter((tool) => tool.status === 'done' && !tool.isError && !(tool.callId && activeToolCallIds?.has(tool.callId))).length
  const allSettledDone = !hasActive && settledDone >= tools.length && tools.length > 0
  const effectiveMs = summary.wallDurationMs ?? summary.cumulativeDurationMs
  const lightLabel = hasActive ? t('conv.exec.runningOnlyCount', { running: runningCount }) : t('status.completed')

  return (
    <div ref={rootRef} className="trace-group trace-subtask-batch">
      <TimelineRow
        title={title}
        icon={hasActive ? 'loader' : isSubagent ? 'bot' : 'network'}
        spinning={hasActive}
        summary={summary.targetsPreview || undefined}
        disclosure={{ open, controls: bodyId, label: t('conv.exec.batchToggle', { title }), onToggle: toggle }}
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

export const StepGroup = memo(function StepGroup({
  steps,
  active,
  autoOpen = false,
  conversationId,
  shortcutToggle,
  showShortcutHint = false,
  onInspect,
}: {
  steps: FoldableStep[]
  active: boolean
  autoOpen?: boolean
  conversationId: number
  shortcutToggle?: ProcessShortcutCommand
  showShortcutHint?: boolean
  onInspect?: () => void
}) {
  const { t } = useWebLocale()
  const bodyId = useId()
  const [full, setFull] = useState(false)
  const [reading, setReading] = useState(false)
  const [selected, setSelected] = useState<DetailSelection | null>(null)
  const first = steps[0]
  const singleThinking = steps.length === 1 && first?.kind === 'thinking' ? first.thinking : undefined
  const { open, toggle } = useDisclosureOverride({ defaultOpen: autoOpen || full || reading || selected !== null, shortcutToggle })
  // Live rows keep their keys when repeated calls settle, including the detail's focus origin.
  const [hasLiveList, setHasLiveList] = useState(autoOpen)
  if (autoOpen && !hasLiveList) setHasLiveList(true)
  const desc = useMemo(() => describeStepGroup(steps, t), [steps, t])
  const title = desc.title
  const summary = desc.stepSummary
  const durationMs = (summary.modelDurationMs ?? 0) + (summary.toolWallDurationMs ?? summary.toolDurationMs ?? 0)
  const scroll = useStepGroupScroll({
    enabled: open && !full && singleThinking === undefined,
    live: autoOpen || active,
    steps,
    onInspect: () => onInspect?.(),
    onReadingChange: setReading,
  })
  const inspectRow = scroll.inspect
  const openStepDetail: OpenStepDetail = (key, trigger) => {
    inspectRow()
    setSelected({ key, trigger })
  }

  // Keep manual choices for repeated historical calls when their details unmount.
  const [runOverrides, setRunOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const nodes = useMemo(() => {
    if (!open || singleThinking) return []
    if (hasLiveList || autoOpen) return steps.map((step): StepGroupNode => step.kind === 'thinking'
      ? { ...step, key: step.thinking.key } : { ...step, key: step.tool.key })
    const grouped = buildStepGroupNodes(steps)
    return shouldFlattenSingleToolRun(grouped)
      ? grouped.flatMap((node): StepGroupNode[] => node.kind === 'tool-run' ? node.tools.map((tool) => ({ kind: 'tool', key: tool.key, tool })) : [node])
      : grouped
  }, [open, singleThinking, hasLiveList, autoOpen, steps])
  const runOpen = (node: ToolRunNode) => runOverrides.get(node.key) ?? node.summary.runningCount > 0
  const toggleRun = (node: ToolRunNode) => {
    if (!runOpen(node)) inspectRow()
    setRunOverrides((prev) => new Map(prev).set(node.key, !(prev.get(node.key) ?? node.summary.runningCount > 0)))
  }

  const timing = buildStepTimingTooltip(summary, showShortcutHint ? t('conv.thinking.toggleShortcutHint') : undefined, t)
  const details = <TraceDetails key="detail" steps={steps} selected={selected} onSelect={setSelected} conversationId={conversationId} />
  if (singleThinking !== undefined) return (
    <div className="trace-group trace-process-group">
      <ThinkingRow active={singleThinking.active} tooltip={timing} trailing={!active && durationMs > 0 ? formatDurationMs(durationMs) : undefined} onOpen={(trigger) => openStepDetail(singleThinking.key, trigger)} />
      {details}
    </div>
  )

  return (
    <div className="trace-group trace-process-group">
      <TimelineRow
        title={title}
        disclosure={{ open, controls: bodyId, label: title, onToggle: toggle }}
        data-process-toggle="root"
        tooltip={timing}
        status={!open && !active ? renderDiffStatsBadge(desc.toolSummary.diffAddedLines, desc.toolSummary.diffRemovedLines, t('conv.stats.appliedDiff')) : undefined}
        trailing={!active && durationMs > 0 ? formatDurationMs(durationMs) : undefined}
        actions={open ? (
          <TimelineRowAction>
            <IconButton
              size="xs"
              icon={full ? 'minimize' : 'maximize'}
              label={t(full ? 'conv.exec.limitHeight' : 'conv.exec.fullHeight')}
              aria-controls={bodyId}
              onClick={() => { inspectRow(); setFull(!full) }}
            />
          </TimelineRowAction>
        ) : undefined}
      />
      <div
        id={bodyId}
        hidden={!open}
        className={full ? 'trace-process-body' : 'trace-process-body trace-process-limited'}
        ref={scroll.viewportRef}
        role={!full && open ? 'region' : undefined}
        aria-label={!full && open ? title : undefined}
        tabIndex={!full && open ? 0 : undefined}
        onScroll={scroll.onScroll}
        onWheel={scroll.onWheel}
      >
        {open ? (
          <div className="trace-group-steps" ref={scroll.contentRef}>
            {nodes.map((node) => node.kind === 'thinking'
              ? <ThinkingRow key={node.key} active={node.thinking.active} onOpen={(trigger) => openStepDetail(node.key, trigger)} />
              : node.kind === 'tool-run'
                ? <RepeatedToolRunRow key={node.key} node={node} conversationId={conversationId} open={runOpen(node)} onToggle={() => toggleRun(node)} onOpenDetail={openStepDetail} />
                : <TraceRow key={node.key} tool={node.tool} conversationId={conversationId} onOpenDetail={openStepDetail} />)}
          </div>
        ) : null}
      </div>
      {open && !full && scroll.showLatest ? (
        <div className="trace-process-latest">
          <Button size="xs" variant="ghost" icon="arrow-down" onClick={scroll.followLatest}>{t('conv.exec.latest')}</Button>
        </div>
      ) : null}
      {details}
    </div>
  )
})

function ThinkingRow({ active = false, tooltip, trailing, onOpen }: {
  active?: boolean
  tooltip?: string
  trailing?: string
  onOpen: (trigger: HTMLButtonElement) => void
}) {
  const { t } = useWebLocale()
  const title = t(active ? 'status.thinking' : 'conv.thinking.label')
  return <TimelineRow title={title} icon={active ? 'loader' : undefined} spinning={active} detail={{ label: title, onOpen }} tooltip={tooltip} trailing={trailing} />
}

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
