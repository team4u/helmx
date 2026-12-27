/**
 * Unified Workbench execution node card (agent — native or external — and action)
 * built on `@helmx/ui` `<ExecutionCard>` + `<ModelBadge>`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useId, useMemo, useState, type ReactNode } from 'react'
import { Badge, Callout, ExecutionCard, HelmxIcon, IconButton, KvGrid, LoadingState, ModelBadge, formatCompactTimestamp, formatDurationMs } from '@helmx/ui'
import { useConversationPreview, ConversationActivityLine, MarkdownView, useConversation, usePluginContext } from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import { COPY, abortRequestedNotice, attemptBadge, nonResumableReasonLabel, resumeInitiatedNotice, selfVsSubtreeAriaLabel, statusLabel, traceOpenChildLabel, worktreeBadgeTitle } from './copy.js'
import { ElapsedClock } from './ElapsedClock.js'
import { AbortRunFooter, DetailBlock, ExternalExecutionSlot, MarkdownOrCode, RetryableErrorCallout, StatusDot, WorktreeSlots, type WorktreeSlotsProps } from './ExecutionPrimitives.js'
import { launchExistingWorkflowRun, useInspectedRun, useT, useWorkflowRunMutation } from './hooks.js'
import {
  NODE_TO_TOOL_STATUS, canResumeSubagentRun, formatNodeStats, isActiveExecutionStatus, managedSpawnBranchShortId,
  resolveNodeStatusSnippet, resolveNodeElapsedMs, resolveNodeModelSpec, resolveNodeTitle, statusFromConversation,
  statusFromRunNode, toSyntheticWorkflowNode, type ExecutionNode, type ExecutionStatus,
} from './models.js'
import { asPlainRecord, stringifyPretty } from './parsers.js'

export { WorktreeSlots, type WorktreeSlotsProps }

export interface ExecutionNodeRowProps {
  node: WorkflowNodeState; run?: WorkflowRunSummary; parentConversationId?: number; childrenNodes?: ReadonlyArray<ExecutionNode>
  onActionFeedback?: (message: string, tone: 'info' | 'err') => void
  standalone?: boolean; depth?: number; inspectedNode?: WorkflowNodeState; inspectLoading?: boolean; inspectError?: string
  onRequestInspect?: () => void; onRetryInspect?: () => void; open?: boolean; onToggleOpen?: () => void; aggregateStatus?: ExecutionStatus
}

function formatNodeOutputDisplay(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  const rec = asPlainRecord(value)
  if (rec && typeof rec['output'] === 'string' && typeof rec['exitCode'] === 'number') {
    const out = rec['output'].trimEnd()
    return rec['exitCode'] !== 0 ? (out ? `[exit ${rec['exitCode']}]\n${out}` : `[exit ${rec['exitCode']}]`) : (out || 'exit 0')
  }
  return stringifyPretty(value)
}

export function ExecutionNodeRow(props: ExecutionNodeRowProps): ReactNode {
  const preview = useConversationPreview()
  const ctx = usePluginContext(), { locale, t } = useT()
  const { node, run, parentConversationId, childrenNodes = [], standalone = false, depth = 0, inspectedNode, inspectLoading, inspectError, onRequestInspect, onRetryInspect, open, onToggleOpen, onActionFeedback } = props

  const convId = node.conversationId, isAction = node.kind !== 'agent'
  const conv = useConversation(convId, { includeDetail: false, includeLive: false }), summary = conv.summary, pendingAsk = conv.pendingAsks[0]
  const isControlled = standalone && onToggleOpen !== undefined
  const [localOpen, setLocalOpen] = useState(false)
  const bodyId = useId()

  const selfStatus: ExecutionStatus = useMemo(() => {
    if (isAction || convId === undefined) return statusFromRunNode(node)
    if (pendingAsk) return 'blocked'
    return node.status === 'aborted' ? 'aborted' : statusFromConversation(summary, standalone ? run : undefined, NODE_TO_TOOL_STATUS[node.status])
  }, [isAction, convId, pendingAsk, summary, standalone, run, node])

  const status = props.aggregateStatus ?? selfStatus
  const statusDiffers = status !== selfStatus
  const bodyOpen = isControlled ? (open ?? false) : localOpen
  const standaloneNeedsInspect = standalone && run !== undefined && node.output === undefined && run.result === undefined && (node.outputPreview !== undefined || run.hasResult === true)
  const standaloneInspected = useInspectedRun(standalone ? run : undefined, bodyOpen && standaloneNeedsInspect, { requireResult: run?.hasResult === true && node.outputPreview === undefined })
  const hydratedNode = standalone ? (standaloneInspected.nodes?.find((n) => n.id === node.id) ?? standaloneInspected.nodes?.[0]) : inspectedNode
  const eff = hydratedNode ? { ...node, ...hydratedNode } : node
  const resolvedOutput = eff.output ?? (standalone ? (run?.result ?? standaloneInspected.result) : undefined)
  const outputPretty = useMemo(() => formatNodeOutputDisplay(resolvedOutput), [resolvedOutput])
  const hasSlimmedOutput = resolvedOutput === undefined && (node.outputPreview !== undefined || (standalone && run?.hasResult === true))
  const effInspectLoading = standalone ? standaloneInspected.loading : (inspectLoading ?? false)
  const effInspectError = standalone ? standaloneInspected.error : inspectError
  const effInspectRetry = standalone ? standaloneInspected.retry : onRetryInspect

  const handleToggle = () => {
    if (isControlled) return onToggleOpen()
    const next = !localOpen
    setLocalOpen(next)
    if (next && !standalone && hasSlimmedOutput) onRequestInspect?.()
  }

  const actionCtl = useWorkflowRunMutation(onActionFeedback ? 'callbacks' : 'ignore')
  const onActionError = onActionFeedback ? (message: string) => onActionFeedback(message, 'err') : undefined
  const resolvedTitle = useMemo(() => resolveNodeTitle({ kind: isAction ? 'action' : 'agent', conversationId: convId, summary, run: standalone ? run : undefined, runNode: node }, locale), [isAction, convId, summary, standalone, run, node, locale])
  const activity = !statusDiffers && !isAction && convId !== undefined && (status === 'working' || status === 'blocked')
    ? <ConversationActivityLine conversationId={convId} status={status} /> : undefined
  const snippet = statusDiffers ? { text: statusLabel(status, locale), isError: status === 'error' } : activity ? undefined : resolveNodeStatusSnippet({ status, run: standalone ? run : undefined, runNode: node, loadError: conv.loadError }, locale)
  const stats = useMemo(() => formatNodeStats(eff), [eff])
  const modelSpec = useMemo(() => resolveNodeModelSpec(eff, summary), [eff, summary])
  const nonResumableCode = standalone && run?.resumedByRunId === undefined && run?.resumable === false ? run.nonResumableCode : undefined
  const showFallbackAbort = standalone && run?.status === 'running' && (convId === undefined || (summary?.status !== 'working' && summary?.status !== 'blocked'))
  const settledMs = resolveNodeElapsedMs(eff)
  const inspectNodeId = eff.nodeId ?? (summary?.nodeId || undefined)

  const kvItems = useMemo(() => {
    const items: Array<{ key: ReactNode; value: ReactNode }> = []
    const add = (k: typeof COPY.nodeKvNode, v: ReactNode) => items.push({ key: t(k), value: v })
    if (eff.startedAt !== undefined) add(COPY.runKvCreatedAt, <span className="tabular-nums">{formatCompactTimestamp(eff.startedAt)}</span>)
    if (eff.agentType) add(COPY.nodeKvBackend, <span className="mono">{eff.agentType}</span>)
    if (eff.executionId) add(COPY.nodeKvExecution, <span className="mono">{eff.executionId}</span>)
    if (inspectNodeId) add(COPY.nodeKvNode, <span className="mono">{inspectNodeId}</span>)
    if (eff.effectiveCwd) add(COPY.nodeKvCwd, <span className="mono">{eff.effectiveCwd}</span>)
    if (eff.worktree) add(COPY.nodeKvWorktree, <span className="mono">{`${eff.worktree.branch} @ ${eff.worktree.path}`}</span>)
    if (modelSpec) add(COPY.nodeKvModel, <ModelBadge model={modelSpec.model} thinkingLevel={modelSpec.thinkingLevel} />)
    if (settledMs !== undefined) add(COPY.nodeKvDuration, <span className="tabular-nums">{formatDurationMs(settledMs)}</span>)
    if (eff.tokens !== undefined && eff.tokens > 0) add(COPY.nodeKvTokens, <span className="tabular-nums">{eff.tokens.toLocaleString()}</span>)
    if (nonResumableCode !== undefined) add(COPY.runKvResumability, nonResumableReasonLabel(nonResumableCode, locale))
    return items
  }, [eff, inspectNodeId, modelSpec, settledMs, nonResumableCode, locale])

  const hasDetailContent = Boolean(hasSlimmedOutput || kvItems.length || eff.gateCommand !== undefined || eff.gate !== undefined || eff.prompt !== undefined || eff.streamOutput !== undefined || outputPretty !== undefined || eff.error !== undefined || showFallbackAbort)
  const hasExpandable = hasDetailContent || childrenNodes.length > 0
  const showResume = standalone && canResumeSubagentRun(run)
  const externalExecId = convId === undefined ? eff.executionId : undefined
  const hasActions = Boolean(node.worktree || externalExecId || (showResume && run))
  const hasMeta = Boolean(modelSpec || node.worktree || node.cached || (node.attempt !== undefined && node.attempt > 1) || node.gate || stats.length)
  const showLive = snippet !== undefined && (standalone || status !== 'done')

  return (
    <ExecutionCard
      tone={status === 'error' ? 'error' : status === 'blocked' ? 'warn' : 'default'}
      nested={!standalone || depth > 0}
      disclosure={isControlled || hasExpandable ? { open: bodyOpen, controls: bodyId, label: t(bodyOpen ? COPY.collapseDetails : COPY.expandDetails), onToggle: handleToggle } : undefined}
      navigation={convId !== undefined ? { label: traceOpenChildLabel(convId, locale), onClick: () => preview(convId) } : undefined}
      status={<StatusDot status={status} label={statusDiffers ? selfVsSubtreeAriaLabel(selfStatus, status, locale) : undefined} />}
      title={resolvedTitle.text}
      idTag={convId !== undefined ? (!resolvedTitle.isFallback ? `#${convId}` : undefined) : node.executionId}
      timing={<ElapsedClock active={isActiveExecutionStatus(status)} startedAt={eff.startedAt ?? (standalone ? run?.createdAt : undefined)} settledMs={settledMs} awaitingApproval={status === 'blocked'} className="wf-node-elapsed" />}
      actions={hasActions ? (
        <>
          <WorktreeSlots worktree={node.worktree} nodeId={inspectNodeId} taskLabel={node.label} parentConversationId={parentConversationId} />
          {externalExecId ? <ExternalExecutionSlot executionId={externalExecId} agentType={eff.agentType} label={resolvedTitle.text} nodeId={inspectNodeId} status={status} surface="card" /> : null}
          {showResume && run ? (
            <IconButton
              variant="secondary" size="xs" icon="rotate-cw" pending={actionCtl.pendingKey === `resume:${run.id}`} disabled={actionCtl.pending} label={t(COPY.resume)} title={t(COPY.resume)}
              onClick={() => launchExistingWorkflowRun(actionCtl, {
                run, kind: 'resume', onError: onActionError,
                onSuccess: (newId) => {
                  const message = resumeInitiatedNotice(newId, locale)
                  if (onActionFeedback) onActionFeedback(message, 'info')
                  else ctx.notify(message, 'info')
                },
              })}
            />
          ) : null}
        </>
      ) : undefined}
      meta={hasMeta ? (
        <>
          <ModelBadge model={modelSpec?.model} thinkingLevel={modelSpec?.thinkingLevel} />
          {node.worktree ? (
            <span className="wf-node-worktree" title={worktreeBadgeTitle(node.worktree.branch, node.worktree.path, locale)}>
              <HelmxIcon name="git-branch" size={11} /><span className="mono">{managedSpawnBranchShortId(node.worktree.branch) ?? node.worktree.branch}</span>
            </span>
          ) : null}
          {node.cached ? <Badge tone="warn">{t(COPY.runCachedBadge)}</Badge> : null}
          {node.attempt !== undefined && node.attempt > 1 ? <Badge tone="neutral">{attemptBadge(node.attempt, locale)}</Badge> : null}
          {node.gate ? <Badge tone={node.gate.ok ? 'ok' : 'err'}>{t(node.gate.ok ? COPY.runGatePassed : COPY.runGateFailed)}</Badge> : null}
          {stats.length > 0 ? <span className="wf-node-stats tabular-nums">{stats.join(' · ')}</span> : null}
        </>
      ) : undefined}
      live={activity ?? (showLive ? (
        <span title={snippet.tag ? `${snippet.tag}: ${snippet.text}` : snippet.text}>
          {snippet.tag ? <span className="wf-node-subline-tag">{`${snippet.tag}: `}</span> : null}<span>{snippet.text}</span>
        </span>
      ) : undefined)}
      liveError={showLive && snippet?.isError === true}
    >
      {bodyOpen && hasExpandable ? (
        <div id={bodyId} className="wf-node-expanded flex-col gap-2">
          {hasDetailContent ? (
            <div className="wf-node-details flex-col gap-2 selectable">
              {kvItems.length > 0 ? <KvGrid items={kvItems} /> : null}
              {eff.gateCommand !== undefined || eff.gate !== undefined ? (
                <DetailBlock label={t(COPY.nodeSectionGate)}>
                  {eff.gateCommand ? <pre className="code-block-pre wf-pre"><code>{eff.gateCommand}</code></pre> : null}
                  {eff.gate && eff.gate.output !== '' ? <pre className={`code-block-pre wf-pre${eff.gate.ok ? '' : ' wf-pre-err'}`}><code>{eff.gate.output}</code></pre> : null}
                </DetailBlock>
              ) : null}
              {eff.prompt ? (
                <DetailBlock label={t(COPY.nodeSectionPrompt)}>
                  <MarkdownView text={eff.prompt} conversationId={convId ?? parentConversationId} className="wf-result-markdown wf-node-md-box" breaks />
                </DetailBlock>
              ) : null}
              {eff.streamOutput ? (
                <DetailBlock label={t(COPY.runLiveOutputSection)}>
                  <pre className="code-block-pre wf-pre wf-live-output-pre"><code>{eff.streamOutput}</code></pre>
                </DetailBlock>
              ) : null}
              {outputPretty !== undefined || (hasSlimmedOutput && (effInspectLoading || effInspectError !== undefined)) ? (
                <DetailBlock label={t(COPY.nodeSectionOutput)}>
                  {outputPretty !== undefined ? <MarkdownOrCode value={resolvedOutput} pretty={outputPretty} conversationId={convId ?? parentConversationId} markdownClassName="wf-result-markdown wf-node-md-box" />
                    : effInspectError !== undefined ? <RetryableErrorCallout error={effInspectError} onRetry={effInspectRetry} />
                      : <LoadingState label={t(COPY.loading)} />}
                </DetailBlock>
              ) : null}
              {eff.error ? <Callout tone={eff.status === 'aborted' ? 'warn' : 'err'}>{eff.error}</Callout> : null}
              {showFallbackAbort && run ? (
                <AbortRunFooter resetKey={run.id} targetName={resolvedTitle.text} kind="subagent" pending={actionCtl.pendingKey === `abort:${run.id}`} disabled={actionCtl.pending}
                  onAbort={() => void actionCtl.run('abort', { runId: run.id }, {
                    key: `abort:${run.id}`, onError: onActionError,
                    onSuccess: () => onActionFeedback?.(abortRequestedNotice(run.id, locale), 'info'),
                  })}
                />
              ) : null}
            </div>
          ) : null}
          {childrenNodes.length > 0 ? (
            <div className="wf-node-children flex-col gap-1">
              {childrenNodes.map((child) => (
                <ExecutionNodeRow key={child.key} node={toSyntheticWorkflowNode(child)} run={child.run} parentConversationId={convId ?? parentConversationId} childrenNodes={child.children} onActionFeedback={onActionFeedback} standalone={child.run?.kind === 'subagent' && child.run !== run} depth={depth + 1} />
              ))}
            </div>
          ) : null}
        </div>
      ) : undefined}
    </ExecutionCard>
  )
}
