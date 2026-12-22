/**
 * Workbench-only workflow run card (`WorkflowRunCard`) and right workbench panel (`WorkflowWorkbenchPanel`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ConversationSummary, WorkbenchPanelProps } from '@helmx/protocol/browser'
import { Badge, Button, EmptyState, ExecutionCard, IconButton, LoadingState, PaneToolbar } from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import { COPY, replayAcceptedNotice, reportToggleLabel, resumeInitiatedNotice, selfVsSubtreeAriaLabel, statusLabel, workbenchResumeFailedButton } from './copy.js'
import { WorkflowTimingClock } from './ElapsedClock.js'
import { ExecutionNodeRow } from './ExecutionNodeRow.js'
import { ProgressBadge, RetryableErrorCallout, RunModelBadges, StatusDot } from './ExecutionPrimitives.js'
import { WorkflowReplayPopover, WorkflowRunDetail } from './WorkflowRunDetail.js'
import {
  aggregateExecutionNodes, buildExecutionTree, canReplayWorkflowRun, canResumeWorkflowRun, effectiveRunStatus,
  listResumableFailedRuns, resolveNodeStatusSnippet, resolveRunDisplayName, resolveRunModelSpecs, statusFromRun, toSyntheticWorkflowNode, type ExecutionNode,
} from './models.js'
import { launchExistingWorkflowRun, useConversationsById, useInspectedRun, usePersistedIdList, useResumeFailedRuns, useT, useWorkflowAction, useWorkflowRunsDoc } from './hooks.js'

const nodeMatchesRunId = (node: ExecutionNode, targetRunId: string): boolean =>
  node.run?.id === targetRunId || node.children.some((c) => nodeMatchesRunId(c, targetRunId))

function WorkflowRunCard(props: {
  run: WorkflowRunSummary; childNodes: ReadonlyArray<ExecutionNode>; conversationsById: ReadonlyMap<number, ConversationSummary>
  open: boolean; onToggle: () => void; resultOpen: boolean; onToggleResult: () => void
}): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT(), bodyId = useId()
  const { run, childNodes, conversationsById, open, onToggle, resultOpen, onToggleResult } = props
  const [nodeInspectRequested, setNodeInspectRequested] = useState(false)
  useEffect(() => { setNodeInspectRequested(false) }, [run.id])

  const needsResultInspect = resultOpen && run.result === undefined && run.hasResult === true
  const inspected = useInspectedRun(run, needsResultInspect || nodeInspectRequested, { requireResult: needsResultInspect })
  const inspectedNodeById = useMemo(() => (inspected.nodes ? new Map<string, WorkflowNodeState>(inspected.nodes.map((n) => [n.id, n])) : undefined), [inspected.nodes])
  const childrenByNodeId = useMemo(() => new Map<string, ReadonlyArray<ExecutionNode>>(childNodes.flatMap((c) => (c.runNode?.id !== undefined ? [[c.runNode.id, c.children] as const] : []))), [childNodes])

  const actionCtl = useWorkflowAction((id) => (id === 'abort' ? COPY.abort : id === 'run' && run.status === 'completed' ? COPY.replay : COPY.resume))
  const subtree = useMemo(() => aggregateExecutionNodes(childNodes), [childNodes])
  const selfStatus = statusFromRun(run), effectiveStatus = effectiveRunStatus(run, subtree)
  const displayName = resolveRunDisplayName(run)
  const runModelSpecs = useMemo(() => resolveRunModelSpecs(run, conversationsById), [run, conversationsById])
  const totalNodes = run.nodes?.length ?? 0, doneNodes = run.nodes?.filter((n) => n.status === 'done').length ?? 0
  const canResume = canResumeWorkflowRun(run), canReplay = canReplayWorkflowRun(run)
  // 折叠时也要能看到异常原因（与子代理卡一致），展开后由详情里的错误 Callout 承接，避免重复。
  const collapsedSnippet = useMemo(
    () => (!open && (effectiveStatus === 'error' || effectiveStatus === 'aborted') ? resolveNodeStatusSnippet({ status: effectiveStatus, run }, locale) : undefined),
    [open, effectiveStatus, run, locale],
  )

  return (
    <ExecutionCard
      containerHeader
      tone={effectiveStatus === 'error' ? 'error' : effectiveStatus === 'blocked' ? 'warn' : 'default'}
      disclosure={{ open, controls: bodyId, label: reportToggleLabel(displayName, open, locale), onToggle }}
      status={<StatusDot status={effectiveStatus} label={effectiveStatus !== selfStatus ? selfVsSubtreeAriaLabel(selfStatus, effectiveStatus, locale) : statusLabel(effectiveStatus, locale)} />}
      title={displayName}
      badges={run.savedName || totalNodes > 0 ? <>{run.savedName ? <Badge tone="neutral">{t(COPY.runSavedBadge)}</Badge> : null}<ProgressBadge done={doneNodes} total={totalNodes} /></> : undefined}
      timing={<WorkflowTimingClock run={run} className="wf-run-elapsed" />}
      live={collapsedSnippet ? (
        <span title={collapsedSnippet.tag ? `${collapsedSnippet.tag}: ${collapsedSnippet.text}` : collapsedSnippet.text}>
          {collapsedSnippet.tag ? <span className="wf-node-subline-tag">{`${collapsedSnippet.tag}: `}</span> : null}<span>{collapsedSnippet.text}</span>
        </span>
      ) : undefined}
      liveError={collapsedSnippet?.isError === true}
      actions={canResume || canReplay ? (
        <>
          {canResume ? (
            <IconButton
              variant="secondary" size="xs" icon="rotate-cw" pending={actionCtl.pendingKey === `resume:${run.id}`} disabled={actionCtl.pending} label={t(COPY.resume)} title={t(COPY.resume)}
              onClick={() => launchExistingWorkflowRun(actionCtl, { run, kind: 'resume', onSuccess: (newId) => ctx.notify(resumeInitiatedNotice(newId, locale), 'info') })}
            />
          ) : null}
          {canReplay ? (
            <WorkflowReplayPopover
              run={run} iconOnly buttonSize="xs" buttonVariant="secondary" popoverAlign="end"
              pending={actionCtl.pendingKey === `replay:${run.id}`} disabled={actionCtl.pending}
              onSubmitArgs={(args, cb) => launchExistingWorkflowRun(actionCtl, {
                run, kind: 'replay', args,
                onSuccess: (newRunId) => { if (newRunId !== undefined) ctx.notify(replayAcceptedNotice(newRunId, locale), 'info'); cb.resetAndClose() },
                onError: cb.setError,
              })}
            />
          ) : null}
        </>
      ) : undefined}
      meta={runModelSpecs.length > 0 ? <RunModelBadges specs={runModelSpecs} max={3} /> : undefined}
    >
      {open ? (
        <div id={bodyId} className="wf-run-body flex-col gap-2">
          <WorkflowRunDetail
            run={run} conversationsById={conversationsById} childrenByNodeId={childrenByNodeId} descendantNodes={childNodes}
            inspectedNodeById={inspectedNodeById} inspectLoading={inspected.loading} inspectError={inspected.error}
            onRequestInspect={() => setNodeInspectRequested(true)} onRetryInspect={inspected.retry}
            hasResult={inspected.hasResult} hasResolvedResult={inspected.hasResolvedResult} resolvedResult={inspected.result}
            collapsibleResult resultOpen={resultOpen} onToggleResult={onToggleResult} selfStatusDiffers={selfStatus !== effectiveStatus}
            onAbort={run.status === 'running' ? () => void actionCtl.run('abort', { runId: run.id }, { key: `abort:${run.id}` }) : undefined}
            abortPending={actionCtl.pendingKey === `abort:${run.id}`} abortDisabled={actionCtl.pending}
          />
        </div>
      ) : undefined}
    </ExecutionCard>
  )
}

export function WorkflowWorkbenchPanel(props?: Partial<WorkbenchPanelProps>): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  const conversationId = props?.conversation?.id ?? ctx.conversationId
  const { conversations, conversationsById } = useConversationsById()
  const { runs, status: runsStatus, retry: retryRuns } = useWorkflowRunsDoc(conversationId)

  const requestedRunId = typeof props?.params?.['runId'] === 'string' && props.params['runId'] !== '' ? props.params['runId'] : undefined
  const [focusedRunId, setFocusedRunId] = useState<string | undefined>(requestedRunId)
  const scopeKey = conversationId !== undefined ? `conv:${conversationId}` : undefined
  const expanded = usePersistedIdList('expanded-run-ids', { scopeKey, enabled: conversationId !== undefined })
  const resultOpen = usePersistedIdList('result-open-run-ids', { scopeKey, enabled: conversationId !== undefined })

  const nodeRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const consumedFocus = useRef<{ conversationId: number | undefined; token: unknown } | null>(null)
  const scrolledToken = useRef<unknown>(undefined)
  const prevConvId = useRef<number | undefined>(conversationId)

  const focusToken = requestedRunId !== undefined ? (props?.params ?? requestedRunId) : undefined
  const isNewFocus = requestedRunId !== undefined && (consumedFocus.current === null || consumedFocus.current.conversationId !== conversationId || consumedFocus.current.token !== focusToken)
  const pendingFocusRunId = isNewFocus ? requestedRunId : undefined

  useEffect(() => {
    if (prevConvId.current !== conversationId) { prevConvId.current = conversationId; nodeRefs.current = {}; scrolledToken.current = undefined }
    if (requestedRunId !== undefined && isNewFocus) { consumedFocus.current = { conversationId, token: focusToken }; expanded.add(requestedRunId) }
    else if (requestedRunId === undefined) consumedFocus.current = { conversationId, token: undefined }
    setFocusedRunId(requestedRunId)
  }, [conversationId, focusToken, requestedRunId, isNewFocus, expanded.add])

  const tree = useMemo(() => (conversationId !== undefined ? buildExecutionTree({ rootConversationId: conversationId, conversations, runs }) : []), [conversationId, conversations, runs])

  useEffect(() => {
    if (conversationId === undefined || focusedRunId === undefined) return
    const token = props?.params ?? focusedRunId
    if (scrolledToken.current === token) return
    const matched = tree.find((n) => nodeMatchesRunId(n, focusedRunId))
    if (!matched) return
    const refKey = matched.run?.id ?? matched.key
    expanded.add(refKey)
    nodeRefs.current[refKey]?.scrollIntoView?.({ block: 'nearest' })
    scrolledToken.current = token
  }, [conversationId, focusedRunId, props?.params, tree, expanded.add])

  const resumableRuns = useMemo(() => (conversationId !== undefined ? listResumableFailedRuns(runs, conversationId) : []), [runs, conversationId])
  const batchResume = useResumeFailedRuns()

  return (
    <div className="wf-workbench flex-col gap-2">
      {/* 面板名已由右侧舞台标签承载，这里只保留本面板自己的真实数字与动作。 */}
      <PaneToolbar
        surface="transparent" border="none" className="wf-workbench-bar" label={t(COPY.workbenchTitle)}
        start={tree.length > 0 ? <Badge tone="neutral" className="wf-workbench-count tabular-nums" title={t(COPY.workbenchTitle)} aria-label={`${t(COPY.workbenchTitle)}: ${tree.length}`}>{tree.length}</Badge> : undefined}
        actions={
          <>
            {conversationId !== undefined && resumableRuns.length > 0 ? (
              <Button size="xs" icon="rotate-cw" pending={batchResume.pending} title={t(COPY.workbenchResumeTitle)} onClick={() => batchResume.resumeFailed({ conversationId }, { notifyNoneAsInfo: true })}>
                {workbenchResumeFailedButton(resumableRuns.length, locale)}
              </Button>
            ) : null}
            <Button size="xs" icon="folder" onClick={() => ctx.openScreen(`screen:${ctx.pluginId}/library`)}>{t(COPY.workbenchLibrary)}</Button>
          </>
        }
      />

      {conversationId === undefined ? <EmptyState compact title={t(COPY.workbenchNoConversation)} />
        : runsStatus === 'loading' && runs.length === 0 ? <LoadingState label={t(COPY.loading)} />
        : runsStatus === 'error' && runs.length === 0 ? <RetryableErrorCallout error={t(COPY.workbenchLoadError)} onRetry={retryRuns} />
        : tree.length === 0 ? <EmptyState compact title={t(COPY.workbenchNoRuns)} />
        : (
          <div className="wf-workbench-list flex-col gap-2">
            {tree.map((node) => {
              const run = node.run, itemKey = run?.id ?? node.key
              const isFocused = focusedRunId !== undefined && nodeMatchesRunId(node, focusedRunId)
              const isOpen = expanded.idSet.has(itemKey) || pendingFocusRunId === itemKey
              const toggleOpen = () => (isOpen ? expanded.remove(itemKey) : expanded.add(itemKey))
              return (
                <div key={node.key} data-run-id={run?.id} ref={(el) => { nodeRefs.current[itemKey] = el }} className={`wf-workbench-item${isFocused ? ' wf-workbench-focused' : ''}`}>
                  {node.kind === 'workflow' && run ? (
                    <WorkflowRunCard run={run} childNodes={node.children} conversationsById={conversationsById} open={isOpen} onToggle={toggleOpen} resultOpen={resultOpen.idSet.has(run.id)} onToggleResult={() => resultOpen.toggle(run.id)} />
                  ) : (
                    <ExecutionNodeRow node={toSyntheticWorkflowNode(node, { includeRunError: true })} run={run} parentConversationId={conversationId} childrenNodes={node.children} standalone open={isOpen} onToggleOpen={toggleOpen} />
                  )}
                </div>
              )
            })}
          </div>
        )}
    </div>
  )
}
