import { useEffect, useRef } from 'react'
import type { ScreenActivityPreviewProps } from '@helmx/protocol/browser'
import { EmptyState, LoadingState, StatusLight } from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'
import { COPY, statusLabel, toolNodeProgressLabel } from './copy.js'
import { ElapsedClock } from './ElapsedClock.js'
import { useAsyncRequest, useConversationsById, useT, useWorkflowRunsDoc, useWorkflowRunsSignal } from './hooks.js'
import { executionLightStatus, resolveRunDisplayName, resolveRunDisplayStatus, resolveRunElapsedMs, sortWorkflowRunsForDisplay, statusFromRunNode } from './models.js'
import { parseWorkflowRunResult } from './parsers.js'
import type { WorkflowRunSummary } from '../../contracts-types.js'
import './styles.css'

export function WorkflowActivityPreview({ surface, params }: ScreenActivityPreviewProps) {
  const ctx = usePluginContext()
  const { locale } = useT()
  const { conversationsById } = useConversationsById()
  const { runs, status } = useWorkflowRunsDoc(surface === 'workbench' ? ctx.conversationId : undefined)
  const requested = surface === 'screen' ? params?.['run'] : params?.['runId']
  const summary = requested ? runs.find((run) => run.id === requested) : sortWorkflowRunsForDisplay(runs, conversationsById)[0]
  const runId = requested || summary?.id

  if (!runId) {
    if (status === 'loading') return <LoadingState iconSize={13} />
    return <EmptyState compact title={locale === 'zh-CN' ? '暂无可预览的运行' : 'No run to preview'} />
  }
  return <RunPreview key={runId} runId={runId} summary={summary} />
}

function RunPreview({ runId, summary }: { runId: string; summary?: WorkflowRunSummary }) {
  const ctx = usePluginContext()
  const { t, locale } = useT()
  const { conversationsById } = useConversationsById()
  const signal = useWorkflowRunsSignal()
  const request = useAsyncRequest(async () => {
    const run = parseWorkflowRunResult(await ctx.callAction('inspect', { runId }))
    if (run?.id !== runId) throw new Error(t(COPY.runDrawerNotFound))
    return run
  }, { key: runId })
  const revision = summary ? `${summary.status}:${summary.updatedAt}` : signal?.rev
  const inspectedRevision = useRef(revision)
  useEffect(() => {
    if (inspectedRevision.current === revision || request.loading || request.refreshing) return
    inspectedRevision.current = revision
    if (summary || request.data === undefined || request.data.status === 'running') request.reload(true)
  }, [revision, summary, request.data, request.loading, request.refreshing, request.reload])
  const inspected = request.data
  const run = inspected && (!summary || inspected.updatedAt >= summary.updatedAt) ? inspected : summary
  if (!run) return request.error ? <EmptyState compact title={request.error} /> : <LoadingState iconSize={13} />
  const status = resolveRunDisplayStatus(run, conversationsById)
  const nodes = inspected?.nodes ?? []
  const done = nodes.filter((node) => node.status === 'done').length
  const needsAttention = (node: (typeof nodes)[number]) => node.status === 'running' || node.status === 'failed'
  const displayed = [...nodes.filter(needsAttention), ...nodes.filter((node) => !needsAttention(node)).reverse()].slice(0, 3)
  const latestProgress = run.progress?.at(-1)
  const detail = run.error ?? (latestProgress?.kind === 'phase' ? latestProgress.title : latestProgress?.message) ?? run.resultPreview

  return (
    <div className="wf-activity-preview">
      <div className="wf-activity-preview-row">
        <span className="truncate" title={resolveRunDisplayName(run)}>{resolveRunDisplayName(run)}</span>
        <ElapsedClock active={run.status === 'running'} startedAt={run.createdAt} settledMs={resolveRunElapsedMs(run)} />
        <span aria-hidden="true">{statusLabel(status, locale)}</span>
        <StatusLight status={executionLightStatus(status)} label={statusLabel(status, locale)} size="sm" />
      </div>
      {nodes.length > 0 && <span className="tabular-nums">{toolNodeProgressLabel(done, nodes.length, locale)}</span>}
      {displayed.map((node) => {
        const nodeStatus = statusFromRunNode(node)
        const label = statusLabel(nodeStatus, locale)
        return <div className="wf-activity-preview-row" key={node.id}>
          <span className="truncate" title={node.label || node.id}>{node.label || node.id}</span>
          <StatusLight title={label} status={executionLightStatus(nodeStatus)} label={label} size="sm" />
        </div>
      })}
      {(detail || request.error) && <p className="wf-activity-preview-detail">{detail ?? request.error}</p>}
    </div>
  )
}
