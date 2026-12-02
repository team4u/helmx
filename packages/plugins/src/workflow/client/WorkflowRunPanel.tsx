/**
 * Workbench-only workflow run card (`WorkflowRunCard`) and right workbench panel
 * (`WorkflowWorkbenchPanel`), backed by the shared `<WorkflowRunDetail>` and
 * `<WorkflowReplayPopover>` components.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ConversationSummary, WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  EmptyState,
  HelmxIcon,
  LoadingState,
  Stack,
  StatusLight,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  formatModelShortName,
  useConversations,
  usePluginAction,
  usePluginContext,
  usePluginLocale,
} from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import {
  COPY,
  actionFailedNotice,
  replayAcceptedNotice,
  resumeInitiatedNotice,
  selfVsSubtreeAriaLabel,
  statusLabel,
  workbenchResumeAllSkipped,
  workbenchResumeFailedButton,
  workbenchResumeInvalidResult,
  workbenchResumeStarted,
} from './copy.js'
import { WorkflowTimingClock } from './ElapsedClock.js'
import { ExecutionNodeRow } from './ExecutionNodeRow.js'
import { WorkflowReplayPopover, WorkflowRunDetail } from './WorkflowRunDetail.js'
import {
  aggregateExecutionNodes,
  buildExecutionTree,
  canReplayWorkflowRun,
  canResumeWorkflowRun,
  effectiveRunStatus,
  executionLightStatus,
  isActiveExecutionStatus,
  listResumableFailedRuns,
  resolveRunDisplayName,
  resolveRunModels,
  statusFromRun,
  type ExecutionNode,
} from './execution-model.js'
import { useInspectedRun, useWorkflowRunsDoc } from './hooks.js'
import { asPlainRecord, parseResumeFailedResult } from './parsers.js'

const MAX_RUN_MODEL_BADGES = 3

function nodeMatchesRunId(node: ExecutionNode, targetRunId: string): boolean {
  if (node.run?.id === targetRunId) return true
  return node.children.some((c) => nodeMatchesRunId(c, targetRunId))
}

interface WorkflowRunCardProps {
  run: WorkflowRunSummary
  childNodes: ReadonlyArray<ExecutionNode>
  conversationsById: ReadonlyMap<number, ConversationSummary>
  open: boolean
  onToggle: () => void
  resultOpen: boolean
  onToggleResult: () => void
}

function WorkflowRunCard(props: WorkflowRunCardProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const { run, childNodes, conversationsById, open, onToggle, resultOpen, onToggleResult } = props
  const bodyId = useId()

  // Lazy full `inspect` only when the user expands a slimmed result or slimmed step details (zero unnecessary requests on mount).
  const [nodeInspectRequested, setNodeInspectRequested] = useState(false)
  useEffect(() => {
    setNodeInspectRequested(false)
  }, [run.id])

  const needsResultInspect = resultOpen && run.result === undefined && run.hasResult === true
  const inspected = useInspectedRun(run, needsResultInspect || nodeInspectRequested, {
    requireResult: needsResultInspect,
  })
  const inspectedNodeById = useMemo(() => {
    if (inspected.nodes === undefined) return undefined
    const map = new Map<string, WorkflowNodeState>()
    for (const n of inspected.nodes) map.set(n.id, n)
    return map
  }, [inspected.nodes])

  const actionCtl = usePluginAction({
    notifyError: true,
    formatError: (err, id) =>
      actionFailedNotice(
        id === 'abort'
          ? t(COPY.abort)
          : id === 'run'
            ? run.status === 'completed'
              ? t(COPY.replay)
              : t(COPY.resume)
            : t(COPY.resume),
        err instanceof Error ? err.message : String(err),
        locale,
      ),
  })

  // O(1) lookup map from node.id -> ExecutionNode children (avoids O(N^2) scans).
  const childrenByNodeId = useMemo(() => {
    const map = new Map<string, ReadonlyArray<ExecutionNode>>()
    for (const c of childNodes) {
      if (c.runNode?.id !== undefined) map.set(c.runNode.id, c.children)
    }
    return map
  }, [childNodes])

  const subtree = useMemo(() => aggregateExecutionNodes(childNodes), [childNodes])
  const selfStatus = statusFromRun(run)
  const effectiveStatus = effectiveRunStatus(run, subtree)
  const statusAriaLabel =
    effectiveStatus !== selfStatus ? selfVsSubtreeAriaLabel(selfStatus, effectiveStatus, locale) : undefined
  const displayName = resolveRunDisplayName(run)
  const runModels = useMemo(() => resolveRunModels(run, conversationsById), [run, conversationsById])
  const visibleRunModels = runModels.slice(0, MAX_RUN_MODEL_BADGES)
  const hiddenRunModels = runModels.slice(MAX_RUN_MODEL_BADGES)
  const totalNodes = run.nodes?.length ?? 0
  const doneNodes = run.nodes?.filter((n) => n.status === 'done').length ?? 0
  const canResume = canResumeWorkflowRun(run)
  const canReplay = canReplayWorkflowRun(run)

  return (
    <div className={`wf-run-card${effectiveStatus === 'error' ? ' wf-run-card-error' : ''}`}>
      <div className="wf-run-header">
        <div className="wf-run-head">
          <button
            type="button"
            className="wf-run-toggle"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={onToggle}
          >
            <HelmxIcon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
            <StatusLight
              status={executionLightStatus(effectiveStatus)}
              label={statusAriaLabel ?? statusLabel(effectiveStatus, locale)}
            />
            <span className="wf-run-title" title={displayName}>
              {displayName}
            </span>
            {run.savedName ? <Badge tone="neutral">{t(COPY.runSavedBadge)}</Badge> : null}
            {totalNodes > 0 ? (
              <Badge tone="neutral" className="tabular-nums">{`${doneNodes}/${totalNodes}`}</Badge>
            ) : null}
            <WorkflowTimingClock run={run} className="wf-run-elapsed" />
          </button>

          <div className="wf-run-actions">
            {run.status === 'running' ? (
              <Button
                variant="danger"
                size="xs"
                icon="square"
                disabled={actionCtl.pending}
                onClick={() => void actionCtl.run('abort', { runId: run.id }, { key: `abort:${run.id}` })}
              >
                {t(COPY.abort)}
              </Button>
            ) : null}
            {canResume ? (
              <Button
                size="xs"
                icon="rotate-cw"
                pending={actionCtl.pendingKey === `resume:${run.id}`}
                disabled={actionCtl.pending}
                onClick={() =>
                  void actionCtl.run(
                    'run',
                    {
                      resumeFromRunId: run.id,
                      ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
                    },
                    {
                      key: `resume:${run.id}`,
                      onSuccess: (raw) => {
                        const newId = asPlainRecord(asPlainRecord(raw)?.['run'])?.['id']
                        ctx.notify(resumeInitiatedNotice(typeof newId === 'string' ? newId : undefined, locale))
                      },
                    },
                  )
                }
              >
                {t(COPY.resume)}
              </Button>
            ) : null}
            {canReplay ? (
              <WorkflowReplayPopover
                run={run}
                buttonSize="xs"
                buttonVariant="secondary"
                popoverAlign="end"
                pending={actionCtl.pendingKey === `replay:${run.id}`}
                disabled={actionCtl.pending}
                onSubmitArgs={(args, callbacks) => {
                  void actionCtl.run(
                    'run',
                    {
                      resumeFromRunId: run.id,
                      ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
                      ...(args !== undefined ? { args } : {}),
                    },
                    {
                      key: `replay:${run.id}`,
                      onSuccess: (raw) => {
                        const newRunId = asPlainRecord(asPlainRecord(raw)?.['run'])?.['id']
                        if (typeof newRunId === 'string') {
                          ctx.notify(replayAcceptedNotice(newRunId, locale))
                        }
                        callbacks.resetAndClose()
                      },
                      onError: (msg) => callbacks.setError(msg),
                    },
                  )
                }}
              />
            ) : null}
          </div>
        </div>
        {runModels.length > 0 ? (
          <div className="wf-run-meta">
            {visibleRunModels.map((model) => (
              <Badge key={model} tone="neutral" mono className="wf-model-badge" title={model}>
                {formatModelShortName(model)}
              </Badge>
            ))}
            {hiddenRunModels.length > 0 ? (
              <Badge tone="neutral" className="tabular-nums" title={hiddenRunModels.join('\n')}>
                {`+${hiddenRunModels.length}`}
              </Badge>
            ) : null}
          </div>
        ) : null}
      </div>

      <div id={bodyId} hidden={!open}>
        {open ? (
          <div className="wf-run-body">
            <WorkflowRunDetail
              run={run}
              conversationsById={conversationsById}
              childrenByNodeId={childrenByNodeId}
              descendantNodes={childNodes}
              inspectedNodeById={inspectedNodeById}
              inspectLoading={inspected.loading}
              inspectError={inspected.error}
              onRequestInspect={() => setNodeInspectRequested(true)}
              onRetryInspect={inspected.retry}
              hasResult={inspected.hasResult}
              hasResolvedResult={inspected.hasResolvedResult}
              resolvedResult={inspected.result}
              collapsibleResult
              resultOpen={resultOpen}
              onToggleResult={onToggleResult}
              showModeRow={false}
              showPhasesHeading={false}
            />
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function WorkflowWorkbenchPanel(props?: Partial<WorkbenchPanelProps>): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const conversationId = props?.conversation?.id ?? ctx.conversationId
  const conversations = useConversations()
  const { runs, status: runsStatus, retry: retryRuns } = useWorkflowRunsDoc(conversationId)

  const requestedRunId =
    typeof props?.params?.['runId'] === 'string' && props.params['runId'] !== '' ? props.params['runId'] : undefined
  const [focusedRunId, setFocusedRunId] = useState<string | undefined>(requestedRunId)
  // Tracks ONLY explicit user toggles and one-shot timeline deep-link opens; never overwrites manual collapse on re-render.
  const [userOpenOverrides, setUserOpenOverrides] = useState<Record<string, boolean>>(() =>
    requestedRunId !== undefined ? { [requestedRunId]: true } : {},
  )
  const [resultOpenIds, setResultOpenIds] = useState<Record<string, boolean>>({})
  const nodeRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const consumedFocusTokenRef = useRef<unknown>(
    requestedRunId !== undefined ? (props?.params ?? requestedRunId) : undefined,
  )
  const scrolledToken = useRef<unknown>(undefined)
  const prevConversationId = useRef<number | undefined>(conversationId)

  useEffect(() => {
    const convChanged = prevConversationId.current !== conversationId
    if (convChanged) {
      prevConversationId.current = conversationId
      nodeRefs.current = {}
      scrolledToken.current = undefined
      setResultOpenIds({})
      if (requestedRunId !== undefined) {
        consumedFocusTokenRef.current = props?.params ?? requestedRunId
        setUserOpenOverrides({ [requestedRunId]: true })
      } else {
        consumedFocusTokenRef.current = undefined
        setUserOpenOverrides({})
      }
    } else if (requestedRunId !== undefined) {
      const token = props?.params ?? requestedRunId
      if (consumedFocusTokenRef.current !== token) {
        consumedFocusTokenRef.current = token
        setUserOpenOverrides((prev) => ({ ...prev, [requestedRunId]: true }))
      }
    } else {
      consumedFocusTokenRef.current = undefined
    }
    setFocusedRunId(requestedRunId)
  }, [conversationId, props?.params, requestedRunId])

  const tree = useMemo(
    () =>
      conversationId !== undefined
        ? buildExecutionTree({ rootConversationId: conversationId, conversations, runs })
        : [],
    [conversationId, conversations, runs],
  )
  const conversationsById = useMemo(() => new Map(conversations.map((c) => [c.id, c])), [conversations])

  useEffect(() => {
    if (conversationId === undefined || focusedRunId === undefined) return
    const token = props?.params ?? focusedRunId
    if (scrolledToken.current === token) return
    const matched = tree.find((n) => nodeMatchesRunId(n, focusedRunId))
    if (matched === undefined) return
    const refKey = matched.run?.id ?? matched.key
    setUserOpenOverrides((prev) => (prev[refKey] === true ? prev : { ...prev, [refKey]: true }))
    const el = nodeRefs.current[refKey]
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' })
    scrolledToken.current = token
  }, [conversationId, focusedRunId, props?.params, tree])

  const resumableRuns = useMemo(
    () => (conversationId !== undefined ? listResumableFailedRuns(runs, conversationId) : []),
    [runs, conversationId],
  )

  const batchResumeCtl = usePluginAction({
    notifyError: true,
    formatError: (err) => actionFailedNotice(t(COPY.resume), err instanceof Error ? err.message : String(err), locale),
  })

  const handleResumeFailed = (): void => {
    if (conversationId === undefined) return
    void batchResumeCtl.run(
      'resume_failed',
      { conversationId },
      {
        onSuccess: (raw) => {
          const parsed = parseResumeFailedResult(raw)
          if (parsed === undefined) {
            ctx.notify(workbenchResumeInvalidResult(locale), 'error')
            return
          }
          if (parsed.resumedCount === 0 && parsed.skippedCount > 0) {
            ctx.notify(workbenchResumeAllSkipped(parsed.skippedCount, locale), 'warning')
          } else if (parsed.resumedCount === 0) {
            ctx.notify(t(COPY.workbenchResumeNone))
          } else {
            ctx.notify(workbenchResumeStarted(parsed.resumedCount, parsed.skippedCount, locale))
          }
        },
      },
    )
  }

  return (
    <div className="wf-workbench">
      <div className="wf-workbench-head">
        <span className="wf-workbench-title">
          <HelmxIcon name="workflow" size={14} />
          <span>{t(COPY.workbenchTitle)}</span>
          {tree.length > 0 ? <Badge tone="neutral" className="tabular-nums">{tree.length}</Badge> : null}
        </span>
        <Stack direction="horizontal" gap="sm" align="center" wrap>
          {conversationId !== undefined && resumableRuns.length > 0 ? (
            <Button
              size="xs"
              icon="rotate-cw"
              pending={batchResumeCtl.pending}
              title={t(COPY.workbenchResumeTitle)}
              onClick={handleResumeFailed}
            >
              {workbenchResumeFailedButton(resumableRuns.length, locale)}
            </Button>
          ) : null}
          <Button
            size="xs"
            icon="folder"
            onClick={() => ctx.openScreen(`screen:${ctx.pluginId}/library`)}
          >
            {t(COPY.workbenchLibrary)}
          </Button>
        </Stack>
      </div>

      {conversationId === undefined ? (
        <EmptyState compact title={t(COPY.workbenchNoConversation)} />
      ) : runsStatus === 'loading' && runs.length === 0 ? (
        <LoadingState label={t(COPY.loading)} />
      ) : runsStatus === 'error' && runs.length === 0 ? (
        <Callout tone="err">
          <div>{t(COPY.workbenchLoadError)}</div>
          <Button size="xs" onClick={retryRuns}>
            {t(COPY.retry)}
          </Button>
        </Callout>
      ) : tree.length === 0 ? (
        <EmptyState compact title={t(COPY.workbenchNoRuns)} />
      ) : (
        <div className="wf-workbench-list">
          {tree.map((node) => {
            const run = node.run
            const itemKey = run?.id ?? node.key
            const isFocused = focusedRunId !== undefined && nodeMatchesRunId(node, focusedRunId)
            const isActive = isActiveExecutionStatus(node.aggregated.status)
            const isOpen = userOpenOverrides[itemKey] ?? isActive
            const toggleOpen = () =>
              setUserOpenOverrides((prev) => ({
                ...prev,
                [itemKey]: !(prev[itemKey] ?? isActive),
              }))

            return (
              <div
                key={node.key}
                data-run-id={run?.id}
                ref={(el) => {
                  nodeRefs.current[itemKey] = el
                }}
                className={`wf-workbench-item${isFocused ? ' wf-workbench-focused' : ''}`}
              >
                {node.kind === 'workflow' && run !== undefined ? (
                  <WorkflowRunCard
                    run={run}
                    childNodes={node.children}
                    conversationsById={conversationsById}
                    open={isOpen}
                    onToggle={toggleOpen}
                    resultOpen={resultOpenIds[run.id] ?? false}
                    onToggleResult={() =>
                      setResultOpenIds((prev) => ({ ...prev, [run.id]: !(prev[run.id] ?? false) }))
                    }
                  />
                ) : (
                  <ExecutionNodeRow
                    node={
                      node.runNode ?? {
                        id: node.key,
                        kind: node.kind === 'action' ? 'action' : 'agent',
                        label: node.label ?? run?.name ?? node.key,
                        status:
                          node.status === 'working' || node.status === 'blocked'
                            ? 'running'
                            : node.status === 'done'
                              ? 'done'
                              : node.status === 'aborted'
                                ? 'aborted'
                                : node.status === 'error'
                                  ? 'failed'
                                  : 'pending',
                        ...(node.conversationId !== undefined ? { conversationId: node.conversationId } : {}),
                        ...(run?.error !== undefined ? { error: run.error } : {}),
                      }
                    }
                    run={run}
                    parentConversationId={conversationId}
                    childrenNodes={node.children}
                    standalone
                    open={isOpen}
                    onToggleOpen={toggleOpen}
                  />
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
