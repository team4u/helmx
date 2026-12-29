import type { ReactNode } from 'react'
import { useConversationPreview, usePluginContext, WorktreeAction } from '@helmx/plugin-client'
import type { ToolDetailProps } from '@helmx/protocol/browser'
import { Button, Callout, KvGrid, List, ListRow, ModelBadge, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import { COPY, runStatusLabel, statusLabel, SWITCH_MODEL_APPLIED_COPY, toolNodeProgressLabel, traceOpenChildLabel } from './copy.js'
import { ElapsedClock, WorkflowTimingClock } from './ElapsedClock.js'
import { ExternalExecutionSlot, RetryableErrorCallout } from './ExecutionPrimitives.js'
import { useT } from './hooks.js'
import { firstPositiveTimestamp, resolveNodeElapsedMs, statusFromRun, statusFromRunNode } from './models.js'
import { inspectString } from './parsers.js'
import { readSwitchModelToolTrace, toolCallFailed, useSubagentToolTrace, useWorkflowToolTrace } from './tool-trace.js'

interface ToolDetailNavigationProps {
  childId?: number
  runId?: string
  useTasks?: boolean
  onClose: () => void
}

export function ToolDetailNavigation({ childId, runId, useTasks, onClose }: ToolDetailNavigationProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  const preview = useConversationPreview()
  return (
    <>
      {childId !== undefined ? (
        <Button size="sm" onClick={() => { onClose(); preview(childId) }}>
          {traceOpenChildLabel(childId, locale)}
        </Button>
      ) : null}
      {runId !== undefined ? (
        <Button size="sm" onClick={() => {
          onClose()
          if (useTasks) ctx.openWorkbench('tasks', { runId })
          else ctx.openScreen(`screen:${ctx.pluginId}/library?tab=runs&run=${encodeURIComponent(runId)}`)
        }}>
          {t(COPY.toolOpenRun)}
        </Button>
      ) : null}
    </>
  )
}

function useToolCallItems(props: ToolDetailProps, background: boolean) {
  const { locale, t } = useT()
  const failed = toolCallFailed(props)
  const callRunning = props.status === 'running' && !failed
  const callStart = firstPositiveTimestamp(props.startedAt)
  const callStatus = failed ? statusLabel('error', locale)
    : props.status === 'unknown' ? t(COPY.toolDataUnavailable)
      : background ? t(callRunning ? COPY.toolDispatching : COPY.toolDispatched)
        : statusLabel(callRunning ? 'working' : 'done', locale)
  const items = [
    { key: t(background ? COPY.toolDispatchStatus : COPY.toolCallStatus), value: callStatus },
    { key: t(background ? COPY.toolDispatchDuration : COPY.toolCallDuration), value: <ElapsedClock active={callRunning} startedAt={callStart} settledMs={props.durationMs} fallback={t(COPY.toolDataUnavailable)} /> },
  ]
  return { items, callRunning, callStart }
}

export function SubagentToolDetail(props: ToolDetailProps): ReactNode {
  const { locale, t } = useT()
  const trace = useSubagentToolTrace(props)
  const { bgRun, childId, childSummary, execInfo, execMeta, inputRec } = trace
  const unavailable = t(COPY.toolDataUnavailable)
  const { items, callRunning, callStart } = useToolCallItems(props, trace.background)
  const runId = bgRun?.id ?? execInfo?.runId
  const runNode = bgRun?.nodes?.[0]
  const childStart = firstPositiveTimestamp(childSummary?.runStartedAt)
  // A resumed conversation may expose a different turn's status and cumulative elapsed time.
  const currentChildTurn = callRunning && trace.isLatest && childSummary !== undefined
    && (childSummary.status === 'working' || trace.hasPendingAsk)
    && (callStart !== undefined && childStart !== undefined ? childStart >= callStart : childSummary.parentToolCallId === props.callId)
  const inlineStatus = trace.recordedStatus === 'failed' && execInfo === undefined ? undefined : trace.recordedStatus
  const executionStatus = bgRun !== undefined
    ? trace.hasPendingAsk && bgRun.status === 'running' ? 'blocked' : statusFromRun(bgRun)
    : inlineStatus !== undefined && inlineStatus !== 'running' ? statusFromRun({ status: inlineStatus })
      : currentChildTurn ? trace.hasPendingAsk ? 'blocked' : 'working' : undefined
  const runNodeActive = runNode?.status === 'running' && bgRun?.status === 'running'
  const executionStart = runNodeActive ? firstPositiveTimestamp(runNode.startedAt) : currentChildTurn && !runNode ? childStart : undefined
  const executionDuration = runNode ? resolveNodeElapsedMs(runNode) : undefined

  const requestedModel = inputRec ? { model: inspectString(inputRec, 'model'), thinkingLevel: inspectString(inputRec, 'effort') } : undefined
  const recordedModel = runNode?.model ? { model: runNode.model, thinkingLevel: runNode.thinkingLevel }
    : currentChildTurn && childSummary.model ? { model: childSummary.model, thinkingLevel: childSummary.thinkingLevel } : undefined
  const dispatch = props.presentationMeta
  const dispatchModel = typeof dispatch?.model === 'string' ? { model: dispatch.model, thinkingLevel: typeof dispatch.effort === 'string' ? dispatch.effort : undefined } : undefined
  const model = recordedModel ?? dispatchModel ?? requestedModel
  const { worktree } = execMeta
  const nodeId = execMeta.nodeId ?? childSummary?.nodeId
  const externalId = childId === undefined ? execMeta.executionId : undefined
  const agentType = execMeta.agentType ?? (inputRec ? inspectString(inputRec, 'agentType') : undefined)
  const error = bgRun?.error ?? runNode?.error

  return (
    <>
      <ToolDetailSection
        title={trace.title}
        actions={childId !== undefined || runId !== undefined ? <ToolDetailNavigation childId={childId} runId={runId} useTasks={bgRun !== undefined} onClose={props.onClose} /> : undefined}
      >
        <KvGrid items={[
          ...items,
          { key: t(COPY.toolExecutionStatus), value: executionStatus ? statusLabel(executionStatus, locale) : trace.linkLoading ? t(COPY.loading) : unavailable },
          { key: t(COPY.toolExecutionDuration), value: <ElapsedClock active={executionStart !== undefined} startedAt={executionStart} settledMs={executionDuration} fallback={unavailable} /> },
          { key: t(!recordedModel && !dispatchModel && requestedModel?.model ? COPY.toolRequestedModel : COPY.nodeKvModel), value: model?.model ? <ModelBadge model={model.model} thinkingLevel={model.thinkingLevel} /> : unavailable },
          ...(execMeta.nodeId ? [{ key: t(COPY.nodeKvNode), value: <span className="mono">{execMeta.nodeId}</span> }] : []),
          ...(externalId ? [{ key: t(COPY.nodeKvExecution), value: (
            <span className="flex-row-sm">
              <span className="mono">{externalId}</span>
              <ExternalExecutionSlot executionId={externalId} agentType={agentType} label={trace.title} nodeId={nodeId} status={executionStatus} surface="trace" onNavigate={props.onClose} />
            </span>
          ) }] : []),
          ...(worktree === undefined && inputRec?.['isolation'] === 'worktree' ? [{ key: t(COPY.toolRequestedIsolation), value: t(COPY.nodeKvWorktree) }] : []),
          ...(runId !== undefined ? [{ key: t(COPY.kvRunId), value: <span className="mono">{runId}</span> }] : []),
        ]} />
        {error ? <Callout tone={executionStatus === 'aborted' ? 'warn' : 'err'}>{error}</Callout> : null}
        {trace.linkMatch === 'multiple' ? <Callout tone="warn">{t(COPY.childLinksAmbiguous)}</Callout> : null}
        {trace.linkError !== undefined ? <RetryableErrorCallout error={trace.linkError} onRetry={trace.retryLink} /> : null}
      </ToolDetailSection>
      <ToolDetailSection title={t(COPY.nodeSectionPrompt)}>
        {trace.prompt !== undefined ? <ToolDetailText text={trace.prompt} /> : <span className="text-muted">{t(COPY.toolPromptUnavailable)}</span>}
      </ToolDetailSection>
      {worktree ? (
        <ToolDetailSection title={t(COPY.nodeKvWorktree)} actions={
          <WorktreeAction worktreeId={worktree.id} path={worktree.path} branch={worktree.branch} nodeId={nodeId} onNavigate={props.onClose} />
        }>
          <KvGrid items={[
            ...(worktree.branch ? [{ key: t(COPY.toolWorktreeBranch), value: <span className="mono">{worktree.branch}</span> }] : []),
            { key: t(COPY.toolWorktreePath), value: <span className="mono">{worktree.path}</span> },
          ]} />
        </ToolDetailSection>
      ) : null}
    </>
  )
}

export function WorkflowToolDetail(props: ToolDetailProps): ReactNode {
  const { locale, t } = useT()
  const { run, runId, status, title, background, recordedStatus, done, total, linkError, retryLink } = useWorkflowToolTrace(props)
  const { items } = useToolCallItems(props, background)
  const unavailable = t(COPY.toolDataUnavailable)
  const executionStatus = status ? statusLabel(status, locale)
    : runId && recordedStatus && recordedStatus !== 'running' ? runStatusLabel(recordedStatus, locale) : unavailable
  const nodes = run?.nodes ?? []

  return (
    <>
      <ToolDetailSection title={title} actions={runId !== undefined ? <ToolDetailNavigation runId={runId} useTasks={run !== undefined} onClose={props.onClose} /> : undefined}>
        <KvGrid items={[
          ...items,
          { key: t(COPY.toolExecutionStatus), value: executionStatus },
          { key: t(COPY.toolExecutionDuration), value: run ? <WorkflowTimingClock run={run} fallback={unavailable} /> : unavailable },
          { key: t(COPY.toolNodeProgress), value: total > 0 ? toolNodeProgressLabel(done, total, locale) : unavailable },
          ...(runId !== undefined ? [{ key: t(COPY.kvRunId), value: <span className="mono">{runId}</span> }] : []),
        ]} />
        {run?.error ? <Callout tone={run.status === 'aborted' ? 'warn' : 'err'}>{run.error}</Callout> : null}
        {linkError !== undefined ? <RetryableErrorCallout error={linkError} onRetry={retryLink} /> : null}
      </ToolDetailSection>
      {nodes.length > 0 ? (
        <List density="compact" label={t(COPY.toolNodeList)}>
          {nodes.map((node) => <ListRow key={node.id} interactive={false} title={node.label || node.id} trailing={statusLabel(statusFromRunNode(node), locale)} />)}
        </List>
      ) : null}
    </>
  )
}

export function WorkflowSwitchModelToolDetail(props: ToolDetailProps): ReactNode {
  const { locale, t } = useT()
  const { targetConvId, targetRunId, nodeId, model, effort, mode, attempt, isRunning, isError } = readSwitchModelToolTrace(props)
  const unavailable = t(COPY.toolDataUnavailable)

  return (
    <ToolDetailSection
      title={t(COPY.switchModelTitle)}
      actions={targetConvId !== undefined || targetRunId !== undefined ? <ToolDetailNavigation childId={targetConvId} runId={targetRunId} onClose={props.onClose} /> : undefined}
    >
      <KvGrid items={[
        { key: t(COPY.toolCallStatus), value: props.status === 'unknown' && !isError ? unavailable : statusLabel(isError ? 'error' : isRunning ? 'working' : 'done', locale) },
        { key: t(mode === undefined ? COPY.toolRequestedModel : COPY.nodeKvModel), value: model ? <ModelBadge model={model} thinkingLevel={effort} /> : unavailable },
        { key: t(COPY.toolSwitchMode), value: mode === undefined ? unavailable : t(SWITCH_MODEL_APPLIED_COPY[mode]) },
        ...(attempt !== undefined ? [{ key: t(COPY.toolSwitchAttempt), value: attempt }] : []),
        ...(targetConvId !== undefined ? [{ key: t(COPY.toolSwitchConversation), value: <span className="mono">#{targetConvId}</span> }] : []),
        ...(nodeId !== undefined ? [{ key: t(COPY.toolSwitchNode), value: <span className="mono">{nodeId}</span> }] : []),
        ...(targetRunId !== undefined ? [{ key: t(COPY.kvRunId), value: <span className="mono">{targetRunId}</span> }] : []),
      ]} />
    </ToolDetailSection>
  )
}
