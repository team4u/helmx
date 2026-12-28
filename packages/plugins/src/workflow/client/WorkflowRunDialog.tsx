/**
 * Dialog for inspecting and controlling any workflow run from the Workflow Library.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge, Button, Callout, DropdownMenuContent, DropdownMenuItem, DropdownMenuRoot,
  DropdownMenuSeparator, DropdownMenuTrigger, Field, IconButton, Input, LoadingState, ModalDialog, isImeComposingEvent, useIsomorphicLayoutEffect,
} from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import { COPY, actionFailedNotice, abortRequestedNotice, libRunsConvBadge, replayAcceptedNotice, replayMetaText, rerunAcceptedNotice, resumeInitiatedNotice, runDiscussionStartedNotice } from './copy.js'
import { WorkflowTimingClock } from './ElapsedClock.js'
import { AbortConfirmDialog, RetryableErrorCallout, StatusDot } from './ExecutionPrimitives.js'
import { WorkflowRunDetail } from './WorkflowRunDetail.js'
import { launchExistingWorkflowRun, useAsyncRequest, useLatestRef, useT, useWorkflowConversationSummaries, useWorkflowRunMutation, useWorkflowRunsSignal } from './hooks.js'
import { buildExecutionTree, canReplayWorkflowRun, canResumeWorkflowRun, resolveRunDisplayName, resolveRunDisplayStatus, runConversationIds, type ExecutionNode } from './models.js'
import { asPlainRecord, buildDiscussRunPrompt, parseWorkflowArgsInput, parseWorkflowRunResult } from './parsers.js'

export interface WorkflowRunDialogProps {
  runId: string; initialRun?: WorkflowRunSummary; inline?: boolean; onClose: () => void
  onSelectRun?: (runId: string) => void; onOpenWorkflow?: (name: string) => void; onOpenPreset?: (presetId: string) => void
  onSaveAsPreset?: (run: WorkflowRunSummary) => void; onEditRerun?: (run: WorkflowRunSummary) => void; onMutated?: () => void
}

function extractCreatedConvId(raw: unknown): number | undefined {
  const rec = asPlainRecord(raw), cand = rec?.['id'] ?? asPlainRecord(rec?.['conversation'])?.['id']
  return typeof cand === 'number' && Number.isSafeInteger(cand) && cand >= 1 ? cand : undefined
}

export function WorkflowRunDialog({ runId, initialRun, inline, onClose, onSelectRun, onOpenWorkflow, onOpenPreset, onSaveAsPreset, onEditRerun, onMutated }: WorkflowRunDialogProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT(), ctxRef = useLatestRef(ctx)
  const signal = useWorkflowRunsSignal()

  const runReq = useAsyncRequest<WorkflowRunSummary>(async () => {
    const parsed = parseWorkflowRunResult(await ctx.callAction('inspect', { runId }))
    if (!parsed) throw new Error(t(COPY.runDrawerNotFound))
    return parsed
  }, { key: runId, resetKey: runId })

  const runView = useMemo(() => ({ runId }), [runId])
  const activeRunView = useRef<typeof runView | null>(null)
  useIsomorphicLayoutEffect(() => {
    activeRunView.current = runView
    return () => { activeRunView.current = null }
  }, [runView])
  const isCurrentRun = () => activeRunView.current === runView

  const [runFeedback, setRunFeedback] = useState<{ runId: string; message: string; tone: 'info' | 'err' }>()
  const reportFeedback = (message: string, tone: 'info' | 'err') => {
    if (isCurrentRun()) setRunFeedback({ runId, message, tone })
    else ctx.notify(message, tone === 'err' ? 'error' : 'info')
  }
  const [discussPending, setDiscussPending] = useState(false), [discussError, setDiscussError] = useState<string | undefined>(undefined)
  const [abortOpen, setAbortOpen] = useState(false), [replayOpen, setReplayOpen] = useState(false)
  const [replayArgs, setReplayArgs] = useState(''), [replayError, setReplayError] = useState<string | undefined>(undefined)
  const replayOpenRef = useLatestRef(replayOpen)
  useEffect(() => {
    setDiscussError(undefined)
    setAbortOpen(false)
    setReplayOpen(false)
    setReplayArgs('')
    setReplayError(undefined)
  }, [runId])

  const inspectedRun = runReq.data, hasFullInspect = inspectedRun?.id === runId
  const displayRun = hasFullInspect ? inspectedRun : initialRun?.id === runId ? initialRun : undefined
  const displayRunStatus = displayRun?.status

  const prevSignalRev = useRef<number | undefined>(signal?.rev)
  useEffect(() => {
    const rev = signal?.rev
    if (rev !== undefined && rev !== prevSignalRev.current) {
      prevSignalRev.current = rev
      if (displayRunStatus === undefined || displayRunStatus === 'running') runReq.reload(true)
    }
  }, [signal?.rev, displayRunStatus, runReq.reload])

  const hasUnread = useMemo(() => signal?.activityItems?.some((i) => i.id === runId && (i.statusTone === 'done' || i.statusTone === 'failed')) === true, [signal?.activityItems, runId])
  const ackedRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!hasUnread) { if (ackedRef.current === runId) ackedRef.current = undefined; return }
    if (ackedRef.current === runId) return
    ackedRef.current = runId
    void ctxRef.current.callAction('mark_read', { runId }).catch(() => { if (ackedRef.current === runId) ackedRef.current = undefined })
  }, [hasUnread, runId, ctxRef])

  const actionCtl = useWorkflowRunMutation('callbacks')
  const ownerConvId = displayRun?.conversationId ?? displayRun?.carrierConversationId
  const conversationsById = useWorkflowConversationSummaries(displayRun ? runConversationIds(displayRun) : [])

  const { childrenByNodeId, descendantNodes } = useMemo(() => {
    const map = new Map<string, ReadonlyArray<ExecutionNode>>(), descendants: ExecutionNode[] = []
    if (!displayRun || ownerConvId === undefined) return { childrenByNodeId: map, descendantNodes: descendants }
    for (const root of buildExecutionTree({ rootConversationId: ownerConvId, conversations: [...conversationsById.values()], runs: [displayRun] })) {
      if (root.run?.id !== displayRun.id) continue
      for (const child of root.children) { descendants.push(child); if (child.runNode?.id !== undefined) map.set(child.runNode.id, child.children) }
    }
    return { childrenByNodeId: map, descendantNodes: descendants }
  }, [displayRun, ownerConvId, conversationsById])

  const inspectedNodeById = useMemo(() => (hasFullInspect ? new Map<string, WorkflowNodeState>((inspectedRun?.nodes ?? []).map((n) => [n.id, n])) : undefined), [hasFullInspect, inspectedRun])

  const handleAbort = () => {
    if (!displayRun) return
    setRunFeedback(undefined)
    void actionCtl.run('abort', { runId: displayRun.id }, {
      key: `abort:${displayRun.id}`,
      onError: (message) => reportFeedback(message, 'err'),
      onSuccess: (raw) => {
        onMutated?.()
        if (!isCurrentRun()) return ctx.notify(abortRequestedNotice(displayRun.id, locale), 'info')
        const updated = parseWorkflowRunResult(raw)
        if (updated?.id === runId) runReq.setData(updated)
        else runReq.reload(true)
      },
    })
  }
  const finishLaunch = (raw: unknown, format: typeof rerunAcceptedNotice, closeReplay = false) => {
    const nextRun = parseWorkflowRunResult(raw)
    const nextId = nextRun?.id
    const message = format(nextId, locale)
    onMutated?.()
    if (!isCurrentRun()) {
      // Standalone launch notices come from the server, including after this dialog closes.
      if ((nextRun?.notify ?? displayRun?.notify) === undefined) ctx.notify(message, 'info')
      return
    }
    if (closeReplay) {
      setReplayOpen(false)
      setReplayArgs('')
      setReplayError(undefined)
    }
    setRunFeedback({ runId: onSelectRun && nextId ? nextId : runId, message, tone: 'info' })
    if (nextId !== undefined) onSelectRun?.(nextId)
  }
  const runFromCurrent = (kind: 'resume' | 'rerun', format: typeof rerunAcceptedNotice) => {
    if (!displayRun) return
    setRunFeedback(undefined)
    launchExistingWorkflowRun(actionCtl, {
      run: displayRun, kind,
      onError: (message) => reportFeedback(message, 'err'),
      onSuccess: (_id, raw) => finishLaunch(raw, format),
    })
  }
  const handleReplaySubmit = () => {
    if (!displayRun) return
    const parsed = parseWorkflowArgsInput(replayArgs, locale)
    if (!parsed.ok) return setReplayError(parsed.error)
    setReplayError(undefined)
    setRunFeedback(undefined)
    launchExistingWorkflowRun(actionCtl, {
      run: displayRun, kind: 'replay', args: parsed.args,
      onSuccess: (_id, raw) => finishLaunch(raw, replayAcceptedNotice, true),
      onError: (message) => {
        if (isCurrentRun() && replayOpenRef.current) setReplayError(message)
        else reportFeedback(message, 'err')
      },
    })
  }
  const handleDiscuss = async () => {
    if (!displayRun || discussPending) return
    setDiscussPending(true); setDiscussError(undefined)
    try {
      const createdId = extractCreatedConvId(await ctx.callAction('create', {
        title: `${displayRun.savedName ?? displayRun.name} (${displayRun.id.slice(0, 14)})`,
        ...(displayRun.nodeId ? { nodeId: displayRun.nodeId } : {}), ...(displayRun.cwd ? { cwd: displayRun.cwd } : {}), ...(displayRun.profileId ? { profileId: displayRun.profileId } : {}),
      }, { pluginId: 'core:conversations' }))
      if (createdId === undefined) throw new Error('core:conversations.create returned invalid conversation payload')
      await ctx.callAction('send', { conversationId: createdId, text: buildDiscussRunPrompt(displayRun, locale) }, { pluginId: 'core:conversations' })
      if (isCurrentRun()) ctx.openScreen(`conversation:${createdId}`)
      else ctx.notify(runDiscussionStartedNotice(createdId, locale), 'info')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const message = actionFailedNotice(t(COPY.runDrawerDiscuss), msg, locale)
      if (isCurrentRun()) setDiscussError(message)
      else ctx.notify(message, 'error')
    } finally { setDiscussPending(false) }
  }

  const nonSub = displayRun !== undefined && displayRun.kind !== 'subagent'
  const canResume = displayRun !== undefined && canResumeWorkflowRun(displayRun)
  const canReplay = displayRun !== undefined && canReplayWorkflowRun(displayRun)
  const canFreshRerun = nonSub && displayRun.status !== 'running'
  const canSaveAsPreset = nonSub && displayRun.savedName !== undefined && onSaveAsPreset !== undefined
  const canEditRerun = nonSub && displayRun.savedName !== undefined && onEditRerun !== undefined
  const title = displayRun ? resolveRunDisplayName(displayRun) : runId
  const headerStatus = displayRun ? resolveRunDisplayStatus(displayRun, conversationsById) : 'pending'
  const rerunBtn = (variant: 'primary' | 'secondary') => canFreshRerun && displayRun ? (
    <Button variant={variant} size="sm" icon="play" pending={actionCtl.pendingKey === `rerun:${displayRun.id}`} disabled={actionCtl.pending || displayRun.argsRedacted === true} title={displayRun.argsRedacted ? t(COPY.runArgsRedactedNotice) : undefined} onClick={() => runFromCurrent('rerun', rerunAcceptedNotice)}>
      {t(COPY.rerun)}
    </Button>
  ) : null
  const moreTrigger = <DropdownMenuTrigger asChild><IconButton variant="secondary" size="sm" icon="more-horizontal" label={t(COPY.moreActions)} title={t(COPY.moreActions)} /></DropdownMenuTrigger>
  const refreshItem = <DropdownMenuItem icon="rotate-cw" disabled={runReq.loading} onSelect={() => runReq.reload(true)}>{t(COPY.refresh)}</DropdownMenuItem>

  return (
    <>
      <ModalDialog size="lg"
        open inline={inline} closeWatcher={false} onClose={onClose} className="wf-lib-dialog wf-run-dialog" title={title} meta={runId} closeLabel={t(COPY.close)}
        titleExtra={
          <>
            {displayRun ? (
              <>
                {displayRun.runtime === 'node' ? <Badge tone="neutral">{t(COPY.runtimeNodeBadge)}</Badge> : null}
                <Badge tone={displayRun.conversationId === undefined ? 'neutral' : 'ok'}>{displayRun.conversationId !== undefined ? libRunsConvBadge(displayRun.conversationId, locale) : t(COPY.libRunsStandaloneBadge)}</Badge>
                <WorkflowTimingClock run={displayRun} />
              </>
            ) : null}
            <StatusDot size="sm" status={headerStatus} ariaOnly />
          </>
        }
        toolbar={runFeedback?.runId === runId ? (
          <Callout tone={runFeedback.tone}><span role={runFeedback.tone === 'err' ? 'alert' : 'status'}>{runFeedback.message}</span></Callout>
        ) : undefined}
        footer={displayRun?.status === 'running' ? (
          <>
            <Button variant="danger" size="sm" icon="square" pending={actionCtl.pendingKey === `abort:${displayRun.id}`} disabled={actionCtl.pending} onClick={() => setAbortOpen(true)}>{t(COPY.abort)}</Button>
            <div className="flex-1" />
            <DropdownMenuRoot>{moreTrigger}<DropdownMenuContent portalled inline={inline} align="end">{refreshItem}</DropdownMenuContent></DropdownMenuRoot>
          </>
        ) : (
          <>
            <DropdownMenuRoot>
              {moreTrigger}
              <DropdownMenuContent portalled inline={inline} align="start">
                {canEditRerun && displayRun ? <DropdownMenuItem icon="sliders" disabled={actionCtl.pending} onSelect={() => onEditRerun(displayRun)}>{t(COPY.runDrawerEditRerun)}</DropdownMenuItem> : null}
                {canSaveAsPreset && displayRun ? <DropdownMenuItem icon="bookmark-plus" disabled={actionCtl.pending} onSelect={() => onSaveAsPreset(displayRun)}>{t(COPY.libSaveAsPreset)}</DropdownMenuItem> : null}
                {canReplay ? <DropdownMenuItem icon="play" disabled={actionCtl.pending} onSelect={() => { setReplayError(undefined); setReplayOpen(true) }}>{t(COPY.replayMenu)}</DropdownMenuItem> : null}
                {canResume ? <DropdownMenuItem icon="message-square" disabled={discussPending} onSelect={() => void handleDiscuss()}>{t(COPY.runDrawerDiscuss)}</DropdownMenuItem> : null}
                {canEditRerun || canSaveAsPreset || canReplay || canResume ? <DropdownMenuSeparator /> : null}
                {refreshItem}
              </DropdownMenuContent>
            </DropdownMenuRoot>
            <div className="flex-1" />
            {canResume && displayRun ? (
              <>{rerunBtn('secondary')}<Button variant="primary" size="sm" icon="rotate-cw" pending={actionCtl.pendingKey === `resume:${displayRun.id}`} disabled={actionCtl.pending} onClick={() => runFromCurrent('resume', resumeInitiatedNotice)}>{t(COPY.resume)}</Button></>
            ) : displayRun ? (
              <><Button variant={canFreshRerun ? 'secondary' : 'primary'} size="sm" icon="message-square" pending={discussPending} disabled={discussPending} onClick={() => void handleDiscuss()}>{t(COPY.runDrawerDiscuss)}</Button>{rerunBtn('primary')}</>
            ) : null}
          </>
        )}
      >
        {runReq.loading && !displayRun ? <LoadingState label={t(COPY.loading)} /> : null}
        {runReq.error ? <RetryableErrorCallout error={runReq.error} onRetry={() => runReq.reload(true)} /> : null}
        {discussError ? <Callout tone="err">{discussError}</Callout> : null}
        {displayRun ? (
          <div className="wf-dialog-detail-body flex-col gap-3">
            <WorkflowRunDetail
              run={displayRun} conversationsById={conversationsById} childrenByNodeId={childrenByNodeId} descendantNodes={descendantNodes}
              inspectedNodeById={inspectedNodeById} inspectLoading={runReq.loading && !hasFullInspect && displayRun.result === undefined}
              onRequestInspect={() => runReq.reload(true)} onRetryInspect={() => runReq.reload(true)}
              hasResult={displayRun.result !== undefined || displayRun.hasResult === true} hasResolvedResult={displayRun.result !== undefined}
              resolvedResult={displayRun.result} collapsibleResult={false} drawerMode showPhasesHeading
              onActionFeedback={reportFeedback}
              onOpenWorkflow={onOpenWorkflow} onOpenPreset={onOpenPreset} onSelectRun={onSelectRun}
            />
          </div>
        ) : null}
      </ModalDialog>
      {displayRun ? (
        <>
          <AbortConfirmDialog open={abortOpen} onOpenChange={setAbortOpen} onConfirm={handleAbort} targetName={title} kind="workflow" pending={actionCtl.pendingKey === `abort:${displayRun.id}`} />
          <ModalDialog
            open={replayOpen} onClose={() => { setReplayOpen(false); setReplayError(undefined) }} size="sm" inline={inline}
            title={t(COPY.replay)} description={replayMetaText(displayRun.id, displayRun.conversationId, displayRun.savedName, locale)}
            footer={
              <>
                <Button variant="secondary" size="sm" onClick={() => { setReplayOpen(false); setReplayError(undefined) }}>{t(COPY.cancel)}</Button>
                <Button variant="primary" size="sm" icon="play" pending={actionCtl.pendingKey === `replay:${displayRun.id}`} disabled={actionCtl.pending} onClick={handleReplaySubmit}>{t(COPY.replaySubmit)}</Button>
              </>
            }
          >
            <Field label={t(COPY.runArgsSection)} hint={t(COPY.replayHint)} error={replayError}>
              <Input
                value={replayArgs} className="mono" placeholder={t(COPY.replayArgsPlaceholder)}
                onChange={(e) => { setReplayArgs(e.target.value); if (replayError) setReplayError(undefined) }}
                onKeyDown={(e) => { if (!isImeComposingEvent(e) && e.key === 'Enter' && !e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey && !actionCtl.pending) { e.preventDefault(); handleReplaySubmit() } }}
              />
            </Field>
          </ModalDialog>
        </>
      ) : undefined}
    </>
  )
}
