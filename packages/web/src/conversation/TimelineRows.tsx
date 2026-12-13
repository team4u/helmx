import { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ToolViewSpec } from '@helmx/protocol/browser'
import { Badge, StatusLight, TimelineRow, type BadgeTone, type StatusLightTone } from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import { PluginUiView } from '../ui/PluginUiView.js'
import { ToolExpandedBody, ToolIoBody, ToolRawBody } from './ToolExpandedBody.js'
import { MarkdownView } from './MarkdownView.js'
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
  type StepGroupNode,
  type ToolCollectionSummary,
} from './tool-execution-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatStopwatchMs } from '../lib/format.js'

// ---------------------------------------------------------------------------
// 工具单行轨迹 / 重复工具折叠 / 并行子任务组 / 思考折叠组
// ---------------------------------------------------------------------------

/**
 * 运行中工具的实时已耗时秒表：起点为派发该调用的响应结束时刻（消息 timestamp+durationMs，
 * 见 timeline-model appendEntry），复用全局共享 1Hz 定时器（useSharedNowMs，无每行独立
 * interval）与整秒单调格式化（formatStopwatchMs，无 `.0s` 抖动），工具落定随行卸载。
 * 时钟源通过 PluginClientHostPort.getServerNow 接入 Hub 校准时钟域。
 */
function RunningElapsed({ startedAt }: { startedAt: number }): ReactNode {
  const nowMs = useSharedNowMs(true)
  if (nowMs === undefined) return null
  return <span className="tabular-nums">{formatStopwatchMs(Math.max(0, nowMs - startedAt))}</span>
}

function askTraceOutcome(outcome: AskUserToolOutcome, t: WebMessageTranslator): { label: string; tone: BadgeTone } {
  switch (outcome) {
    case 'answered':
      return { label: t('conv.ask.replied'), tone: 'ok' }
    case 'cancelled':
      return { label: t('conv.ask.skipped'), tone: 'neutral' }
    case 'superseded':
      return { label: t('conv.ask.outcomeSuperseded'), tone: 'neutral' }
    case 'error':
      return { label: t('conv.ask.outcomeError'), tone: 'err' }
  }
}

function renderDiffStatsBadge(
  addedLines: number | undefined,
  removedLines: number | undefined,
  title: string,
): ReactNode {
  if (addedLines === undefined && removedLines === undefined) return undefined
  return (
    <span className="trace-row-stats" title={title}>
      {removedLines !== undefined && removedLines > 0 ? <span className="trace-row-stats-remove">−{removedLines}</span> : null}
      {addedLines !== undefined && addedLines > 0 ? <span className="trace-row-stats-add">+{addedLines}</span> : null}
    </span>
  )
}

function buildStepTimingTooltip(
  summary: Pick<StepGroupSummary, 'modelDurationMs' | 'toolDurationMs' | 'toolWallDurationMs'>,
  shortcutHint: string | undefined,
  t: WebMessageTranslator,
): string | undefined {
  const effectiveToolMs = summary.toolWallDurationMs ?? summary.toolDurationMs
  const hasToolOverlap =
    summary.toolWallDurationMs !== undefined &&
    summary.toolDurationMs !== undefined &&
    summary.toolDurationMs > summary.toolWallDurationMs
  const timeDetails = [
    summary.modelDurationMs !== undefined
      ? t('conv.thinking.modelTime', { duration: formatDurationMs(summary.modelDurationMs) })
      : undefined,
    hasToolOverlap
      ? t('conv.thinking.toolsWallWithCumulative', {
          wall: formatDurationMs(summary.toolWallDurationMs),
          cumulative: formatDurationMs(summary.toolDurationMs),
        })
      : effectiveToolMs !== undefined
        ? t('conv.thinking.toolsTime', { duration: formatDurationMs(effectiveToolMs) })
        : undefined,
    summary.toolWallDurationMs === undefined && summary.toolDurationMs !== undefined
      ? t('conv.thinking.totalTimeTitle')
      : undefined,
  ]
    .filter(Boolean)
    .join('\n')

  if (timeDetails !== '' && shortcutHint !== undefined) return `${timeDetails}\n${shortcutHint}`
  if (timeDetails !== '') return timeDetails
  return shortcutHint
}

function buildCollectionTimingTooltip(
  summary: Pick<ToolCollectionSummary, 'cumulativeDurationMs' | 'wallDurationMs'>,
  t: WebMessageTranslator,
): string | undefined {
  if (
    summary.wallDurationMs !== undefined &&
    summary.cumulativeDurationMs !== undefined &&
    summary.cumulativeDurationMs > summary.wallDurationMs
  ) {
    return t('conv.exec.parallelTimeHint', {
      wall: formatDurationMs(summary.wallDurationMs),
      cumulative: formatDurationMs(summary.cumulativeDurationMs),
    })
  }
  if (summary.wallDurationMs === undefined && summary.cumulativeDurationMs !== undefined) {
    return t('conv.thinking.totalTimeTitle')
  }
  return undefined
}

export const TraceRow = memo(function TraceRow({
  tool,
  conversationId,
  defaultOpen,
}: {
  tool: ToolTrace
  conversationId: number
  defaultOpen: boolean
}) {
  const rowFailed = Boolean(tool.isError) || tool.status === 'error'
  const effectiveDefaultOpen = defaultOpen || rowFailed
  const [userOverride, setUserOverride] = useState<boolean | null>(null)
  const [prevFailed, setPrevFailed] = useState(rowFailed)
  if (prevFailed !== rowFailed) {
    setPrevFailed(rowFailed)
    if (rowFailed) setUserOverride(null)
  }
  const open = userOverride ?? effectiveDefaultOpen
  const ioPanelId = useId()
  const { t } = useWebLocale()

  const toolView = tool.toolView
  const isAskUserRow = toolView === undefined && tool.toolName === 'ask_user'
  const askMeta = useMemo(
    () => (isAskUserRow ? parseAskUserToolMeta(tool.presentationMeta) : undefined),
    [isAskUserRow, tool.presentationMeta],
  )

  // 右侧只放事实耗时（运行中为实时秒表；落定后为累计耗时）。失败 / 完成是状态语义，
  // 进状态区而非耗时区；响应缺少 durationMs 等无法诚实锚定起点的场景耗时区留空，不编造。
  const elapsed: ReactNode =
    tool.status === 'running'
      ? tool.startedAt !== undefined
        ? <RunningElapsed startedAt={tool.startedAt} />
        : undefined
      : tool.durationMs !== undefined
        ? formatDurationMs(tool.durationMs)
        : undefined
  const settledStatus =
    tool.status === 'running' || elapsed !== undefined
      ? undefined
      : rowFailed
        ? t('conv.tool.statusFailed')
        : tool.status === 'done'
          ? t('conv.tool.statusCompleted')
          : undefined
  const rowIcon = toolStatusIcon(tool)

  // 单行极简统计（edit +N −N / write 行数）：只报事实，运行态不伪称成功。
  const stats = useMemo(() => toolRowStats(tool, t), [tool, t])

  const toolViewSpec = toolView !== undefined ? (toolView.spec as ToolViewSpec) : undefined
  const replaceRow = toolViewSpec?.replaceRow === true
  const outlineCardId = toolView !== undefined && toolViewSpec?.foldable !== true ? tool.key : undefined
  const disclosure = {
    open,
    controls: ioPanelId,
    label: open
      ? t('conv.tool.hideIoAria', { name: tool.toolName })
      : t('conv.tool.showIoAria', { name: tool.toolName }),
    onToggle: () => setUserOverride(!open),
  }
  const view = toolView !== undefined ? (
    <PluginUiView
      pluginId={toolView.pluginId}
      spec={toolView.spec}
      conversationId={conversationId}
      label={t('conv.tool.viewLabel', { name: tool.toolName })}
      slotProps={{ ...buildToolViewProps(tool, conversationId), ...(replaceRow ? { disclosure } : {}) }}
    />
  ) : null

  if (isAskUserRow) {
    const isRunning = tool.status === 'running'
    const askFailed = rowFailed || askMeta?.outcome === 'error'
    const askSummary = formatAskUserInlineSummary(askMeta, toolSummaryText(tool.toolName, tool.input))
    const askIcon = isRunning
      ? 'loader'
      : askFailed
        ? 'alert-triangle'
        : askMeta?.outcome === 'answered'
          ? 'check'
          : 'message-circle'
    const outcome = !isRunning && askMeta !== undefined ? askTraceOutcome(askMeta.outcome, t) : undefined
    const outcomeBadge = outcome !== undefined ? <Badge tone={outcome.tone}>{outcome.label}</Badge> : undefined
    const title = t('conv.ask.questionRowTitle')
    return (
      <div>
        <TimelineRow
          title={title}
          icon={askIcon}
          spinning={isRunning}
          error={askFailed}
          summary={askSummary}
          disclosure={{ ...disclosure, label: title }}
          status={
            isRunning ? (
              <Badge tone="accent">{t('composer.ask.awaitingQuestion')}</Badge>
            ) : outcomeBadge ?? (settledStatus !== undefined ? <Badge tone="neutral">{settledStatus}</Badge> : undefined)
          }
          trailing={elapsed}
        />
        <div id={ioPanelId} hidden={!open}>
          {open ? <div className="trace-expanded-body"><ToolExpandedBody tool={tool} conversationId={conversationId} /></div> : null}
        </div>
      </div>
    )
  }

  return (
    <div {...(outlineCardId !== undefined ? { 'data-outline-card-id': outlineCardId } : {})}>
      {replaceRow ? view : (
        <>
          <TimelineRow
            title={tool.toolName}
            icon={rowIcon}
            spinning={tool.status === 'running'}
            error={rowFailed}
            summary={toolSummaryText(tool.toolName, tool.input)}
            disclosure={disclosure}
            status={
              stats !== undefined ? (
                <span className="trace-row-stats" title={stats.title}>
                  {stats.removeCount !== undefined ? <span className="trace-row-stats-remove">−{stats.removeCount}</span> : null}
                  {stats.addCount !== undefined ? <span className="trace-row-stats-add">+{stats.addCount}</span> : null}
                  {stats.text !== undefined ? <span>{stats.text}</span> : null}
                </span>
              ) : settledStatus !== undefined ? (
                <Badge tone={rowFailed ? 'err' : 'neutral'}>{settledStatus}</Badge>
              ) : undefined
            }
            trailing={elapsed}
          />
          {view !== null ? <div className="trace-toolview">{view}</div> : null}
        </>
      )}
      <div id={ioPanelId} hidden={!open}>
        {open ? (
          <div className="trace-expanded-body">
            {replaceRow ? <ToolIoBody tool={tool} conversationId={conversationId} /> : toolView !== undefined
              ? <ToolRawBody tool={tool} conversationId={conversationId} />
              : <ToolExpandedBody tool={tool} conversationId={conversationId} />}
          </div>
        ) : null}
      </div>
    </div>
  )
})

function RepeatedToolRunRow({
  node,
  conversationId,
}: {
  node: Extract<StepGroupNode, { kind: 'tool-run' }>
  conversationId: number
}): ReactNode {
  const { t } = useWebLocale()
  const { summary, toolName, tools } = node
  const hasError = summary.errorCount > 0
  const hasRunning = summary.runningCount > 0
  const [userOverride, setUserOverride] = useState<boolean | null>(null)
  const [prevHasRunning, setPrevHasRunning] = useState(hasRunning)
  const [prevErrorCount, setPrevErrorCount] = useState(summary.errorCount)
  const bodyId = useId()

  if (prevHasRunning !== hasRunning) {
    setPrevHasRunning(hasRunning)
    if (!hasRunning && !hasError && userOverride === false) {
      setUserOverride(null)
    }
  }
  if (summary.errorCount > prevErrorCount) {
    setPrevErrorCount(summary.errorCount)
    setUserOverride(null)
  } else if (summary.errorCount !== prevErrorCount) {
    setPrevErrorCount(summary.errorCount)
  }

  const open = userOverride ?? (hasError || hasRunning)
  const effectiveDurationMs = summary.wallDurationMs ?? summary.cumulativeDurationMs
  const showDuration = !hasRunning && effectiveDurationMs !== undefined && effectiveDurationMs > 0
  const tooltip = buildCollectionTimingTooltip(summary, t)
  const toggleLabel = t('conv.exec.repeatRunToggle', { name: toolName, count: tools.length })

  return (
    <div className="trace-group trace-repeat-run">
      <TimelineRow
        title={toolName}
        icon={hasRunning ? 'loader' : hasError ? 'x' : 'check'}
        spinning={hasRunning}
        error={!open && hasError}
        badges={
          <>
            <Badge tone="neutral" mono>{`×${tools.length}`}</Badge>
            {summary.isParallel ? <Badge tone="neutral">{t('conv.exec.parallel')}</Badge> : null}
          </>
        }
        summary={summary.targetsPreview !== '' ? summary.targetsPreview : undefined}
        disclosure={{
          open,
          controls: bodyId,
          label: toggleLabel,
          onToggle: () => setUserOverride(!open),
        }}
        tooltip={tooltip}
        status={
          !open && hasError ? (
            <Badge tone="err">{t('conv.thinking.errorCount', { count: summary.errorCount })}</Badge>
          ) : hasRunning ? (
            <Badge tone="accent" mono>{`${summary.doneCount}/${tools.length}`}</Badge>
          ) : !open ? (
            renderDiffStatsBadge(summary.diffAddedLines, summary.diffRemovedLines, t('conv.stats.appliedDiff'))
          ) : undefined
        }
        trailing={showDuration ? formatDurationMs(effectiveDurationMs) : undefined}
      />
      <div id={bodyId} hidden={!open}>
        {open ? (
          <div className="trace-group-steps">
            {tools.map((tool) => (
              <TraceRow
                key={tool.key}
                tool={tool}
                conversationId={conversationId}
                defaultOpen={tool.isError || tool.status === 'error'}
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export const SubtaskBatchGroup = memo(function SubtaskBatchGroup({
  tools,
  summary,
  conversationId,
  activeToolCallIds,
}: {
  tools: ReadonlyArray<ToolTrace>
  summary: ToolCollectionSummary
  conversationId: number
  activeToolCallIds?: ReadonlySet<string>
}): ReactNode {
  const { t } = useWebLocale()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const bodyId = useId()

  const effectiveRunningCount = useMemo(() => {
    if (activeToolCallIds === undefined || activeToolCallIds.size === 0) return summary.runningCount
    let count = 0
    for (const tool of tools) {
      if (tool.status === 'running' || (tool.callId !== undefined && activeToolCallIds.has(tool.callId))) {
        count += 1
      }
    }
    return count
  }, [tools, summary.runningCount, activeToolCallIds])

  const hasActive = effectiveRunningCount > 0
  const hasError = summary.errorCount > 0
  const [userOverride, setUserOverride] = useState<boolean | null>(null)
  const [prevActive, setPrevActive] = useState(hasActive)
  const [prevErrorCount, setPrevErrorCount] = useState(summary.errorCount)

  if (prevActive !== hasActive) {
    setPrevActive(hasActive)
    if (!hasActive && !hasError && userOverride === false) {
      setUserOverride(null)
    }
  }
  if (summary.errorCount > prevErrorCount) {
    setPrevErrorCount(summary.errorCount)
    setUserOverride(null)
  } else if (summary.errorCount !== prevErrorCount) {
    setPrevErrorCount(summary.errorCount)
  }

  const open = userOverride ?? (hasActive || hasError)

  useEffect(() => {
    const el = rootRef.current
    if (el === null) return
    const onReveal = (ev: Event): void => {
      if (!(ev instanceof CustomEvent)) return
      const cardId = (ev.detail as { cardId?: unknown } | null)?.cardId
      if (typeof cardId !== 'string') return
      if (tools.some((tool) => tool.key === cardId)) {
        setUserOverride(true)
      }
    }
    el.addEventListener('helmx:reveal-outline-card', onReveal)
    return () => el.removeEventListener('helmx:reveal-outline-card', onReveal)
  }, [tools])

  const allSubagents = tools.every((tool) => tool.toolName === 'subagent' || tool.toolName === 'SubagentWorkflow')
  const allSwarm = !allSubagents && tools.every((tool) => tool.toolName.startsWith('swarm_'))
  const isEffectiveParallel = summary.isParallel || effectiveRunningCount >= 2
  const title = allSubagents
    ? t(isEffectiveParallel ? 'conv.exec.subtasksParallelTitle' : 'conv.exec.subtasksTitle', { count: tools.length })
    : allSwarm
      ? t('conv.exec.swarmTasksTitle', { count: tools.length })
      : t('conv.exec.toolTasksTitle', { count: tools.length })

  const settledDoneCount = Math.max(
    0,
    tools.filter((tool) => tool.status === 'done' && !tool.isError && !(tool.callId && activeToolCallIds?.has(tool.callId))).length,
  )
  const effectiveDurationMs = summary.wallDurationMs ?? summary.cumulativeDurationMs
  const showTime = !hasActive && effectiveDurationMs !== undefined && effectiveDurationMs > 0
  const tooltip = buildCollectionTimingTooltip(summary, t)
  const lightStatus: StatusLightTone = hasActive ? 'working' : hasError ? 'failed' : 'done'
  const lightLabel = hasActive
    ? t('conv.exec.runningOnlyCount', { running: effectiveRunningCount })
    : hasError
      ? t('conv.tool.statusFailed')
      : t('conv.tool.statusCompleted')

  return (
    <div ref={rootRef} className="trace-group trace-subtask-batch">
      <TimelineRow
        title={title}
        icon={hasActive ? 'loader' : allSwarm ? 'network' : 'bot'}
        spinning={hasActive}
        error={!open && hasError}
        badges={isEffectiveParallel ? <Badge tone="neutral">{t('conv.exec.parallel')}</Badge> : undefined}
        summary={summary.targetsPreview !== '' ? summary.targetsPreview : undefined}
        disclosure={{
          open,
          controls: bodyId,
          label: t('conv.exec.batchToggle', { title }),
          onToggle: () => setUserOverride(!open),
        }}
        tooltip={tooltip}
        status={
          hasActive ? (
            <>
              <Badge tone="accent" mono>{`${settledDoneCount}/${tools.length}`}</Badge>
              {!open && hasError ? <Badge tone="err">{t('conv.thinking.errorCount', { count: summary.errorCount })}</Badge> : null}
            </>
          ) : !open && hasError ? (
            <Badge tone="err">{t('conv.thinking.errorCount', { count: summary.errorCount })}</Badge>
          ) : (
            <Badge tone="ok" mono>{`${settledDoneCount}/${tools.length}`}</Badge>
          )
        }
        statusLight={<StatusLight tone={lightStatus} label={lightLabel} />}
        trailing={showTime ? formatDurationMs(effectiveDurationMs) : undefined}
      />
      {/* Keep child toolViews mounted when collapsed so ToolActivityContext and outline anchors stay reachable. */}
      <div id={bodyId} hidden={!open}>
        <div className="trace-group-steps">
          {tools.map((tool) => (
            <TraceRow
              key={tool.key}
              tool={tool}
              conversationId={conversationId}
              defaultOpen={tool.isError || tool.status === 'error'}
            />
          ))}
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
  const firstStep = steps[0]
  if (
    steps.length === 1 &&
    firstStep !== undefined &&
    firstStep.kind === 'thinking' &&
    firstStep.thinking.responseDurationMs === undefined
  ) {
    return (
      <ThinkingRow
        text={firstStep.thinking.text}
        active={firstStep.thinking.active === true}
        conversationId={conversationId}
        shortcutToggle={shortcutToggle}
        isRootProcessToggle
        showShortcutHint={showShortcutHint}
      />
    )
  }

  return (
    <MultiStepGroup
      steps={steps}
      active={active}
      conversationId={conversationId}
      shortcutToggle={shortcutToggle}
      showShortcutHint={showShortcutHint}
    />
  )
})

function MultiStepGroup({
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
  const { t } = useWebLocale()
  const description = useMemo(() => describeStepGroup(steps, active, t), [steps, active, t])
  const nodes = useMemo(() => buildStepGroupNodes(steps), [steps])
  const flattenSingleRun = shouldFlattenSingleToolRun(nodes)
  const summary = description.stepSummary
  const hasError = summary.errorCount > 0

  const [userOverride, setUserOverride] = useState<boolean | null>(null)
  const [prevActive, setPrevActive] = useState(active)
  const [prevErrorCount, setPrevErrorCount] = useState(summary.errorCount)
  const [prevShortcutSeq, setPrevShortcutSeq] = useState<number | undefined>(shortcutToggle?.seq)
  const bodyId = useId()
  const [shortcutExpandSeq, setShortcutExpandSeq] = useState<number | null>(null)

  if (prevActive !== active) {
    setPrevActive(active)
    if (!active && !hasError && userOverride === false) {
      setUserOverride(null)
    }
  }
  if (summary.errorCount > prevErrorCount) {
    setPrevErrorCount(summary.errorCount)
    setUserOverride(null)
  } else if (summary.errorCount !== prevErrorCount) {
    setPrevErrorCount(summary.errorCount)
  }
  if (shortcutToggle !== undefined && shortcutToggle.seq !== prevShortcutSeq) {
    setPrevShortcutSeq(shortcutToggle.seq)
    setUserOverride(shortcutToggle.open)
    setShortcutExpandSeq(shortcutToggle.open ? shortcutToggle.seq : null)
  }

  const open = userOverride ?? (active || hasError)
  const openedByCurrentShortcut =
    shortcutToggle !== undefined &&
    shortcutToggle.open &&
    shortcutExpandSeq === shortcutToggle.seq

  const showErrorBadge = !open && hasError
  const effectiveToolMs = summary.toolWallDurationMs ?? summary.toolDurationMs
  const durationMs = (summary.modelDurationMs ?? 0) + (effectiveToolMs ?? 0)
  const showTime = !active && durationMs > 0
  const shortcutHint = showShortcutHint ? t('conv.thinking.toggleShortcutHint') : undefined
  const rowTooltip = buildStepTimingTooltip(summary, shortcutHint, t)

  const progressOrStatsBadge = showErrorBadge ? (
    <Badge tone="err">{t('conv.thinking.errorCount', { count: summary.errorCount })}</Badge>
  ) : active && summary.toolCount > 0 && !hasError ? (
    description.hasKnownBatchTotal ? (
      <Badge tone="accent" mono>{`${description.toolSummary.doneCount}/${description.toolSummary.totalCount}`}</Badge>
    ) : description.toolSummary.doneCount > 0 && summary.runningCount > 0 ? (
      <Badge tone="accent" mono>{t('conv.exec.doneRunningCount', { done: description.toolSummary.doneCount, running: summary.runningCount })}</Badge>
    ) : summary.runningCount > 0 ? (
      <Badge tone="accent" mono>{t('conv.exec.runningOnlyCount', { running: summary.runningCount })}</Badge>
    ) : undefined
  ) : !open && !active && !hasError ? (
    renderDiffStatsBadge(
      description.toolSummary.diffAddedLines,
      description.toolSummary.diffRemovedLines,
      t('conv.stats.appliedDiff'),
    )
  ) : undefined

  return (
    <div className="trace-group">
      <TimelineRow
        title={description.title}
        icon={active ? 'loader' : undefined}
        spinning={active}
        error={showErrorBadge}
        badges={
          description.toolSummary.isParallel && !description.hasOnlyThinking
            ? <Badge tone="neutral">{t('conv.exec.parallel')}</Badge>
            : undefined
        }
        summary={!open || active ? description.summaryText : undefined}
        disclosure={{
          open,
          controls: bodyId,
          label: description.title,
          onToggle: () => {
            setShortcutExpandSeq(null)
            setUserOverride(!open)
          },
        }}
        data-process-toggle="root"
        tooltip={rowTooltip}
        status={progressOrStatsBadge}
        trailing={showTime ? formatDurationMs(durationMs) : undefined}
      />
      <div id={bodyId} hidden={!open}>
        {open ? (
          <div className="trace-group-steps">
            {flattenSingleRun
              ? steps.map((step, idx) =>
                  step.kind === 'tool' ? (
                    <TraceRow
                      key={step.tool.key}
                      tool={step.tool}
                      conversationId={conversationId}
                      defaultOpen={step.tool.isError || step.tool.status === 'error'}
                    />
                  ) : (
                    <ThinkingRow
                      key={`think:${idx}`}
                      text={step.thinking.text}
                      active={step.thinking.active}
                      conversationId={conversationId}
                      defaultOpen={openedByCurrentShortcut}
                      shortcutToggle={shortcutToggle}
                    />
                  ),
                )
              : nodes.map((node, idx) => {
                  if (node.kind === 'thinking') {
                    return (
                      <ThinkingRow
                        key={`think:${idx}`}
                        text={node.thinking.text}
                        active={node.thinking.active}
                        conversationId={conversationId}
                        defaultOpen={openedByCurrentShortcut}
                        shortcutToggle={shortcutToggle}
                      />
                    )
                  }
                  if (node.kind === 'tool-run') {
                    return <RepeatedToolRunRow key={node.key} node={node} conversationId={conversationId} />
                  }
                  return (
                    <TraceRow
                      key={node.key}
                      tool={node.tool}
                      conversationId={conversationId}
                      defaultOpen={node.tool.isError || node.tool.status === 'error'}
                    />
                  )
                })}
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
  const [userOverride, setUserOverride] = useState<boolean | null>(null)
  const [prevActive, setPrevActive] = useState(active)
  const [prevShortcutSeq, setPrevShortcutSeq] = useState<number | undefined>(shortcutToggle?.seq)
  const bodyId = useId()
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const { t } = useWebLocale()
  if (prevActive !== active) {
    setPrevActive(active)
    if (!active && userOverride === false) {
      setUserOverride(null)
    }
  }
  if (shortcutToggle !== undefined && shortcutToggle.seq !== prevShortcutSeq) {
    setPrevShortcutSeq(shortcutToggle.seq)
    setUserOverride(shortcutToggle.open)
  }
  const open = userOverride ?? (active || defaultOpen)

  useEffect(() => {
    if (open && active) {
      stickToBottomRef.current = true
    }
  }, [open, active])

  useEffect(() => {
    if (!open || !active || !stickToBottomRef.current) return
    const el = bodyRef.current
    if (el !== null) {
      el.scrollTop = el.scrollHeight
    }
  }, [text, open, active])

  const toggleLabel = open ? t('conv.thinking.collapseThinking') : t('conv.thinking.expandThinking')

  return (
    <div className="trace-group">
      <TimelineRow
        title={active ? t('conv.thinking.activeLabel') : t('conv.thinking.label')}
        icon={active ? 'loader' : undefined}
        spinning={active}
        disclosure={{
          open,
          controls: bodyId,
          label: toggleLabel,
          onToggle: () => setUserOverride(!open),
        }}
        tooltip={isRootProcessToggle && showShortcutHint ? `${toggleLabel} (Ctrl+O)` : undefined}
        data-process-toggle={isRootProcessToggle ? 'root' : undefined}
      />
      <div id={bodyId} hidden={!open}>
        {open ? <div
          ref={bodyRef}
          tabIndex={0}
          role="region"
          aria-label={active ? t('conv.thinking.activeLabel') : t('conv.thinking.label')}
          className="trace-expanded-body selectable thinking-expanded-body"
          onScroll={() => {
            const el = bodyRef.current
            if (el === null) return
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
          }}
        >
          {/* Active thinking blocks are live text still growing; static thinking never uses the streaming path */}
          <MarkdownView text={text} conversationId={conversationId} streaming={active} />
        </div> : null}
      </div>
    </div>
  )
}
