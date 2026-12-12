/**
 * Shared workflow run detail body (`WorkflowRunDetail`) and replay popover
 * (`WorkflowReplayPopover`), used by both the Conversation Workbench accordion card
 * (`WorkflowRunPanel.tsx`) and the Library right drawer (`WorkflowRunDrawer.tsx`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  CopyButton,
  IconButton,
  Input,
  KvGrid,
  List,
  ListRow,
  LoadingState,
  ModelBadge,
  MonoId,
  PopoverContent,
  PopoverRoot,
  PopoverTrigger,
  StatusLight,
  formatCompactTimestamp,
  formatDurationMs,
  formatOffsetMs,
  isImeComposingEvent,
  resolveLocalizedText,
  type HelmxLocale,
} from '@helmx/ui'
import { MarkdownView, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import {
  COPY,
  abortRunConfirmDesc,
  libRunsConvBadge,
  nonResumableReasonLabel,
  replayMetaText,
  runDrawerPendingAskItem,
  runStatusLabel,
  statusLabel,
} from './copy.js'
import { ExecutionNodeRow } from './ExecutionNodeRow.js'
import {
  buildWorkflowPhaseSections,
  collectPendingAskConversations,
  executionLightStatus,
  extractWorkflowLogs,
  resolveRunDisplayName,
  resolveRunDisplayStatus,
  resolveRunModelSpecs,
  sortWorkflowRunsForDisplay,
  statusFromRun,
  type ExecutionNode,
  type ExecutionStatus,
} from './models.js'
import { firstLineOf, parseWorkflowArgsInput, stringifyPretty, summarizeJsonPreview } from './parsers.js'

export interface WorkflowReplaySubmitCallbacks {
  resetAndClose: () => void
  setError: (message: string) => void
}

export interface WorkflowReplayPopoverProps {
  run: WorkflowRunSummary
  disabled?: boolean
  pending?: boolean
  iconOnly?: boolean
  buttonSize?: 'xs' | 'sm'
  buttonVariant?: 'secondary' | 'ghost'
  popoverAlign?: 'start' | 'end'
  onSubmitArgs: (args: unknown | undefined, callbacks: WorkflowReplaySubmitCallbacks) => void
}

export function WorkflowReplayPopover(props: WorkflowReplayPopoverProps): ReactNode {
  const {
    run,
    disabled = false,
    pending = false,
    iconOnly = false,
    buttonSize = 'xs',
    buttonVariant = 'secondary',
    popoverAlign = 'end',
    onSubmitArgs,
  } = props
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const [replayOpen, setReplayOpen] = useState(false)
  const [replayArgs, setReplayArgs] = useState('')
  const [replayError, setReplayError] = useState<string | undefined>(undefined)

  useEffect(() => {
    setReplayOpen(false)
    setReplayArgs('')
    setReplayError(undefined)
  }, [run.id])

  const handleReplay = (): void => {
    const parsed = parseWorkflowArgsInput(replayArgs, locale)
    if (!parsed.ok) {
      setReplayError(parsed.error)
      return
    }
    setReplayError(undefined)
    onSubmitArgs(parsed.args, {
      resetAndClose: () => {
        setReplayOpen(false)
        setReplayArgs('')
        setReplayError(undefined)
      },
      setError: (message) => setReplayError(message),
    })
  }

  return (
    <PopoverRoot open={replayOpen} onOpenChange={setReplayOpen}>
      <PopoverTrigger asChild>
        {iconOnly ? (
          <IconButton
            variant={buttonVariant}
            size={buttonSize}
            icon="play"
            pending={pending}
            disabled={disabled}
            label={t(COPY.replay)}
            title={t(COPY.replay)}
          />
        ) : (
          <Button variant={buttonVariant} size={buttonSize} icon="play" disabled={disabled}>
            {t(COPY.replay)}
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent align={popoverAlign} className="wf-replay-popover">
        <div className="wf-replay-form flex-col gap-2">
          <div className="wf-replay-meta text-sm font-medium">
            {replayMetaText(run.id, run.conversationId, run.savedName, locale)}
          </div>
          <div className="wf-replay-hint text-muted">{t(COPY.replayHint)}</div>
          <div className="wf-replay-row flex-row">
            <Input
              type="text"
              size="sm"
              className="wf-replay-input"
              invalid={replayError !== undefined}
              placeholder={t(COPY.replayArgsPlaceholder)}
              value={replayArgs}
              onChange={(e) => {
                setReplayArgs(e.target.value)
                setReplayError(undefined)
              }}
              onKeyDown={(e) => {
                if (isImeComposingEvent(e)) return
                if (e.key === 'Enter' && !e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey && !pending) {
                  e.preventDefault()
                  handleReplay()
                }
              }}
            />
            <Button
              variant="primary"
              size="sm"
              icon="play"
              pending={pending}
              disabled={disabled}
              onClick={handleReplay}
            >
              {t(COPY.replaySubmit)}
            </Button>
          </div>
          {replayError ? <Callout tone="err">{replayError}</Callout> : null}
        </div>
      </PopoverContent>
    </PopoverRoot>
  )
}

export interface WorkflowRunDetailProps {
  run: WorkflowRunSummary
  conversationsById: ReadonlyMap<number, ConversationSummary>
  childrenByNodeId: ReadonlyMap<string, ReadonlyArray<ExecutionNode>>
  descendantNodes?: ReadonlyArray<ExecutionNode>
  inspectedNodeById?: ReadonlyMap<string, WorkflowNodeState>
  inspectLoading?: boolean
  inspectError?: string
  onRequestInspect?: () => void
  onRetryInspect?: () => void
  hasResult: boolean
  hasResolvedResult: boolean
  resolvedResult?: unknown
  collapsibleResult?: boolean
  resultOpen?: boolean
  onToggleResult?: () => void
  showModeRow?: boolean
  showPhasesHeading?: boolean
  /** Omit header-duplicated KV fields (runId/status/mode/timestamps) and hoist completed Result above steps. */
  drawerMode?: boolean
  onOpenWorkflow?: (name: string) => void
  onOpenPreset?: (presetId: string) => void
  onSelectRun?: (runId: string) => void
  onAbort?: () => void
  abortPending?: boolean
  abortDisabled?: boolean
}

export function WorkflowRunDetail(props: WorkflowRunDetailProps): ReactNode {
  const {
    run,
    conversationsById,
    childrenByNodeId,
    descendantNodes,
    inspectedNodeById,
    inspectLoading = false,
    inspectError,
    onRequestInspect,
    onRetryInspect,
    hasResult,
    hasResolvedResult,
    resolvedResult,
    collapsibleResult = false,
    resultOpen = true,
    onToggleResult,
    showModeRow = false,
    showPhasesHeading = false,
    drawerMode = false,
    onOpenWorkflow,
    onOpenPreset,
    onSelectRun,
    onAbort,
    abortPending = false,
    abortDisabled = false,
  } = props

  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const [abortConfirmOpen, setAbortConfirmOpen] = useState(false)
  const [argsOpen, setArgsOpen] = useState(false)
  useEffect(() => {
    setAbortConfirmOpen(false)
    setArgsOpen(false)
  }, [run.id])

  const ownerConvId = run.conversationId ?? run.carrierConversationId
  const pendingAskConversations = useMemo(
    () => collectPendingAskConversations(run, conversationsById, descendantNodes),
    [run, conversationsById, descendantNodes],
  )
  const sections = useMemo(() => buildWorkflowPhaseSections(run, locale), [run, locale])
  const logs = useMemo(() => extractWorkflowLogs(run), [run])
  const runModelSpecs = useMemo(() => resolveRunModelSpecs(run, conversationsById), [run, conversationsById])

  const collapsedPreview = useMemo(
    () => run.resultPreview ?? summarizeJsonPreview(run.result, 160),
    [run.resultPreview, run.result],
  )
  const resultPretty = useMemo(
    () => (hasResolvedResult ? stringifyPretty(resolvedResult) : undefined),
    [hasResolvedResult, resolvedResult],
  )
  const resultCopyText =
    hasResolvedResult && resolvedResult !== undefined
      ? typeof resolvedResult === 'string'
        ? resolvedResult
        : resultPretty
      : undefined
  const argsPretty = useMemo(
    () => (run.args !== undefined ? stringifyPretty(run.args) : undefined),
    [run.args],
  )
  const argsPreview = useMemo(
    () => (run.args !== undefined ? summarizeJsonPreview(run.args, 80) : undefined),
    [run.args],
  )

  const metaKv = useMemo(() => {
    const items: Array<{ key: ReactNode; value: ReactNode }> = []
    const modeRow = {
      key: t(COPY.runDrawerMode),
      value:
        run.conversationId !== undefined ? (
          <Button variant="inline" size="xs" onClick={() => ctx.openScreen(`conversation:${run.conversationId}`)}>
            {`#${run.conversationId}`}
          </Button>
        ) : (
          t(COPY.libRunsStandaloneBadge)
        ),
    }
    if (!drawerMode) {
      items.push(
        { key: t(COPY.runKvRunId), value: <MonoId value={run.id} /> },
        { key: t(COPY.runKvStatus), value: runStatusLabel(run.status, locale) },
      )
      if (showModeRow) items.push(modeRow)
      items.push({
        key: t(COPY.runKvCreatedAt),
        value: <span className="tabular-nums">{formatCompactTimestamp(run.createdAt)}</span>,
      })
      if (run.settledAt !== undefined || run.status !== 'running') {
        items.push({
          key: t(COPY.runKvSettledAt),
          value: <span className="tabular-nums">{formatCompactTimestamp(run.settledAt ?? run.updatedAt)}</span>,
        })
      }
    } else if (run.conversationId !== undefined) {
      items.push(modeRow)
    }
    if (run.presetId !== undefined || run.presetName !== undefined) {
      const presetLabel = run.presetName ?? run.presetId!
      items.push({
        key: t(COPY.runKvPreset),
        value:
          run.presetId !== undefined && onOpenPreset !== undefined ? (
            <Button variant="inline" size="xs" onClick={() => onOpenPreset(run.presetId!)}>
              {presetLabel}
            </Button>
          ) : (
            <span>{presetLabel}</span>
          ),
      })
    }
    if (run.savedName !== undefined) {
      items.push({
        key: t(COPY.runKvSavedDef),
        value:
          onOpenWorkflow !== undefined ? (
            <Button variant="inline" size="xs" onClick={() => onOpenWorkflow(run.savedName!)}>
              {run.savedName}
            </Button>
          ) : (
            <span className="mono">{run.savedName}</span>
          ),
      })
    }
    if (run.skillSource !== undefined) {
      items.push({
        key: t(COPY.runKvSkillSource),
        value: <span className="mono">{`${run.skillSource.skillId}/${run.skillSource.path}`}</span>,
      })
    }
    if (runModelSpecs.length > 0) {
      items.push({
        key: t(COPY.nodeKvModel),
        value: (
          <span className="wf-model-kv-list">
            {runModelSpecs.map((spec) => (
              <ModelBadge
                key={`${spec.model}\0${spec.thinkingLevel ?? ''}`}
                model={spec.model}
                thinkingLevel={spec.thinkingLevel}
              />
            ))}
          </span>
        ),
      })
    }
    if (run.nodeId !== undefined) {
      items.push({ key: t(COPY.runDrawerNode), value: <span className="mono">{run.nodeId}</span> })
    }
    if (run.cwd !== undefined) {
      items.push({ key: t(COPY.runDrawerCwd), value: <span className="mono">{run.cwd}</span> })
    }
    if (run.profileId !== undefined) {
      items.push({ key: t(COPY.runDrawerProfile), value: <span className="mono">{run.profileId}</span> })
    }
    if (run.carrierConversationId !== undefined) {
      items.push({
        key: t(COPY.runDrawerCarrier),
        value: (
          <Button
            variant="inline"
            size="xs"
            onClick={() => ctx.openConversationDrawer(run.carrierConversationId!)}
          >
            {`#${run.carrierConversationId}`}
          </Button>
        ),
      })
    }
    const runIdValue = (id: string): ReactNode =>
      onSelectRun !== undefined ? (
        <Button variant="inline" size="xs" onClick={() => onSelectRun(id)}>
          {id}
        </Button>
      ) : (
        <MonoId value={id} />
      )
    if (run.replayedFrom !== undefined) {
      items.push({ key: t(COPY.runKvSourceRun), value: runIdValue(run.replayedFrom) })
    }
    if (run.resumedByRunId !== undefined) {
      items.push({ key: t(COPY.runKvResumedBy), value: runIdValue(run.resumedByRunId) })
    } else if (run.resumable === false && run.nonResumableCode !== undefined) {
      items.push({
        key: t(COPY.runKvResumability),
        value: nonResumableReasonLabel(run.nonResumableCode, locale),
      })
    }
    return items
  }, [run, runModelSpecs, showModeRow, drawerMode, locale, onOpenWorkflow, onOpenPreset, onSelectRun, ctx])

  const showExpandedResult = !collapsibleResult || resultOpen

  const resultSection =
    run.status === 'completed' && hasResult ? (
      <div className="wf-result-box flex-col gap-1">
        <div className="wf-result-header flex-between">
          <span className="trace-section-label">{t(COPY.runResultSection)}</span>
          <div className="wf-result-actions">
            {resultCopyText !== undefined ? (
              <CopyButton text={resultCopyText} label={t(COPY.runDrawerCopyResult)} />
            ) : null}
            {collapsibleResult ? (
              <Button
                variant="ghost"
                size="xs"
                icon={resultOpen ? 'chevron-down' : 'chevron-right'}
                onClick={onToggleResult}
              >
                {t(resultOpen ? COPY.runCollapseResult : COPY.runExpandResult)}
              </Button>
            ) : null}
          </div>
        </div>

        {!showExpandedResult ? (
          collapsedPreview ? (
            <div className="wf-result-preview truncate selectable" title={collapsedPreview}>
              {collapsedPreview}
            </div>
          ) : null
        ) : inspectLoading ? (
          <LoadingState label={t(COPY.loading)} />
        ) : inspectError ? (
          <RetryableErrorCallout error={inspectError} onRetry={onRetryInspect} />
        ) : typeof resolvedResult === 'string' ? (
          <MarkdownView
            text={resolvedResult}
            conversationId={ownerConvId}
            className="wf-result-markdown selectable"
          />
        ) : resultPretty !== undefined ? (
          <pre className="code-block-pre wf-pre selectable">
            <code>{resultPretty}</code>
          </pre>
        ) : null}
      </div>
    ) : null

  return (
    <>
      {pendingAskConversations.length > 0 ? (
        <Callout tone="warn" title={t(COPY.runDrawerPendingAskTitle)}>
          <div className="wf-pending-ask-list flex-col gap-1">
            {pendingAskConversations.map((conv) => (
              <div key={conv.id} className="wf-pending-ask-row flex-between">
                <span>{runDrawerPendingAskItem(conv.id, conv.title, conv.pendingAskCount, locale)}</span>
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => ctx.openConversationDrawer(conv.id)}
                >
                  {t(COPY.runDrawerApproveAsk)}
                </Button>
              </div>
            ))}
          </div>
        </Callout>
      ) : null}

      {run.error ? (
        <Callout tone={run.status === 'aborted' ? 'warn' : 'err'}>{run.error}</Callout>
      ) : null}

      {drawerMode ? resultSection : null}

      {metaKv.length > 0 ? <KvGrid items={metaKv} /> : null}

      {argsPretty !== undefined ? (
        <div className="wf-args-disclosure flex-col gap-1">
          <div className="wf-result-header flex-between">
            <Button
              variant="ghost"
              size="xs"
              icon={argsOpen ? 'chevron-down' : 'chevron-right'}
              aria-expanded={argsOpen}
              onClick={() => setArgsOpen((open) => !open)}
            >
              {t(COPY.runArgsSection)}
            </Button>
            {!argsOpen && argsPreview ? (
              <span className="wf-args-inline-preview truncate mono" title={argsPreview}>
                {argsPreview}
              </span>
            ) : (
              <div className="flex-1" />
            )}
            <div className="wf-result-actions">
              {run.argsRedacted === true ? (
                <Badge tone="warn">{t(COPY.runArgsRedactedBadge)}</Badge>
              ) : null}
              <CopyButton text={argsPretty} label={t(COPY.runArgsCopy)} />
            </div>
          </div>
          {argsOpen ? (
            <pre className="code-block-pre wf-pre selectable">
              <code>{argsPretty}</code>
            </pre>
          ) : null}
        </div>
      ) : null}

      {run.runtime === 'node' || (run.liveOutput !== undefined && run.liveOutput !== '') ? (
        <div className="wf-detail-block wf-live-output-box flex-col gap-1">
          <div className="wf-result-header flex-between">
            <span className="trace-section-label">{t(COPY.runLiveOutputSection)}</span>
            <div className="wf-result-actions">
              {run.liveOutput !== undefined && run.liveOutput !== '' ? (
                <CopyButton text={run.liveOutput} label={t(COPY.runCopyOutput)} />
              ) : null}
            </div>
          </div>
          {run.liveOutput !== undefined && run.liveOutput !== '' ? (
            <pre className="code-block-pre wf-pre wf-live-output-pre selectable">
              <code>{run.liveOutput}</code>
            </pre>
          ) : (
            <div className="text-muted">{t(COPY.runLiveOutputEmpty)}</div>
          )}
        </div>
      ) : null}

      {!(run.runtime === 'node' && sections.length <= 1 && (run.nodes?.length ?? 0) <= 1) ? (
        <div className="wf-detail-block flex-col gap-1">
          {showPhasesHeading ? <div className="trace-section-label">{t(COPY.runDrawerPhases)}</div> : null}
          {sections.every((s) => s.nodes.length === 0) ? (
            <div className="text-muted">{t(COPY.runNoNodes)}</div>
          ) : (
            <div className="wf-phases flex-col gap-2">
              {sections.map((section) => (
                <div key={section.key} className="wf-phase-section flex-col gap-1">
                  {section.title !== '' ? (
                    <div className="wf-phase-head flex-row">
                      <span className="wf-phase-title truncate">{section.title}</span>
                      {section.totalCount > 0 ? (
                        <Badge tone="neutral" className="tabular-nums">{`${section.doneCount}/${section.totalCount}`}</Badge>
                      ) : null}
                      <StatusLight
                        size="sm"
                        className="wf-phase-status"
                        status={executionLightStatus(section.status)}
                        label={statusLabel(section.status, locale)}
                      />
                    </div>
                  ) : null}
                  <div className="wf-phase-nodes flex-col gap-1">
                    {section.nodes.map((node: WorkflowNodeState) => (
                      <ExecutionNodeRow
                        key={node.id}
                        node={node}
                        run={run}
                        parentConversationId={ownerConvId}
                        childrenNodes={childrenByNodeId.get(node.id)}
                        inspectedNode={inspectedNodeById?.get(node.id)}
                        inspectLoading={inspectLoading}
                        inspectError={inspectError}
                        onRequestInspect={onRequestInspect}
                        onRetryInspect={onRetryInspect}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {logs.length > 0 ? (
        <div className="wf-detail-block flex-col gap-1">
          <div className="trace-section-label">{t(COPY.runLogsSection)}</div>
          <div className="wf-log-list flex-col-xs text-sm tabular-nums">
            {logs.map((line) => (
              <div key={line.key} className="wf-log-row">
                <span className="wf-log-offset text-muted shrink-0">{formatOffsetMs(Math.max(0, line.at - run.createdAt))}</span>
                <span className="wf-log-msg">{line.message}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {!drawerMode ? resultSection : null}

      {run.status === 'running' && onAbort !== undefined ? (
        <div className="wf-detail-danger-footer divider-t">
          <Button
            variant="danger"
            size="sm"
            icon="square"
            pending={abortPending}
            disabled={abortDisabled}
            onClick={() => setAbortConfirmOpen(true)}
          >
            {t(COPY.abort)}
          </Button>
          <ConfirmDialog
            open={abortConfirmOpen}
            onOpenChange={setAbortConfirmOpen}
            onConfirm={() => {
              setAbortConfirmOpen(false)
              onAbort()
            }}
            title={t(COPY.abortWorkflowTitle)}
            description={abortRunConfirmDesc(resolveRunDisplayName(run), locale)}
            confirmText={t(COPY.abortWorkflowConfirm)}
            cancelText={t(COPY.cancel)}
            danger
            pending={abortPending}
          />
        </div>
      ) : null}
    </>
  )
}

export interface WorkflowRunListRowProps {
  run: WorkflowRunSummary
  effectiveStatus?: ExecutionStatus
  selected?: boolean
  locale: HelmxLocale
  showSavedName?: boolean
  onSelect: (run: WorkflowRunSummary) => void
}

/** Shared Hairline Roster row for Runs lists across Library screen, Definition drawer, and Preset drawer. */
export function WorkflowRunListRow(props: WorkflowRunListRowProps): ReactNode {
  const { run, effectiveStatus, selected = false, locale, showSavedName = true, onSelect } = props
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const execStatus = effectiveStatus ?? statusFromRun(run)
  const title = resolveRunDisplayName(run)
  const errorPreview =
    run.error !== undefined && run.error.trim() !== '' ? firstLineOf(run.error, 120) : undefined
  const resultPreview =
    errorPreview === undefined && run.resultPreview !== undefined && run.resultPreview.trim() !== ''
      ? firstLineOf(run.resultPreview, 120)
      : undefined
  const descParts: string[] = [run.id]
  if (showSavedName && run.savedName !== undefined && run.savedName !== title) descParts.push(run.savedName)
  if (run.skillSource !== undefined) {
    const skillLabel = `${run.skillSource.skillId}/${run.skillSource.path}`
    if (skillLabel !== title) descParts.push(skillLabel)
  }
  if (run.cwd !== undefined) descParts.push(run.cwd)

  const descriptionNode: ReactNode =
    errorPreview !== undefined ? (
      <span className="wf-lib-row-err" title={run.error}>
        {errorPreview}
      </span>
    ) : resultPreview !== undefined ? (
      <span title={run.resultPreview}>{resultPreview}</span>
    ) : (
      <span className="mono">{descParts.join(' · ')}</span>
    )

  const trailingParts: string[] = []
  if (run.nodeId !== undefined && run.nodeId !== 'local') trailingParts.push(run.nodeId)
  if (run.status !== 'running') {
    trailingParts.push(formatDurationMs(Math.max(0, (run.settledAt ?? run.updatedAt) - run.createdAt)))
  }
  trailingParts.push(formatCompactTimestamp(run.createdAt))

  return (
    <ListRow
      data-run-id={run.id}
      selected={selected}
      tone={run.status === 'failed' ? 'danger' : 'default'}
      title={title}
      meta={
        <Badge tone="neutral">
          {run.conversationId !== undefined
            ? libRunsConvBadge(run.conversationId, locale)
            : t(COPY.libRunsStandaloneBadge)}
        </Badge>
      }
      description={descriptionNode}
      trailing={<span className="wf-lib-row-facts tabular-nums">{trailingParts.join(' · ')}</span>}
      status={<StatusLight status={executionLightStatus(execStatus)} aria-label={statusLabel(execStatus, locale)} />}
      onSelect={() => onSelect(run)}
    />
  )
}

export function RetryableErrorCallout(props: { error: string; onRetry?: () => void }): ReactNode {
  const locale = usePluginLocale()
  return (
    <Callout tone="err">
      <div>{props.error}</div>
      {props.onRetry !== undefined ? (
        <Button size="xs" onClick={props.onRetry}>
          {resolveLocalizedText(COPY.retry, locale)}
        </Button>
      ) : null}
    </Callout>
  )
}

export interface WorkflowRunListSectionProps {
  runs: ReadonlyArray<WorkflowRunSummary> | undefined
  /** Unfiltered runs length when caller filters `runs`; defaults to `runs?.length`. */
  rawRunsCount?: number
  loading: boolean
  error: string | undefined
  onRetry: () => void
  conversationsById: ReadonlyMap<number, ConversationSummary>
  listLabel: string
  emptyState: ReactNode
  noMatchState?: ReactNode
  selectedRunId?: string
  showSavedName?: boolean
  onSelectRun: (run: WorkflowRunSummary) => void
}

/** Shared runs-list body (loading / retryable error / empty / sorted List) across Library & Drawers. */
export function WorkflowRunListSection(props: WorkflowRunListSectionProps): ReactNode {
  const {
    runs,
    rawRunsCount,
    loading,
    error,
    onRetry,
    conversationsById,
    listLabel,
    emptyState,
    noMatchState,
    selectedRunId,
    showSavedName = true,
    onSelectRun,
  } = props
  const locale = usePluginLocale()
  const sortedRuns = useMemo(
    () => (runs === undefined ? undefined : sortWorkflowRunsForDisplay(runs, conversationsById)),
    [runs, conversationsById],
  )
  const effectiveRawCount = rawRunsCount ?? sortedRuns?.length

  return (
    <>
      {loading && runs === undefined ? <LoadingState label={resolveLocalizedText(COPY.loading, locale)} /> : null}
      {error ? <RetryableErrorCallout error={error} onRetry={onRetry} /> : null}
      {effectiveRawCount === 0 && !error ? emptyState : null}
      {sortedRuns !== undefined && sortedRuns.length === 0 && noMatchState !== undefined ? noMatchState : null}
      {sortedRuns !== undefined && sortedRuns.length > 0 ? (
        <List label={listLabel}>
          {sortedRuns.map((run) => (
            <WorkflowRunListRow
              key={run.id}
              run={run}
              effectiveStatus={resolveRunDisplayStatus(run, conversationsById)}
              selected={selectedRunId === run.id}
              locale={locale}
              showSavedName={showSavedName}
              onSelect={onSelectRun}
            />
          ))}
        </List>
      ) : null}
    </>
  )
}
