/**
 * Workbench-only workflow run card (`WorkflowRunCard`) and right workbench panel (`WorkflowWorkbenchPanel`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ConversationSummary, WorkbenchPanelProps } from '@helmx/protocol/browser'
import { Badge, Button, EmptyState, ExecutionCard, IconButton, LoadingState, PaneToolbar } from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import { compareSettledTasks } from '../execution-tree.js'
import { isActiveExecutionStatus } from '../execution-status.js'
import { COPY, replayAcceptedNotice, reportToggleLabel, resumeInitiatedNotice, selfVsSubtreeAriaLabel, statusLabel, workbenchResumeFailedButton, workflowLoadMoreLabel } from './copy.js'
import { WorkflowTimingClock } from './ElapsedClock.js'
import { ExecutionNodeRow } from './ExecutionNodeRow.js'
import { ProgressBadge, RetryableErrorCallout, RunModelBadges, StatusDot } from './ExecutionPrimitives.js'
import { WorkflowReplayPopover, WorkflowRunDetail } from './WorkflowRunDetail.js'
import {
  aggregateExecutionNodes, canReplayWorkflowRun, canResumeWorkflowRun, effectiveRunStatus,
  resolveNodeStatusSnippet, resolveRunDisplayName, resolveRunModelSpecs, statusFromRun, toSyntheticWorkflowNode, type ExecutionNode,
} from './models.js'
import { launchExistingWorkflowRun, useConversationsById, useInspectedRun, usePersistedIdList, useResumeFailedRuns, useT, useWorkflowAction } from './hooks.js'
import { useWorkflowTaskQuery } from './pagination.js'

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
              onClick={() => launchExistingWorkflowRun(actionCtl, {
                run, kind: 'resume',
                onSuccess: (newId) => { if (run.notify !== 'never') ctx.notify(resumeInitiatedNotice(newId, locale), 'info') },
              })}
            />
          ) : null}
          {canReplay ? (
            <WorkflowReplayPopover
              run={run} iconOnly buttonSize="xs" buttonVariant="secondary" popoverAlign="end"
              pending={actionCtl.pendingKey === `replay:${run.id}`} disabled={actionCtl.pending}
              onSubmitArgs={(args, cb) => launchExistingWorkflowRun(actionCtl, {
                run, kind: 'replay', args,
                onSuccess: (newRunId) => {
                  if (newRunId !== undefined && run.notify !== 'never') ctx.notify(replayAcceptedNotice(newRunId, locale), 'info')
                  cb.resetAndClose()
                },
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
  const requestedRunId = typeof props?.params?.['runId'] === 'string' && props.params['runId'] !== '' ? props.params['runId'] : undefined
  const query = useWorkflowTaskQuery(conversationId, requestedRunId, conversations)
  const head = query.pages?.[0]
  const focusKey = head?.focusRunId === requestedRunId ? head?.focusKey : undefined
  const scopeKey = conversationId !== undefined ? `conv:${conversationId}` : undefined
  const expanded = usePersistedIdList('expanded-run-ids', { scopeKey, enabled: conversationId !== undefined })
  const resultOpen = usePersistedIdList('result-open-run-ids', { scopeKey, enabled: conversationId !== undefined })

  const nodeRefs = useRef(new Map<string, HTMLDivElement>())
  const scrolledFocus = useRef<{ conversationId: number; key: string; token: unknown } | undefined>(undefined)

  const tree = useMemo(() => {
    if (head === undefined) return []
    const tasks = new Map(head.tasks.map(task => [task.key, task]))
    for (const page of query.pages?.slice(1) ?? []) {
      for (const task of page.tasks) if (!tasks.has(task.key)) tasks.set(task.key, task)
    }
    if (focusKey !== undefined && head.focusedTask && !tasks.has(head.focusedTask.key)) tasks.set(head.focusedTask.key, head.focusedTask)
    const all = [...tasks.values()]
    const active = (task: ExecutionNode) => isActiveExecutionStatus(task.aggregated.status)
    return [...all.filter(active), ...all.filter(task => !active(task)).sort(compareSettledTasks)]
  }, [head, query.pages, focusKey])

  const focusToken = props?.params ?? requestedRunId
  useEffect(() => {
    if (requestedRunId === undefined) scrolledFocus.current = undefined
    if (conversationId === undefined || focusKey === undefined || (scrolledFocus.current?.conversationId === conversationId && scrolledFocus.current.key === focusKey && scrolledFocus.current.token === focusToken)) return
    const row = nodeRefs.current.get(focusKey)
    if (row === undefined) return
    expanded.add(focusKey)
    row.scrollIntoView?.({ block: 'nearest' })
    scrolledFocus.current = { conversationId, key: focusKey, token: focusToken }
  }, [conversationId, focusKey, focusToken, requestedRunId, expanded.add])

  const resumableCount = head?.resumableCount ?? 0
  const total = head?.total ?? 0
  const batchResume = useResumeFailedRuns()

  return (
    <div className="wf-workbench flex-col gap-2">
      {/* 面板名已由右侧舞台标签承载，这里只保留本面板自己的真实数字与动作。 */}
      <PaneToolbar
        surface="transparent" border="none" className="wf-workbench-bar" label={t(COPY.workbenchTitle)}
        start={total > 0 ? <Badge tone="neutral" className="wf-workbench-count tabular-nums" title={t(COPY.workbenchTitle)} aria-label={`${t(COPY.workbenchTitle)}: ${total}`}>{total}</Badge> : undefined}
        actions={
          <>
            {conversationId !== undefined && resumableCount > 0 ? (
              <Button size="xs" icon="rotate-cw" pending={batchResume.pending} title={t(COPY.workbenchResumeTitle)} onClick={() => batchResume.resumeFailed({ conversationId }, query.reload)}>
                {workbenchResumeFailedButton(resumableCount, locale)}
              </Button>
            ) : null}
            <Button size="xs" icon="folder" onClick={() => ctx.openScreen(`screen:${ctx.pluginId}/library`)}>{t(COPY.workbenchLibrary)}</Button>
          </>
        }
      />

      {conversationId === undefined ? <EmptyState compact title={t(COPY.workbenchNoConversation)} />
        : query.loading ? <LoadingState label={t(COPY.loading)} />
        : query.error !== undefined && tree.length === 0 ? <RetryableErrorCallout error={query.error} onRetry={query.reload} />
        : tree.length === 0 ? <EmptyState compact title={t(COPY.workbenchNoRuns)} />
        : (
          <div className="wf-workbench-list flex-col gap-2">
            {tree.map((node) => {
              const run = node.run, itemKey = node.key
              const isFocused = focusKey === node.key
              const isOpen = expanded.idSet.has(itemKey)
              const toggleOpen = () => (isOpen ? expanded.remove(itemKey) : expanded.add(itemKey))
              return (
                <div key={node.key} data-run-id={run?.id} ref={(el) => { if (el === null) nodeRefs.current.delete(itemKey); else nodeRefs.current.set(itemKey, el) }} className={`wf-workbench-item${isFocused ? ' wf-workbench-focused' : ''}`}>
                  {node.kind === 'workflow' && run ? (
                    <WorkflowRunCard run={run} childNodes={node.children} conversationsById={conversationsById} open={isOpen} onToggle={toggleOpen} resultOpen={resultOpen.idSet.has(run.id)} onToggleResult={() => resultOpen.toggle(run.id)} />
                  ) : (
                    <ExecutionNodeRow node={toSyntheticWorkflowNode(node, { includeRunError: true })} run={run} parentConversationId={conversationId} childrenNodes={node.children} aggregateStatus={node.aggregated.status} standalone open={isOpen} onToggleOpen={toggleOpen} />
                  )}
                </div>
              )
            })}
            {query.error !== undefined ? <RetryableErrorCallout error={query.error} onRetry={query.reload} /> : null}
            {query.hasMore && query.error === undefined ? (
              <Button className="wf-workbench-more" variant="ghost" size="sm" pending={query.loadingMore} disabled={query.pending} onClick={query.loadMore}>
                {workflowLoadMoreLabel(Math.max(0, total - tree.length), locale)}
              </Button>
            ) : null}
          </div>
        )}
    </div>
  )
}
