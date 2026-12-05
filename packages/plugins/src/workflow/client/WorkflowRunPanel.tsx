/**
 * Workbench-only workflow run card (`WorkflowRunCard`) and right workbench panel
 * (`WorkflowWorkbenchPanel`), backed by the shared `<WorkflowRunDetail>` and
 * `<WorkflowReplayPopover>` components.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ConversationSummary, WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  EmptyState,
  ExecutionCard,
  HelmxIcon,
  IconButton,
  LoadingState,
  ModelBadge,
  Stack,
  StatusLight,
  resolveLocalizedText,
  usePersistedState,
} from '@helmx/ui'
import {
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
  reportToggleLabel,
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
  resolveRunModelSpecs,
  statusFromRun,
  type ExecutionNode,
} from './execution-model.js'
import { useInspectedRun, useWorkflowRunsDoc } from './hooks.js'
import { asPlainRecord, parseResumeFailedResult } from './parsers.js'

const MAX_RUN_MODEL_BADGES = 3
const MAX_PERSISTED_EXPANDED_RUNS = 64
const EMPTY_RUN_ID_LIST: string[] = []

function sanitizeRunIdList(ids: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    const trimmed = id.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_PERSISTED_EXPANDED_RUNS) break
  }
  return out
}

function parsePersistedRunIdList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const candidates: string[] = []
  for (const item of raw) {
    if (typeof item === 'string') candidates.push(item)
  }
  return sanitizeRunIdList(candidates)
}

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
  const runModelSpecs = useMemo(() => resolveRunModelSpecs(run, conversationsById), [run, conversationsById])
  const visibleRunModels = runModelSpecs.slice(0, MAX_RUN_MODEL_BADGES)
  const hiddenRunModels = runModelSpecs.slice(MAX_RUN_MODEL_BADGES)
  const totalNodes = run.nodes?.length ?? 0
  const doneNodes = run.nodes?.filter((n) => n.status === 'done').length ?? 0
  const canResume = canResumeWorkflowRun(run)
  const canReplay = canReplayWorkflowRun(run)
  const cardTone = effectiveStatus === 'error' ? 'error' : effectiveStatus === 'blocked' ? 'warn' : 'default'
  const hasHeaderBadges = Boolean(run.savedName) || totalNodes > 0
  const hasHeaderActions = canResume || canReplay

  return (
    <ExecutionCard
      containerHeader
      tone={cardTone}
      disclosure={{
        open,
        controls: bodyId,
        label: reportToggleLabel(displayName, open, locale),
        onToggle,
      }}
      status={(
        <StatusLight
          status={executionLightStatus(effectiveStatus)}
          label={statusAriaLabel ?? statusLabel(effectiveStatus, locale)}
        />
      )}
      title={displayName}
      badges={
        hasHeaderBadges ? (
          <>
            {run.savedName ? <Badge tone="neutral">{t(COPY.runSavedBadge)}</Badge> : null}
            {totalNodes > 0 ? (
              <Badge tone="neutral" className="tabular-nums">{`${doneNodes}/${totalNodes}`}</Badge>
            ) : null}
          </>
        ) : undefined
      }
      timing={<WorkflowTimingClock run={run} className="wf-run-elapsed" />}
      actions={
        hasHeaderActions ? (
          <>
            {canResume ? (
              <IconButton
                variant="secondary"
                size="xs"
                icon="rotate-cw"
                pending={actionCtl.pendingKey === `resume:${run.id}`}
                disabled={actionCtl.pending}
                label={t(COPY.resume)}
                title={t(COPY.resume)}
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
              />
            ) : null}
            {canReplay ? (
              <WorkflowReplayPopover
                run={run}
                iconOnly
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
          </>
        ) : undefined
      }
      meta={
        runModelSpecs.length > 0 ? (
          <>
            {visibleRunModels.map((spec) => (
              <ModelBadge
                key={`${spec.model}\0${spec.thinkingLevel ?? ''}`}
                model={spec.model}
                thinkingLevel={spec.thinkingLevel}
              />
            ))}
            {hiddenRunModels.length > 0 ? (
              <Badge
                tone="neutral"
                className="tabular-nums"
                title={hiddenRunModels
                  .map((s) => (s.thinkingLevel ? `${s.model} · ${s.thinkingLevel}` : s.model))
                  .join('\n')}
              >
                {`+${hiddenRunModels.length}`}
              </Badge>
            ) : null}
          </>
        ) : undefined
      }
    >
      {open ? (
        <div id={bodyId} className="wf-run-body">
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
            onAbort={
              run.status === 'running'
                ? () => void actionCtl.run('abort', { runId: run.id }, { key: `abort:${run.id}` })
                : undefined
            }
            abortPending={actionCtl.pendingKey === `abort:${run.id}`}
            abortDisabled={actionCtl.pending}
          />
        </div>
      ) : undefined}
    </ExecutionCard>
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

  const stateScopeKey = conversationId !== undefined ? `conv:${conversationId}` : undefined
  const [expandedRunIds, setExpandedRunIds, clearExpandedRunIds] = usePersistedState<string[]>(
    'expanded-run-ids',
    EMPTY_RUN_ID_LIST,
    {
      tier: 'session',
      scopeKey: stateScopeKey,
      enabled: conversationId !== undefined,
      parse: parsePersistedRunIdList,
    },
  )
  const [resultOpenRunIds, setResultOpenRunIds, clearResultOpenRunIds] = usePersistedState<string[]>(
    'result-open-run-ids',
    EMPTY_RUN_ID_LIST,
    {
      tier: 'session',
      scopeKey: stateScopeKey,
      enabled: conversationId !== undefined,
      parse: parsePersistedRunIdList,
    },
  )
  // Tracks ONLY manual collapse of currently-active cards so background refreshes never reopen them.
  const [collapsedActiveIds, setCollapsedActiveIds] = useState<Record<string, boolean>>({})

  const expandedRunIdsRef = useRef(expandedRunIds)
  expandedRunIdsRef.current = expandedRunIds
  const resultOpenRunIdsRef = useRef(resultOpenRunIds)
  resultOpenRunIdsRef.current = resultOpenRunIds

  const expandedRunIdSet = useMemo(() => new Set(expandedRunIds), [expandedRunIds])
  const resultOpenRunIdSet = useMemo(() => new Set(resultOpenRunIds), [resultOpenRunIds])

  const addExpandedRunId = useCallback(
    (id: string): void => {
      const trimmed = id.trim()
      if (trimmed === '' || expandedRunIdsRef.current.includes(trimmed)) return
      const next = sanitizeRunIdList([...expandedRunIdsRef.current, trimmed])
      expandedRunIdsRef.current = next
      setExpandedRunIds(next)
    },
    [setExpandedRunIds],
  )

  const removeExpandedRunId = useCallback(
    (id: string): void => {
      if (!expandedRunIdsRef.current.includes(id)) return
      const next = expandedRunIdsRef.current.filter((item) => item !== id)
      expandedRunIdsRef.current = next
      if (next.length === 0) clearExpandedRunIds()
      else setExpandedRunIds(next)
    },
    [clearExpandedRunIds, setExpandedRunIds],
  )

  const toggleResultOpenRunId = useCallback(
    (id: string): void => {
      const current = resultOpenRunIdsRef.current
      if (current.includes(id)) {
        const next = current.filter((item) => item !== id)
        resultOpenRunIdsRef.current = next
        if (next.length === 0) clearResultOpenRunIds()
        else setResultOpenRunIds(next)
      } else {
        const next = sanitizeRunIdList([...current, id])
        resultOpenRunIdsRef.current = next
        setResultOpenRunIds(next)
      }
    },
    [clearResultOpenRunIds, setResultOpenRunIds],
  )

  const nodeRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const consumedFocusTokenRef = useRef<{
    conversationId: number | undefined
    token: unknown
  } | null>(null)
  const scrolledToken = useRef<unknown>(undefined)
  const prevConversationId = useRef<number | undefined>(conversationId)

  const focusToken = requestedRunId !== undefined ? (props?.params ?? requestedRunId) : undefined
  const pendingFocusRunId =
    requestedRunId !== undefined &&
    (consumedFocusTokenRef.current === null ||
      consumedFocusTokenRef.current.conversationId !== conversationId ||
      consumedFocusTokenRef.current.token !== focusToken)
      ? requestedRunId
      : undefined

  useEffect(() => {
    const convChanged = prevConversationId.current !== conversationId
    if (convChanged) {
      prevConversationId.current = conversationId
      nodeRefs.current = {}
      scrolledToken.current = undefined
      setCollapsedActiveIds({})
      if (requestedRunId !== undefined) {
        consumedFocusTokenRef.current = { conversationId, token: focusToken }
        addExpandedRunId(requestedRunId)
      } else {
        consumedFocusTokenRef.current = { conversationId, token: undefined }
      }
    } else if (requestedRunId !== undefined) {
      const prev = consumedFocusTokenRef.current
      if (prev === null || prev.conversationId !== conversationId || prev.token !== focusToken) {
        consumedFocusTokenRef.current = { conversationId, token: focusToken }
        setCollapsedActiveIds((prevCollapsed) => {
          if (!prevCollapsed[requestedRunId]) return prevCollapsed
          const { [requestedRunId]: _dropped, ...rest } = prevCollapsed
          return rest
        })
        addExpandedRunId(requestedRunId)
      }
    } else {
      consumedFocusTokenRef.current = { conversationId, token: undefined }
    }
    setFocusedRunId(requestedRunId)
  }, [conversationId, focusToken, requestedRunId, addExpandedRunId])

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
    setCollapsedActiveIds((prev) => {
      if (!prev[refKey]) return prev
      const { [refKey]: _dropped, ...rest } = prev
      return rest
    })
    addExpandedRunId(refKey)
    const el = nodeRefs.current[refKey]
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' })
    scrolledToken.current = token
  }, [conversationId, focusedRunId, props?.params, tree, addExpandedRunId])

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
            const isOpen =
              expandedRunIdSet.has(itemKey) ||
              pendingFocusRunId === itemKey ||
              (isActive && collapsedActiveIds[itemKey] !== true)
            const toggleOpen = () => {
              if (isOpen) {
                removeExpandedRunId(itemKey)
                if (isActive) {
                  setCollapsedActiveIds((prev) => (prev[itemKey] ? prev : { ...prev, [itemKey]: true }))
                }
              } else {
                setCollapsedActiveIds((prev) => {
                  if (!prev[itemKey]) return prev
                  const { [itemKey]: _dropped, ...rest } = prev
                  return rest
                })
                addExpandedRunId(itemKey)
              }
            }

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
                    resultOpen={resultOpenRunIdSet.has(run.id)}
                    onToggleResult={() => toggleResultOpenRunId(run.id)}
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
