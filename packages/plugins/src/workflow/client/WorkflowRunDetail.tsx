/**
 * Shared workflow run detail body (`WorkflowRunDetail`), replay popover (`WorkflowReplayPopover`),
 * and runs roster (`WorkflowRunListSection` / `WorkflowRunListRow`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, CopyButton, IconButton, Input, KvGrid, List, ListRow, LoadingState, MonoId,
  PopoverContent, PopoverRoot, PopoverTrigger, formatCompactTimestamp, formatDurationMs, formatOffsetMs,
  isImeComposingEvent, resolveLocalizedText, type HelmxLocale,
} from '@helmx/ui'
import { useConversationPreview, usePluginContext } from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import { COPY, WORKFLOW_NOTIFY_COPY, libRunsConvBadge, nonResumableReasonLabel, replayMetaText, runDrawerPendingAskItem, runStatusLabel } from './copy.js'
import { ExecutionNodeRow } from './ExecutionNodeRow.js'
import { AbortRunFooter, DetailBlock, MarkdownOrCode, ProgressBadge, RetryableErrorCallout, RunModelBadges, StatusDot } from './ExecutionPrimitives.js'
import { useT, useWorkflowConversationSummaries } from './hooks.js'
import {
  buildWorkflowPhaseSections, collectPendingAskConversations, extractWorkflowLogs, resolveRunDisplayName,
  resolveRunDisplayStatus, resolveRunModelSpecs, runConversationIds, statusFromRun, type ExecutionNode, type ExecutionStatus,
} from './models.js'
import { firstLineOf, parseWorkflowArgsInput, stringifyPretty, summarizeJsonPreview } from './parsers.js'

export { RetryableErrorCallout }
export interface WorkflowReplaySubmitCallbacks { resetAndClose: () => void; setError: (message: string) => void }
export interface WorkflowReplayPopoverProps {
  run: WorkflowRunSummary; disabled?: boolean; pending?: boolean; iconOnly?: boolean
  buttonSize?: 'xs' | 'sm'; buttonVariant?: 'secondary' | 'ghost'; popoverAlign?: 'start' | 'end'
  onSubmitArgs: (args: unknown | undefined, callbacks: WorkflowReplaySubmitCallbacks) => void
}

export function WorkflowReplayPopover({ run, disabled = false, pending = false, iconOnly = false, buttonSize = 'xs', buttonVariant = 'secondary', popoverAlign = 'end', onSubmitArgs }: WorkflowReplayPopoverProps): ReactNode {
  const { locale, t } = useT()
  const [open, setOpen] = useState(false), [args, setArgs] = useState(''), [error, setError] = useState<string | undefined>(undefined)
  useEffect(() => { setOpen(false); setArgs(''); setError(undefined) }, [run.id])

  const submit = () => {
    const parsed = parseWorkflowArgsInput(args, locale)
    if (!parsed.ok) return setError(parsed.error)
    setError(undefined)
    onSubmitArgs(parsed.args, { resetAndClose: () => { setOpen(false); setArgs(''); setError(undefined) }, setError })
  }

  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {iconOnly
          ? <IconButton variant={buttonVariant} size={buttonSize} icon="play" pending={pending} disabled={disabled} label={t(COPY.replay)} title={t(COPY.replay)} />
          : <Button variant={buttonVariant} size={buttonSize} icon="play" disabled={disabled}>{t(COPY.replay)}</Button>}
      </PopoverTrigger>
      <PopoverContent align={popoverAlign} className="wf-replay-popover">
        <div className="wf-replay-form flex-col gap-2">
          <div className="wf-replay-meta text-sm font-medium">{replayMetaText(run.id, run.conversationId, run.savedName, locale)}</div>
          <div className="wf-replay-hint text-muted">{t(COPY.replayHint)}</div>
          <div className="wf-replay-row flex-row">
            <Input
              type="text" size="sm" className="wf-replay-input" invalid={error !== undefined} placeholder={t(COPY.replayArgsPlaceholder)} value={args}
              onChange={(e) => { setArgs(e.target.value); setError(undefined) }}
              onKeyDown={(e) => { if (!isImeComposingEvent(e) && e.key === 'Enter' && !e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey && !pending) { e.preventDefault(); submit() } }}
            />
            <Button variant="primary" size="sm" icon="play" pending={pending} disabled={disabled} onClick={submit}>{t(COPY.replaySubmit)}</Button>
          </div>
          {error ? <Callout tone="err">{error}</Callout> : null}
        </div>
      </PopoverContent>
    </PopoverRoot>
  )
}

export interface WorkflowRunDetailProps {
  run: WorkflowRunSummary; conversationsById: ReadonlyMap<number, ConversationSummary>; childrenByNodeId: ReadonlyMap<string, ReadonlyArray<ExecutionNode>>
  descendantNodes?: ReadonlyArray<ExecutionNode>; inspectedNodeById?: ReadonlyMap<string, WorkflowNodeState>; inspectLoading?: boolean; inspectError?: string
  onRequestInspect?: () => void; onRetryInspect?: () => void; hasResult: boolean; hasResolvedResult: boolean; resolvedResult?: unknown
  collapsibleResult?: boolean; resultOpen?: boolean; onToggleResult?: () => void; showModeRow?: boolean; showPhasesHeading?: boolean; drawerMode?: boolean
  onOpenWorkflow?: (name: string) => void; onOpenPreset?: (presetId: string) => void; onSelectRun?: (runId: string) => void
  onActionFeedback?: (message: string, tone: 'info' | 'err') => void
  onAbort?: () => void; abortPending?: boolean; abortDisabled?: boolean
  /** 卡头状态灯画的是子树有效状态；运行自身状态与之不同时详情需保留自身事实（读屏标签不可见）。 */
  selfStatusDiffers?: boolean
}

export function WorkflowRunDetail(props: WorkflowRunDetailProps): ReactNode {
  const {
    run, conversationsById, childrenByNodeId, descendantNodes, inspectedNodeById, inspectLoading = false, inspectError,
    onRequestInspect, onRetryInspect, hasResult, hasResolvedResult, resolvedResult, collapsibleResult = false,
    resultOpen = true, onToggleResult, showModeRow = false, showPhasesHeading = false, drawerMode = false,
    onOpenWorkflow, onOpenPreset, onSelectRun, onAbort, abortPending = false, abortDisabled = false, selfStatusDiffers = false,
  } = props
  const preview = useConversationPreview()
  const ctx = usePluginContext(), { locale, t } = useT()
  const [argsOpen, setArgsOpen] = useState(false)
  useEffect(() => { setArgsOpen(false) }, [run.id])

  const ownerConvId = run.conversationId ?? run.carrierConversationId
  const pendingAsks = useMemo(() => collectPendingAskConversations(run, conversationsById, descendantNodes), [run, conversationsById, descendantNodes])
  const sections = useMemo(() => buildWorkflowPhaseSections(run, locale), [run, locale])
  const logs = useMemo(() => extractWorkflowLogs(run), [run])
  const runModelSpecs = useMemo(() => resolveRunModelSpecs(run, conversationsById), [run, conversationsById])
  const collapsedPreview = useMemo(() => run.resultPreview ?? summarizeJsonPreview(run.result, 160), [run.resultPreview, run.result])
  const resultPretty = useMemo(() => (hasResolvedResult ? stringifyPretty(resolvedResult) : undefined), [hasResolvedResult, resolvedResult])
  const resultCopyText = hasResolvedResult && resolvedResult !== undefined ? (typeof resolvedResult === 'string' ? resolvedResult : resultPretty) : undefined
  const argsPretty = useMemo(() => (run.args !== undefined ? stringifyPretty(run.args) : undefined), [run.args])
  const argsPreview = useMemo(() => (run.args !== undefined ? summarizeJsonPreview(run.args, 80) : undefined), [run.args])

  const metaKv = useMemo(() => {
    const items: Array<{ key: ReactNode; value: ReactNode }> = []
    const push = (key: ReactNode, value: ReactNode) => items.push({ key, value })
    const link = (label: string, onClick: () => void) => <Button variant="inline" size="xs" onClick={onClick}>{label}</Button>
    const runLink = (id: string) => (onSelectRun ? link(id, () => onSelectRun(id)) : <MonoId value={id} />)
    const modeVal = run.conversationId !== undefined ? link(`#${run.conversationId}`, () => preview(run.conversationId!)) : t(COPY.libRunsStandaloneBadge)
    if (!drawerMode) {
      push(t(COPY.kvRunId), <MonoId value={run.id} />)
      // 卡头状态灯已表达运行状态，常态不重复；仅当子树有效状态（运行中/异常）与运行自身状态不同时保留自身事实。
      if (selfStatusDiffers) push(t(COPY.runKvStatus), runStatusLabel(run.status, locale))
      if (showModeRow) push(t(COPY.runDrawerMode), modeVal)
      push(t(COPY.runKvCreatedAt), <span className="tabular-nums">{formatCompactTimestamp(run.createdAt)}</span>)
      if (run.settledAt !== undefined || run.status !== 'running') push(t(COPY.runKvSettledAt), <span className="tabular-nums">{formatCompactTimestamp(run.settledAt ?? run.updatedAt)}</span>)
    } else if (run.conversationId !== undefined) push(t(COPY.runDrawerMode), modeVal)
    if (run.notify !== undefined) push(t(COPY.runNotifyLabel), t(WORKFLOW_NOTIFY_COPY[run.notify].label))
    if (run.trigger) {
      const { kind, id } = run.trigger
      push(t(COPY.runKvTrigger), <span className="mono">{kind === 'cron' ? 'Cron' : 'Webhook'} · {id}</span>)
    }
    if (run.presetId !== undefined || run.presetName !== undefined) {
      const lbl = run.presetName ?? run.presetId!
      push(t(COPY.runKvPreset), run.presetId && onOpenPreset ? link(lbl, () => onOpenPreset(run.presetId!)) : <span>{lbl}</span>)
    }
    if (run.savedName !== undefined) push(t(COPY.runKvSavedDef), onOpenWorkflow ? link(run.savedName, () => onOpenWorkflow(run.savedName!)) : <span className="mono">{run.savedName}</span>)
    if (run.skillSource) push(t(COPY.runKvSkillSource), <span className="mono">{`${run.skillSource.skillId}/${run.skillSource.path}`}</span>)
    if (runModelSpecs.length > 0) push(t(COPY.nodeKvModel), <span className="wf-model-kv-list"><RunModelBadges specs={runModelSpecs} /></span>)
    if (run.nodeId !== undefined) push(t(COPY.nodeKvNode), <span className="mono">{run.nodeId}</span>)
    if (run.cwd !== undefined) push(t(COPY.nodeKvCwd), <span className="mono">{run.cwd}</span>)
    if (run.profileId !== undefined) push(t(COPY.runDrawerProfile), <span className="mono">{run.profileId}</span>)
    if (run.carrierConversationId !== undefined) push(t(COPY.runDrawerCarrier), link(`#${run.carrierConversationId}`, () => preview(run.carrierConversationId!)))
    if (run.replayedFrom !== undefined) push(t(COPY.runKvSourceRun), runLink(run.replayedFrom))
    if (run.resumedByRunId !== undefined) push(t(COPY.runKvResumedBy), runLink(run.resumedByRunId))
    else if (run.resumable === false && run.nonResumableCode !== undefined) push(t(COPY.runKvResumability), nonResumableReasonLabel(run.nonResumableCode, locale))
    return items
  }, [run, runModelSpecs, showModeRow, drawerMode, selfStatusDiffers, locale, onOpenWorkflow, onOpenPreset, onSelectRun, preview])

  const resultSection = run.status === 'completed' && hasResult ? (
    <div className="wf-result-box flex-col gap-1">
      <div className="wf-result-header flex-between">
        <span className="trace-section-label">{t(COPY.runResultSection)}</span>
        <div className="wf-result-actions">
          {resultCopyText !== undefined ? <CopyButton text={resultCopyText} label={t(COPY.runDrawerCopyResult)} className="btn btn-ghost btn-xs" /> : null}
          {collapsibleResult ? (
            <Button variant="ghost" size="xs" icon={resultOpen ? 'chevron-down' : 'chevron-right'} onClick={onToggleResult}>
              {t(resultOpen ? COPY.runCollapseResult : COPY.runExpandResult)}
            </Button>
          ) : null}
        </div>
      </div>
      {collapsibleResult && !resultOpen ? (
        collapsedPreview ? <div className="wf-result-preview truncate selectable" title={collapsedPreview}>{collapsedPreview}</div> : null
      ) : inspectLoading ? <LoadingState label={t(COPY.loading)} />
        : inspectError ? <RetryableErrorCallout error={inspectError} onRetry={onRetryInspect} />
        : resultPretty !== undefined ? <MarkdownOrCode value={resolvedResult} pretty={resultPretty} conversationId={ownerConvId} markdownClassName="wf-result-markdown selectable" preClassName="code-block-pre wf-pre selectable" />
        : null}
    </div>
  ) : null

  return (
    <>
      {pendingAsks.length > 0 ? (
        <Callout tone="warn" title={t(COPY.runDrawerPendingAskTitle)}>
          <div className="wf-pending-ask-list flex-col gap-1">
            {pendingAsks.map((conv) => (
              <div key={conv.id} className="wf-pending-ask-row flex-between">
                <span>{runDrawerPendingAskItem(conv.id, conv.title, conv.pendingAskCount, locale)}</span>
                <Button size="xs" variant="secondary" onClick={() => ctx.openConversationInSplit(conv.id)}>{t(COPY.runDrawerApproveAsk)}</Button>
              </div>
            ))}
          </div>
        </Callout>
      ) : null}
      {run.error ? <Callout tone={run.status === 'aborted' ? 'warn' : 'err'}>{run.error}</Callout> : null}
      {drawerMode ? resultSection : null}
      {metaKv.length > 0 ? <KvGrid items={metaKv} /> : null}

      {argsPretty !== undefined ? (
        <div className="wf-args-disclosure flex-col gap-1">
          <div className="wf-result-header flex-between">
            <Button variant="ghost" size="xs" icon={argsOpen ? 'chevron-down' : 'chevron-right'} aria-expanded={argsOpen} onClick={() => setArgsOpen((v) => !v)}>
              {t(COPY.runArgsSection)}
            </Button>
            {!argsOpen && argsPreview ? <span className="wf-args-inline-preview truncate mono" title={argsPreview}>{argsPreview}</span> : <div className="flex-1" />}
            <div className="wf-result-actions">
              {run.argsRedacted ? <Badge tone="warn">{t(COPY.runArgsRedactedBadge)}</Badge> : null}
              <CopyButton text={argsPretty} label={t(COPY.runArgsCopy)} className="btn btn-ghost btn-xs" />
            </div>
          </div>
          {argsOpen ? <pre className="code-block-pre wf-pre selectable"><code>{argsPretty}</code></pre> : null}
        </div>
      ) : null}

      {run.runtime === 'node' || (run.liveOutput !== undefined && run.liveOutput !== '') ? (
        <DetailBlock className="wf-live-output-box">
          <div className="wf-result-header flex-between">
            <span className="trace-section-label">{t(COPY.runLiveOutputSection)}</span>
            <div className="wf-result-actions">{run.liveOutput ? <CopyButton text={run.liveOutput} label={t(COPY.runCopyOutput)} className="btn btn-ghost btn-xs" /> : null}</div>
          </div>
          {run.liveOutput ? <pre className="code-block-pre wf-pre wf-live-output-pre selectable"><code>{run.liveOutput}</code></pre> : <div className="text-muted">{t(COPY.runLiveOutputEmpty)}</div>}
        </DetailBlock>
      ) : null}

      {!(run.runtime === 'node' && sections.length <= 1 && (run.nodes?.length ?? 0) <= 1) ? (
        <DetailBlock label={showPhasesHeading ? t(COPY.runDrawerPhases) : undefined}>
          {sections.every((s) => s.nodes.length === 0) ? <div className="text-muted">{t(COPY.runNoNodes)}</div> : (
            <div className="wf-phases flex-col gap-2">
              {sections.map((section) => (
                <div key={section.key} className="wf-phase-section flex-col gap-1">
                  {section.title ? (
                    <div className="wf-phase-head flex-row">
                      <span className="wf-phase-title truncate">{section.title}</span>
                      <ProgressBadge done={section.doneCount} total={section.totalCount} />
                      <StatusDot size="sm" className="wf-phase-status" status={section.status} />
                    </div>
                  ) : null}
                  <div className="wf-phase-nodes flex-col gap-1">
                    {section.nodes.map((node) => (
                      <ExecutionNodeRow
                        key={node.id} node={node} run={run} parentConversationId={ownerConvId} childrenNodes={childrenByNodeId.get(node.id)}
                        inspectedNode={inspectedNodeById?.get(node.id)} inspectLoading={inspectLoading} inspectError={inspectError}
                        onRequestInspect={onRequestInspect} onRetryInspect={onRetryInspect} onActionFeedback={props.onActionFeedback}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </DetailBlock>
      ) : null}

      {logs.length > 0 ? (
        <DetailBlock label={t(COPY.runLogsSection)}>
          <div className="wf-log-list flex-col-xs text-sm tabular-nums">
            {logs.map((line) => (
              <div key={line.key} className="wf-log-row">
                <span className="wf-log-offset text-muted shrink-0">{formatOffsetMs(Math.max(0, line.at - run.createdAt))}</span>
                <span className="wf-log-msg">{line.message}</span>
              </div>
            ))}
          </div>
        </DetailBlock>
      ) : null}

      {!drawerMode ? resultSection : null}
      {run.status === 'running' && onAbort ? <AbortRunFooter resetKey={run.id} targetName={resolveRunDisplayName(run)} kind="workflow" pending={abortPending} disabled={abortDisabled} onAbort={onAbort} /> : null}
    </>
  )
}

export interface WorkflowRunListRowProps { run: WorkflowRunSummary; effectiveStatus?: ExecutionStatus; selected?: boolean; locale: HelmxLocale; showSavedName?: boolean; onSelect: (run: WorkflowRunSummary) => void }

export function WorkflowRunListRow({ run, effectiveStatus, selected = false, locale, showSavedName = true, onSelect }: WorkflowRunListRowProps): ReactNode {
  const execStatus = effectiveStatus ?? statusFromRun(run), title = resolveRunDisplayName(run)
  const errorPreview = run.error?.trim() ? firstLineOf(run.error, 120) : undefined
  const resultPreview = !errorPreview && run.resultPreview?.trim() ? firstLineOf(run.resultPreview, 120) : undefined
  const skillLabel = run.skillSource ? `${run.skillSource.skillId}/${run.skillSource.path}` : undefined
  const descParts = [run.id, showSavedName && run.savedName !== title ? run.savedName : undefined, skillLabel !== title ? skillLabel : undefined, run.cwd].filter(Boolean)
  const trailingParts = [
    run.nodeId && run.nodeId !== 'local' ? run.nodeId : undefined,
    run.status !== 'running' ? formatDurationMs(Math.max(0, (run.settledAt ?? run.updatedAt) - run.createdAt)) : undefined,
    formatCompactTimestamp(run.createdAt),
  ].filter(Boolean)

  return (
    <ListRow
      data-run-id={run.id} selected={selected} tone={run.status === 'failed' ? 'danger' : 'default'} title={title}
      meta={<Badge tone="neutral">{run.conversationId !== undefined ? libRunsConvBadge(run.conversationId, locale) : resolveLocalizedText(COPY.libRunsStandaloneBadge, locale)}</Badge>}
      description={
        errorPreview ? <span className="wf-lib-row-err" title={run.error}>{errorPreview}</span>
          : resultPreview ? <span title={run.resultPreview}>{resultPreview}</span>
          : <span className="mono">{descParts.join(' · ')}</span>
      }
      trailing={<span className="wf-lib-row-facts tabular-nums">{trailingParts.join(' · ')}</span>}
      status={<StatusDot status={execStatus} ariaOnly />}
      onSelect={() => onSelect(run)}
    />
  )
}

export interface WorkflowRunListSectionProps {
  listLabel: string; emptyState: ReactNode; noMatchState?: ReactNode
  selectedRunId?: string; showSavedName?: boolean; onSelectRun: (run: WorkflowRunSummary) => void
  page: {
    runs: readonly WorkflowRunSummary[] | undefined; loading: boolean; error: string | undefined; reload: () => void
    hasMore: boolean; loadingMore: boolean; pending: boolean; loadMore: () => void
  }
}

export function WorkflowRunListSection({ page, listLabel, emptyState, noMatchState, selectedRunId, showSavedName = true, onSelectRun }: WorkflowRunListSectionProps): ReactNode {
  const { locale, t } = useT()
  const { runs, loading, error, reload, hasMore, loadingMore, pending, loadMore } = page
  const conversationsById = useWorkflowConversationSummaries(runs?.flatMap(run => run.status === 'running' ? runConversationIds(run) : []) ?? [])
  return (
    <>
      {loading && runs === undefined ? <LoadingState label={t(COPY.loading)} /> : null}
      {error ? <RetryableErrorCallout error={error} onRetry={reload} /> : null}
      {runs?.length === 0 && !error ? noMatchState ?? emptyState : null}
      {runs && runs.length > 0 ? (
        <List label={listLabel}>
          {runs.map((run) => (
            <WorkflowRunListRow key={run.id} run={run} effectiveStatus={resolveRunDisplayStatus(run, conversationsById)} selected={selectedRunId === run.id} locale={locale} showSavedName={showSavedName} onSelect={onSelectRun} />
          ))}
        </List>
      ) : null}
      {hasMore && !error ? (
        <Button variant="ghost" size="sm" pending={loadingMore} disabled={pending} onClick={loadMore}>{t(COPY.loadMoreRuns)}</Button>
      ) : null}
    </>
  )
}
