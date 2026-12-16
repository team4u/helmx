import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ToolViewSpec } from '@helmx/protocol/browser'
import { Badge, HelmxIcon, StatusLight, TimelineRow, type BadgeTone } from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatStopwatchMs } from '../lib/format.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { MarkdownView } from './MarkdownView.js'
import { extractMarkdownTailText } from './markdown-model.js'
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
  extractToolTargetLabel,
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
  return { open, toggle, setOverride, openedByCurrentShortcut }
}

interface TraceRowDisclosure {
  open: boolean
  onToggle: () => void
}

export const TraceRow = memo(function TraceRow({ tool, conversationId, defaultOpen, controlled, preview = false }: {
  tool: ToolTrace
  conversationId: number
  defaultOpen: boolean
  controlled?: TraceRowDisclosure
  preview?: boolean
}) {
  const rowFailed = Boolean(tool.isError) || tool.status === 'error'
  const [userOverride, setUserOverride] = useState<boolean | null>(null)
  const open = controlled?.open ?? userOverride ?? defaultOpen
  const ioPanelId = useId()
  const { t } = useWebLocale()

  const toolView = tool.toolView
  const isAskUserRow = toolView === undefined && tool.toolName === 'ask_user'
  const askMeta = useMemo(() => (isAskUserRow ? parseAskUserToolMeta(tool.presentationMeta) : undefined), [isAskUserRow, tool.presentationMeta])
  const elapsed = renderToolElapsed(tool)
  // 失败只在左侧红叉表达：不出失败徽标，摘要与耗时保持中性，展开体仍承载完整诊断。
  const settledStatus = tool.status === 'running' || rowFailed ? undefined : elapsed === undefined && tool.status === 'done' ? t('conv.tool.statusCompleted') : undefined
  const stats = useMemo(() => toolRowStats(tool, t), [tool, t])
  const toolViewSpec = toolView?.spec as ToolViewSpec | undefined
  const replaceRow = toolViewSpec?.replaceRow === true
  const outlineCardId = toolView !== undefined && toolViewSpec?.foldable !== true ? tool.key : undefined
  const disclosure = {
    open,
    controls: ioPanelId,
    label: t(open ? 'conv.tool.hideIoAria' : 'conv.tool.showIoAria', { name: tool.toolName }),
    onToggle: controlled?.onToggle ?? (() => setUserOverride(!open)),
  }

  if (isAskUserRow) {
    const isRunning = tool.status === 'running'
    const askFailed = rowFailed || askMeta?.outcome === 'error'
    const outcome = !isRunning && !askFailed && askMeta ? ASK_OUTCOME_BADGE[askMeta.outcome] : undefined
    const title = t('conv.ask.questionRowTitle')
    return (
      <div>
        <TimelineRow
          title={title}
          icon={isRunning ? 'loader' : askFailed ? 'x' : askMeta?.outcome === 'answered' ? 'check' : 'message-circle'}
          spinning={isRunning}
          error={askFailed}
          errorLabel={askFailed ? t('conv.tool.statusFailed') : undefined}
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
            errorLabel={rowFailed ? t('conv.tool.statusFailed') : undefined}
            summary={preview ? extractToolTargetLabel(tool) : toolSummaryText(tool.toolName, tool.input)}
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
          {view !== null && (!preview || open) ? <div className="trace-toolview">{view}</div> : null}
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

type ToolRunNode = Extract<StepGroupNode, { kind: 'tool-run' }>

function RepeatedToolRunRow({ node, open, onToggle, renderTool, inspectedTools }: {
  node: ToolRunNode
  open: boolean
  onToggle: () => void
  renderTool: (tool: ToolTrace) => ReactNode
  inspectedTools?: ReadonlyMap<string, string>
}): ReactNode {
  const { t } = useWebLocale()
  const { toolName, tools, summary } = node
  // 分组行不向上报失败：无红叉、无失败计数，只有每一笔都真实 done 才给 check；部分失败或 unknown 保持无图标中性。
  const hasRunning = summary.runningCount > 0
  const allDone = summary.doneCount >= tools.length
  const bodyId = useId()
  const effectiveMs = summary.wallDurationMs ?? summary.cumulativeDurationMs
  const visibleTools = open ? tools : tools.filter((tool) => inspectedTools?.has(tool.key))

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
      <div id={bodyId} hidden={visibleTools.length === 0}>
        {visibleTools.length ? <div className="trace-group-steps">{visibleTools.map((tool) => renderTool(tool))}</div> : null}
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
  const lightLabel = hasActive ? t('conv.exec.runningOnlyCount', { running: runningCount }) : t('conv.tool.statusCompleted')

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

interface TurnLiveProgress {
  awaitingApproval: boolean
  elapsedMs?: number
}

export function TurnLiveIndicator({ progress }: { progress: TurnLiveProgress }) {
  const { t } = useWebLocale()
  const { awaitingApproval, elapsedMs } = progress
  const label = awaitingApproval ? t('conv.turn.awaitingApproval') : t('conv.turn.generatingShort')
  return (
    <span className={`msg-origin-tag msg-live-indicator${awaitingApproval ? ' msg-live-indicator-warn' : ''}`} data-msg-menu-surface="true">
      {awaitingApproval ? <HelmxIcon name="clock" size={11} aria-hidden="true" /> : <span className="msg-live-dots" aria-hidden="true"><span /><span /><span /></span>}
      <span className="msg-live-meta">
        <span className="msg-live-label truncate" role="status" title={label}>{label}</span>
        {elapsedMs !== undefined ? (
          <>
            <span className="msg-live-sep" aria-hidden="true">{' · '}</span>
            <span className="msg-live-elapsed mono tabular-nums">{formatStopwatchMs(elapsedMs)}</span>
          </>
        ) : null}
      </span>
    </span>
  )
}

interface StepGroupInspection {
  tools: ReadonlyMap<string, string>
  onToggle: (tool: ToolTrace, groupKey: string, open: boolean) => void
  onGroupDisclosure: (groupKey: string, open: boolean) => void
}

export const StepGroup = memo(function StepGroup({
  steps,
  active,
  conversationId,
  shortcutToggle,
  showShortcutHint = false,
  groupKey = '',
  previewTools,
  hiddenRunningCount,
  inspection,
}: {
  steps: FoldableStep[]
  active: boolean
  conversationId: number
  shortcutToggle?: ProcessShortcutCommand
  showShortcutHint?: boolean
  groupKey?: string
  previewTools?: readonly ToolTrace[]
  hiddenRunningCount?: number
  inspection?: StepGroupInspection
}) {
  const { t } = useWebLocale()
  const bodyId = useId()
  const { open, toggle, openedByCurrentShortcut } = useDisclosureOverride({ defaultOpen: false, shortcutToggle })
  const first = steps[0]
  const singleThinking = steps.length === 1 && first?.kind === 'thinking' && first.thinking.responseDurationMs === undefined ? first.thinking : undefined
  const desc = useMemo(() => describeStepGroup(steps, t), [steps, t])
  const title = singleThinking ? t('conv.thinking.label') : desc.title
  const disclosureLabel = singleThinking ? t(open ? 'conv.thinking.collapseThinking' : 'conv.thinking.expandThinking') : title
  const summary = desc.stepSummary
  const durationMs = (summary.modelDurationMs ?? 0) + (summary.toolWallDurationMs ?? summary.toolDurationMs ?? 0)
  const thoughtSource = active && !open ? steps.findLast((step) => step.kind === 'thinking' && step.thinking.text.trim()) : undefined
  const thoughtText = thoughtSource?.kind === 'thinking' ? thoughtSource.thinking.text : ''
  const preview = useMemo(() => thoughtText ? extractMarkdownTailText(thoughtText) : '', [thoughtText])
  const visibleTools = open ? undefined : previewTools
  const onGroupDisclosure = inspection?.onGroupDisclosure
  useLayoutEffect(() => {
    if (!open || !onGroupDisclosure) return
    onGroupDisclosure(groupKey, true)
    return () => onGroupDisclosure(groupKey, false)
  }, [groupKey, onGroupDisclosure, open])

  const renderTool = (tool: ToolTrace, preview = false) => {
    const inspected = inspection?.tools.has(tool.key) === true
    const controlled = inspection && (preview || inspected)
      ? { open: inspected, onToggle: () => inspection.onToggle(tool, groupKey, !inspected) } : undefined
    return <TraceRow key={tool.key} tool={tool} conversationId={conversationId} defaultOpen={false} controlled={controlled} preview={preview} />
  }

  // Keep child disclosure choices when the group closes and unmounts its details.
  const [runOverrides, setRunOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const nodes = useMemo(() => open && !singleThinking ? buildStepGroupNodes(steps) : [], [open, singleThinking, steps])
  const visibleNodes = shouldFlattenSingleToolRun(nodes)
    ? nodes.flatMap((node): StepGroupNode[] => node.kind === 'tool-run' ? node.tools.map((tool) => ({ kind: 'tool', key: tool.key, tool })) : [node])
    : nodes
  const runOpen = (node: ToolRunNode) => runOverrides.get(node.key) ?? node.summary.runningCount > 0
  const toggleRun = (node: ToolRunNode) => setRunOverrides((prev) => new Map(prev).set(node.key, !(prev.get(node.key) ?? node.summary.runningCount > 0)))

  return (
    <div className="trace-group">
      <TimelineRow
        title={title}
        icon={active && open ? 'loader' : undefined}
        spinning={active && open}
        disclosure={{ open, controls: bodyId, label: disclosureLabel, onToggle: toggle }}
        data-process-toggle="root"
        tooltip={buildStepTimingTooltip(summary, showShortcutHint ? t('conv.thinking.toggleShortcutHint') : undefined, t)}
        status={!open && !active ? renderDiffStatsBadge(desc.toolSummary.diffAddedLines, desc.toolSummary.diffRemovedLines, t('conv.stats.appliedDiff')) : undefined}
        trailing={!open && hiddenRunningCount !== undefined ? t('conv.exec.runningActionCount', { count: hiddenRunningCount }) : !active && durationMs > 0 ? formatDurationMs(durationMs) : undefined}
      />
      <div id={bodyId} hidden={!open}>
        {open ? singleThinking ? (
          <ThinkingBody text={singleThinking.text} active={singleThinking.active === true} conversationId={conversationId} label={title} />
        ) : (
          <div className="trace-group-steps">
            {visibleNodes.map((node) => node.kind === 'thinking'
              ? <ThinkingRow key={node.key} text={node.thinking.text} active={node.thinking.active} conversationId={conversationId} defaultOpen={openedByCurrentShortcut} shortcutToggle={shortcutToggle} />
              : node.kind === 'tool-run'
                ? <RepeatedToolRunRow key={node.key} node={node} open={runOpen(node)} onToggle={() => toggleRun(node)} renderTool={renderTool} inspectedTools={inspection?.tools} />
                : renderTool(node.tool))}
          </div>
        ) : null}
      </div>
      {preview || visibleTools?.length ? (
        <div className="trace-live-preview">
          {preview ? <blockquote className="trace-live-thought"><div><p dir="auto">{preview}</p></div></blockquote> : null}
          {visibleTools?.length ? (
            <ol className="trace-recent-tools" aria-label={t('conv.exec.recentActions')}>
              {visibleTools.map((tool) => <li key={tool.key}>{renderTool(tool, true)}</li>)}
            </ol>
          ) : null}
        </div>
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
}: {
  text: string
  conversationId?: number
  active?: boolean
  defaultOpen?: boolean
  shortcutToggle?: ProcessShortcutCommand
}) {
  const bodyId = useId()
  const { t } = useWebLocale()
  const { open, toggle } = useDisclosureOverride({ defaultOpen: active || defaultOpen, shortcutToggle })
  const label = active ? t('conv.thinking.activeLabel') : t('conv.thinking.label')
  const toggleLabel = t(open ? 'conv.thinking.collapseThinking' : 'conv.thinking.expandThinking')

  return (
    <div className="trace-group">
      <TimelineRow
        title={label}
        icon={active ? 'loader' : undefined}
        spinning={active}
        disclosure={{ open, controls: bodyId, label: toggleLabel, onToggle: toggle }}
      />
      <div id={bodyId} hidden={!open}>
        {open ? <ThinkingBody text={text} active={active} conversationId={conversationId} label={label} /> : null}
      </div>
    </div>
  )
}

function ThinkingBody({ text, active, conversationId, label }: { text: string; active: boolean; conversationId?: number; label: string }) {
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)

  useEffect(() => { if (active) stickToBottomRef.current = true }, [active])
  useEffect(() => {
    const el = bodyRef.current
    if (active && stickToBottomRef.current && el) el.scrollTop = el.scrollHeight
  }, [text, active])

  return (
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
  )
}
