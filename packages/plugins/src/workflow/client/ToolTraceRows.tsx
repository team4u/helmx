/**
 * Timeline 26px trace rows for builtin:workflow:
 * - SubagentToolView (subagent tool call; subscribes with `includeDetail: false, includeLive: false`
 *   to eliminate 60Hz token re-renders across historical timeline rows);
 * - WorkflowToolView (SubagentWorkflow tool call);
 * - BackgroundReportCard (helmx.input background settlement receipt).
 * Fold/collapse is always the host's leading chevron (replaceRow IO panel for tool
 * views, local state for cards); navigation to the child / parent / run is the
 * sibling body button. Copy and slot-injected actions sit in the shared actions zone.
 * All five cards are info-dense (model / branch / conversation IDs plus a message preview): they
 * pass `stacked` so `<= 450px` panes stack them onto several lines instead of hiding `secondary`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useId, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  CopyButton,
  KvGrid,
  ModelBadge,
  StatusLight,
  TimelineRow,
  TimelineRowAction,
  formatCompactTimestamp,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  MarkdownView,
  PluginSlot,
  useConversation,
  useConversations,
  usePluginContext,
  usePluginLocale,
  useTimelineToolCalls,
  useToolActivity,
} from '@helmx/plugin-client'
import {
  COPY,
  reportToggleLabel,
  runStatusLabel,
  statusLabel,
  traceOpenChildLabel,
  traceOpenParentLabel,
  traceOpenWorkbenchRunLabel,
  worktreeBadgeTitle,
} from './copy.js'
import { ElapsedClock, WorkflowTimingClock } from './ElapsedClock.js'
import {
  aggregateExecutionNodes,
  buildExecutionTree,
  buildLeafNodesForRun,
  effectiveRunStatus,
  executionLightStatus,
  extractToolMetaLabel,
  isBackgroundWorkflowResultHandle,
  isLatestSubagentCallForTarget,
  isManagedWorktree,
  resolveNodeModelSpec,
  resolveNodeTitle,
  resolveRunDisplayName,
  resolveSubagentConversationId,
  resolveSubagentElapsedMs,
  resolveSubagentExecutionMeta,
  resolveWorkflowRunForTool,
  resolveWorkflowToolFallbackLabel,
  statusFromConversation,
  type ExecutionStatus,
} from './models.js'
import { useWorkflowRunsDoc } from './hooks.js'
import {
  asPlainRecord,
  backgroundReportPreview,
  cleanInlineMarkdown,
  isBackgroundReportDefaultOpen,
  isPlaceholderRunName,
  parseBackgroundReportEntry,
  parseSubagentExecutionInfo,
  parseSubagentSteerEntry,
  readToolPresentationMeta,
  subagentSteerPreview,
  type BackgroundReportView,
} from './parsers.js'

// ---------------------------------------------------------------------------
// 1. SubagentToolView (`subagent` tool call)
// ---------------------------------------------------------------------------

export function SubagentToolView(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const conversations = useConversations()
  const subagentCalls = useTimelineToolCalls('subagent')
  const viewerConversationId = props.conversationId ?? ctx.conversationId
  const { runs } = useWorkflowRunsDoc(viewerConversationId)

  const presentationMeta = useMemo(() => readToolPresentationMeta(props), [props])
  const execInfo = useMemo(() => parseSubagentExecutionInfo(presentationMeta), [presentationMeta])
  const execMeta = useMemo(
    () =>
      viewerConversationId !== undefined
        ? resolveSubagentExecutionMeta({ callId: props.callId, presentationMeta }, viewerConversationId, runs)
        : undefined,
    [props.callId, presentationMeta, viewerConversationId, runs],
  )
  const childId = useMemo(
    () =>
      viewerConversationId !== undefined
        ? resolveSubagentConversationId(
            { callId: props.callId, input: props.input, presentationMeta },
            viewerConversationId,
            conversations,
          )
        : undefined,
    [props.callId, props.input, presentationMeta, viewerConversationId, conversations],
  )

  // Key perf fix: includeDetail:false AND includeLive:false prevents 60Hz token stream re-renders in timelines.
  const childConv = useConversation(childId, { includeDetail: false, includeLive: false })
  const childSummary = useMemo(
    () => (childId !== undefined ? (conversations.find((c) => c.id === childId) ?? childConv.summary) : undefined),
    [childId, conversations, childConv.summary],
  )
  const backgroundRun = useMemo(() => {
    if (execMeta?.run !== undefined) return execMeta.run
    if (execInfo?.runId !== undefined) return runs.find((r) => r.id === execInfo.runId)
    return undefined
  }, [execMeta?.run, execInfo?.runId, runs])

  const isLatest = useMemo(
    () =>
      viewerConversationId === undefined
        ? true
        : isLatestSubagentCallForTarget(
            { callId: props.callId, timelineCalls: subagentCalls, conversationId: viewerConversationId },
            childId,
            conversations,
            execMeta?.executionId ?? execInfo?.executionId,
          ),
    [props.callId, subagentCalls, viewerConversationId, childId, conversations, execMeta?.executionId, execInfo?.executionId],
  )

  const isBgHandle = execInfo?.background === true && execInfo.runId !== undefined
  const hasPendingAsk = isLatest && (childConv.pendingAsks.length > 0 || (childSummary?.pendingAskCount ?? 0) > 0)

  const status: ExecutionStatus = useMemo(() => {
    if (hasPendingAsk) return 'blocked'
    if (!isLatest) {
      if (execInfo?.status === 'aborted') return 'aborted'
      return props.status === 'error' ? 'error' : props.status === 'running' ? 'working' : 'done'
    }
    if (backgroundRun === undefined && isBgHandle && props.status === 'done' && execInfo?.status === 'running') {
      return 'working'
    }
    if (
      backgroundRun === undefined &&
      execInfo?.status === 'aborted' &&
      childSummary?.status !== 'working' &&
      childSummary?.status !== 'blocked'
    ) {
      return 'aborted'
    }
    return statusFromConversation(childSummary, backgroundRun, props.status)
  }, [hasPendingAsk, isLatest, childSummary, backgroundRun, props.status, isBgHandle, execInfo?.status])

  const isRunningInBackground =
    status === 'working' &&
    isLatest &&
    (backgroundRun?.status === 'running' || (backgroundRun === undefined && isBgHandle && execInfo?.status === 'running'))
  const displayStatusLabel = isRunningInBackground ? t(COPY.backgroundRunning) : statusLabel(status, locale)

  const isActive = isLatest && (status === 'working' || status === 'blocked')
  useToolActivity(props.callId, isActive)

  const { label: toolLabel, prompt: toolPrompt } = useMemo(() => extractToolMetaLabel(props), [props])
  const resolvedTitle = useMemo(
    () =>
      resolveNodeTitle(
        {
          kind: 'agent',
          conversationId: childId,
          summary: childSummary,
          run: backgroundRun,
          toolLabel,
          toolPrompt,
        },
        locale,
      ),
    [childId, childSummary, backgroundRun, toolLabel, toolPrompt, locale],
  )

  const isError = status === 'error' || status === 'aborted' || props.status === 'error'
  const resultText = typeof props.result === 'string' ? props.result : undefined
  const errorFirstLine =
    props.status === 'error' && resultText?.trim()
      ? cleanInlineMarkdown(resultText.split(/\r?\n/, 1)[0] ?? '')
      : isError && backgroundRun?.error?.trim()
        ? cleanInlineMarkdown(backgroundRun.error.split(/\r?\n/, 1)[0] ?? '')
        : undefined
  const summaryParts = [execMeta?.nodeId, errorFirstLine].filter((p): p is string => Boolean(p))
  const displaySummary = summaryParts.length > 0 ? summaryParts.join(' · ') : undefined

  const targetWorkbenchRunId = backgroundRun?.id ?? execInfo?.runId
  const canOpenDrawer = childId !== undefined
  const canOpenWorkbench = !canOpenDrawer && targetWorkbenchRunId !== undefined

  const navigation =
    canOpenDrawer && childId !== undefined
      ? { go: () => ctx.openConversationDrawer(childId), aria: traceOpenChildLabel(childId, locale) }
      : canOpenWorkbench && targetWorkbenchRunId !== undefined
        ? { go: () => ctx.openWorkbench('tasks', { runId: targetWorkbenchRunId }), aria: traceOpenWorkbenchRunLabel(targetWorkbenchRunId, locale) }
        : undefined

  const idTag =
    childId !== undefined
      ? !resolvedTitle.isFallback
        ? `#${childId}`
        : undefined
      : execMeta?.executionId

  const settledMs = resolveSubagentElapsedMs({
    backgroundRun: isLatest ? backgroundRun : undefined,
    summary: isLatest ? childSummary : undefined,
    startedAt: props.startedAt,
    durationMs: props.durationMs,
    status,
    isBackgroundHandle: isBgHandle,
  })
  const liveStartAt =
    isActive
      ? (backgroundRun?.status === 'running' ? backgroundRun.createdAt : props.startedAt ?? childSummary?.runStartedAt)
      : undefined

  const worktree = execMeta?.worktree
  const worktreeBranch = worktree?.branch
  const worktreeIsManaged = worktree !== undefined && isManagedWorktree(worktree)
  const worktreeTooltip =
    worktreeBranch !== undefined ? worktreeBadgeTitle(worktreeBranch, execMeta?.worktree?.path, locale) : undefined
  const traceNodeId =
    execMeta?.nodeId ?? (childSummary?.nodeId && childSummary.nodeId !== '' ? childSummary.nodeId : undefined)
  const inputRec = asPlainRecord(props.input)
  const inputAgentType =
    typeof inputRec?.['agentType'] === 'string' && inputRec['agentType'].trim() !== ''
      ? inputRec['agentType'].trim()
      : undefined
  const externalExecutionId = childId === undefined ? (execMeta?.executionId ?? execInfo?.executionId) : undefined
  const externalAgentType = execMeta?.agentType ?? inputAgentType

  const subagentModelSpec = useMemo(() => {
    const inputModel = typeof inputRec?.['model'] === 'string' ? inputRec['model'].trim() : undefined
    const inputEffort = typeof inputRec?.['effort'] === 'string' ? inputRec['effort'].trim() : undefined
    const runNode = backgroundRun?.nodes?.[0]
    return resolveNodeModelSpec(
      {
        kind: 'agent',
        ...(runNode?.model ?? inputModel ? { model: runNode?.model ?? inputModel } : {}),
        ...(runNode?.thinkingLevel ?? inputEffort ? { thinkingLevel: runNode?.thinkingLevel ?? inputEffort } : {}),
      },
      childSummary,
    )
  }, [inputRec, backgroundRun?.nodes, childSummary])

  const hasSecondary = Boolean(idTag) || Boolean(childSummary?.profileId) || subagentModelSpec !== undefined || worktreeBranch !== undefined

  return (
    <TimelineRow
      title={resolvedTitle.text}
      icon="bot"
      stacked
      disclosure={props.disclosure}
      navigation={navigation !== undefined ? { label: `${resolvedTitle.text} — ${navigation.aria}`, onClick: navigation.go } : undefined}
      error={isError}
      summary={displaySummary}
      badges={!isLatest ? <Badge tone="neutral">{t(COPY.resumedBelow)}</Badge> : undefined}
      secondary={hasSecondary ? (
        <>
          {idTag ? <span className="tabular-nums" title={idTag}>{idTag}</span> : null}
          {childId !== undefined && childSummary?.profileId ? (
            <Badge tone="neutral" title={`@${childSummary.profileId}`}>{`@${childSummary.profileId}`}</Badge>
          ) : null}
          <ModelBadge model={subagentModelSpec?.model} thinkingLevel={subagentModelSpec?.thinkingLevel} />
          {worktreeBranch !== undefined ? (
            <Badge
              tone="neutral"
              icon="git-branch"
              className={`wf-wt-badge${worktreeIsManaged ? ' wf-wt-badge-compact' : ''}`}
              title={worktreeTooltip}
              aria-label={worktreeTooltip}
            >
              {!worktreeIsManaged ? <span className="wf-wt-branch">{worktreeBranch}</span> : null}
            </Badge>
          ) : null}
        </>
      ) : undefined}
      statusLight={<StatusLight status={executionLightStatus(status)} label={displayStatusLabel} />}
      trailing={<ElapsedClock active={isActive} startedAt={liveStartAt} settledMs={settledMs} />}
      actions={execMeta?.worktree !== undefined || externalExecutionId !== undefined ? (
        <>
          {execMeta?.worktree !== undefined ? (
            <TimelineRowAction>
              <PluginSlot
                name="worktree-trace-inspect"
                inline
                slotProps={{
                  worktree: {
                    path: execMeta.worktree.path,
                    branch: execMeta.worktree.branch,
                    ...(execMeta.worktree.id !== undefined ? { id: execMeta.worktree.id } : {}),
                  },
                  ...(traceNodeId !== undefined ? { nodeId: traceNodeId } : {}),
                  parentConversationId: viewerConversationId,
                }}
              />
            </TimelineRowAction>
          ) : null}
          {externalExecutionId !== undefined ? (
            <TimelineRowAction>
              <PluginSlot
                name="external-execution-inspect"
                inline
                slotProps={{
                  executionId: externalExecutionId,
                  ...(externalAgentType !== undefined ? { agentType: externalAgentType } : {}),
                  label: resolvedTitle.text,
                  ...(traceNodeId !== undefined ? { nodeId: traceNodeId } : {}),
                  status,
                  surface: 'trace',
                }}
              />
            </TimelineRowAction>
          ) : null}
        </>
      ) : undefined}
    />
  )
}

// ---------------------------------------------------------------------------
// 2. WorkflowToolView (`SubagentWorkflow` tool call)
// ---------------------------------------------------------------------------

export function WorkflowToolView(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const conversations = useConversations()
  const viewerConversationId = props.conversationId ?? ctx.conversationId
  const { runs } = useWorkflowRunsDoc(viewerConversationId)

  const presentationMeta = useMemo(() => readToolPresentationMeta(props), [props])
  const run = useMemo(
    () =>
      viewerConversationId !== undefined
        ? resolveWorkflowRunForTool({ callId: props.callId, presentationMeta }, viewerConversationId, runs)
        : undefined,
    [props.callId, presentationMeta, viewerConversationId, runs],
  )

  const subtree = useMemo(() => {
    if (run === undefined) return aggregateExecutionNodes([])
    if (viewerConversationId !== undefined && conversations.length > 0) {
      const tree = buildExecutionTree({ rootConversationId: viewerConversationId, conversations, runs })
      const matched = tree.find((n) => n.kind === 'workflow' && n.run?.id === run.id)
      if (matched !== undefined) return aggregateExecutionNodes(matched.children)
    }
    return aggregateExecutionNodes(buildLeafNodesForRun(run))
  }, [run, viewerConversationId, conversations, runs])

  const status: ExecutionStatus = useMemo(() => {
    if (run !== undefined) return effectiveRunStatus(run, subtree)
    if (props.status === 'error') return 'error'
    if (props.status === 'running' || isBackgroundWorkflowResultHandle(presentationMeta)) return 'working'
    return 'done'
  }, [run, subtree, props.status, presentationMeta])

  const toolActive = run !== undefined ? run.status === 'running' : props.status === 'running'
  useToolActivity(props.callId, toolActive)

  const isBgHandle = run === undefined && isBackgroundWorkflowResultHandle(presentationMeta)
  const title = run !== undefined ? resolveRunDisplayName(run) : resolveWorkflowToolFallbackLabel(props.input, locale, presentationMeta)
  const isError = status === 'error' || status === 'aborted' || props.status === 'error'
  const resultText = typeof props.result === 'string' ? props.result : undefined

  const activeNode = run?.nodes?.find((n) => n.status === 'running')
  const summaryText =
    isError && (run?.error?.trim() || resultText?.trim())
      ? cleanInlineMarkdown((run?.error ?? resultText ?? '').split(/\r?\n/, 1)[0] ?? '')
      : activeNode?.label
        ? activeNode.label
        : isBgHandle
          ? t(COPY.backgroundDispatched)
          : undefined

  const totalNodes = run?.nodes?.length ?? 0
  const doneNodes = run?.nodes?.filter((n) => n.status === 'done').length ?? 0

  // 无 run（引擎尚未建出关联记录）时行壳为非交互元素，原始入参/返回经宿主行首 chevron 的 IO 面板查看。
  const navigation = run !== undefined
    ? { go: () => ctx.openWorkbench('tasks', { runId: run.id }), aria: traceOpenWorkbenchRunLabel(run.id, locale) }
    : undefined

  return (
    <TimelineRow
      title={title}
      icon="workflow"
      stacked
      disclosure={props.disclosure}
      navigation={navigation !== undefined ? { label: `${title} — ${navigation.aria}`, onClick: navigation.go } : undefined}
      error={isError}
      summary={summaryText}
      badges={totalNodes > 0 ? <Badge tone="neutral" mono>{`${doneNodes}/${totalNodes}`}</Badge> : undefined}
      statusLight={<StatusLight status={executionLightStatus(status)} label={statusLabel(status, locale)} />}
      trailing={
        run !== undefined ? (
          <WorkflowTimingClock run={run} />
        ) : (
          <ElapsedClock
            active={props.status === 'running' && !isBgHandle}
            startedAt={props.startedAt}
            settledMs={!isBgHandle ? props.durationMs : undefined}
          />
        )
      }
    />
  )
}

// ---------------------------------------------------------------------------
// 3. BackgroundReportCard (`helmx.input` background settlement receipt)
// ---------------------------------------------------------------------------

function ReportExpandedBody(props: {
  view: BackgroundReportView
  conversationId?: number
  onOpenChild?: () => void
}): ReactNode {
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const { view, onOpenChild } = props
  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = [
    ...(view.name !== undefined ? [{ key: t(COPY.reportKvName), value: view.name }] : []),
    { key: t(COPY.reportKvRunId), value: <span className="mono">{view.runId}</span> },
    ...(view.createdAt !== undefined
      ? [{ key: t(COPY.reportKvDeliveredAt), value: <span className="tabular-nums">{formatCompactTimestamp(view.createdAt)}</span> }]
      : []),
    {
      key: t(COPY.reportKvKind),
      value: t(view.kind === 'subagent_report' ? COPY.subagentLabel : COPY.workflowLabel),
    },
    ...(view.executionConversationId !== undefined
      ? [
          {
            key: t(COPY.reportKvSubagent),
            value: onOpenChild ? (
              <Button variant="ghost" size="xs" onClick={onOpenChild}>
                {view.name ? `${view.name} (#${view.executionConversationId})` : `#${view.executionConversationId}`}
              </Button>
            ) : (
              <span>{view.name ? `${view.name} (#${view.executionConversationId})` : `#${view.executionConversationId}`}</span>
            ),
          },
        ]
      : []),
  ]

  return (
    <>
      <KvGrid items={kvItems} />
      {view.error ? (
        <Callout tone={view.status === 'aborted' ? 'warn' : 'err'}>{view.error}</Callout>
      ) : null}
      {view.hasResult ? (
        <div className="wf-detail-block flex-col gap-1">
          <div className="trace-section-label">{t(COPY.reportResultSection)}</div>
          {typeof view.result === 'string' ? (
            <MarkdownView
              text={view.result}
              conversationId={props.conversationId}
              className="wf-result-markdown"
            />
          ) : (
            <pre className="code-block-pre wf-pre">
              <code>{JSON.stringify(view.result, null, 2)}</code>
            </pre>
          )}
        </div>
      ) : (
        <div className="text-muted">{t(COPY.reportNoResult)}</div>
      )}
      {view.otherRunningTasks.length > 0 ? (
        <div className="wf-detail-block flex-col gap-1">
          <div className="trace-section-label">{t(COPY.reportOtherTasks)}</div>
          <div className="wf-report-tasks flex-row flex-wrap">
            {view.otherRunningTasks.map((task) => (
              <Badge key={task.runId} tone="neutral" className="wf-report-task-item">
                {!isPlaceholderRunName(task.name, task.runId) ? <span>{task.name}</span> : null}
                <span className="mono">{task.runId}</span>
                <span>{t(task.kind === 'subagent' ? COPY.subagentLabel : COPY.workflowLabel)}</span>
              </Badge>
            ))}
          </div>
        </div>
      ) : null}
    </>
  )
}

export function BackgroundReportCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const view = useMemo(() => parseBackgroundReportEntry(props.entry), [props.entry])
  const [open, setOpen] = useState(() => isBackgroundReportDefaultOpen(view))
  const bodyId = useId()
  const viewerConversationId = props.conversationId ?? ctx.conversationId
  const { runs } = useWorkflowRunsDoc(viewerConversationId)

  const convId = view.invalid ? undefined : view.executionConversationId
  const backgroundRun = useMemo(() => {
    if (view.invalid || convId !== undefined) return undefined
    return runs.find((r) => r.id === view.runId)
  }, [view, convId, runs])
  const externalNode = !view.invalid && view.kind === 'subagent_report' && convId === undefined
    ? backgroundRun?.nodes?.[0]
    : undefined
  const externalExecutionId = externalNode?.executionId
  const externalAgentType = externalNode?.agentType
  const externalNodeId = externalNode?.nodeId

  const reportName = view.invalid ? undefined : view.name
  const isFailure = !view.invalid && (view.status === 'failed' || view.status === 'aborted')
  const title = view.invalid
    ? t(COPY.reportInvalidTitle)
    : view.kind === 'subagent_report'
      ? t(COPY.reportSubagentTitle)
      : t(COPY.reportWorkflowTitle)
  const preview = view.invalid ? t(COPY.reportInvalidPreview) : backgroundReportPreview(view, 120)
  const rowTitle = reportName
    ? `${title} · ${reportName}`
    : convId !== undefined
      ? `${title} #${convId}`
      : title

  const navigation = convId !== undefined
    ? {
        label: `${rowTitle} — ${traceOpenChildLabel(convId, locale)}`,
        onClick: () => ctx.openConversationDrawer(convId),
      }
    : undefined

  return (
    <div>
      <TimelineRow
        title={rowTitle}
        icon={!view.invalid && view.kind === 'workflow_report' ? 'workflow' : 'bot'}
        stacked
        error={isFailure || view.invalid}
        summary={preview}
        secondary={reportName && convId !== undefined ? <span className="wf-trace-id">#{convId}</span> : undefined}
        disclosure={{ open, controls: bodyId, label: reportToggleLabel(rowTitle, open, locale), onToggle: () => setOpen((value) => !value) }}
        navigation={navigation}
        statusLight={view.invalid ? (
          <StatusLight status="failed" label={t(COPY.reportInvalidBadge)} />
        ) : <StatusLight status={view.status} label={runStatusLabel(view.status, locale)} />}
        actions={(
          <>
            {externalExecutionId !== undefined ? (
              <TimelineRowAction>
                <PluginSlot
                  name="external-execution-inspect"
                  inline
                  slotProps={{
                    executionId: externalExecutionId,
                    ...(externalAgentType !== undefined ? { agentType: externalAgentType } : {}),
                    label: rowTitle,
                    ...(externalNodeId !== undefined ? { nodeId: externalNodeId } : {}),
                    ...(view.invalid ? {} : { status: view.status }),
                    surface: 'trace',
                  }}
                />
              </TimelineRowAction>
            ) : null}
            <TimelineRowAction><CopyButton text={view.rawText} /></TimelineRowAction>
          </>
        )}
      />

      <div id={bodyId} hidden={!open}>
        {open ? (
          <div className="trace-expanded-body wf-report-expanded flex-col gap-2 selectable">
            {view.invalid ? (
              <>
                <Callout tone="err">{t(COPY.reportInvalidCallout)}</Callout>
                <pre className="code-block-pre wf-pre selectable">
                  <code>{view.rawText}</code>
                </pre>
              </>
            ) : (
              <ReportExpandedBody
                view={view}
                conversationId={convId ?? props.conversationId ?? ctx.conversationId}
                onOpenChild={convId !== undefined ? () => ctx.openConversationDrawer(convId) : undefined}
              />
            )}
          </div>
        ) : null}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 4. SubagentSteerCard (`helmx.input` parent-to-subagent steering guidance)
// ---------------------------------------------------------------------------

export function SubagentSteerCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const view = useMemo(() => parseSubagentSteerEntry(props.entry), [props.entry])
  const [open, setOpen] = useState(() => view.invalid)
  const bodyId = useId()

  const parentConvId = view.invalid ? undefined : view.parentConversationId
  const title = view.invalid ? t(COPY.steerInvalidTitle) : t(COPY.steerCardTitle)
  const preview = view.invalid ? t(COPY.steerInvalidPreview) : subagentSteerPreview(view, 120)
  const rowTitle = parentConvId !== undefined ? `${title} #${parentConvId}` : title

  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = view.invalid
    ? []
    : [
        { key: t(COPY.steerKvRunId), value: <span className="mono">{view.runId}</span> },
        ...(parentConvId !== undefined
          ? [
              {
                key: t(COPY.steerKvParent),
                value: (
                  <Button variant="ghost" size="xs" onClick={() => ctx.openConversationDrawer(parentConvId)}>
                    {`#${parentConvId}`}
                  </Button>
                ),
              },
            ]
          : []),
        ...(view.createdAt !== undefined
          ? [{ key: t(COPY.steerKvDeliveredAt), value: <span className="tabular-nums">{formatCompactTimestamp(view.createdAt)}</span> }]
          : []),
      ]

  return (
    <div>
      <TimelineRow
        title={title}
        icon="corner-down-right"
        stacked
        error={view.invalid}
        summary={preview}
        secondary={parentConvId !== undefined ? <span className="wf-trace-id">#{parentConvId}</span> : undefined}
        disclosure={{ open, controls: bodyId, label: reportToggleLabel(rowTitle, open, locale), onToggle: () => setOpen((value) => !value) }}
        navigation={parentConvId !== undefined ? {
          label: `${rowTitle} — ${traceOpenParentLabel(parentConvId, locale)}`,
          onClick: () => ctx.openConversationDrawer(parentConvId),
        } : undefined}
        statusLight={view.invalid ? <StatusLight status="failed" label={t(COPY.steerInvalidBadge)} /> : undefined}
        actions={<TimelineRowAction><CopyButton text={view.invalid ? view.rawText : view.guidance} /></TimelineRowAction>}
      />

      <div id={bodyId} hidden={!open}>
        {open ? (
          <div className="trace-expanded-body wf-report-expanded flex-col gap-2 selectable">
            {view.invalid ? (
              <>
                <Callout tone="err">{t(COPY.steerInvalidCallout)}</Callout>
                <pre className="code-block-pre wf-pre selectable">
                  <code>{view.rawText}</code>
                </pre>
              </>
            ) : (
              <>
                <KvGrid items={kvItems} />
                <div className="wf-detail-block flex-col gap-1">
                  <div className="trace-section-label">{t(COPY.steerGuidanceSection)}</div>
                  <MarkdownView
                    text={view.guidance}
                    conversationId={props.conversationId ?? ctx.conversationId}
                    className="wf-result-markdown"
                  />
                </div>
              </>
            )}
          </div>
        ) : null}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 5. WorkflowSwitchModelToolView (`workflow_switch_model` tool call)
// ---------------------------------------------------------------------------

export function WorkflowSwitchModelToolView(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const presentationMeta = useMemo(() => readToolPresentationMeta(props), [props])
  const inputRec = useMemo(() => asPlainRecord(props.input), [props.input])

  const targetConvId =
    typeof presentationMeta?.['conversationId'] === 'number' && Number.isSafeInteger(presentationMeta['conversationId'])
      ? presentationMeta['conversationId']
      : typeof inputRec?.['conversationId'] === 'number' && Number.isSafeInteger(inputRec['conversationId'])
        ? inputRec['conversationId']
        : undefined
  const targetRunId =
    typeof presentationMeta?.['runId'] === 'string' && presentationMeta['runId'].trim() !== ''
      ? presentationMeta['runId'].trim()
      : typeof inputRec?.['runId'] === 'string' && inputRec['runId'].trim() !== ''
        ? inputRec['runId'].trim()
        : undefined
  const model =
    (typeof presentationMeta?.['model'] === 'string' ? presentationMeta['model'].trim() : undefined) ||
    (typeof inputRec?.['model'] === 'string' ? inputRec['model'].trim() : undefined) ||
    undefined
  const effort =
    (typeof presentationMeta?.['effort'] === 'string' ? presentationMeta['effort'].trim() : undefined) ||
    (typeof inputRec?.['effort'] === 'string' ? inputRec['effort'].trim() : undefined) ||
    undefined
  const appliedMode =
    presentationMeta?.['appliedMode'] === 'live' ||
    presentationMeta?.['appliedMode'] === 'restarted' ||
    presentationMeta?.['appliedMode'] === 'idle'
      ? presentationMeta['appliedMode']
      : undefined

  const isRunning = props.status === 'running'
  const isError = props.status === 'error' || props.isError === true
  useToolActivity(props.callId, isRunning)

  const resultText = typeof props.result === 'string' ? props.result : undefined
  const errorLine =
    isError && resultText?.trim() ? cleanInlineMarkdown(resultText.split(/\r?\n/, 1)[0] ?? '') : undefined
  const modeLabel =
    appliedMode === 'live'
      ? t(COPY.switchModelAppliedLive)
      : appliedMode === 'restarted'
        ? t(COPY.switchModelAppliedRestarted)
        : appliedMode === 'idle'
          ? t(COPY.switchModelAppliedIdle)
          : undefined
  const targetLabel = targetConvId !== undefined ? `#${targetConvId}` : targetRunId
  const displaySummary = isError && errorLine
    ? errorLine
    : [targetLabel, modeLabel].filter(Boolean).join(' · ') || undefined

  const title = t(COPY.switchModelTitle)
  const navigation =
    targetConvId !== undefined
      ? {
          label: `${title} — ${traceOpenChildLabel(targetConvId, locale)}`,
          onClick: () => ctx.openConversationDrawer(targetConvId),
        }
      : targetRunId !== undefined
        ? {
            label: `${title} — ${traceOpenWorkbenchRunLabel(targetRunId, locale)}`,
            onClick: () => ctx.openWorkbench('tasks', { runId: targetRunId }),
          }
        : undefined

  const lightStatus: ExecutionStatus = isRunning ? 'working' : isError ? 'error' : 'done'

  return (
    <TimelineRow
      title={title}
      icon="sliders"
      stacked
      disclosure={props.disclosure}
      navigation={navigation}
      error={isError}
      summary={displaySummary}
      secondary={model !== undefined ? <ModelBadge model={model} thinkingLevel={effort} /> : undefined}
      statusLight={<StatusLight status={executionLightStatus(lightStatus)} label={statusLabel(lightStatus, locale)} />}
      trailing={<ElapsedClock active={isRunning} startedAt={props.startedAt} settledMs={props.durationMs} />}
    />
  )
}
