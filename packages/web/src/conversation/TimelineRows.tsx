import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ToolViewSpec } from '@helmx/protocol/browser'
import { Badge, StatusLight, TimelineRow, type BadgeTone, type StatusLightTone } from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatStopwatchMs } from '../lib/format.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { MarkdownView } from './MarkdownView.js'
import { ToolExpandedBody, ToolIoBody, ToolRawBody } from './ToolExpandedBody.js'
import {
  buildToolViewProps,
  toolStatusIcon,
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
  shouldFlattenSingleToolRun,
  type StandaloneTaskBatchKind,
  type StepGroupNode,
  type ToolCollectionSummary,
} from './tool-execution-model.js'

function RunningElapsed({ startedAt }: { startedAt: number }): ReactNode {
  const nowMs = useSharedNowMs(true)
  return nowMs === undefined ? null : <span className="tabular-nums">{formatStopwatchMs(Math.max(0, nowMs - startedAt))}</span>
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
    s.modelDurationMs !== undefined ? t('conv.thinking.modelTime', { duration: formatDurationMs(s.modelDurationMs) }) : undefined,
    overlap
      ? t('conv.thinking.toolsWallWithCumulative', { wall: formatDurationMs(s.toolWallDurationMs), cumulative: formatDurationMs(s.toolDurationMs) })
      : effTool !== undefined ? t('conv.thinking.toolsTime', { duration: formatDurationMs(effTool) }) : undefined,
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

const ASK_OUTCOME_MAP: Record<AskUserToolOutcome, { key: 'conv.ask.replied' | 'conv.ask.skipped' | 'conv.ask.outcomeSuperseded' | 'conv.ask.outcomeError'; tone: BadgeTone }> = {
  answered: { key: 'conv.ask.replied', tone: 'ok' },
  cancelled: { key: 'conv.ask.skipped', tone: 'neutral' },
  superseded: { key: 'conv.ask.outcomeSuperseded', tone: 'neutral' },
  error: { key: 'conv.ask.outcomeError', tone: 'err' },
}

/** Shared open-override tracker for active/error/shortcut-driven collapsible timeline groups. */
function useDisclosureOverride(opts: {
  active: boolean
  defaultOpen: boolean
  errorCount?: number
  shortcutToggle?: ProcessShortcutCommand
}) {
  const [override, setOverride] = useState<boolean | null>(null)
  const [prevActive, setPrevActive] = useState(opts.active)
  const [prevErr, setPrevErr] = useState(opts.errorCount ?? 0)
  const [prevSeq, setPrevSeq] = useState<number | undefined>(opts.shortcutToggle?.seq)
  const [shortcutExpandSeq, setShortcutExpandSeq] = useState<number | null>(null)

  if (prevActive !== opts.active) {
    setPrevActive(opts.active)
    if (!opts.active && !(opts.errorCount && opts.errorCount > 0) && override === false) setOverride(null)
  }
  if (opts.errorCount !== undefined && opts.errorCount !== prevErr) {
    setPrevErr(opts.errorCount)
    if (opts.errorCount > prevErr) setOverride(null)
  }
  if (opts.shortcutToggle !== undefined && opts.shortcutToggle.seq !== prevSeq) {
    setPrevSeq(opts.shortcutToggle.seq)
    setOverride(opts.shortcutToggle.open)
    setShortcutExpandSeq(opts.shortcutToggle.open ? opts.shortcutToggle.seq : null)
  }

  const open = override ?? opts.defaultOpen
  const openedByCurrentShortcut = Boolean(opts.shortcutToggle?.open && shortcutExpandSeq === opts.shortcutToggle.seq)
  const toggle = () => { setShortcutExpandSeq(null); setOverride(!open) }
  return { open, toggle, setOverride, openedByCurrentShortcut }
}

export const TraceRow = memo(function TraceRow({ tool, conversationId, defaultOpen }: { tool: ToolTrace; conversationId: number; defaultOpen: boolean }) {
  const rowFailed = Boolean(tool.isError) || tool.status === 'error'
  const [userOverride, setUserOverride] = useState<boolean | null>(null)
  const open = userOverride ?? defaultOpen
  const ioPanelId = useId()
  const { t } = useWebLocale()

  const toolView = tool.toolView
  const isAskUserRow = toolView === undefined && tool.toolName === 'ask_user'
  const askMeta = useMemo(() => (isAskUserRow ? parseAskUserToolMeta(tool.presentationMeta) : undefined), [isAskUserRow, tool.presentationMeta])
  const elapsed: ReactNode =
    tool.status === 'running'
      ? (tool.startedAt !== undefined ? <RunningElapsed startedAt={tool.startedAt} /> : undefined)
      : (tool.durationMs !== undefined ? formatDurationMs(tool.durationMs) : undefined)
  const settledStatus =
    tool.status === 'running' ? undefined : rowFailed ? t('conv.tool.statusFailed') : elapsed === undefined && tool.status === 'done' ? t('conv.tool.statusCompleted') : undefined
  const stats = useMemo(() => toolRowStats(tool, t), [tool, t])
  const toolViewSpec = toolView?.spec as ToolViewSpec | undefined
  const replaceRow = toolViewSpec?.replaceRow === true
  const outlineCardId = toolView !== undefined && toolViewSpec?.foldable !== true ? tool.key : undefined
  const disclosure = {
    open,
    controls: ioPanelId,
    label: t(open ? 'conv.tool.hideIoAria' : 'conv.tool.showIoAria', { name: tool.toolName }),
    onToggle: () => setUserOverride(!open),
  }

  if (isAskUserRow) {
    const isRunning = tool.status === 'running'
    const askFailed = rowFailed || askMeta?.outcome === 'error'
    const outcome = !isRunning && askMeta ? ASK_OUTCOME_MAP[askMeta.outcome] : undefined
    const title = t('conv.ask.questionRowTitle')
    return (
      <div>
        <TimelineRow
          title={title}
          icon={isRunning ? 'loader' : askFailed ? 'alert-triangle' : askMeta?.outcome === 'answered' ? 'check' : 'message-circle'}
          spinning={isRunning}
          error={askFailed}
          summary={formatAskUserInlineSummary(askMeta, toolSummaryText(tool.toolName, tool.input))}
          disclosure={{ ...disclosure, label: title }}
          status={
            isRunning ? <Badge tone="accent">{t('composer.ask.awaitingQuestion')}</Badge>
              : outcome ? <Badge tone={outcome.tone}>{t(outcome.key)}</Badge>
              : settledStatus ? <Badge tone={rowFailed ? 'err' : 'neutral'}>{settledStatus}</Badge> : undefined
          }
          trailing={elapsed}
        />
        <div id={ioPanelId} hidden={!open}>
          {open ? <div className="trace-expanded-body"><ToolExpandedBody tool={tool} conversationId={conversationId} /></div> : null}
        </div>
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
    <div {...(outlineCardId !== undefined ? { 'data-outline-card-id': outlineCardId } : {})}>
      {replaceRow ? view : (
        <>
          <TimelineRow
            title={tool.toolName}
            icon={toolStatusIcon(tool)}
            spinning={tool.status === 'running'}
            error={rowFailed}
            summary={toolSummaryText(tool.toolName, tool.input)}
            disclosure={disclosure}
            status={
              !rowFailed && stats ? (
                <span className="trace-row-stats" title={stats.title}>
                  {stats.removeCount !== undefined ? <span className="trace-row-stats-remove">−{stats.removeCount}</span> : null}
                  {stats.addCount !== undefined ? <span className="trace-row-stats-add">+{stats.addCount}</span> : null}
                  {stats.text !== undefined ? <span>{stats.text}</span> : null}
                </span>
              ) : settledStatus ? <Badge tone={rowFailed ? 'err' : 'neutral'}>{settledStatus}</Badge> : undefined
            }
            trailing={elapsed}
          />
          {view !== null ? <div className="trace-toolview">{view}</div> : null}
        </>
      )}
      <div id={ioPanelId} hidden={!open}>
        {open ? (
          <div className="trace-expanded-body">
            {replaceRow ? <ToolIoBody tool={tool} conversationId={conversationId} />
              : toolView ? <ToolRawBody tool={tool} conversationId={conversationId} />
              : <ToolExpandedBody tool={tool} conversationId={conversationId} />}
          </div>
        ) : null}
      </div>
    </div>
  )
})

function RepeatedToolRunRow({ node, conversationId }: { node: Extract<StepGroupNode, { kind: 'tool-run' }>; conversationId: number }): ReactNode {
  const { t } = useWebLocale()
  const { summary, toolName, tools } = node
  const hasError = summary.errorCount > 0
  const hasRunning = summary.runningCount > 0
  const bodyId = useId()
  const { open, toggle } = useDisclosureOverride({ active: hasRunning, defaultOpen: hasRunning })
  const effectiveMs = summary.wallDurationMs ?? summary.cumulativeDurationMs

  return (
    <div className="trace-group trace-repeat-run">
      <TimelineRow
        title={toolName}
        icon={hasRunning ? 'loader' : hasError ? 'x' : 'check'}
        spinning={hasRunning}
        error={!open && hasError}
        badges={<span className="trace-repeat-count">{`×${tools.length}`}</span>}
        summary={summary.targetsPreview || undefined}
        disclosure={{ open, controls: bodyId, label: t('conv.exec.repeatRunToggle', { name: toolName, count: tools.length }), onToggle: toggle }}
        tooltip={buildCollectionTimingTooltip(summary, t)}
        status={
          !open && hasError ? <Badge tone="err">{t('conv.thinking.errorCount', { count: summary.errorCount })}</Badge>
            : !open && !hasRunning ? renderDiffStatsBadge(summary.diffAddedLines, summary.diffRemovedLines, t('conv.stats.appliedDiff')) : undefined
        }
        trailing={!hasRunning && effectiveMs && effectiveMs > 0 ? formatDurationMs(effectiveMs) : undefined}
      />
      <div id={bodyId} hidden={!open}>
        {open ? <div className="trace-group-steps">{tools.map((tool) => <TraceRow key={tool.key} tool={tool} conversationId={conversationId} defaultOpen={false} />)}</div> : null}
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
  const hasError = summary.errorCount > 0
  const { open, toggle, setOverride } = useDisclosureOverride({ active: hasActive, defaultOpen: hasActive || hasError, errorCount: summary.errorCount })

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
  const effectiveMs = summary.wallDurationMs ?? summary.cumulativeDurationMs
  const lightTone: StatusLightTone = hasActive ? 'working' : hasError ? 'failed' : 'done'
  const lightLabel = hasActive ? t('conv.exec.runningOnlyCount', { running: runningCount }) : t(hasError ? 'conv.tool.statusFailed' : 'conv.tool.statusCompleted')

  return (
    <div ref={rootRef} className="trace-group trace-subtask-batch">
      <TimelineRow
        title={title}
        icon={hasActive ? 'loader' : isSubagent ? 'bot' : 'network'}
        spinning={hasActive}
        error={!open && hasError}
        summary={summary.targetsPreview || undefined}
        disclosure={{ open, controls: bodyId, label: t('conv.exec.batchToggle', { title }), onToggle: toggle }}
        tooltip={buildCollectionTimingTooltip(summary, t)}
        status={
          !open && hasError ? <Badge tone="err">{t('conv.thinking.errorCount', { count: summary.errorCount })}</Badge>
            : hasActive ? undefined
            : <Badge tone={hasError ? 'err' : 'ok'} mono>{`${settledDone}/${tools.length}`}</Badge>
        }
        statusLight={<StatusLight tone={lightTone} label={lightLabel} />}
        trailing={!hasActive && effectiveMs && effectiveMs > 0 ? formatDurationMs(effectiveMs) : undefined}
      />
      <div id={bodyId} hidden={!open}>
        <div className="trace-group-steps">
          {tools.map((tool) => <TraceRow key={tool.key} tool={tool} conversationId={conversationId} defaultOpen={tool.isError || tool.status === 'error'} />)}
        </div>
      </div>
    </div>
  )
})

export const StepGroup = memo(function StepGroup({
  steps,
  active,
  conversationId,
  shortcutToggle,
  showShortcutHint = false,
}: {
  steps: FoldableStep[]
  active: boolean
  conversationId: number
  shortcutToggle?: ProcessShortcutCommand
  showShortcutHint?: boolean
}) {
  const first = steps[0]
  if (steps.length === 1 && first?.kind === 'thinking' && first.thinking.responseDurationMs === undefined) {
    return <ThinkingRow text={first.thinking.text} active={first.thinking.active === true} conversationId={conversationId} shortcutToggle={shortcutToggle} isRootProcessToggle showShortcutHint={showShortcutHint} />
  }
  return <MultiStepGroup steps={steps} active={active} conversationId={conversationId} shortcutToggle={shortcutToggle} showShortcutHint={showShortcutHint} />
})

function MultiStepGroup({ steps, active, conversationId, shortcutToggle, showShortcutHint = false }: {
  steps: FoldableStep[]
  active: boolean
  conversationId: number
  shortcutToggle?: ProcessShortcutCommand
  showShortcutHint?: boolean
}) {
  const { t } = useWebLocale()
  const desc = useMemo(() => describeStepGroup(steps, active, t), [steps, active, t])
  const nodes = useMemo(() => buildStepGroupNodes(steps), [steps])
  const flatten = shouldFlattenSingleToolRun(nodes)
  const summary = desc.stepSummary
  const hasError = summary.errorCount > 0
  const bodyId = useId()
  const { open, toggle, openedByCurrentShortcut } = useDisclosureOverride({ active, defaultOpen: active, shortcutToggle })
  const showErrorBadge = !open && hasError
  const durationMs = (summary.modelDurationMs ?? 0) + (summary.toolWallDurationMs ?? summary.toolDurationMs ?? 0)

  return (
    <div className="trace-group">
      <TimelineRow
        title={desc.title}
        icon={active ? 'loader' : undefined}
        spinning={active}
        error={showErrorBadge}
        summary={!open || active ? desc.summaryText : undefined}
        disclosure={{ open, controls: bodyId, label: desc.title, onToggle: toggle }}
        data-process-toggle="root"
        tooltip={buildStepTimingTooltip(summary, showShortcutHint ? t('conv.thinking.toggleShortcutHint') : undefined, t)}
        status={
          showErrorBadge ? <Badge tone="err">{t('conv.thinking.errorCount', { count: summary.errorCount })}</Badge>
            : !open && !active && !hasError ? renderDiffStatsBadge(desc.toolSummary.diffAddedLines, desc.toolSummary.diffRemovedLines, t('conv.stats.appliedDiff')) : undefined
        }
        trailing={!active && durationMs > 0 ? formatDurationMs(durationMs) : undefined}
      />
      <div id={bodyId} hidden={!open}>
        {open ? (
          <div className="trace-group-steps">
            {flatten
              ? steps.map((step, idx) =>
                  step.kind === 'tool'
                    ? <TraceRow key={step.tool.key} tool={step.tool} conversationId={conversationId} defaultOpen={false} />
                    : <ThinkingRow key={`think:${idx}`} text={step.thinking.text} active={step.thinking.active} conversationId={conversationId} defaultOpen={openedByCurrentShortcut} shortcutToggle={shortcutToggle} />,
                )
              : nodes.map((node, idx) =>
                  node.kind === 'thinking'
                    ? <ThinkingRow key={`think:${idx}`} text={node.thinking.text} active={node.thinking.active} conversationId={conversationId} defaultOpen={openedByCurrentShortcut} shortcutToggle={shortcutToggle} />
                    : node.kind === 'tool-run'
                      ? <RepeatedToolRunRow key={node.key} node={node} conversationId={conversationId} />
                      : <TraceRow key={node.key} tool={node.tool} conversationId={conversationId} defaultOpen={false} />,
                )}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function ThinkingRow({
  text,
  conversationId,
  active = false,
  defaultOpen = false,
  shortcutToggle,
  isRootProcessToggle = false,
  showShortcutHint = false,
}: {
  text: string
  conversationId?: number
  active?: boolean
  defaultOpen?: boolean
  shortcutToggle?: ProcessShortcutCommand
  isRootProcessToggle?: boolean
  showShortcutHint?: boolean
}) {
  const bodyId = useId()
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const { t } = useWebLocale()
  const { open, toggle } = useDisclosureOverride({ active, defaultOpen: active || defaultOpen, shortcutToggle })

  useEffect(() => { if (open && active) stickToBottomRef.current = true }, [open, active])
  useEffect(() => {
    if (open && active && stickToBottomRef.current && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight
  }, [text, open, active])

  const label = active ? t('conv.thinking.activeLabel') : t('conv.thinking.label')
  const toggleLabel = t(open ? 'conv.thinking.collapseThinking' : 'conv.thinking.expandThinking')

  return (
    <div className="trace-group">
      <TimelineRow
        title={label}
        icon={active ? 'loader' : undefined}
        spinning={active}
        disclosure={{ open, controls: bodyId, label: toggleLabel, onToggle: toggle }}
        tooltip={isRootProcessToggle && showShortcutHint ? `${toggleLabel} (Ctrl+O)` : undefined}
        data-process-toggle={isRootProcessToggle ? 'root' : undefined}
      />
      <div id={bodyId} hidden={!open}>
        {open ? (
          <div
            ref={bodyRef}
            tabIndex={0}
            role="region"
            aria-label={label}
            className="trace-expanded-body selectable thinking-expanded-body"
            onScroll={() => {
              const el = bodyRef.current
              if (el) stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
            }}
          >
            <MarkdownView text={text} conversationId={conversationId} streaming={active} />
          </div>
        ) : null}
      </div>
    </div>
  )
}
