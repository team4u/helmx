/**
 * Right DetailDrawer for inspecting & controlling any workflow run (standalone or conversation-bound)
 * from the Workflow Library:
 * - Live `inspect` sync driven by transient `runs-signal` updates while running;
 * - Shared `<WorkflowRunDetail>` body + `<WorkflowReplayPopover>` for full parity with Workbench;
 * - Abort / Resume / Replay + "Open conversation with result" via `core:conversations.{create,send}` + `openScreen`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  DetailDrawer,
  HelmxIcon,
  LoadingState,
  StatusLight,
  resolveLocalizedText,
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
  SPIN_CLASS,
  abortRunConfirmDesc,
  actionFailedNotice,
  libRunsConvBadge,
  replayAcceptedNotice,
  rerunAcceptedNotice,
  resumeInitiatedNotice,
  statusLabel,
} from './copy.js'
import { WorkflowTimingClock } from './ElapsedClock.js'
import { WorkflowReplayPopover, WorkflowRunDetail } from './WorkflowRunDetail.js'
import {
  buildExecutionTree,
  canReplayWorkflowRun,
  canResumeWorkflowRun,
  executionLightStatus,
  resolveRunDisplayName,
  resolveRunDisplayStatus,
  type ExecutionNode,
} from './execution-model.js'
import { useWorkflowRunsSignal } from './hooks.js'
import { asPlainRecord, buildDiscussRunPrompt, parseWorkflowRunResult } from './parsers.js'

export interface WorkflowRunDrawerProps {
  runId: string
  initialRun?: WorkflowRunSummary
  inline?: boolean
  onClose: () => void
  onSelectRun?: (runId: string) => void
  onOpenWorkflow?: (name: string) => void
  onOpenPreset?: (presetId: string) => void
  onSaveAsPreset?: (run: WorkflowRunSummary) => void
  onMutated?: () => void
}

function extractCreatedConversationId(raw: unknown): number | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  const direct = rec['id']
  if (typeof direct === 'number' && Number.isSafeInteger(direct) && direct >= 1) return direct
  const nested = asPlainRecord(rec['conversation'])?.['id']
  if (typeof nested === 'number' && Number.isSafeInteger(nested) && nested >= 1) return nested
  return undefined
}

export function WorkflowRunDrawer(props: WorkflowRunDrawerProps): ReactNode {
  const {
    runId,
    initialRun,
    inline,
    onClose,
    onSelectRun,
    onOpenWorkflow,
    onOpenPreset,
    onSaveAsPreset,
    onMutated,
  } = props
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const ctxRef = useRef(ctx)
  ctxRef.current = ctx
  const localeRef = useRef(locale)
  localeRef.current = locale

  const signal = useWorkflowRunsSignal()
  const conversations = useConversations()

  const [inspectedRun, setInspectedRun] = useState<WorkflowRunSummary | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [discussPending, setDiscussPending] = useState(false)
  const [discussError, setDiscussError] = useState<string | undefined>(undefined)
  const [abortConfirmOpen, setAbortConfirmOpen] = useState(false)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const generation = useRef(0)

  const displayRun =
    inspectedRun?.id === runId
      ? inspectedRun
      : initialRun?.id === runId
        ? initialRun
        : undefined
  const displayRunStatus = displayRun?.status
  const hasFullInspect = inspectedRun?.id === runId

  const loadRun = useCallback(async (silent: boolean): Promise<void> => {
    const current = ++generation.current
    if (!silent) setLoading(true)
    setLoadError(undefined)
    try {
      const raw = await ctxRef.current.callAction('inspect', { runId })
      if (generation.current !== current) return
      const parsed = parseWorkflowRunResult(raw)
      if (parsed === undefined) {
        setLoadError(resolveLocalizedText(COPY.runDrawerNotFound, localeRef.current))
      } else {
        setInspectedRun(parsed)
      }
    } catch (err) {
      if (generation.current !== current) return
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      if (generation.current === current) setLoading(false)
    }
  }, [runId])

  useEffect(() => {
    setInspectedRun(undefined)
    setLoadError(undefined)
    setDiscussError(undefined)
    setAbortConfirmOpen(false)
    void loadRun(false)
    return () => {
      generation.current += 1
    }
  }, [runId, loadRun])

  useEffect(() => {
    if (refreshNonce === 0) return
    void loadRun(true)
  }, [refreshNonce, loadRun])

  // Auto-refresh whenever transient signal doc ticks while run is non-terminal (or initial run unknown).
  const prevSignalRev = useRef<number | undefined>(signal?.rev)
  useEffect(() => {
    const rev = signal?.rev
    if (rev === undefined || rev === prevSignalRev.current) return
    prevSignalRev.current = rev
    if (displayRunStatus === undefined || displayRunStatus === 'running') {
      void loadRun(true)
    }
  }, [signal?.rev, displayRunStatus, loadRun])

  const actionCtl = usePluginAction({
    notifyError: true,
    formatError: (err, id) =>
      actionFailedNotice(
        id === 'abort' ? t(COPY.abort) : id === 'run' ? t(COPY.run) : t(COPY.resume),
        err instanceof Error ? err.message : String(err),
        locale,
      ),
  })

  const conversationsById = useMemo(() => {
    const map = new Map<number, ConversationSummary>()
    for (const c of conversations) map.set(c.id, c)
    return map
  }, [conversations])

  const ownerConvId = displayRun?.conversationId ?? displayRun?.carrierConversationId

  const { childrenByNodeId, descendantNodes } = useMemo(() => {
    const map = new Map<string, ReadonlyArray<ExecutionNode>>()
    const descendants: ExecutionNode[] = []
    if (displayRun === undefined || ownerConvId === undefined) {
      return { childrenByNodeId: map, descendantNodes: descendants }
    }
    const nodes = buildExecutionTree({
      rootConversationId: ownerConvId,
      conversations,
      runs: [displayRun],
    })
    for (const rootNode of nodes) {
      if (rootNode.run?.id !== displayRun.id) continue
      for (const child of rootNode.children) {
        descendants.push(child)
        if (child.runNode?.id !== undefined) {
          map.set(child.runNode.id, child.children)
        }
      }
    }
    return { childrenByNodeId: map, descendantNodes: descendants }
  }, [displayRun, ownerConvId, conversations])

  const inspectedNodeById = useMemo(() => {
    if (!hasFullInspect) return undefined
    const map = new Map<string, WorkflowNodeState>()
    for (const n of inspectedRun?.nodes ?? []) map.set(n.id, n)
    return map
  }, [hasFullInspect, inspectedRun])

  const handleAbort = (): void => {
    if (displayRun === undefined) return
    void actionCtl.run(
      'abort',
      { runId: displayRun.id },
      {
        key: `abort:${displayRun.id}`,
        onSuccess: (raw) => {
          const updated = parseWorkflowRunResult(raw)
          if (updated !== undefined) setInspectedRun(updated)
          else setRefreshNonce((n) => n + 1)
          onMutated?.()
        },
      },
    )
  }

  const handleResume = (): void => {
    if (displayRun === undefined) return
    void actionCtl.run(
      'run',
      {
        resumeFromRunId: displayRun.id,
        ...(displayRun.conversationId !== undefined ? { conversationId: displayRun.conversationId } : {}),
      },
      {
        key: `resume:${displayRun.id}`,
        onSuccess: (raw) => {
          const resumed = parseWorkflowRunResult(raw)
          ctx.notify(resumeInitiatedNotice(resumed?.id, locale))
          onMutated?.()
          if (resumed?.id !== undefined) onSelectRun?.(resumed.id)
        },
      },
    )
  }

  const handleFreshRerun = (): void => {
    if (displayRun === undefined) return
    void actionCtl.run(
      'run',
      {
        rerunFromRunId: displayRun.id,
        ...(displayRun.conversationId !== undefined ? { conversationId: displayRun.conversationId } : {}),
      },
      {
        key: `rerun:${displayRun.id}`,
        onSuccess: (raw) => {
          const restarted = parseWorkflowRunResult(raw)
          ctx.notify(rerunAcceptedNotice(restarted?.id, locale))
          onMutated?.()
          if (restarted?.id !== undefined) onSelectRun?.(restarted.id)
        },
      },
    )
  }

  const handleDiscussInConversation = async (): Promise<void> => {
    if (displayRun === undefined || discussPending) return
    setDiscussPending(true)
    setDiscussError(undefined)
    try {
      const defLabel = displayRun.savedName ?? displayRun.name
      const shortId = displayRun.id.length > 14 ? displayRun.id.slice(0, 14) : displayRun.id
      const createdRaw = await ctx.callAction(
        'create',
        {
          title: `${defLabel} (${shortId})`,
          ...(displayRun.nodeId !== undefined ? { nodeId: displayRun.nodeId } : {}),
          ...(displayRun.cwd !== undefined ? { cwd: displayRun.cwd } : {}),
          ...(displayRun.profileId !== undefined ? { profileId: displayRun.profileId } : {}),
        },
        { pluginId: 'core:conversations' },
      )
      const createdId = extractCreatedConversationId(createdRaw)
      if (createdId === undefined) {
        throw new Error('core:conversations.create returned invalid conversation payload')
      }
      await ctx.callAction(
        'send',
        {
          conversationId: createdId,
          text: buildDiscussRunPrompt(displayRun, locale),
        },
        { pluginId: 'core:conversations' },
      )
      ctx.openScreen(`conversation:${createdId}`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setDiscussError(msg)
      ctx.notify(actionFailedNotice(t(COPY.runDrawerDiscuss), msg, locale), 'error')
    } finally {
      setDiscussPending(false)
    }
  }

  const canResume = displayRun !== undefined && canResumeWorkflowRun(displayRun)
  const canReplay = displayRun !== undefined && canReplayWorkflowRun(displayRun)
  const canFreshRerun =
    displayRun !== undefined &&
    displayRun.kind !== 'subagent' &&
    displayRun.status !== 'running'
  const canSaveAsPreset =
    displayRun !== undefined &&
    displayRun.kind !== 'subagent' &&
    displayRun.savedName !== undefined &&
    onSaveAsPreset !== undefined
  const headerStatus =
    displayRun !== undefined ? resolveRunDisplayStatus(displayRun, conversationsById) : 'pending'
  const title = displayRun !== undefined ? resolveRunDisplayName(displayRun) : runId
  const modeLabel =
    displayRun === undefined
      ? undefined
      : displayRun.conversationId !== undefined
        ? libRunsConvBadge(displayRun.conversationId, locale)
        : t(COPY.libRunsStandaloneBadge)

  const hasResult = displayRun !== undefined && (displayRun.result !== undefined || displayRun.hasResult === true)
  const hasResolvedResult = displayRun !== undefined && displayRun.result !== undefined

  return (
    <DetailDrawer
      open
      inline={inline}
      onClose={onClose}
      className="wf-lib-drawer wf-run-drawer"
      title={title}
      titleExtra={
        displayRun !== undefined ? (
          <>
            <Badge tone={displayRun.conversationId === undefined ? 'neutral' : 'ok'}>
              {modeLabel}
            </Badge>
            <WorkflowTimingClock run={displayRun} />
            <StatusLight
              size="sm"
              status={executionLightStatus(headerStatus)}
              aria-label={statusLabel(headerStatus, locale)}
            />
          </>
        ) : (
          <StatusLight
            size="sm"
            status={executionLightStatus(headerStatus)}
            aria-label={statusLabel(headerStatus, locale)}
          />
        )
      }
      meta={runId}
      closeLabel={t(COPY.close)}
      footer={
        <>
          {displayRun?.status === 'running' ? (
            <>
              <Button
                variant="danger"
                size="sm"
                icon="square"
                pending={actionCtl.pendingKey === `abort:${displayRun.id}`}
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
                  handleAbort()
                }}
                title={t(COPY.abortWorkflowTitle)}
                description={abortRunConfirmDesc(title, locale)}
                confirmText={t(COPY.abortWorkflowConfirm)}
                cancelText={t(COPY.cancel)}
                danger
                pending={actionCtl.pendingKey === `abort:${displayRun.id}`}
              />
            </>
          ) : null}
          {canResume ? (
            <Button
              variant="secondary"
              size="sm"
              icon="rotate-cw"
              pending={actionCtl.pendingKey === `resume:${displayRun.id}`}
              disabled={actionCtl.pending}
              onClick={handleResume}
            >
              {t(COPY.resume)}
            </Button>
          ) : null}
          {canFreshRerun && displayRun !== undefined ? (
            <Button
              variant="secondary"
              size="sm"
              icon="play"
              pending={actionCtl.pendingKey === `rerun:${displayRun.id}`}
              disabled={actionCtl.pending || displayRun.argsRedacted === true}
              title={displayRun.argsRedacted === true ? t(COPY.runArgsRedactedNotice) : undefined}
              onClick={handleFreshRerun}
            >
              {t(COPY.rerun)}
            </Button>
          ) : null}
          {canSaveAsPreset && displayRun !== undefined ? (
            <Button
              variant="secondary"
              size="sm"
              icon="bookmark-plus"
              disabled={actionCtl.pending}
              onClick={() => onSaveAsPreset(displayRun)}
            >
              {t(COPY.libSaveAsPreset)}
            </Button>
          ) : null}
          {canReplay && displayRun !== undefined ? (
            <WorkflowReplayPopover
              run={displayRun}
              buttonSize="sm"
              buttonVariant="secondary"
              popoverAlign="start"
              pending={actionCtl.pendingKey === `replay:${displayRun.id}`}
              disabled={actionCtl.pending}
              onSubmitArgs={(args, callbacks) => {
                void actionCtl.run(
                  'run',
                  {
                    resumeFromRunId: displayRun.id,
                    ...(displayRun.conversationId !== undefined ? { conversationId: displayRun.conversationId } : {}),
                    ...(args !== undefined ? { args } : {}),
                  },
                  {
                    key: `replay:${displayRun.id}`,
                    onSuccess: (raw) => {
                      const replayed = parseWorkflowRunResult(raw)
                      if (replayed !== undefined) ctx.notify(replayAcceptedNotice(replayed.id, locale))
                      callbacks.resetAndClose()
                      onMutated?.()
                      if (replayed?.id !== undefined) onSelectRun?.(replayed.id)
                    },
                    onError: (msg) => callbacks.setError(msg),
                  },
                )
              }}
            />
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            icon={<HelmxIcon name="rotate-cw" size={12} className={loading ? SPIN_CLASS : undefined} />}
            disabled={loading}
            onClick={() => setRefreshNonce((n) => n + 1)}
          >
            {t(COPY.refresh)}
          </Button>
          <div className="flex-1" />
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t(COPY.close)}
          </Button>
          {displayRun !== undefined && displayRun.status !== 'running' ? (
            <Button
              variant="primary"
              size="sm"
              icon="message-square"
              pending={discussPending}
              disabled={discussPending}
              onClick={() => void handleDiscussInConversation()}
            >
              {t(COPY.runDrawerDiscuss)}
            </Button>
          ) : null}
        </>
      }
    >
      {loading && displayRun === undefined ? <LoadingState label={t(COPY.loading)} /> : null}

      {loadError ? (
        <Callout tone="err">
          <div>{loadError}</div>
          <Button size="xs" onClick={() => setRefreshNonce((n) => n + 1)}>
            {t(COPY.retry)}
          </Button>
        </Callout>
      ) : null}

      {discussError ? <Callout tone="err">{discussError}</Callout> : null}

      {displayRun !== undefined ? (
        <div className="wf-drawer-detail-body">
          <WorkflowRunDetail
            run={displayRun}
            conversationsById={conversationsById}
            childrenByNodeId={childrenByNodeId}
            descendantNodes={descendantNodes}
            inspectedNodeById={inspectedNodeById}
            inspectLoading={loading && !hasFullInspect && !hasResolvedResult}
            onRequestInspect={() => setRefreshNonce((n) => n + 1)}
            onRetryInspect={() => setRefreshNonce((n) => n + 1)}
            hasResult={hasResult}
            hasResolvedResult={hasResolvedResult}
            resolvedResult={displayRun.result}
            collapsibleResult={false}
            showModeRow
            showPhasesHeading
            onOpenWorkflow={onOpenWorkflow}
            onOpenPreset={onOpenPreset}
            onSelectRun={onSelectRun}
          />
        </div>
      ) : null}
    </DetailDrawer>
  )
}
