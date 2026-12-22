import type { ReactNode } from 'react'
import { usePluginContext } from '@helmx/plugin-client'
import type { ToolDetailProps } from '@helmx/protocol/browser'
import { Button, KvGrid, List, ListRow, ModelBadge, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import { COPY, runStatusLabel, statusLabel, SWITCH_MODEL_APPLIED_COPY, toolNodeProgressLabel, traceOpenChildLabel } from './copy.js'
import { ElapsedClock } from './ElapsedClock.js'
import { useT } from './hooks.js'
import { firstPositiveTimestamp, resolveNodeElapsedMs, statusFromConversation, statusFromRunNode } from './models.js'
import { inspectString } from './parsers.js'
import { readSwitchModelToolTrace, useSubagentToolTrace, useWorkflowToolTrace } from './tool-trace.js'

interface ToolDetailNavigationProps {
  childId?: number
  runId?: string
  useTasks?: boolean
  onClose: () => void
}

function ToolDetailNavigation({ childId, runId, useTasks, onClose }: ToolDetailNavigationProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  return (
    <>
      {childId !== undefined ? (
        <Button size="sm" onClick={() => { onClose(); ctx.openConversationInSplit(childId) }}>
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

export function SubagentToolDetail(props: ToolDetailProps): ReactNode {
  const { locale, t } = useT()
  const trace = useSubagentToolTrace(props)
  const { bgRun, childId, childSummary, execInfo, execMeta, inputRec } = trace
  const unavailable = t(COPY.toolDataUnavailable)
  const background = trace.isBgHandle || bgRun !== undefined
  const callRunning = props.status === 'running' && !trace.callFailed
  const callStatus = trace.callFailed ? statusLabel('error', locale)
    : props.status === 'unknown' ? unavailable
      : background ? t(callRunning ? COPY.toolDispatching : COPY.toolDispatched)
        : statusLabel(callRunning ? 'working' : 'done', locale)

  const runId = bgRun?.id ?? execInfo?.runId
  const runNode = bgRun?.nodes?.[0]
  const childStart = firstPositiveTimestamp(childSummary?.runStartedAt)
  const callStart = firstPositiveTimestamp(props.startedAt)
  // A resumed conversation may expose a different turn's status and cumulative elapsed time.
  const currentChildTurn = callRunning && trace.isLatest && childStart !== undefined && childSummary !== undefined
    && (childSummary.status === 'working' || childSummary.status === 'blocked' || trace.hasPendingAsk)
    && (callStart !== undefined ? childStart >= callStart : childSummary.parentToolCallId === props.callId)
  const inlineStatus = trace.recordedStatus === 'failed' && execInfo === undefined ? undefined : trace.recordedStatus
  const childStatus = currentChildTurn ? trace.hasPendingAsk ? 'blocked' : statusFromConversation(childSummary) : undefined
  const executionStatus = bgRun !== undefined
    ? trace.hasPendingAsk && bgRun.status === 'running' ? statusLabel('blocked', locale) : runStatusLabel(bgRun.status, locale)
    : inlineStatus !== undefined && inlineStatus !== 'running' ? runStatusLabel(inlineStatus, locale)
      : childStatus !== undefined ? statusLabel(childStatus, locale) : unavailable
  const runNodeActive = runNode?.status === 'running' && bgRun?.status === 'running'
  const executionStart = runNodeActive ? firstPositiveTimestamp(runNode.startedAt) : currentChildTurn && !runNode ? childStart : undefined
  const executionDuration = runNode ? resolveNodeElapsedMs(runNode) : undefined

  const requestedModel = inputRec ? { model: inspectString(inputRec, 'model'), thinkingLevel: inspectString(inputRec, 'effort') } : undefined
  const recordedModel = runNode?.model ? { model: runNode.model, thinkingLevel: runNode.thinkingLevel }
    : currentChildTurn && childSummary.model ? { model: childSummary.model, thinkingLevel: childSummary.thinkingLevel } : undefined
  const model = recordedModel ?? requestedModel
  const worktree = execMeta?.worktree

  return (
    <>
      <ToolDetailSection
        title={trace.toolLabel ?? trace.resolvedTitle.text}
        actions={childId !== undefined || runId !== undefined ? <ToolDetailNavigation childId={childId} runId={runId} useTasks={bgRun !== undefined} onClose={props.onClose} /> : undefined}
      >
        <KvGrid items={[
          { key: t(background ? COPY.toolDispatchStatus : COPY.toolCallStatus), value: callStatus },
          { key: t(background ? COPY.toolDispatchDuration : COPY.toolCallDuration), value: <ElapsedClock active={callRunning} startedAt={callStart} settledMs={props.durationMs} fallback={unavailable} /> },
          { key: t(COPY.toolExecutionStatus), value: executionStatus },
          { key: t(COPY.toolExecutionDuration), value: <ElapsedClock active={executionStart !== undefined} startedAt={executionStart} settledMs={executionDuration} fallback={unavailable} /> },
          { key: t(recordedModel === undefined && requestedModel?.model ? COPY.toolRequestedModel : COPY.nodeKvModel), value: model?.model ? <ModelBadge model={model.model} thinkingLevel={model.thinkingLevel} /> : unavailable },
          ...(worktree === undefined && inputRec?.['isolation'] === 'worktree' ? [{ key: t(COPY.toolRequestedIsolation), value: t(COPY.nodeKvWorktree) }] : []),
          ...(runId !== undefined ? [{ key: t(COPY.kvRunId), value: <span className="mono">{runId}</span> }] : []),
        ]} />
      </ToolDetailSection>
      <ToolDetailSection title={t(COPY.nodeSectionPrompt)}>
        {trace.prompt !== undefined ? <ToolDetailText text={trace.prompt} /> : <span className="text-muted">{t(COPY.toolPromptUnavailable)}</span>}
      </ToolDetailSection>
      {worktree ? (
        <ToolDetailSection title={t(COPY.nodeKvWorktree)}>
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
  const { run, runId, status, title, recordedStatus, done, total } = useWorkflowToolTrace(props)
  const unavailable = t(COPY.toolDataUnavailable)
  const runStatus = run?.status ?? (runId !== undefined ? recordedStatus : undefined)
  const executionStatus = runStatus !== undefined && runStatus !== 'running' ? runStatusLabel(runStatus, locale)
    : run !== undefined ? statusLabel(status, locale) : unavailable
  const nodes = run?.nodes ?? []

  return (
    <>
      <ToolDetailSection title={title} actions={runId !== undefined ? <ToolDetailNavigation runId={runId} useTasks={run !== undefined} onClose={props.onClose} /> : undefined}>
        <KvGrid items={[
          { key: t(COPY.toolExecutionStatus), value: executionStatus },
          { key: t(COPY.toolNodeProgress), value: total > 0 ? toolNodeProgressLabel(done, total, locale) : unavailable },
          ...(runId !== undefined ? [{ key: t(COPY.kvRunId), value: <span className="mono">{runId}</span> }] : []),
        ]} />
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
