/**
 * Unified Workbench execution node card (agent — native or external — and action)
 * built on `@helmx/ui` `<ExecutionCard>` + `<ModelBadge>`, plus shared `<WorktreeSlots>`
 * renderer for `builtin:workflow/worktree-inspect`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useId, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  ExecutionCard,
  HelmxIcon,
  IconButton,
  KvGrid,
  LoadingState,
  ModelBadge,
  StatusLight,
  formatCompactTimestamp,
  formatDurationMs,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  MarkdownView,
  PluginSlot,
  useConversation,
  usePluginAction,
  usePluginContext,
  usePluginLocale,
} from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary, WorktreeExecutionDescriptor } from '../../contracts-types.js'
import {
  COPY,
  abortRunConfirmDesc,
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
  managedSpawnBranchShortId,
  resolveLiveSnippet,
  resolveNodeElapsedMs,
  resolveNodeModelSpec,
  resolveNodeTitle,
  statusFromConversation,
  statusFromRunNode,
  type ExecutionNode,
  type ExecutionStatus,
} from './models.js'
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
      inline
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

function formatNodeOutputDisplay(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  const rec = asPlainRecord(value)
  if (
    rec !== undefined &&
    typeof rec['output'] === 'string' &&
    typeof rec['exitCode'] === 'number'
  ) {
    const out = rec['output'].trimEnd()
    const exitCode = rec['exitCode']
    if (exitCode !== 0) {
      return out !== '' ? `[exit ${exitCode}]\n${out}` : `[exit ${exitCode}]`
    }
    return out !== '' ? out : 'exit 0'
  }
  return stringifyPretty(value)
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
  const isAction = node.kind !== 'agent'
  const conv = useConversation(convId, { includeDetail: false })
  const summary = conv.summary
  const pendingAsk = conv.pendingAsks[0]

  const isControlledStandalone = standalone && onToggleOpen !== undefined
  const [localOpen, setLocalOpen] = useState(false)
  const [abortConfirmOpen, setAbortConfirmOpen] = useState(false)
  const bodyId = useId()

  useEffect(() => {
    setAbortConfirmOpen(false)
  }, [run?.id])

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
  const bodyOpen = isControlledStandalone ? (open ?? false) : localOpen

  const standaloneNeedsInspect =
    standalone &&
    run !== undefined &&
    node.output === undefined &&
    run.result === undefined &&
    (node.outputPreview !== undefined || run.hasResult === true)
  const standaloneInspected = useInspectedRun(
    standalone ? run : undefined,
    bodyOpen && standaloneNeedsInspect,
    { requireResult: run?.hasResult === true && node.outputPreview === undefined },
  )
  const hydratedNode = standalone
    ? (standaloneInspected.nodes?.find((n) => n.id === node.id) ?? standaloneInspected.nodes?.[0])
    : inspectedNode
  const effectiveNode = hydratedNode !== undefined ? { ...node, ...hydratedNode } : node
  const resolvedOutput = effectiveNode.output ?? (standalone ? (run?.result ?? standaloneInspected.result) : undefined)
  const outputPretty = useMemo(() => formatNodeOutputDisplay(resolvedOutput), [resolvedOutput])
  const hasSlimmedOutput =
    resolvedOutput === undefined && (node.outputPreview !== undefined || (standalone && run?.hasResult === true))
  const effectiveInspectLoading = standalone ? standaloneInspected.loading : (inspectLoading ?? false)
  const effectiveInspectError = standalone ? standaloneInspected.error : inspectError
  const effectiveInspectRetry = standalone ? standaloneInspected.retry : onRetryInspect

  const handleToggleBody = (): void => {
    if (isControlledStandalone) {
      onToggleOpen()
      return
    }
    const next = !localOpen
    setLocalOpen(next)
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
  const modelSpec = useMemo(() => resolveNodeModelSpec(effectiveNode, summary), [effectiveNode, summary])
  const nonResumableCode =
    standalone && run?.resumedByRunId === undefined && run?.resumable === false ? run.nonResumableCode : undefined

  // Fallback danger abort inside expanded details ONLY when there is no active native child conversation
  // (e.g. external runtime or stuck in gate after child turn settled); active native subagents stop inside their conversation drawer.
  const showFallbackAbort =
    standalone &&
    run !== undefined &&
    run.status === 'running' &&
    (convId === undefined || (summary?.status !== 'working' && summary?.status !== 'blocked'))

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
    effectiveNode.streamOutput !== undefined ||
    outputPretty !== undefined ||
    effectiveNode.error !== undefined ||
    nonResumableCode !== undefined ||
    showFallbackAbort

  const hasExpandableBody = hasDetailContent || childrenNodes.length > 0

  const startedAt = effectiveNode.startedAt ?? (standalone ? run?.createdAt : undefined)
  const settledMs = resolveNodeElapsedMs(effectiveNode)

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
    if (modelSpec !== undefined) {
      items.push({
        key: t(COPY.nodeKvModel),
        value: <ModelBadge model={modelSpec.model} thinkingLevel={modelSpec.thinkingLevel} />,
      })
    }
    if (settledMs !== undefined) items.push({ key: t(COPY.nodeKvDuration), value: <span className="tabular-nums">{formatDurationMs(settledMs)}</span> })
    if (effectiveNode.tokens !== undefined && effectiveNode.tokens > 0) {
      items.push({ key: t(COPY.nodeKvTokens), value: <span className="tabular-nums">{effectiveNode.tokens.toLocaleString()}</span> })
    }
    if (nonResumableCode !== undefined) {
      items.push({ key: t(COPY.runKvResumability), value: nonResumableReasonLabel(nonResumableCode, locale) })
    }
    return items
  }, [effectiveNode, inspectNodeId, modelSpec, settledMs, nonResumableCode, locale])

  const worktreeTooltip =
    node.worktree !== undefined ? worktreeBadgeTitle(node.worktree.branch, node.worktree.path, locale) : undefined
  // 托管 spawn 分支在 meta 行只显示短号（全名留在 title 悬停提示与展开详情的「分支 @ 路径」里）；手工分支保持全名。
  const worktreeBranch = node.worktree?.branch
  const managedShortBranch = worktreeBranch !== undefined ? managedSpawnBranchShortId(worktreeBranch) : undefined

  const hasMetaRow =
    modelSpec !== undefined ||
    node.worktree !== undefined ||
    Boolean(node.cached) ||
    (node.attempt !== undefined && node.attempt > 1) ||
    node.gate !== undefined ||
    stats.length > 0

  const idTag =
    convId !== undefined
      ? !resolvedTitle.isFallback
        ? `#${convId}`
        : undefined
      : node.executionId

  const cardTone = status === 'error' ? 'error' : status === 'blocked' ? 'warn' : 'default'

  const disclosure =
    isControlledStandalone || hasExpandableBody
      ? {
          open: bodyOpen,
          controls: bodyId,
          label: t(bodyOpen ? COPY.collapseDetails : COPY.expandDetails),
          onToggle: handleToggleBody,
        }
      : undefined

  const navigation =
    convId !== undefined
      ? {
          label: traceOpenChildLabel(convId, locale),
          onClick: () => ctx.openConversationDrawer(convId),
        }
      : undefined

  const externalExecutionId = convId === undefined ? effectiveNode.executionId : undefined
  const hasActions = node.worktree !== undefined || externalExecutionId !== undefined || (showResume && run !== undefined)

  const expandedBody =
    bodyOpen && hasExpandableBody ? (
      <div id={bodyId} className="wf-node-expanded flex-col gap-2">
        {hasDetailContent ? (
          <div className="wf-node-details flex-col gap-2 selectable">
            {kvItems.length > 0 ? <KvGrid items={kvItems} /> : null}
            {effectiveNode.gateCommand !== undefined || effectiveNode.gate !== undefined ? (
              <div className="wf-detail-block flex-col gap-1">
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
              <div className="wf-detail-block flex-col gap-1">
                <div className="trace-section-label">{t(COPY.nodeSectionPrompt)}</div>
                <MarkdownView
                  text={effectiveNode.prompt}
                  conversationId={convId ?? parentConversationId}
                  className="wf-result-markdown wf-node-md-box"
                  breaks
                />
              </div>
            ) : null}
            {effectiveNode.streamOutput !== undefined && effectiveNode.streamOutput !== '' ? (
              <div className="wf-detail-block flex-col gap-1">
                <div className="trace-section-label">{t(COPY.runLiveOutputSection)}</div>
                <pre className="code-block-pre wf-pre wf-live-output-pre">
                  <code>{effectiveNode.streamOutput}</code>
                </pre>
              </div>
            ) : null}
            {outputPretty !== undefined || (hasSlimmedOutput && (effectiveInspectLoading || effectiveInspectError !== undefined)) ? (
              <div className="wf-detail-block flex-col gap-1">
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
            {showFallbackAbort && run !== undefined ? (
              <div className="wf-detail-danger-footer divider-t">
                <Button
                  variant="danger"
                  size="sm"
                  icon="square"
                  pending={actionCtl.pendingKey === `abort:${run.id}`}
                  disabled={actionCtl.pending}
                  onClick={() => setAbortConfirmOpen(true)}
                >
                  {t(COPY.abort)}
                </Button>
                <ConfirmDialog
                  open={abortConfirmOpen}
                  onOpenChange={setAbortConfirmOpen}
                  onConfirm={() => {
                    setAbortConfirmOpen(false)
                    void actionCtl.run('abort', { runId: run.id }, { key: `abort:${run.id}` })
                  }}
                  title={t(COPY.abortSubagentTitle)}
                  description={abortRunConfirmDesc(resolvedTitle.text, locale)}
                  confirmText={t(COPY.abortSubagentConfirm)}
                  cancelText={t(COPY.cancel)}
                  danger
                  pending={actionCtl.pendingKey === `abort:${run.id}`}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {childrenNodes.length > 0 ? (
          <div className="wf-node-children flex-col gap-1">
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
      </div>
    ) : undefined

  const showLiveLine = snippet !== undefined && (standalone || status !== 'done')

  return (
    <ExecutionCard
      tone={cardTone}
      nested={!standalone || depth > 0}
      disclosure={disclosure}
      navigation={navigation}
      status={<StatusLight status={executionLightStatus(status)} label={statusLabel(status, locale)} />}
      title={resolvedTitle.text}
      idTag={idTag}
      timing={(
        <ElapsedClock
          active={isRunning}
          startedAt={startedAt}
          settledMs={settledMs}
          awaitingApproval={status === 'blocked'}
          className="wf-node-elapsed"
        />
      )}
      actions={
        hasActions ? (
          <>
            {node.worktree !== undefined ? (
              <WorktreeSlots
                worktree={node.worktree}
                nodeId={inspectNodeId}
                taskLabel={node.label}
                parentConversationId={parentConversationId}
              />
            ) : null}
            {externalExecutionId !== undefined ? (
              <PluginSlot
                name="external-execution-inspect"
                inline
                slotProps={{
                  executionId: externalExecutionId,
                  ...(effectiveNode.agentType !== undefined ? { agentType: effectiveNode.agentType } : {}),
                  label: resolvedTitle.text,
                  ...(inspectNodeId !== undefined ? { nodeId: inspectNodeId } : {}),
                  status,
                  surface: 'card',
                }}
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
                title={t(COPY.resume)}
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
          </>
        ) : undefined
      }
      meta={
        hasMetaRow ? (
          <>
            <ModelBadge model={modelSpec?.model} thinkingLevel={modelSpec?.thinkingLevel} />
            {node.worktree !== undefined ? (
              <span className="wf-node-worktree" title={worktreeTooltip}>
                <HelmxIcon name="git-branch" size={11} />
                <span className="mono">{managedShortBranch ?? worktreeBranch}</span>
              </span>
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
          </>
        ) : undefined
      }
      live={
        showLiveLine ? (
          <span title={snippet.tag ? `${snippet.tag}: ${snippet.text}` : snippet.text}>
            {snippet.tag ? <span className="wf-node-subline-tag">{`${snippet.tag}: `}</span> : null}
            <span>{snippet.text}</span>
          </span>
        ) : undefined
      }
      liveError={showLiveLine && snippet?.isError === true}
    >
      {expandedBody}
    </ExecutionCard>
  )
}
