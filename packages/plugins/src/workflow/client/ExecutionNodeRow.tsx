/**
 * Unified Workbench execution node row (agent — native or external — and action)
 * plus single shared `<WorktreeSlots>` renderer for `builtin:workflow/worktree-inspect`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useId, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  HelmxIcon,
  IconButton,
  KvGrid,
  LoadingState,
  StatusLight,
  formatCompactTimestamp,
  formatDurationMs,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  MarkdownView,
  PluginSlot,
  formatModelShortName,
  useConversation,
  usePluginAction,
  usePluginContext,
  usePluginLocale,
} from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary, WorktreeExecutionDescriptor } from '../../contracts-types.js'
import {
  COPY,
  actionFailedNotice,
  attemptBadge,
  nonResumableReasonLabel,
  resumeInitiatedNotice,
  statusLabel,
  traceOpenChildLabel,
  worktreeBadgeTitle,
} from './copy.js'
import { ElapsedClock } from './ElapsedClock.js'
import { useInspectedRun } from './hooks.js'
import {
  canResumeSubagentRun,
  executionLightStatus,
  formatNodeStats,
  isManagedWorktree,
  resolveLiveSnippet,
  resolveNodeElapsedMs,
  resolveNodeModel,
  resolveNodeTitle,
  statusFromConversation,
  statusFromRunNode,
  type ExecutionNode,
  type ExecutionStatus,
} from './execution-model.js'
import { asPlainRecord, isPlaceholderNodeLabel, stringifyPretty } from './parsers.js'

export interface WorktreeSlotsProps {
  worktree?: WorktreeExecutionDescriptor
  nodeId?: string
  taskLabel?: string
  parentConversationId?: number
}

export function WorktreeSlots(props: WorktreeSlotsProps): ReactNode {
  const { worktree } = props
  if (worktree === undefined) return null
  return (
    <PluginSlot
      name="worktree-inspect"
      slotProps={{
        worktree: {
          path: worktree.path,
          branch: worktree.branch,
          ...(worktree.id !== undefined ? { id: worktree.id } : {}),
        },
        nodeId: props.nodeId,
        baseCommit: worktree.baseCommit,
        taskLabel: !isPlaceholderNodeLabel(props.taskLabel) ? props.taskLabel : undefined,
        parentConversationId: props.parentConversationId,
      }}
    />
  )
}

export interface ExecutionNodeRowProps {
  /** Tree node (from buildExecutionTree) or standalone run node inside a WorkflowRunCard phase. */
  node: WorkflowNodeState
  /** Parent workflow or background subagent run owning this node (when applicable). */
  run?: WorkflowRunSummary
  /** Parent conversation id (for worktree review handoff; optional for pure-action standalone runs). */
  parentConversationId?: number
  /** Nested execution children (descendant subagents / workflows). */
  childrenNodes?: ReadonlyArray<ExecutionNode>
  /** True when rendered as a top-level standalone subagent card in the Workbench. */
  standalone?: boolean
  /** Indentation depth for nested rows. */
  depth?: number
  /** Parent-hydrated node snapshot from lazy `inspect` (within WorkflowRunCard). */
  inspectedNode?: WorkflowNodeState
  /** Parent `WorkflowRunCard` lazy inspect loading flag. */
  inspectLoading?: boolean
  /** Parent `WorkflowRunCard` lazy inspect error message. */
  inspectError?: string
  /** Requests parent `WorkflowRunCard` to trigger lazy `inspect` on detail expansion. */
  onRequestInspect?: () => void
  /** Retries failed parent `WorkflowRunCard` lazy `inspect`. */
  onRetryInspect?: () => void
  /** Controlled outer collapse state for top-level standalone cards in Workbench. */
  open?: boolean
  /** Toggles outer collapse state for top-level standalone cards in Workbench. */
  onToggleOpen?: () => void
}

export function ExecutionNodeRow(props: ExecutionNodeRowProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const {
    node,
    run,
    parentConversationId,
    childrenNodes = [],
    standalone = false,
    depth = 0,
    inspectedNode,
    inspectLoading,
    inspectError,
    onRequestInspect,
    onRetryInspect,
    open,
    onToggleOpen,
  } = props

  const convId = node.conversationId
  const isAction = node.kind === 'action'
  const conv = useConversation(convId, { includeDetail: false })
  const summary = conv.summary
  const pendingAsk = conv.pendingAsks[0]

  const isCollapsibleStandalone = standalone && onToggleOpen !== undefined
  const cardOpen = isCollapsibleStandalone ? (open ?? false) : true
  const bodyId = useId()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const detailsId = useId()

  const status: ExecutionStatus = useMemo(() => {
    if (isAction) return statusFromRunNode(node)
    if (convId !== undefined) {
      if (pendingAsk !== undefined) return 'blocked'
      const nodeToolStatus: 'running' | 'done' | 'error' | 'unknown' =
        node.status === 'running' ? 'running' : node.status === 'failed' ? 'error' : node.status === 'done' ? 'done' : 'unknown'
      return node.status === 'aborted'
        ? 'aborted'
        : statusFromConversation(summary, standalone ? run : undefined, nodeToolStatus)
    }
    return statusFromRunNode(node)
  }, [isAction, convId, pendingAsk, summary, standalone, run, node])

  const isRunning = status === 'working' || status === 'blocked'
  // Settled collapsible standalone cards (or external ones without a child drawer) expand details together with the outer card; running child-conversation ones keep prompt/output behind the inner toggle.
  const showDetails = isCollapsibleStandalone
    ? cardOpen && (convId === undefined || !isRunning || detailsOpen)
    : detailsOpen

  const standaloneNeedsInspect =
    standalone &&
    run !== undefined &&
    node.output === undefined &&
    run.result === undefined &&
    (node.outputPreview !== undefined || run.hasResult === true)
  const standaloneInspected = useInspectedRun(
    standalone ? run : undefined,
    showDetails && standaloneNeedsInspect,
    { requireResult: run?.hasResult === true && node.outputPreview === undefined },
  )
  const hydratedNode = standalone
    ? (standaloneInspected.nodes?.find((n) => n.id === node.id) ?? standaloneInspected.nodes?.[0])
    : inspectedNode
  const effectiveNode = hydratedNode !== undefined ? { ...node, ...hydratedNode } : node
  const resolvedOutput = effectiveNode.output ?? (standalone ? (run?.result ?? standaloneInspected.result) : undefined)
  const outputPretty = useMemo(() => stringifyPretty(resolvedOutput), [resolvedOutput])
  const hasSlimmedOutput =
    resolvedOutput === undefined && (node.outputPreview !== undefined || (standalone && run?.hasResult === true))
  const effectiveInspectLoading = standalone ? standaloneInspected.loading : (inspectLoading ?? false)
  const effectiveInspectError = standalone ? standaloneInspected.error : inspectError
  const effectiveInspectRetry = standalone ? standaloneInspected.retry : onRetryInspect

  const toggleDetails = (): void => {
    const next = !detailsOpen
    setDetailsOpen(next)
    if (next && !standalone && hasSlimmedOutput) {
      onRequestInspect?.()
    }
  }

  const actionCtl = usePluginAction({
    notifyError: true,
    formatError: (err, id) =>
      actionFailedNotice(
        id === 'abort' ? t(COPY.abort) : t(COPY.resume),
        err instanceof Error ? err.message : String(err),
        locale,
      ),
  })

  const resolvedTitle = useMemo(
    () =>
      resolveNodeTitle(
        {
          kind: isAction ? 'action' : 'agent',
          conversationId: convId,
          summary,
          run: standalone ? run : undefined,
          runNode: node,
        },
        locale,
      ),
    [isAction, convId, summary, standalone, run, node, locale],
  )

  const snippet = useMemo(
    () =>
      resolveLiveSnippet(
        {
          status,
          summary,
          live: status === 'working' ? conv.live : undefined,
          pendingAsk,
          run: standalone ? run : undefined,
          runNode: node,
          loadError: conv.loadError,
        },
        locale,
      ),
    [status, summary, conv.live, conv.loadError, pendingAsk, standalone, run, node, locale],
  )

  const stats = useMemo(() => formatNodeStats(effectiveNode), [effectiveNode])
  const resolvedModel = useMemo(() => resolveNodeModel(effectiveNode, summary), [effectiveNode, summary])
  const resolvedModelShort = useMemo(() => formatModelShortName(resolvedModel), [resolvedModel])
  const nonResumableCode =
    standalone && run?.resumedByRunId === undefined && run?.resumable === false ? run.nonResumableCode : undefined
  const hasDetailContent =
    hasSlimmedOutput ||
    effectiveNode.agentType !== undefined ||
    effectiveNode.executionId !== undefined ||
    effectiveNode.nodeId !== undefined ||
    effectiveNode.effectiveCwd !== undefined ||
    effectiveNode.worktree !== undefined ||
    effectiveNode.gateCommand !== undefined ||
    effectiveNode.gate !== undefined ||
    effectiveNode.prompt !== undefined ||
    outputPretty !== undefined ||
    effectiveNode.error !== undefined ||
    nonResumableCode !== undefined

  const startedAt = effectiveNode.startedAt ?? (standalone ? run?.createdAt : undefined)
  const settledMs = resolveNodeElapsedMs(effectiveNode)

  const showAbort = standalone && run !== undefined && run.status === 'running'
  const showResume = standalone && canResumeSubagentRun(run)
  const inspectNodeId = effectiveNode.nodeId ?? (summary?.nodeId && summary.nodeId !== '' ? summary.nodeId : undefined)

  const kvItems = useMemo(() => {
    const items: Array<{ key: ReactNode; value: ReactNode }> = []
    if (effectiveNode.startedAt !== undefined) {
      items.push({ key: t(COPY.runKvCreatedAt), value: <span className="tabular-nums">{formatCompactTimestamp(effectiveNode.startedAt)}</span> })
    }
    if (effectiveNode.agentType) items.push({ key: t(COPY.nodeKvBackend), value: <span className="mono">{effectiveNode.agentType}</span> })
    if (effectiveNode.executionId) items.push({ key: t(COPY.nodeKvExecution), value: <span className="mono">{effectiveNode.executionId}</span> })
    if (inspectNodeId) items.push({ key: t(COPY.nodeKvNode), value: <span className="mono">{inspectNodeId}</span> })
    if (effectiveNode.effectiveCwd) items.push({ key: t(COPY.nodeKvCwd), value: <span className="mono">{effectiveNode.effectiveCwd}</span> })
    if (effectiveNode.worktree) {
      items.push({ key: t(COPY.nodeKvWorktree), value: <span className="mono">{`${effectiveNode.worktree.branch} @ ${effectiveNode.worktree.path}`}</span> })
    }
    if (resolvedModel !== undefined) items.push({ key: t(COPY.nodeKvModel), value: <span className="mono">{resolvedModel}</span> })
    if (settledMs !== undefined) items.push({ key: t(COPY.nodeKvDuration), value: <span className="tabular-nums">{formatDurationMs(settledMs)}</span> })
    if (effectiveNode.tokens !== undefined && effectiveNode.tokens > 0) {
      items.push({ key: t(COPY.nodeKvTokens), value: <span className="tabular-nums">{effectiveNode.tokens.toLocaleString()}</span> })
    }
    if (nonResumableCode !== undefined) {
      items.push({ key: t(COPY.runKvResumability), value: nonResumableReasonLabel(nonResumableCode, locale) })
    }
    return items
  }, [effectiveNode, inspectNodeId, resolvedModel, settledMs, nonResumableCode, locale])

  const rowClass = [
    'wf-node-card',
    status === 'error' ? 'wf-node-card-error' : '',
    status === 'blocked' ? 'wf-node-card-warn' : '',
    depth > 0 ? 'wf-node-card-nested' : '',
  ]
    .filter(Boolean)
    .join(' ')

  const worktreeIsManaged = node.worktree !== undefined && isManagedWorktree(node.worktree)
  const worktreeTooltip =
    node.worktree !== undefined ? worktreeBadgeTitle(node.worktree.branch, node.worktree.path, locale) : undefined
  const hasMetaRow =
    resolvedModelShort !== '' ||
    Boolean(node.cached) ||
    (node.attempt !== undefined && node.attempt > 1) ||
    node.gate !== undefined ||
    stats.length > 0

  const headerCore = (
    <>
      <StatusLight status={executionLightStatus(status)} label={statusLabel(status, locale)} />
      <span className="wf-node-title" title={resolvedTitle.text}>
        {resolvedTitle.text}
      </span>
      {convId !== undefined && !resolvedTitle.isFallback ? (
        <span className="wf-node-id tabular-nums">{`#${convId}`}</span>
      ) : null}
      {convId === undefined && node.executionId ? (
        <span className="wf-node-id mono" title={node.executionId}>
          {node.executionId}
        </span>
      ) : null}
      {isAction ? (
        <Badge tone="neutral">{t(COPY.actionLabel)}</Badge>
      ) : null}
      {node.worktree ? (
        <Badge
          tone="neutral"
          icon="git-branch"
          className={`wf-wt-badge${worktreeIsManaged ? ' wf-wt-badge-compact' : ''}`}
          title={worktreeTooltip}
          aria-label={worktreeTooltip}
        >
          {!worktreeIsManaged ? <span className="wf-wt-branch">{node.worktree.branch}</span> : null}
        </Badge>
      ) : null}
      <ElapsedClock
        active={isRunning}
        startedAt={startedAt}
        settledMs={settledMs}
        awaitingApproval={status === 'blocked'}
        className="wf-node-elapsed"
      />
    </>
  )

  const useInnerDetailsToggle = (!isCollapsibleStandalone || (convId !== undefined && isRunning)) && hasDetailContent

  const detailsBlock =
    showDetails && hasDetailContent ? (
      <div className="wf-node-details selectable">
        {kvItems.length > 0 ? <KvGrid items={kvItems} /> : null}
        {effectiveNode.gateCommand !== undefined || effectiveNode.gate !== undefined ? (
          <div className="wf-detail-block">
            <div className="trace-section-label">{t(COPY.nodeSectionGate)}</div>
            {effectiveNode.gateCommand ? (
              <pre className="code-block-pre wf-pre">
                <code>{effectiveNode.gateCommand}</code>
              </pre>
            ) : null}
            {effectiveNode.gate !== undefined && effectiveNode.gate.output !== '' ? (
              <pre className={`code-block-pre wf-pre${effectiveNode.gate.ok ? '' : ' wf-pre-err'}`}>
                <code>{effectiveNode.gate.output}</code>
              </pre>
            ) : null}
          </div>
        ) : null}
        {effectiveNode.prompt ? (
          <div className="wf-detail-block">
            <div className="trace-section-label">{t(COPY.nodeSectionPrompt)}</div>
            <MarkdownView
              text={effectiveNode.prompt}
              conversationId={convId ?? parentConversationId}
              className="wf-result-markdown wf-node-md-box"
              breaks
            />
          </div>
        ) : null}
        {outputPretty !== undefined || (hasSlimmedOutput && (effectiveInspectLoading || effectiveInspectError !== undefined)) ? (
          <div className="wf-detail-block">
            <div className="trace-section-label">{t(COPY.nodeSectionOutput)}</div>
            {outputPretty !== undefined ? (
              typeof resolvedOutput === 'string' ? (
                <MarkdownView
                  text={resolvedOutput}
                  conversationId={convId ?? parentConversationId}
                  className="wf-result-markdown wf-node-md-box"
                />
              ) : (
                <pre className="code-block-pre wf-pre">
                  <code>{outputPretty}</code>
                </pre>
              )
            ) : effectiveInspectError !== undefined ? (
              <Callout tone="err">
                <div>{effectiveInspectError}</div>
                {effectiveInspectRetry !== undefined ? (
                  <Button size="xs" onClick={effectiveInspectRetry}>
                    {t(COPY.retry)}
                  </Button>
                ) : null}
              </Callout>
            ) : (
              <LoadingState label={t(COPY.loading)} />
            )}
          </div>
        ) : null}
        {effectiveNode.error ? (
          <Callout tone={effectiveNode.status === 'aborted' ? 'warn' : 'err'}>{effectiveNode.error}</Callout>
        ) : null}
      </div>
    ) : null

  const bodyContent = (
    <>
      {hasMetaRow ? (
        <div className="wf-node-meta">
          {resolvedModelShort !== '' ? (
            <Badge tone="neutral" mono className="wf-model-badge" title={resolvedModel}>
              {resolvedModelShort}
            </Badge>
          ) : null}
          {node.cached ? <Badge tone="warn">{t(COPY.runCachedBadge)}</Badge> : null}
          {node.attempt !== undefined && node.attempt > 1 ? (
            <Badge tone="neutral">{attemptBadge(node.attempt, locale)}</Badge>
          ) : null}
          {node.gate !== undefined ? (
            <Badge tone={node.gate.ok ? 'ok' : 'err'}>
              {t(node.gate.ok ? COPY.runGatePassed : COPY.runGateFailed)}
            </Badge>
          ) : null}
          {stats.length > 0 ? <span className="wf-node-stats tabular-nums">{stats.join(' · ')}</span> : null}
        </div>
      ) : null}

      {snippet !== undefined ? (
        <div
          className={`wf-node-subline${snippet.isError ? ' wf-node-subline-error' : ''}`}
          title={snippet.tag ? `${snippet.tag}: ${snippet.text}` : snippet.text}
        >
          {snippet.tag ? <span className="wf-node-subline-tag">{`${snippet.tag}:`}</span> : null}
          <span className="wf-node-subline-text">{snippet.text}</span>
        </div>
      ) : null}

      {useInnerDetailsToggle ? (
        <div id={detailsId} hidden={!detailsOpen}>
          {detailsBlock}
        </div>
      ) : (
        detailsBlock
      )}

      {node.worktree !== undefined ? (
        <WorktreeSlots
          worktree={node.worktree}
          nodeId={inspectNodeId}
          taskLabel={node.label}
          parentConversationId={parentConversationId}
        />
      ) : null}

      {childrenNodes.length > 0 ? (
        <div className="wf-node-children">
          {childrenNodes.map((child) => {
            const syntheticNode: WorkflowNodeState = child.runNode ?? {
              id: child.key,
              kind: child.kind === 'action' ? 'action' : 'agent',
              label: child.label ?? child.run?.name ?? child.key,
              status:
                child.status === 'working' || child.status === 'blocked'
                  ? 'running'
                  : child.status === 'done'
                    ? 'done'
                    : child.status === 'aborted'
                      ? 'aborted'
                      : child.status === 'error'
                        ? 'failed'
                        : 'pending',
              ...(child.conversationId !== undefined ? { conversationId: child.conversationId } : {}),
            }
            return (
              <ExecutionNodeRow
                key={child.key}
                node={syntheticNode}
                run={child.run}
                parentConversationId={convId ?? parentConversationId}
                childrenNodes={child.children}
                standalone={child.run?.kind === 'subagent' && child.run !== run}
                depth={depth + 1}
              />
            )
          })}
        </div>
      ) : null}
    </>
  )

  return (
    <div className={rowClass}>
      <div className="wf-node-header">
        {isCollapsibleStandalone && convId !== undefined ? (
          <IconButton
            variant="ghost"
            size="xs"
            className="wf-node-collapse-btn"
            icon={cardOpen ? 'chevron-down' : 'chevron-right'}
            aria-expanded={cardOpen}
            aria-controls={bodyId}
            label={t(cardOpen ? COPY.collapseDetails : COPY.expandDetails)}
            onClick={onToggleOpen}
          />
        ) : null}
        {convId !== undefined ? (
          <button
            type="button"
            className="wf-node-main wf-node-clickable"
            aria-label={`${resolvedTitle.text} — ${traceOpenChildLabel(convId, locale)}`}
            onClick={() => ctx.openConversationDrawer(convId)}
          >
            {headerCore}
          </button>
        ) : isCollapsibleStandalone ? (
          <button
            type="button"
            className="wf-node-main wf-node-clickable"
            aria-expanded={cardOpen}
            aria-controls={bodyId}
            onClick={onToggleOpen}
          >
            <HelmxIcon name={cardOpen ? 'chevron-down' : 'chevron-right'} size={11} />
            {headerCore}
          </button>
        ) : hasDetailContent ? (
          <button
            type="button"
            className="wf-node-main wf-node-clickable"
            aria-expanded={detailsOpen}
            aria-controls={detailsId}
            onClick={toggleDetails}
          >
            <HelmxIcon name={detailsOpen ? 'chevron-down' : 'chevron-right'} size={11} />
            {headerCore}
          </button>
        ) : (
          <div className="wf-node-main">{headerCore}</div>
        )}

        <div className="wf-node-actions">
          {convId !== undefined && useInnerDetailsToggle && (!isCollapsibleStandalone || cardOpen) ? (
            <IconButton
              variant="ghost"
              size="xs"
              icon={detailsOpen ? 'chevron-down' : 'chevron-right'}
              aria-expanded={detailsOpen}
              aria-controls={detailsId}
              label={t(detailsOpen ? COPY.collapseDetails : COPY.expandDetails)}
              onClick={toggleDetails}
            />
          ) : null}
          {showAbort && run !== undefined ? (
            <IconButton
              variant="danger"
              size="xs"
              icon="square"
              disabled={actionCtl.pending}
              label={t(COPY.abort)}
              onClick={() => void actionCtl.run('abort', { runId: run.id }, { key: `abort:${run.id}` })}
            />
          ) : null}
          {showResume && run !== undefined ? (
            <IconButton
              variant="secondary"
              size="xs"
              icon="rotate-cw"
              pending={actionCtl.pendingKey === `resume:${run.id}`}
              disabled={actionCtl.pending}
              label={t(COPY.resume)}
              onClick={() =>
                void actionCtl.run(
                  'run',
                  { resumeFromRunId: run.id, ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}) },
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
        </div>
      </div>

      {isCollapsibleStandalone ? (
        <div id={bodyId} hidden={!cardOpen}>
          {cardOpen ? bodyContent : null}
        </div>
      ) : (
        bodyContent
      )}
    </div>
  )
}
