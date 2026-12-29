import { useMemo, type ReactNode } from 'react'
import type { TimelineRendererProps } from '@helmx/protocol/browser'
import { Badge, Button, Callout, CopyButton, KvGrid, ModelBadge, TimelineDetailRow, ToolDetailSection, formatCompactTimestamp, formatDurationMs } from '@helmx/ui'
import { MarkdownView, useConversationPreview, usePluginContext, WorktreeAction } from '@helmx/plugin-client'
import { COPY, reportNodeCount, runStatusLabel, steerSource, traceOpenParentLabel, traceOpenSourceLabel } from './copy.js'
import { DetailBlock, ExternalExecutionSlot, MarkdownOrCode } from './ExecutionPrimitives.js'
import { useT } from './hooks.js'
import { firstLineOf, isPlaceholderRunName, parseBackgroundReportEntry, parseSubagentSteerEntry, type BackgroundReportView } from './parsers.js'
import { ToolDetailNavigation } from './ToolTraceDetails.js'

function ReportDetailBody({ text, createdAt, guidance, diagnostic, links, children }: {
  text: string; createdAt?: number; guidance?: boolean; diagnostic?: string; links?: ReactNode; children?: ReactNode
}): ReactNode {
  const { t } = useT()
  return (
    <div className="wf-report-expanded flex-col gap-2 selectable">
      <ToolDetailSection
        title={createdAt !== undefined ? <span className="tabular-nums">{t(guidance ? COPY.steerKvDeliveredAt : COPY.reportKvDeliveredAt)} · {formatCompactTimestamp(createdAt)}</span> : undefined}
        actions={<>{links}<CopyButton text={text} label={t(guidance && !diagnostic ? COPY.steerCopy : COPY.reportCopy)} responsiveLabel /></>}
      >
        {diagnostic ? <><Callout tone="err">{diagnostic}</Callout><pre className="code-block-pre wf-pre selectable"><code>{text}</code></pre></> : children}
      </ToolDetailSection>
    </div>
  )
}

function ReportExpandedBody({ view, parentId, close }: { view: BackgroundReportView; parentId?: number; close: () => void }): ReactNode {
  const { t, locale } = useT()
  const { conversationId, nodeId, executionId, worktree } = view.execution ?? {}
  return (
    <ReportDetailBody text={view.rawText} createdAt={view.createdAt} links={
      <ToolDetailNavigation childId={conversationId} runId={view.runId} useTasks onClose={close} />
    }>
      <KvGrid items={[
        ...(view.name ? [{ key: t(COPY.reportKvName), value: view.name }] : []),
        { key: t(COPY.kvRunId), value: <span className="mono">{view.runId}</span> },
        { key: t(COPY.reportKvKind), value: t(view.kind === 'subagent_report' ? COPY.subagentLabel : COPY.workflowLabel) },
        { key: t(COPY.toolExecutionStatus), value: runStatusLabel(view.status, locale) },
        ...(view.durationMs !== undefined ? [{ key: t(COPY.toolExecutionDuration), value: <span className="tabular-nums">{formatDurationMs(view.durationMs)}</span> }] : []),
        ...(view.model ? [{ key: t(COPY.nodeKvModel), value: <ModelBadge model={view.model} thinkingLevel={view.thinkingLevel} /> }] : []),
        ...(view.nodeCount !== undefined ? [{ key: t(COPY.toolNodeProgress), value: view.nodeCount }] : []),
        ...(worktree ? [{ key: t(COPY.nodeKvWorktree), value: (
          <span className="flex-row-sm">
            <span className="mono">{worktree.branch} · {worktree.path}</span>
            <WorktreeAction worktreeId={worktree.id} path={worktree.path} branch={worktree.branch} nodeId={nodeId} onNavigate={close} />
          </span>
        ) }] : []),
        ...(executionId ? [{ key: t(COPY.nodeKvExecution), value: (
          <span className="flex-row-sm">
            <span className="mono">{executionId}</span>
            <ExternalExecutionSlot executionId={executionId} agentType={view.agentType} label={view.name ?? view.runId} nodeId={nodeId} status={view.status} surface="trace" onNavigate={close} />
          </span>
        ) }] : []),
      ]} />
      {view.error ? <Callout tone={view.status === 'aborted' ? 'warn' : 'err'}>{view.error}</Callout> : null}
      {view.hasResult ? <DetailBlock label={t(COPY.reportResultSection)}><MarkdownOrCode value={view.result} conversationId={conversationId ?? parentId} /></DetailBlock> : <div className="text-muted">{t(COPY.reportNoResult)}</div>}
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
    </ReportDetailBody>
  )
}

export function BackgroundReportCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  const view = useMemo(() => parseBackgroundReportEntry(props.entry), [props.entry])
  const title = t(view.invalid ? COPY.reportInvalidTitle : view.kind === 'subagent_report' ? COPY.reportSubagentTitle : COPY.reportWorkflowTitle)
  const failed = view.invalid || view.status === 'failed'
  const aborted = !view.invalid && view.status === 'aborted'
  const childId = view.invalid ? undefined : view.execution?.conversationId
  const name = view.invalid ? t(COPY.reportInvalidPreview) : firstLineOf(view.name ?? (childId ? `#${childId}` : view.runId), 60)
  const summary = aborted ? `${runStatusLabel('aborted', locale)} · ${name}` : name
  const badges = view.invalid ? undefined : view.model ? <ModelBadge model={view.model} thinkingLevel={view.thinkingLevel} />
    : view.nodeCount !== undefined ? <Badge tone="neutral" className="tabular-nums">{reportNodeCount(view.nodeCount, locale)}</Badge> : undefined
  return (
    <TimelineDetailRow
      title={title} detailTitle={`${title} · ${summary}`} icon={failed ? 'x' : aborted ? 'circle-slash' : 'check'}
      error={failed} errorLabel={view.invalid ? t(COPY.corruptedBadge) : failed ? runStatusLabel('failed', locale) : undefined}
      summary={summary} badges={badges}
      trailing={!view.invalid && view.durationMs !== undefined ? formatDurationMs(view.durationMs) : undefined}
    >
      {(close) => view.invalid
        ? <ReportDetailBody text={view.rawText} createdAt={view.createdAt} diagnostic={t(COPY.reportInvalidCallout)} />
        : <ReportExpandedBody view={view} parentId={props.conversationId ?? ctx.conversationId} close={close} />}
    </TimelineDetailRow>
  )
}

export function SubagentSteerCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  const preview = useConversationPreview()
  const view = useMemo(() => parseSubagentSteerEntry(props.entry), [props.entry])
  const parentId = view.invalid ? undefined : view.parentConversationId
  const sourceId = view.invalid ? undefined : view.callerConversationId ?? parentId
  const title = t(view.invalid ? COPY.steerInvalidTitle : COPY.steerCardTitle)
  const summary = view.invalid ? t(COPY.steerInvalidPreview) : sourceId ? steerSource(sourceId, locale) : firstLineOf(view.runId, 60)
  return (
    <TimelineDetailRow
      title={title} detailTitle={`${title} · ${summary}`} icon={view.invalid ? 'x' : 'corner-down-right'} summary={summary}
      error={view.invalid} errorLabel={view.invalid ? t(COPY.corruptedBadge) : undefined}
    >
      {(close) => (
        <ReportDetailBody
          guidance text={view.invalid ? view.rawText : view.guidance} createdAt={view.createdAt}
          diagnostic={view.invalid ? t(COPY.steerInvalidCallout) : undefined}
          links={<>
            {sourceId && sourceId !== parentId ? <Button size="sm" onClick={() => { close(); preview(sourceId) }}>{traceOpenSourceLabel(sourceId, locale)}</Button> : null}
            {parentId ? <Button size="sm" onClick={() => { close(); preview(parentId) }}>{traceOpenParentLabel(parentId, locale)}</Button> : null}
          </>}
        >
          {!view.invalid ? <>
            <KvGrid items={[{ key: t(COPY.kvRunId), value: <span className="mono">{view.runId}</span> }]} />
            <DetailBlock label={t(COPY.steerGuidanceSection)}>
              <MarkdownView text={view.guidance} conversationId={props.conversationId ?? ctx.conversationId} className="wf-result-markdown" />
            </DetailBlock>
          </> : null}
        </ReportDetailBody>
      )}
    </TimelineDetailRow>
  )
}
