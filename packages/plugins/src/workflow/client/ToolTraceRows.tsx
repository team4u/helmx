/**
 * Timeline 26px trace rows for builtin:workflow (`SubagentToolView`, `WorkflowToolView`,
 * `BackgroundReportCard`, `SubagentSteerCard`, `WorkflowSwitchModelToolView`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useId, useMemo, useState, type ReactNode } from 'react'
import type { TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import { Badge, Button, Callout, CopyButton, KvGrid, ModelBadge, StatusLight, TimelineRow, TimelineRowAction, formatCompactTimestamp } from '@helmx/ui'
import { MarkdownView, useConversation, useConversations, usePluginContext, useTimelineToolCalls, useToolActivity } from '@helmx/plugin-client'
import { COPY, reportToggleLabel, runStatusLabel, statusLabel, traceOpenChildLabel, traceOpenParentLabel, traceOpenWorkbenchRunLabel, worktreeBadgeTitle } from './copy.js'
import { ElapsedClock, WorkflowTimingClock } from './ElapsedClock.js'
import { DetailBlock, ExternalExecutionSlot, MarkdownOrCode, ProgressBadge, StatusDot, WorktreeSlots } from './ExecutionPrimitives.js'
import { useT, useWorkflowRunsDoc } from './hooks.js'
import {
  aggregateExecutionNodes, buildExecutionTree, buildLeafNodesForRun, effectiveRunStatus, extractToolMetaLabel,
  isActiveExecutionStatus, isBackgroundWorkflowResultHandle, isLatestSubagentCallForTarget, isManagedWorktree,
  resolveNodeModelSpec, resolveNodeTitle, resolveRunDisplayName, resolveSubagentConversationId, resolveSubagentElapsedMs,
  resolveSubagentExecutionMeta, resolveWorkflowRunForTool, resolveWorkflowToolFallbackLabel, statusFromConversation, type ExecutionStatus,
} from './models.js'
import {
  asPlainRecord, backgroundReportPreview, cleanInlineMarkdown, inspectString, isBackgroundReportDefaultOpen,
  isPlaceholderRunName, parseBackgroundReportEntry, parseSubagentExecutionInfo, parseSubagentSteerEntry,
  readToolPresentationMeta, subagentSteerPreview, type BackgroundReportView,
} from './parsers.js'

const safeInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined)
const cleanFirstLine = (text: string | undefined): string | undefined => (text?.trim() ? cleanInlineMarkdown(text.split(/\r?\n/, 1)[0] ?? '') : undefined)

function TraceExpandedCardBody({ id, open, invalid, children }: { id: string; open: boolean; invalid?: { callout: string; rawText: string }; children?: ReactNode }): ReactNode {
  return (
    <div id={id} hidden={!open}>
      {open ? (
        <div className="trace-expanded-body wf-report-expanded flex-col gap-2 selectable">
          {invalid ? <><Callout tone="err">{invalid.callout}</Callout><pre className="code-block-pre wf-pre selectable"><code>{invalid.rawText}</code></pre></> : children}
        </div>
      ) : null}
    </div>
  )
}

export function SubagentToolView(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT(), conversations = useConversations(), subagentCalls = useTimelineToolCalls('subagent')
  const viewerConvId = props.conversationId ?? ctx.conversationId, { runs } = useWorkflowRunsDoc(viewerConvId)

  const presentationMeta = useMemo(() => readToolPresentationMeta(props), [props])
  const execInfo = useMemo(() => parseSubagentExecutionInfo(presentationMeta), [presentationMeta])
  const execMeta = useMemo(() => (viewerConvId !== undefined ? resolveSubagentExecutionMeta({ callId: props.callId, presentationMeta }, viewerConvId, runs) : undefined), [props.callId, presentationMeta, viewerConvId, runs])
  const childId = useMemo(() => (viewerConvId !== undefined ? resolveSubagentConversationId({ callId: props.callId, input: props.input, presentationMeta }, viewerConvId, conversations) : undefined), [props.callId, props.input, presentationMeta, viewerConvId, conversations])

  const childConv = useConversation(childId, { includeDetail: false, includeLive: false })
  const childSummary = useMemo(() => (childId !== undefined ? (conversations.find((c) => c.id === childId) ?? childConv.summary) : undefined), [childId, conversations, childConv.summary])
  const bgRun = useMemo(() => execMeta?.run ?? (execInfo?.runId ? runs.find((r) => r.id === execInfo.runId) : undefined), [execMeta?.run, execInfo?.runId, runs])
  const isLatest = useMemo(
    () => viewerConvId === undefined ? true : isLatestSubagentCallForTarget({ callId: props.callId, timelineCalls: subagentCalls, conversationId: viewerConvId }, childId, conversations, execMeta?.executionId ?? execInfo?.executionId),
    [props.callId, subagentCalls, viewerConvId, childId, conversations, execMeta?.executionId, execInfo?.executionId],
  )

  const isBgHandle = execInfo?.background === true && execInfo.runId !== undefined
  const hasPendingAsk = isLatest && (childConv.pendingAsks.length > 0 || (childSummary?.pendingAskCount ?? 0) > 0)
  const status: ExecutionStatus = useMemo(() => {
    if (hasPendingAsk) return 'blocked'
    if (!isLatest) return execInfo?.status === 'aborted' ? 'aborted' : props.status === 'error' ? 'error' : props.status === 'running' ? 'working' : 'done'
    if (!bgRun && isBgHandle && props.status === 'done' && execInfo?.status === 'running') return 'working'
    if (!bgRun && execInfo?.status === 'aborted' && childSummary?.status !== 'working' && childSummary?.status !== 'blocked') return 'aborted'
    return statusFromConversation(childSummary, bgRun, props.status)
  }, [hasPendingAsk, isLatest, childSummary, bgRun, props.status, isBgHandle, execInfo?.status])

  const isRunningInBg = status === 'working' && isLatest && (bgRun?.status === 'running' || (!bgRun && isBgHandle && execInfo?.status === 'running'))
  const isActive = isLatest && isActiveExecutionStatus(status)
  useToolActivity(props.callId, isActive)

  const { label: toolLabel, prompt: toolPrompt } = useMemo(() => extractToolMetaLabel(props), [props])
  const resolvedTitle = useMemo(() => resolveNodeTitle({ kind: 'agent', conversationId: childId, summary: childSummary, run: bgRun, toolLabel, toolPrompt }, locale), [childId, childSummary, bgRun, toolLabel, toolPrompt, locale])

  // 红叉只跟随本次调用自己的失败；子会话/后台 run 的真实执行状态仍由状态灯表达，摘要保留错误首行作诊断。
  const callFailed = props.status === 'error' || props.isError === true
  const isError = status === 'error' || status === 'aborted' || callFailed
  const errorFirstLine = callFailed ? cleanFirstLine(typeof props.result === 'string' ? props.result : undefined) : isError ? cleanFirstLine(bgRun?.error) : undefined
  const displaySummary = [execMeta?.nodeId, errorFirstLine].filter(Boolean).join(' · ') || undefined
  const failedLabel = callFailed ? statusLabel('error', locale) : undefined
  // 没有执行可描述时，失败灯只会复述调用失败；此时省略，由红叉单独表达。
  const lightMirrorsCallFailure = callFailed && status === 'error'
  const targetWbRunId = bgRun?.id ?? execInfo?.runId
  const navigation = childId !== undefined
    ? { label: `${resolvedTitle.text} — ${traceOpenChildLabel(childId, locale)}`, onClick: () => ctx.openConversationDrawer(childId) }
    : targetWbRunId !== undefined
      ? { label: `${resolvedTitle.text} — ${traceOpenWorkbenchRunLabel(targetWbRunId, locale)}`, onClick: () => ctx.openWorkbench('tasks', { runId: targetWbRunId }) }
      : undefined

  const idTag = childId !== undefined ? (!resolvedTitle.isFallback ? `#${childId}` : undefined) : execMeta?.executionId
  const settledMs = resolveSubagentElapsedMs({ backgroundRun: isLatest ? bgRun : undefined, summary: isLatest ? childSummary : undefined, startedAt: props.startedAt, durationMs: props.durationMs, status, isBackgroundHandle: isBgHandle })
  const liveStartAt = isActive ? (bgRun?.status === 'running' ? bgRun.createdAt : props.startedAt ?? childSummary?.runStartedAt) : undefined
  const worktree = execMeta?.worktree, worktreeIsManaged = worktree !== undefined && isManagedWorktree(worktree)
  const worktreeTooltip = worktree ? worktreeBadgeTitle(worktree.branch, worktree.path, locale) : undefined
  const traceNodeId = execMeta?.nodeId ?? (childSummary?.nodeId || undefined)
  const inputRec = asPlainRecord(props.input)
  const externalExecId = childId === undefined ? (execMeta?.executionId ?? execInfo?.executionId) : undefined
  const externalAgentType = execMeta?.agentType ?? (inputRec ? inspectString(inputRec, 'agentType') : undefined)
  const modelSpec = useMemo(() => {
    const rn = bgRun?.nodes?.[0], model = rn?.model ?? (inputRec ? inspectString(inputRec, 'model') : undefined), thinkingLevel = rn?.thinkingLevel ?? (inputRec ? inspectString(inputRec, 'effort') : undefined)
    return resolveNodeModelSpec({ kind: 'agent', ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) }, childSummary)
  }, [inputRec, bgRun?.nodes, childSummary])
  const hasSecondary = Boolean(idTag || childSummary?.profileId || modelSpec || worktree)

  return (
    <TimelineRow
      title={resolvedTitle.text} icon={callFailed ? 'x' : 'bot'} stacked disclosure={props.disclosure} navigation={navigation} error={callFailed} errorLabel={failedLabel} summary={displaySummary}
      badges={!isLatest ? <Badge tone="neutral">{t(COPY.resumedBelow)}</Badge> : undefined}
      secondary={hasSecondary ? (
        <>
          {idTag ? <span className="tabular-nums" title={idTag}>{idTag}</span> : null}
          {childId !== undefined && childSummary?.profileId ? <Badge tone="neutral" title={`@${childSummary.profileId}`}>{`@${childSummary.profileId}`}</Badge> : null}
          <ModelBadge model={modelSpec?.model} thinkingLevel={modelSpec?.thinkingLevel} />
          {worktree ? (
            <Badge tone="neutral" icon="git-branch" className={`wf-wt-badge${worktreeIsManaged ? ' wf-wt-badge-compact' : ''}`} title={worktreeTooltip} aria-label={worktreeTooltip}>
              {!worktreeIsManaged ? <span className="wf-wt-branch">{worktree.branch}</span> : null}
            </Badge>
          ) : null}
        </>
      ) : undefined}
      statusLight={lightMirrorsCallFailure ? undefined : <StatusDot status={status} label={isRunningInBg ? t(COPY.backgroundRunning) : statusLabel(status, locale)} />}
      trailing={<ElapsedClock active={isActive} startedAt={liveStartAt} settledMs={settledMs} />}
      actions={worktree || externalExecId ? (
        <>
          {worktree ? <TimelineRowAction><WorktreeSlots worktree={worktree} nodeId={traceNodeId} parentConversationId={viewerConvId} trace /></TimelineRowAction> : null}
          {externalExecId ? <TimelineRowAction><ExternalExecutionSlot executionId={externalExecId} agentType={externalAgentType} label={resolvedTitle.text} nodeId={traceNodeId} status={status} surface="trace" /></TimelineRowAction> : null}
        </>
      ) : undefined}
    />
  )
}

export function WorkflowToolView(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT(), conversations = useConversations()
  const viewerConvId = props.conversationId ?? ctx.conversationId, { runs } = useWorkflowRunsDoc(viewerConvId)
  const presentationMeta = useMemo(() => readToolPresentationMeta(props), [props])
  const run = useMemo(() => (viewerConvId !== undefined ? resolveWorkflowRunForTool({ callId: props.callId, presentationMeta }, viewerConvId, runs) : undefined), [props.callId, presentationMeta, viewerConvId, runs])
  const subtree = useMemo(() => {
    if (!run) return aggregateExecutionNodes([])
    if (viewerConvId !== undefined && conversations.length > 0) {
      const matched = buildExecutionTree({ rootConversationId: viewerConvId, conversations, runs }).find((n) => n.kind === 'workflow' && n.run?.id === run.id)
      if (matched) return aggregateExecutionNodes(matched.children)
    }
    return aggregateExecutionNodes(buildLeafNodesForRun(run))
  }, [run, viewerConvId, conversations, runs])

  const status: ExecutionStatus = useMemo(() => (run ? effectiveRunStatus(run, subtree) : props.status === 'error' ? 'error' : props.status === 'running' || isBackgroundWorkflowResultHandle(presentationMeta) ? 'working' : 'done'), [run, subtree, props.status, presentationMeta])
  useToolActivity(props.callId, run ? run.status === 'running' : props.status === 'running')

  const isBgHandle = !run && isBackgroundWorkflowResultHandle(presentationMeta)
  const title = run ? resolveRunDisplayName(run) : resolveWorkflowToolFallbackLabel(props.input, locale, presentationMeta)
  // 红叉只跟随本次调用自己的失败；run 的真实执行状态仍由状态灯表达，摘要保留错误首行作诊断。
  const callFailed = props.status === 'error' || props.isError === true
  const isError = status === 'error' || status === 'aborted' || callFailed
  const lightMirrorsCallFailure = callFailed && status === 'error'
  const summaryText =
    isError && (run?.error?.trim() || (typeof props.result === 'string' && props.result.trim()))
      ? cleanFirstLine(run?.error ?? (typeof props.result === 'string' ? props.result : undefined))
      : run?.nodes?.find((n) => n.status === 'running')?.label || (isBgHandle ? t(COPY.backgroundDispatched) : undefined)

  return (
    <TimelineRow
      title={title} icon={callFailed ? 'x' : 'workflow'} stacked disclosure={props.disclosure} error={callFailed} errorLabel={callFailed ? statusLabel('error', locale) : undefined} summary={summaryText}
      navigation={run ? { label: `${title} — ${traceOpenWorkbenchRunLabel(run.id, locale)}`, onClick: () => ctx.openWorkbench('tasks', { runId: run.id }) } : undefined}
      badges={<ProgressBadge done={run?.nodes?.filter((n) => n.status === 'done').length ?? 0} total={run?.nodes?.length ?? 0} mono />}
      statusLight={lightMirrorsCallFailure ? undefined : <StatusDot status={status} />}
      trailing={run ? <WorkflowTimingClock run={run} /> : <ElapsedClock active={props.status === 'running' && !isBgHandle} startedAt={props.startedAt} settledMs={!isBgHandle ? props.durationMs : undefined} />}
    />
  )
}

function ReportExpandedBody({ view, conversationId, onOpenChild }: { view: BackgroundReportView; conversationId?: number; onOpenChild?: () => void }): ReactNode {
  const { t } = useT()
  const childLabel = view.executionConversationId !== undefined ? (view.name ? `${view.name} (#${view.executionConversationId})` : `#${view.executionConversationId}`) : ''
  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = [
    ...(view.name !== undefined ? [{ key: t(COPY.reportKvName), value: view.name }] : []),
    { key: t(COPY.kvRunId), value: <span className="mono">{view.runId}</span> },
    ...(view.createdAt !== undefined ? [{ key: t(COPY.reportKvDeliveredAt), value: <span className="tabular-nums">{formatCompactTimestamp(view.createdAt)}</span> }] : []),
    { key: t(COPY.reportKvKind), value: t(view.kind === 'subagent_report' ? COPY.subagentLabel : COPY.workflowLabel) },
    ...(view.executionConversationId !== undefined ? [{ key: t(COPY.subagentLabel), value: onOpenChild ? <Button variant="ghost" size="xs" onClick={onOpenChild}>{childLabel}</Button> : <span>{childLabel}</span> }] : []),
  ]
  return (
    <>
      <KvGrid items={kvItems} />
      {view.error ? <Callout tone={view.status === 'aborted' ? 'warn' : 'err'}>{view.error}</Callout> : null}
      {view.hasResult ? <DetailBlock label={t(COPY.reportResultSection)}><MarkdownOrCode value={view.result} conversationId={conversationId} /></DetailBlock> : <div className="text-muted">{t(COPY.reportNoResult)}</div>}
      {view.otherRunningTasks.length > 0 ? (
        <DetailBlock label={t(COPY.reportOtherTasks)}>
          <div className="wf-report-tasks flex-row flex-wrap">
            {view.otherRunningTasks.map((task) => (
              <Badge key={task.runId} tone="neutral" className="wf-report-task-item">
                {!isPlaceholderRunName(task.name, task.runId) ? <span>{task.name}</span> : null}
                <span className="mono">{task.runId}</span>
                <span>{t(task.kind === 'subagent' ? COPY.subagentLabel : COPY.workflowLabel)}</span>
              </Badge>
            ))}
          </div>
        </DetailBlock>
      ) : null}
    </>
  )
}

export function BackgroundReportCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT(), bodyId = useId()
  const view = useMemo(() => parseBackgroundReportEntry(props.entry), [props.entry])
  const [open, setOpen] = useState(() => isBackgroundReportDefaultOpen(view))
  const { runs } = useWorkflowRunsDoc(props.conversationId ?? ctx.conversationId)
  const convId = view.invalid ? undefined : view.executionConversationId
  const extNode = !view.invalid && view.kind === 'subagent_report' && convId === undefined ? runs.find((r) => r.id === view.runId)?.nodes?.[0] : undefined
  const reportName = view.invalid ? undefined : view.name
  const title = t(view.invalid ? COPY.reportInvalidTitle : view.kind === 'subagent_report' ? COPY.reportSubagentTitle : COPY.reportWorkflowTitle)
  const rowTitle = reportName ? `${title} · ${reportName}` : convId !== undefined ? `${title} #${convId}` : title

  return (
    <div>
      <TimelineRow
        title={rowTitle} icon={!view.invalid && view.kind === 'workflow_report' ? 'workflow' : 'bot'} stacked
        error={view.invalid || view.status === 'failed' || view.status === 'aborted'}
        summary={view.invalid ? t(COPY.reportInvalidPreview) : backgroundReportPreview(view, 120)}
        secondary={reportName && convId !== undefined ? <span className="wf-trace-id">#{convId}</span> : undefined}
        disclosure={{ open, controls: bodyId, label: reportToggleLabel(rowTitle, open, locale), onToggle: () => setOpen((v) => !v) }}
        navigation={convId !== undefined ? { label: `${rowTitle} — ${traceOpenChildLabel(convId, locale)}`, onClick: () => ctx.openConversationDrawer(convId) } : undefined}
        statusLight={view.invalid ? <StatusLight status="failed" label={t(COPY.corruptedBadge)} /> : <StatusLight status={view.status} label={runStatusLabel(view.status, locale)} />}
        actions={
          <>
            {extNode?.executionId ? <TimelineRowAction><ExternalExecutionSlot executionId={extNode.executionId} agentType={extNode.agentType} label={rowTitle} nodeId={extNode.nodeId} status={view.invalid ? undefined : view.status} surface="trace" /></TimelineRowAction> : null}
            <TimelineRowAction><CopyButton text={view.rawText} className="btn btn-ghost btn-icon-xs" /></TimelineRowAction>
          </>
        }
      />
      <TraceExpandedCardBody id={bodyId} open={open} invalid={view.invalid ? { callout: t(COPY.reportInvalidCallout), rawText: view.rawText } : undefined}>
        {!view.invalid ? <ReportExpandedBody view={view} conversationId={convId ?? props.conversationId ?? ctx.conversationId} onOpenChild={convId !== undefined ? () => ctx.openConversationDrawer(convId) : undefined} /> : null}
      </TraceExpandedCardBody>
    </div>
  )
}

export function SubagentSteerCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT(), bodyId = useId()
  const view = useMemo(() => parseSubagentSteerEntry(props.entry), [props.entry])
  const [open, setOpen] = useState(() => view.invalid)
  const parentConvId = view.invalid ? undefined : view.parentConversationId
  const title = t(view.invalid ? COPY.steerInvalidTitle : COPY.steerCardTitle)
  const rowTitle = parentConvId !== undefined ? `${title} #${parentConvId}` : title
  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = view.invalid ? [] : [
    { key: t(COPY.kvRunId), value: <span className="mono">{view.runId}</span> },
    ...(parentConvId !== undefined ? [{ key: t(COPY.steerKvParent), value: <Button variant="ghost" size="xs" onClick={() => ctx.openConversationDrawer(parentConvId)}>{`#${parentConvId}`}</Button> }] : []),
    ...(view.createdAt !== undefined ? [{ key: t(COPY.steerKvDeliveredAt), value: <span className="tabular-nums">{formatCompactTimestamp(view.createdAt)}</span> }] : []),
  ]
  return (
    <div>
      <TimelineRow
        title={title} icon="corner-down-right" stacked error={view.invalid}
        summary={view.invalid ? t(COPY.steerInvalidPreview) : subagentSteerPreview(view, 120)}
        secondary={parentConvId !== undefined ? <span className="wf-trace-id">#{parentConvId}</span> : undefined}
        disclosure={{ open, controls: bodyId, label: reportToggleLabel(rowTitle, open, locale), onToggle: () => setOpen((v) => !v) }}
        navigation={parentConvId !== undefined ? { label: `${rowTitle} — ${traceOpenParentLabel(parentConvId, locale)}`, onClick: () => ctx.openConversationDrawer(parentConvId) } : undefined}
        statusLight={view.invalid ? <StatusLight status="failed" label={t(COPY.corruptedBadge)} /> : undefined}
        actions={<TimelineRowAction><CopyButton text={view.invalid ? view.rawText : view.guidance} className="btn btn-ghost btn-icon-xs" /></TimelineRowAction>}
      />
      <TraceExpandedCardBody id={bodyId} open={open} invalid={view.invalid ? { callout: t(COPY.steerInvalidCallout), rawText: view.rawText } : undefined}>
        {!view.invalid ? (
          <>
            <KvGrid items={kvItems} />
            <DetailBlock label={t(COPY.steerGuidanceSection)}>
              <MarkdownView text={view.guidance} conversationId={props.conversationId ?? ctx.conversationId} className="wf-result-markdown" />
            </DetailBlock>
          </>
        ) : null}
      </TraceExpandedCardBody>
    </div>
  )
}

const APPLIED_MODE_COPY = { live: COPY.switchModelAppliedLive, restarted: COPY.switchModelAppliedRestarted, idle: COPY.switchModelAppliedIdle } as const

export function WorkflowSwitchModelToolView(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  const meta = useMemo(() => readToolPresentationMeta(props), [props])
  const inputRec = useMemo(() => asPlainRecord(props.input), [props.input])
  const metaOrInput = (k: string) => (meta ? inspectString(meta, k) : undefined) ?? (inputRec ? inspectString(inputRec, k) : undefined)

  const targetConvId = safeInt(meta?.['conversationId']) ?? safeInt(inputRec?.['conversationId'])
  const targetRunId = metaOrInput('runId'), model = metaOrInput('model'), effort = metaOrInput('effort')
  const rawMode = meta?.['appliedMode']
  const modeLabel = rawMode === 'live' || rawMode === 'restarted' || rawMode === 'idle' ? t(APPLIED_MODE_COPY[rawMode]) : undefined
  const isRunning = props.status === 'running', isError = props.status === 'error' || props.isError === true
  useToolActivity(props.callId, isRunning)

  const errorLine = isError ? cleanFirstLine(typeof props.result === 'string' ? props.result : undefined) : undefined
  const title = t(COPY.switchModelTitle)
  const failedLabel = isError ? statusLabel('error', locale) : undefined

  return (
    <TimelineRow
      title={title} icon={isError ? 'x' : 'sliders'} stacked disclosure={props.disclosure} error={isError} errorLabel={failedLabel}
      summary={errorLine ?? ([targetConvId !== undefined ? `#${targetConvId}` : targetRunId, modeLabel].filter(Boolean).join(' · ') || undefined)}
      secondary={model !== undefined ? <ModelBadge model={model} thinkingLevel={effort} /> : undefined}
      navigation={
        targetConvId !== undefined ? { label: `${title} — ${traceOpenChildLabel(targetConvId, locale)}`, onClick: () => ctx.openConversationDrawer(targetConvId) }
          : targetRunId !== undefined ? { label: `${title} — ${traceOpenWorkbenchRunLabel(targetRunId, locale)}`, onClick: () => ctx.openWorkbench('tasks', { runId: targetRunId }) } : undefined
      }
      statusLight={isError ? undefined : <StatusDot status={isRunning ? 'working' : 'done'} />}
      trailing={<ElapsedClock active={isRunning} startedAt={props.startedAt} settledMs={props.durationMs} />}
    />
  )
}
