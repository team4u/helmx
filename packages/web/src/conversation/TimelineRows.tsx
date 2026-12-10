import { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ToolViewSpec } from '@helmx/protocol/browser'
import { Badge, TimelineRow, type BadgeTone } from '@helmx/ui'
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
  summarizeStepGroup,
  toolRowStats,
  type AskUserToolOutcome,
} from './tool-body-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatStopwatchMs } from '../lib/format.js'

// ---------------------------------------------------------------------------
// 工具单行轨迹 / 思考折叠组（ConversationTimeline 的行级渲染单元）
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

export const TraceRow = memo(function TraceRow({
  tool,
  conversationId,
  defaultOpen,
}: {
  tool: ToolTrace
  conversationId: number
  defaultOpen: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const ioPanelId = useId()
  const { t } = useWebLocale()

  const toolView = tool.toolView
  const isAskUserRow = toolView === undefined && tool.toolName === 'ask_user'
  const askMeta = useMemo(
    () => (isAskUserRow ? parseAskUserToolMeta(tool.presentationMeta) : undefined),
    [isAskUserRow, tool.presentationMeta],
  )

  const rowFailed = Boolean(tool.isError)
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
    onToggle: () => setOpen((value) => !value),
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
  const [userOverride, setUserOverride] = useState<boolean | null>(null)
  const [prevActive, setPrevActive] = useState(active)
  const [prevShortcutSeq, setPrevShortcutSeq] = useState<number | undefined>(shortcutToggle?.seq)
  const bodyId = useId()
  const [shortcutExpandSeq, setShortcutExpandSeq] = useState<number | null>(null)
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
    setShortcutExpandSeq(shortcutToggle.open ? shortcutToggle.seq : null)
  }
  const open = userOverride ?? active
  const openedByCurrentShortcut =
    shortcutToggle !== undefined &&
    shortcutToggle.open &&
    shortcutExpandSeq === shortcutToggle.seq

  const summary = useMemo(() => summarizeStepGroup(steps), [steps])
  const hasOnlyThinking = steps.every((s) => s.kind === 'thinking')
  const summaryTitle = hasOnlyThinking
    ? active
      ? t('conv.thinking.stepsActive', { count: steps.length })
      : t('conv.thinking.steps', { count: steps.length })
    : active
      ? t('conv.thinking.execActive', { count: steps.length })
      : t('conv.thinking.exec', { count: steps.length })
  const showErrorBadge = !open && summary.errorCount > 0
  const effectiveToolMs = summary.toolWallDurationMs ?? summary.toolDurationMs
  const durationMs = (summary.modelDurationMs ?? 0) + (effectiveToolMs ?? 0)
  const showTime = !active && durationMs > 0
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
  ].filter(Boolean).join('\n')

  const shortcutHint = showShortcutHint ? t('conv.thinking.toggleShortcutHint') : undefined
  const rowTooltip =
    timeDetails !== ''
      ? shortcutHint !== undefined
        ? `${timeDetails}\n${shortcutHint}`
        : timeDetails
      : shortcutHint

  return (
    <div className="trace-group">
      <TimelineRow
        title={summaryTitle}
        icon={active ? 'loader' : undefined}
        spinning={active}
        error={showErrorBadge}
        disclosure={{
          open,
          controls: bodyId,
          label: summaryTitle,
          onToggle: () => {
            setShortcutExpandSeq(null)
            setUserOverride(!open)
          },
        }}
        data-process-toggle="root"
        tooltip={rowTooltip}
        status={showErrorBadge ? <Badge tone="err">{t('conv.thinking.errorCount', { count: summary.errorCount })}</Badge> : undefined}
        trailing={showTime ? formatDurationMs(durationMs) : undefined}
      />
      <div id={bodyId} hidden={!open}>
        {open ? <div className="trace-group-steps">
          {steps.map((step, idx) =>
            step.kind === 'thinking' ? (
              <ThinkingRow
                key={`think:${idx}`}
                text={step.thinking.text}
                active={step.thinking.active}
                conversationId={conversationId}
                defaultOpen={openedByCurrentShortcut}
                shortcutToggle={shortcutToggle}
              />
            ) : (
              <TraceRow
                key={step.tool.key}
                tool={step.tool}
                conversationId={conversationId}
                defaultOpen={false}
              />
            ),
          )}
        </div> : null}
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
