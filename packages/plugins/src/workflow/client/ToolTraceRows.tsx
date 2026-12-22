/**
 * Timeline 26px trace rows for builtin:workflow (`SubagentToolView`, `WorkflowToolView`,
 * `BackgroundReportCard`, `SubagentSteerCard`, `WorkflowSwitchModelToolView`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useMemo, type ReactNode } from 'react'
import type { TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import { Badge, Button, Callout, CopyButton, KvGrid, ModelBadge, StatusLight, TimelineDetailRow, TimelineRow, TimelineRowAction, formatCompactTimestamp } from '@helmx/ui'
import { MarkdownView, usePluginContext, useToolActivity } from '@helmx/plugin-client'
import { COPY, runStatusLabel, statusLabel, SWITCH_MODEL_APPLIED_COPY, traceOpenChildLabel, traceOpenParentLabel, traceOpenWorkbenchRunLabel, worktreeBadgeTitle } from './copy.js'
import { ElapsedClock, WorkflowTimingClock } from './ElapsedClock.js'
import { DetailBlock, ExternalExecutionSlot, MarkdownOrCode, ProgressBadge, StatusDot, WorktreeSlots } from './ExecutionPrimitives.js'
import { useT, useWorkflowRunsDoc } from './hooks.js'
import { isActiveExecutionStatus, isManagedWorktree, resolveSubagentElapsedMs } from './models.js'
import { backgroundReportPreview, cleanInlineMarkdown, inspectString, isPlaceholderRunName, parseBackgroundReportEntry, parseSubagentSteerEntry, subagentSteerPreview, type BackgroundReportView } from './parsers.js'
import { readSwitchModelToolTrace, useSubagentToolTrace, useWorkflowToolTrace } from './tool-trace.js'

const cleanFirstLine = (text: string | undefined): string | undefined => (text?.trim() ? cleanInlineMarkdown(text.split(/\r?\n/, 1)[0] ?? '') : undefined)

function ReportDetailBody({ invalid, children }: { invalid?: { callout: string; rawText: string }; children?: ReactNode }): ReactNode {
  return (
    <div className="trace-expanded-body wf-report-expanded flex-col gap-2 selectable">
      {invalid ? <><Callout tone="err">{invalid.callout}</Callout><pre className="code-block-pre wf-pre selectable"><code>{invalid.rawText}</code></pre></> : children}
    </div>
  )
}

export function SubagentToolView(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  const { viewerConvId, execInfo, execMeta, childId, childSummary, bgRun, isLatest, isBgHandle, status, resolvedTitle, inputRec, modelSpec, callFailed } = useSubagentToolTrace(props)
  const isRunningInBg = status === 'working' && isLatest && (bgRun?.status === 'running' || (!bgRun && isBgHandle && execInfo?.status === 'running'))
  const isActive = isLatest && isActiveExecutionStatus(status)
  useToolActivity(props.callId, isActive)

  // 红叉只跟随本次调用自己的失败；子会话/后台 run 的真实执行状态仍由状态灯表达，摘要保留错误首行作诊断。
  const isError = status === 'error' || status === 'aborted' || callFailed
  const errorFirstLine = callFailed ? cleanFirstLine(typeof props.result === 'string' ? props.result : undefined) : isError ? cleanFirstLine(bgRun?.error) : undefined
  const displaySummary = [execMeta?.nodeId, errorFirstLine].filter(Boolean).join(' · ') || undefined
  const failedLabel = callFailed ? statusLabel('error', locale) : undefined
  const targetWbRunId = bgRun?.id ?? execInfo?.runId
  const navigation = childId !== undefined
    ? { label: `${resolvedTitle.text} — ${traceOpenChildLabel(childId, locale)}`, onClick: () => ctx.openConversationInSplit(childId) }
    : targetWbRunId !== undefined
      ? { label: `${resolvedTitle.text} — ${traceOpenWorkbenchRunLabel(targetWbRunId, locale)}`, onClick: () => ctx.openWorkbench('tasks', { runId: targetWbRunId }) }
      : undefined

  const idTag = childId !== undefined ? (!resolvedTitle.isFallback ? `#${childId}` : undefined) : execMeta?.executionId
  const settledMs = resolveSubagentElapsedMs({ backgroundRun: isLatest ? bgRun : undefined, summary: isLatest ? childSummary : undefined, startedAt: props.startedAt, durationMs: props.durationMs, status, isBackgroundHandle: isBgHandle })
  const liveStartAt = isActive ? (bgRun?.status === 'running' ? bgRun.createdAt : props.startedAt ?? childSummary?.runStartedAt) : undefined
  const worktree = execMeta?.worktree, worktreeIsManaged = worktree !== undefined && isManagedWorktree(worktree)
  const worktreeTooltip = worktree ? worktreeBadgeTitle(worktree.branch, worktree.path, locale) : undefined
  const traceNodeId = execMeta?.nodeId ?? (childSummary?.nodeId || undefined)
  const externalExecId = childId === undefined ? (execMeta?.executionId ?? execInfo?.executionId) : undefined
  const externalAgentType = execMeta?.agentType ?? (inputRec ? inspectString(inputRec, 'agentType') : undefined)
  const hasSecondary = Boolean(idTag || childSummary?.profileId || modelSpec || worktree)

  return (
    <TimelineRow
      title={resolvedTitle.text} icon={callFailed ? 'x' : 'bot'} stacked detail={props.detail} navigation={navigation} error={callFailed} errorLabel={failedLabel} summary={displaySummary}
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
      statusLight={callFailed && status === 'error' ? undefined : <StatusDot status={status} label={isRunningInBg ? t(COPY.backgroundRunning) : statusLabel(status, locale)} />}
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
  const ctx = usePluginContext(), { locale, t } = useT()
  const { run, status, title, isBgHandle, callFailed, done, total } = useWorkflowToolTrace(props)
  useToolActivity(props.callId, run ? run.status === 'running' : props.status === 'running')
  // 红叉只跟随本次调用自己的失败；run 的真实执行状态仍由状态灯表达，摘要保留错误首行作诊断。
  const isError = status === 'error' || status === 'aborted' || callFailed
  const summaryText =
    isError && (run?.error?.trim() || (typeof props.result === 'string' && props.result.trim()))
      ? cleanFirstLine(run?.error ?? (typeof props.result === 'string' ? props.result : undefined))
      : run?.nodes?.find((n) => n.status === 'running')?.label || (isBgHandle ? t(COPY.backgroundDispatched) : undefined)

  return (
    <TimelineRow
      title={title} icon={callFailed ? 'x' : 'workflow'} stacked detail={props.detail} error={callFailed} errorLabel={callFailed ? statusLabel('error', locale) : undefined} summary={summaryText}
      navigation={run ? { label: `${title} — ${traceOpenWorkbenchRunLabel(run.id, locale)}`, onClick: () => ctx.openWorkbench('tasks', { runId: run.id }) } : undefined}
      badges={<ProgressBadge done={done} total={total} mono />}
      statusLight={callFailed && status === 'error' ? undefined : <StatusDot status={status} />}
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
  const ctx = usePluginContext(), { locale, t } = useT()
  const view = useMemo(() => parseBackgroundReportEntry(props.entry), [props.entry])
  const { runs } = useWorkflowRunsDoc(props.conversationId ?? ctx.conversationId)
  const convId = view.invalid ? undefined : view.executionConversationId
  const extNode = !view.invalid && view.kind === 'subagent_report' && convId === undefined ? runs.find((r) => r.id === view.runId)?.nodes?.[0] : undefined
  const reportName = view.invalid ? undefined : view.name
  const title = t(view.invalid ? COPY.reportInvalidTitle : view.kind === 'subagent_report' ? COPY.reportSubagentTitle : COPY.reportWorkflowTitle)
  const rowTitle = reportName ? `${title} · ${reportName}` : convId !== undefined ? `${title} #${convId}` : title

  const failed = view.invalid || view.status === 'failed' || view.status === 'aborted'
  const status = view.invalid ? t(COPY.corruptedBadge) : runStatusLabel(view.status, locale)
  const navigation = convId !== undefined
    ? { label: traceOpenChildLabel(convId, locale), onClick: () => ctx.openConversationInSplit(convId) }
    : !view.invalid ? { label: traceOpenWorkbenchRunLabel(view.runId, locale), onClick: () => ctx.openWorkbench('tasks', { runId: view.runId }) } : undefined

  return (
    <div>
      <TimelineDetailRow
        title={rowTitle} icon={failed ? 'x' : view.kind === 'workflow_report' ? 'workflow' : 'bot'} stacked
        error={failed} errorLabel={failed ? status : undefined}
        summary={view.invalid ? t(COPY.reportInvalidPreview) : backgroundReportPreview(view, 120)}
        secondary={reportName && convId !== undefined ? <span className="wf-trace-id">#{convId}</span> : undefined}
        navigation={navigation}
        statusLight={!failed && !view.invalid ? <StatusLight status={view.status} label={status} /> : undefined}
        actions={
          <>
            {extNode?.executionId ? <TimelineRowAction><ExternalExecutionSlot executionId={extNode.executionId} agentType={extNode.agentType} label={rowTitle} nodeId={extNode.nodeId} status={view.invalid ? undefined : view.status} surface="trace" /></TimelineRowAction> : null}
            <TimelineRowAction><CopyButton text={view.rawText} className="btn btn-ghost btn-icon-xs" /></TimelineRowAction>
          </>
        }
      >
        {(close) => (
          <ReportDetailBody invalid={view.invalid ? { callout: t(COPY.reportInvalidCallout), rawText: view.rawText } : undefined}>
            {!view.invalid ? <ReportExpandedBody view={view} conversationId={convId ?? props.conversationId ?? ctx.conversationId} onOpenChild={convId !== undefined ? () => { close(); ctx.openConversationInSplit(convId) } : undefined} /> : null}
          </ReportDetailBody>
        )}
      </TimelineDetailRow>
    </div>
  )
}

export function SubagentSteerCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  const view = useMemo(() => parseSubagentSteerEntry(props.entry), [props.entry])
  const parentConvId = view.invalid ? undefined : view.parentConversationId
  const title = t(view.invalid ? COPY.steerInvalidTitle : COPY.steerCardTitle)
  const rowTitle = parentConvId !== undefined ? `${title} #${parentConvId}` : title
  const openParent = parentConvId !== undefined ? () => ctx.openConversationInSplit(parentConvId) : undefined
  return (
    <div>
      <TimelineDetailRow
        title={title} detailTitle={rowTitle} icon={view.invalid ? 'x' : 'corner-down-right'} stacked
        error={view.invalid} errorLabel={view.invalid ? t(COPY.corruptedBadge) : undefined}
        summary={view.invalid ? t(COPY.steerInvalidPreview) : subagentSteerPreview(view, 120)}
        secondary={parentConvId !== undefined ? <span className="wf-trace-id">#{parentConvId}</span> : undefined}
        navigation={parentConvId !== undefined && openParent !== undefined ? { label: traceOpenParentLabel(parentConvId, locale), onClick: openParent } : undefined}
        actions={<TimelineRowAction><CopyButton text={view.invalid ? view.rawText : view.guidance} className="btn btn-ghost btn-icon-xs" /></TimelineRowAction>}
      >
        {(close) => (
          <ReportDetailBody invalid={view.invalid ? { callout: t(COPY.steerInvalidCallout), rawText: view.rawText } : undefined}>
            {!view.invalid ? (
              <>
                <KvGrid items={[
                  { key: t(COPY.kvRunId), value: <span className="mono">{view.runId}</span> },
                  ...(openParent !== undefined ? [{ key: t(COPY.steerKvParent), value: <Button variant="ghost" size="xs" onClick={() => { close(); openParent() }}>{`#${parentConvId}`}</Button> }] : []),
                  ...(view.createdAt !== undefined ? [{ key: t(COPY.steerKvDeliveredAt), value: <span className="tabular-nums">{formatCompactTimestamp(view.createdAt)}</span> }] : []),
                ]} />
                <DetailBlock label={t(COPY.steerGuidanceSection)}>
                  <MarkdownView text={view.guidance} conversationId={props.conversationId ?? ctx.conversationId} className="wf-result-markdown" />
                </DetailBlock>
              </>
            ) : null}
          </ReportDetailBody>
        )}
      </TimelineDetailRow>
    </div>
  )
}

export function WorkflowSwitchModelToolView(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  const { targetConvId, targetRunId, model, effort, mode, isRunning, isError } = readSwitchModelToolTrace(props)
  const modeLabel = mode === undefined ? undefined : t(SWITCH_MODEL_APPLIED_COPY[mode])
  useToolActivity(props.callId, isRunning)

  const errorLine = isError ? cleanFirstLine(typeof props.result === 'string' ? props.result : undefined) : undefined
  const title = t(COPY.switchModelTitle)
  const failedLabel = isError ? statusLabel('error', locale) : undefined

  return (
    <TimelineRow
      title={title} icon={isError ? 'x' : 'sliders'} stacked detail={props.detail} error={isError} errorLabel={failedLabel}
      summary={errorLine ?? ([targetConvId !== undefined ? `#${targetConvId}` : targetRunId, modeLabel].filter(Boolean).join(' · ') || undefined)}
      secondary={model !== undefined ? <ModelBadge model={model} thinkingLevel={effort} /> : undefined}
      navigation={
        targetConvId !== undefined ? { label: `${title} — ${traceOpenChildLabel(targetConvId, locale)}`, onClick: () => ctx.openConversationInSplit(targetConvId) }
          : targetRunId !== undefined ? { label: `${title} — ${traceOpenWorkbenchRunLabel(targetRunId, locale)}`, onClick: () => ctx.openWorkbench('tasks', { runId: targetRunId }) } : undefined
      }
      statusLight={isError ? undefined : <StatusDot status={isRunning ? 'working' : 'done'} />}
      trailing={<ElapsedClock active={isRunning} startedAt={props.startedAt} settledMs={props.durationMs} />}
    />
  )
}
