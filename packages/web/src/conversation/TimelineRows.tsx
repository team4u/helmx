import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { ToolViewSpec } from '@helmx/protocol/browser'
import {
  Badge, Button, Dialog, DialogTitle, HelmxIcon, IconButton, MobileSheet,
  StatusLight, TimelineRow, TimelineRowAction, useIsomorphicLayoutEffect, type BadgeTone,
} from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatStopwatchMs } from '../lib/format.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { isCompactTimelineContainer } from './compact-timeline.js'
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
  const [shortcutExpandSeq, setShortcutExpandSeq] = useState<number | null>(null)

  if (opts.shortcutToggle !== undefined && opts.shortcutToggle.seq !== prevSeq) {
    setPrevSeq(opts.shortcutToggle.seq)
    setOverride(opts.shortcutToggle.open)
    setShortcutExpandSeq(opts.shortcutToggle.open ? opts.shortcutToggle.seq : null)
  }

  const open = override ?? opts.defaultOpen
  const openedByCurrentShortcut = Boolean(opts.shortcutToggle?.open && shortcutExpandSeq === opts.shortcutToggle.seq)
  const toggle = () => { setShortcutExpandSeq(null); setOverride(!open) }
  return { open, toggle, override, setOverride, openedByCurrentShortcut }
}

// Release the parent hold when a detail closes or its row is removed.
function useOpenDetailRegistration(open: boolean, register: (() => () => void) | undefined) {
  useIsomorphicLayoutEffect(() => {
    if (open) return register?.()
  }, [open, register])
}

function foldableStepKey(step: FoldableStep): string {
  return step.kind === 'thinking' ? step.thinking.key : step.tool.key
}

function getPreferredTrigger(root: HTMLElement | null): HTMLElement | null {
  if (!root) return null
  return root.querySelector<HTMLElement>('button.helmx-timeline-row-body, button, [tabindex="0"]') ?? root
}

function TraceDetailBody({
  tool,
  conversationId,
  bounded,
  replaceRow,
  hasToolView,
}: {
  tool: ToolTrace
  conversationId: number
  bounded: boolean
  replaceRow: boolean
  hasToolView: boolean
}): ReactNode {
  if (replaceRow) return <ToolIoBody tool={tool} conversationId={conversationId} />
  if (hasToolView) return <ToolRawBody tool={tool} conversationId={conversationId} />
  return <ToolExpandedBody tool={tool} conversationId={conversationId} bounded={bounded} />
}

function TraceDetailSheet({
  open,
  onClose,
  returnFocusRef,
  heading,
  headerActions,
  stepKey,
  children,
}: {
  open: boolean
  onClose: () => void
  returnFocusRef: RefObject<HTMLElement | null>
  heading: ReactNode
  headerActions?: ReactNode
  stepKey?: string
  children: ReactNode
}): ReactNode {
  const contentRef = useRef<HTMLDivElement | null>(null)
  useIsomorphicLayoutEffect(() => {
    if (!open || stepKey === undefined) return
    const scroller = contentRef.current?.closest<HTMLElement>('.helmx-mobile-sheet-body')
    if (scroller) scroller.scrollTop = 0
  }, [open, stepKey])

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <MobileSheet
        className="trace-detail-sheet"
        heading={heading}
        headerActions={headerActions}
        onCloseAutoFocus={(event) => {
          const target = returnFocusRef.current
          if (target?.isConnected) {
            event.preventDefault()
            target.focus({ preventScroll: true })
          }
        }}
      >
        <div ref={contentRef} className="trace-detail-sheet-content">
          <div key={stepKey}>{children}</div>
        </div>
      </MobileSheet>
    </Dialog>
  )
}

function TraceSheetHeading({ step }: { step: FoldableStep }): ReactNode {
  const { t } = useWebLocale()
  if (step.kind === 'thinking') {
    const active = step.thinking.active === true
    return (
      <>
        {active ? <HelmxIcon name="loader" size={14} className="spin trace-detail-sheet-icon" aria-hidden="true" /> : null}
        <DialogTitle className="helmx-modal-title trace-detail-sheet-title">
          {active ? t('status.thinking') : t('conv.thinking.label')}
        </DialogTitle>
      </>
    )
  }
  const tool = step.tool
  const line = toolLinePresentation(tool)
  const isAskUserRow = tool.toolView === undefined && tool.toolName === 'ask_user'
  const askMeta = isAskUserRow ? parseAskUserToolMeta(tool.presentationMeta) : undefined
  const isRunning = tool.status === 'running'
  const rowFailed = line.error || (isAskUserRow && askMeta?.outcome === 'error')
  const iconName = isAskUserRow
    ? (isRunning ? 'loader' : rowFailed ? 'x' : askMeta?.outcome === 'answered' ? 'check' : 'message-circle')
    : line.icon
  const iconSpin = isAskUserRow ? isRunning : Boolean(line.spinning)
  const title = isAskUserRow ? t('conv.ask.questionRowTitle') : line.title
  const elapsed = renderToolElapsed(tool)
  return (
    <>
      {iconName ? (
        <HelmxIcon
          name={iconName}
          size={14}
          className={`trace-detail-sheet-icon${iconSpin ? ' spin' : ''}${rowFailed ? ' trace-detail-sheet-icon-err' : ''}`}
          aria-hidden="true"
        />
      ) : null}
      <DialogTitle className={`helmx-modal-title trace-detail-sheet-title${isAskUserRow ? '' : ' mono'}`} title={title}>
        {title}
      </DialogTitle>
      {elapsed !== undefined ? <span className="trace-detail-sheet-elapsed tabular-nums">{elapsed}</span> : null}
    </>
  )
}

export const TraceRow = memo(function TraceRow({
  tool,
  conversationId,
  defaultOpen,
  onInspect,
  registerOpenDetail,
  bounded = false,
  compactDetailKey,
  onOpenCompactDetail,
}: {
  tool: ToolTrace
  conversationId: number
  defaultOpen: boolean
  onInspect?: () => void
  registerOpenDetail?: () => () => void
  bounded?: boolean
  compactDetailKey?: string | null
  onOpenCompactDetail?: (stepKey: string, trigger: HTMLElement | null) => void
}) {
  const rowRef = useRef<HTMLDivElement | null>(null)
  const localSheetReturnRef = useRef<HTMLElement | null>(null)
  const line = toolLinePresentation(tool)
  const rowFailed = line.error
  const [userOverride, setUserOverride] = useState<boolean | null>(null)
  const [localSheetOpen, setLocalSheetOpen] = useState(false)
  const open = userOverride ?? defaultOpen
  const isCompactSheetOpen = (onOpenCompactDetail !== undefined && compactDetailKey === tool.key) || (onOpenCompactDetail === undefined && localSheetOpen)
  const ariaOpen = open || isCompactSheetOpen
  useOpenDetailRegistration(userOverride === true, registerOpenDetail)
  const ioPanelId = useId()
  const { t } = useWebLocale()

  const toolView = tool.toolView
  const isAskUserRow = toolView === undefined && tool.toolName === 'ask_user'
  const askMeta = useMemo(() => (isAskUserRow ? parseAskUserToolMeta(tool.presentationMeta) : undefined), [isAskUserRow, tool.presentationMeta])
  const elapsed = renderToolElapsed(tool)
  // 失败只在左侧红叉表达：不出失败徽标，摘要与耗时保持中性，展开体仍承载完整诊断。
  const settledStatus = tool.status === 'running' || rowFailed ? undefined : elapsed === undefined && tool.status === 'done' ? t('status.completed') : undefined
  const stats = useMemo(() => toolRowStats(tool, t), [tool, t])
  const toolViewSpec = toolView?.spec as ToolViewSpec | undefined
  const replaceRow = toolViewSpec?.replaceRow === true
  const outlineCardId = toolView !== undefined && toolViewSpec?.foldable !== true ? tool.key : undefined
  const disclosure = {
    open: ariaOpen,
    controls: ioPanelId,
    label: t(ariaOpen ? 'conv.tool.hideIoAria' : 'conv.tool.showIoAria', { name: tool.toolName }),
    onToggle: () => {
      if (isCompactTimelineContainer(rowRef.current)) {
        const trigger = getPreferredTrigger(rowRef.current)
        if (onOpenCompactDetail !== undefined) {
          onInspect?.()
          onOpenCompactDetail(tool.key, trigger)
        } else {
          if (!localSheetOpen) {
            onInspect?.()
            localSheetReturnRef.current = trigger
          }
          setLocalSheetOpen((v) => !v)
        }
        return
      }
      if (!open) onInspect?.()
      setUserOverride(!open)
    },
  }

  const standaloneSheet = onOpenCompactDetail === undefined && localSheetOpen ? (
    <TraceDetailSheet
      open={localSheetOpen}
      onClose={() => setLocalSheetOpen(false)}
      returnFocusRef={localSheetReturnRef}
      stepKey={tool.key}
      heading={<TraceSheetHeading step={{ kind: 'tool', tool }} />}
    >
      <div className="trace-expanded-body">
        <TraceDetailBody tool={tool} conversationId={conversationId} bounded={false} replaceRow={replaceRow} hasToolView={toolView !== undefined} />
      </div>
    </TraceDetailSheet>
  ) : null

  if (isAskUserRow) {
    const isRunning = tool.status === 'running'
    const askFailed = rowFailed || askMeta?.outcome === 'error'
    const outcome = !isRunning && !askFailed && askMeta ? ASK_OUTCOME_BADGE[askMeta.outcome] : undefined
    const title = t('conv.ask.questionRowTitle')
    return (
      <div ref={rowRef}>
        <TimelineRow
          title={title}
          icon={isRunning ? 'loader' : askFailed ? 'x' : askMeta?.outcome === 'answered' ? 'check' : 'message-circle'}
          spinning={isRunning}
          error={askFailed}
          errorLabel={askFailed ? t('status.failed') : undefined}
          summary={formatAskUserInlineSummary(askMeta, toolSummaryText(tool.toolName, tool.input))}
          disclosure={{ ...disclosure, label: title }}
          status={
            isRunning ? <Badge tone="accent">{t('composer.ask.awaitingQuestion')}</Badge>
              : outcome ? <Badge tone={outcome.tone}>{t(outcome.key)}</Badge>
              : !askFailed && settledStatus ? <Badge tone="neutral">{settledStatus}</Badge> : undefined
          }
          trailing={elapsed}
        />
        <div id={ioPanelId} hidden={!open}>
          {open ? <div className="trace-expanded-body"><ToolExpandedBody tool={tool} conversationId={conversationId} bounded={bounded} /></div> : null}
        </div>
        {standaloneSheet}
      </div>
    )
  }

  const view = toolView ? (
    <PluginUiView
      pluginId={toolView.pluginId}
      spec={toolView.spec}
      conversationId={conversationId}
      label={t('conv.tool.viewLabel', { name: tool.toolName })}
      slotProps={{ ...buildToolViewProps(tool, conversationId), ...(replaceRow ? { disclosure } : {}) }}
    />
  ) : null

  return (
    <div ref={rowRef} {...(outlineCardId !== undefined ? { 'data-outline-card-id': outlineCardId } : {})}>
      {replaceRow ? view : (
        <>
          <TimelineRow
            {...line}
            errorLabel={rowFailed ? t('status.failed') : undefined}
            disclosure={disclosure}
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
      <div id={ioPanelId} hidden={!open}>
        {open ? (
          <div className="trace-expanded-body">
            <TraceDetailBody tool={tool} conversationId={conversationId} bounded={bounded} replaceRow={replaceRow} hasToolView={toolView !== undefined} />
          </div>
        ) : null}
      </div>
      {standaloneSheet}
    </div>
  )
})

type ToolRunNode = Extract<StepGroupNode, { kind: 'tool-run' }>

function RepeatedToolRunRow({
  node,
  conversationId,
  open,
  onToggle,
  onInspect,
  registerOpenDetail,
  bounded,
  compactDetailKey,
  onOpenCompactDetail,
}: {
  node: ToolRunNode
  conversationId: number
  open: boolean
  onToggle: () => void
  onInspect: () => void
  registerOpenDetail: () => () => void
  bounded: boolean
  compactDetailKey?: string | null
  onOpenCompactDetail?: (stepKey: string, trigger: HTMLElement | null) => void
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
                defaultOpen={false}
                onInspect={onInspect}
                registerOpenDetail={registerOpenDetail}
                bounded={bounded}
                compactDetailKey={compactDetailKey}
                onOpenCompactDetail={onOpenCompactDetail}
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
          {tools.map((tool) => <TraceRow key={tool.key} tool={tool} conversationId={conversationId} defaultOpen={false} />)}
        </div>
      </div>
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
  const rootRef = useRef<HTMLDivElement | null>(null)
  const sheetReturnRef = useRef<HTMLElement | null>(null)
  const bodyId = useId()
  const [full, setFull] = useState(false)
  const [reading, setReading] = useState(false)
  const [openDetails, setOpenDetails] = useState(0)
  const [sheetStepKey, setSheetStepKey] = useState<string | null>(null)
  const registerOpenDetail = useCallback(() => {
    setOpenDetails((count) => count + 1)
    return () => setOpenDetails((count) => count - 1)
  }, [])
  const first = steps[0]
  const singleThinking = steps.length === 1 && first?.kind === 'thinking' && first.thinking.responseDurationMs === undefined ? first.thinking : undefined
  const { open, toggle, openedByCurrentShortcut } = useDisclosureOverride({
    defaultOpen: autoOpen || full || reading || openDetails > 0 || (!singleThinking && sheetStepKey !== null),
    shortcutToggle,
  })
  // Keep the live list structure after settlement so an inspected row stays mounted.
  const [hasLiveList, setHasLiveList] = useState(autoOpen)
  if (autoOpen && !hasLiveList) setHasLiveList(true)
  const desc = useMemo(() => describeStepGroup(steps, t), [steps, t])
  const title = singleThinking ? t('conv.thinking.label') : desc.title
  const disclosureOpen = singleThinking && sheetStepKey === singleThinking.key ? true : open
  const disclosureLabel = singleThinking ? t(disclosureOpen ? 'conv.thinking.collapseThinking' : 'conv.thinking.expandThinking') : title
  const summary = desc.stepSummary
  const durationMs = (summary.modelDurationMs ?? 0) + (summary.toolWallDurationMs ?? summary.toolDurationMs ?? 0)
  const scroll = useStepGroupScroll({
    enabled: open && !full,
    live: autoOpen || active,
    steps,
    onInspect: () => onInspect?.(),
    onReadingChange: setReading,
  })
  const inspectRow = scroll.inspect
  const openCompactDetail = useCallback((stepKey: string, trigger: HTMLElement | null) => {
    scroll.inspect()
    sheetReturnRef.current = trigger
    setSheetStepKey(stepKey)
  }, [scroll.inspect])

  const activeSheetIndex = sheetStepKey !== null ? steps.findIndex((step) => foldableStepKey(step) === sheetStepKey) : -1
  const activeSheetStep = activeSheetIndex >= 0 ? steps[activeSheetIndex] : undefined

  const handleRootToggle = () => {
    if (singleThinking && isCompactTimelineContainer(rootRef.current)) {
      if (sheetStepKey === singleThinking.key) setSheetStepKey(null)
      else openCompactDetail(singleThinking.key, getPreferredTrigger(rootRef.current))
      return
    }
    toggle()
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

  const sheetTool = activeSheetStep?.kind === 'tool' ? activeSheetStep.tool : undefined
  const sheetToolView = sheetTool?.toolView
  const sheetReplaceRow = (sheetToolView?.spec as ToolViewSpec | undefined)?.replaceRow === true

  return (
    <div ref={rootRef} className="trace-group trace-process-group">
      <TimelineRow
        title={title}
        disclosure={{ open: disclosureOpen, controls: bodyId, label: disclosureLabel, onToggle: handleRootToggle }}
        data-process-toggle="root"
        tooltip={buildStepTimingTooltip(summary, showShortcutHint ? t('conv.thinking.toggleShortcutHint') : undefined, t)}
        status={!disclosureOpen && !active ? renderDiffStatsBadge(desc.toolSummary.diffAddedLines, desc.toolSummary.diffRemovedLines, t('conv.stats.appliedDiff')) : undefined}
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
            {singleThinking ? <ThinkingBody text={singleThinking.text} active={singleThinking.active === true} conversationId={conversationId} label={title} /> : nodes.map((node) => node.kind === 'thinking'
              ? <ThinkingRow key={node.key} text={node.thinking.text} active={node.thinking.active} conversationId={conversationId} defaultOpen={openedByCurrentShortcut} shortcutToggle={shortcutToggle} onInspect={inspectRow} registerOpenDetail={registerOpenDetail} compactDetailKey={sheetStepKey} onOpenCompactDetail={openCompactDetail} stepKey={node.key} />
              : node.kind === 'tool-run'
                ? <RepeatedToolRunRow key={node.key} node={node} conversationId={conversationId} open={runOpen(node)} onToggle={() => toggleRun(node)} onInspect={inspectRow} registerOpenDetail={registerOpenDetail} bounded={!full} compactDetailKey={sheetStepKey} onOpenCompactDetail={openCompactDetail} />
                : <TraceRow key={node.key} tool={node.tool} conversationId={conversationId} defaultOpen={false} onInspect={inspectRow} registerOpenDetail={registerOpenDetail} bounded={!full} compactDetailKey={sheetStepKey} onOpenCompactDetail={openCompactDetail} />)}
          </div>
        ) : null}
      </div>
      {open && !full && scroll.showLatest ? (
        <div className="trace-process-latest">
          <Button size="xs" variant="ghost" icon="arrow-down" onClick={scroll.followLatest}>{t('conv.exec.latest')}</Button>
        </div>
      ) : null}
      {activeSheetStep !== undefined ? (
        <TraceDetailSheet
          open
          onClose={() => setSheetStepKey(null)}
          returnFocusRef={sheetReturnRef}
          stepKey={foldableStepKey(activeSheetStep)}
          heading={<TraceSheetHeading step={activeSheetStep} />}
          headerActions={steps.length > 1 ? (
            <>
              <IconButton
                variant="ghost"
                size="sm"
                icon="chevron-up"
                label={t('conv.exec.prevStep')}
                disabled={activeSheetIndex <= 0}
                onClick={() => { const prev = steps[activeSheetIndex - 1]; if (prev) setSheetStepKey(foldableStepKey(prev)) }}
              />
              <span className="trace-detail-sheet-pos mono tabular-nums">{`${activeSheetIndex + 1}/${steps.length}`}</span>
              <IconButton
                variant="ghost"
                size="sm"
                icon="chevron-down"
                label={t('conv.exec.nextStep')}
                disabled={activeSheetIndex >= steps.length - 1}
                onClick={() => { const next = steps[activeSheetIndex + 1]; if (next) setSheetStepKey(foldableStepKey(next)) }}
              />
            </>
          ) : undefined}
        >
          {activeSheetStep.kind === 'thinking' ? (
            <ThinkingBody
              text={activeSheetStep.thinking.text}
              active={activeSheetStep.thinking.active === true}
              conversationId={conversationId}
              label={activeSheetStep.thinking.active ? t('status.thinking') : t('conv.thinking.label')}
              inSheet
            />
          ) : (
            <div className="trace-expanded-body">
              <TraceDetailBody
                tool={activeSheetStep.tool}
                conversationId={conversationId}
                bounded={false}
                replaceRow={sheetReplaceRow}
                hasToolView={sheetToolView !== undefined}
              />
            </div>
          )}
        </TraceDetailSheet>
      ) : null}
    </div>
  )
})

export function ThinkingRow({
  text,
  conversationId,
  active = false,
  defaultOpen = false,
  shortcutToggle,
  onInspect,
  registerOpenDetail,
  stepKey,
  compactDetailKey,
  onOpenCompactDetail,
}: {
  text: string
  conversationId?: number
  active?: boolean
  defaultOpen?: boolean
  shortcutToggle?: ProcessShortcutCommand
  onInspect?: () => void
  registerOpenDetail?: () => () => void
  stepKey?: string
  compactDetailKey?: string | null
  onOpenCompactDetail?: (stepKey: string, trigger: HTMLElement | null) => void
}) {
  const rowRef = useRef<HTMLDivElement | null>(null)
  const bodyId = useId()
  const { t } = useWebLocale()
  const { open, toggle, override } = useDisclosureOverride({ defaultOpen: active || defaultOpen, shortcutToggle })
  const isSheetOpen = stepKey !== undefined && onOpenCompactDetail !== undefined && compactDetailKey === stepKey
  const ariaOpen = open || isSheetOpen
  useOpenDetailRegistration(override === true, registerOpenDetail)
  const label = active ? t('status.thinking') : t('conv.thinking.label')
  const toggleLabel = t(ariaOpen ? 'conv.thinking.collapseThinking' : 'conv.thinking.expandThinking')

  const handleToggle = () => {
    if (stepKey !== undefined && onOpenCompactDetail !== undefined && isCompactTimelineContainer(rowRef.current)) {
      onInspect?.()
      onOpenCompactDetail(stepKey, getPreferredTrigger(rowRef.current))
      return
    }
    if (!open) onInspect?.()
    toggle()
  }

  return (
    <div ref={rowRef} className="trace-group">
      <TimelineRow
        title={label}
        icon={active ? 'loader' : undefined}
        spinning={active}
        disclosure={{ open: ariaOpen, controls: bodyId, label: toggleLabel, onToggle: handleToggle }}
      />
      <div id={bodyId} hidden={!open}>
        {open ? <ThinkingBody text={text} active={active} conversationId={conversationId} label={label} /> : null}
      </div>
    </div>
  )
}

function ThinkingBody({
  text,
  active,
  conversationId,
  label,
  inSheet = false,
}: {
  text: string
  active: boolean
  conversationId?: number
  label: string
  inSheet?: boolean
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)

  useEffect(() => { if (active) stickToBottomRef.current = true }, [active])
  useEffect(() => {
    const el = bodyRef.current
    if (!active || !stickToBottomRef.current || !el) return
    const scroller = inSheet ? el.closest<HTMLElement>('.helmx-mobile-sheet-body') : el
    if (scroller) scroller.scrollTop = scroller.scrollHeight
  }, [text, active, inSheet])

  useEffect(() => {
    if (!inSheet) return
    const scroller = bodyRef.current?.closest<HTMLElement>('.helmx-mobile-sheet-body')
    if (!scroller) return
    const onScroll = () => {
      stickToBottomRef.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 24
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [inSheet, active])

  return (
    <div
      ref={bodyRef}
      tabIndex={inSheet ? undefined : 0}
      role={inSheet ? undefined : 'region'}
      aria-label={inSheet ? undefined : label}
      className="trace-expanded-body selectable thinking-expanded-body"
      onScroll={inSheet ? undefined : () => {
        const el = bodyRef.current
        if (el) stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
      }}
    >
      <MarkdownView text={text} conversationId={conversationId} streaming={active} />
    </div>
  )
}
