/**
 * Right DetailDrawer for inspecting & controlling any workflow run (standalone or conversation-bound)
 * from the Workflow Library:
 * - Live `inspect` sync driven by transient `runs-signal` updates while running;
 * - Child approval (pending Ask) jump banner via `ctx.openConversationDrawer`;
 * - Execution tree + phases via shared `<ExecutionNodeRow>`;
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
  CopyButton,
  DetailDrawer,
  HelmxIcon,
  Input,
  KvGrid,
  LoadingState,
  MonoId,
  PopoverContent,
  PopoverRoot,
  PopoverTrigger,
  StatusLight,
  formatCompactTimestamp,
  formatOffsetMs,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  MarkdownView,
  useConversations,
  usePluginAction,
  usePluginContext,
  usePluginLocale,
} from '@helmx/plugin-client'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import {
  COPY,
  SPIN_CLASS,
  actionFailedNotice,
  libRunsConvBadge,
  nonResumableReasonLabel,
  replayAcceptedNotice,
  replayMetaText,
  resumeInitiatedNotice,
  runDrawerPendingAskItem,
  runStatusLabel,
  statusLabel,
} from './copy.js'
import { WorkflowTimingClock } from './ElapsedClock.js'
import { ExecutionNodeRow } from './ExecutionNodeRow.js'
import {
  buildExecutionTree,
  buildWorkflowPhaseSections,
  canReplayWorkflowRun,
  canResumeWorkflowRun,
  executionLightStatus,
  extractWorkflowLogs,
  resolveRunDisplayName,
  statusFromRun,
  type ExecutionNode,
} from './execution-model.js'
import { useWorkflowRunsSignal } from './hooks.js'
import {
  asPlainRecord,
  buildDiscussRunPrompt,
  parseWorkflowArgsInput,
  parseWorkflowRunResult,
  stringifyPretty,
} from './parsers.js'

export interface WorkflowRunDrawerProps {
  runId: string
  initialRun?: WorkflowRunSummary
  inline?: boolean
  onClose: () => void
  onSelectRun?: (runId: string) => void
  onOpenWorkflow?: (name: string) => void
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
  const { runId, initialRun, inline, onClose, onSelectRun, onOpenWorkflow, onMutated } = props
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
  const [replayOpen, setReplayOpen] = useState(false)
  const [replayArgs, setReplayArgs] = useState('')
  const [replayError, setReplayError] = useState<string | undefined>(undefined)
  const [discussPending, setDiscussPending] = useState(false)
  const [discussError, setDiscussError] = useState<string | undefined>(undefined)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const generation = useRef(0)

  const displayRun =
    inspectedRun?.id === runId
      ? inspectedRun
      : initialRun?.id === runId
        ? initialRun
        : undefined
  const displayRunStatus = displayRun?.status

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
    setReplayOpen(false)
    setReplayArgs('')
    setReplayError(undefined)
    setDiscussError(undefined)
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

  // Detect any pending approvals (Ask) across child/carrier conversations so the user can approve inline.
  const pendingAskConversations = useMemo(() => {
    if (displayRun === undefined) return []
    const ids = new Set<number>()
    if (displayRun.carrierConversationId !== undefined) ids.add(displayRun.carrierConversationId)
    for (const n of displayRun.nodes ?? []) {
      if (n.conversationId !== undefined) ids.add(n.conversationId)
    }
    const blocked: ConversationSummary[] = []
    for (const id of ids) {
      const conv = conversationsById.get(id)
      if (conv !== undefined && conv.pendingAskCount > 0) blocked.push(conv)
    }
    return blocked
  }, [displayRun, conversationsById])

  const ownerConvId = displayRun?.conversationId ?? displayRun?.carrierConversationId

  const childrenByNodeId = useMemo(() => {
    const map = new Map<string, ReadonlyArray<ExecutionNode>>()
    if (displayRun === undefined || ownerConvId === undefined) return map
    const nodes = buildExecutionTree({
      rootConversationId: ownerConvId,
      conversations,
      runs: [displayRun],
    })
    for (const rootNode of nodes) {
      if (rootNode.run?.id !== displayRun.id) continue
      for (const child of rootNode.children) {
        if (child.runNode?.id !== undefined) {
          map.set(child.runNode.id, child.children)
        }
      }
    }
    return map
  }, [displayRun, ownerConvId, conversations])

  const sections = useMemo(
    () => (displayRun !== undefined ? buildWorkflowPhaseSections(displayRun, locale) : []),
    [displayRun, locale],
  )
  const logs = useMemo(
    () => (displayRun !== undefined ? extractWorkflowLogs(displayRun) : []),
    [displayRun],
  )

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

  const handleReplay = (): void => {
    if (displayRun === undefined) return
    const parsed = parseWorkflowArgsInput(replayArgs, locale)
    if (!parsed.ok) {
      setReplayError(parsed.error)
      return
    }
    setReplayError(undefined)
    void actionCtl.run(
      'run',
      {
        resumeFromRunId: displayRun.id,
        ...(displayRun.conversationId !== undefined ? { conversationId: displayRun.conversationId } : {}),
        ...(parsed.args !== undefined ? { args: parsed.args } : {}),
      },
      {
        key: `replay:${displayRun.id}`,
        onSuccess: (raw) => {
          const replayed = parseWorkflowRunResult(raw)
          if (replayed !== undefined) ctx.notify(replayAcceptedNotice(replayed.id, locale))
          setReplayOpen(false)
          setReplayArgs('')
          onMutated?.()
          if (replayed?.id !== undefined) onSelectRun?.(replayed.id)
        },
        onError: (msg) => setReplayError(msg),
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
  const resultPretty = useMemo(
    () => (displayRun?.result !== undefined ? stringifyPretty(displayRun.result) : undefined),
    [displayRun?.result],
  )
  const resultCopyText =
    displayRun?.result !== undefined
      ? typeof displayRun.result === 'string'
        ? displayRun.result
        : resultPretty
      : undefined

  const selfStatus = displayRun !== undefined ? statusFromRun(displayRun) : 'pending'
  const title = displayRun !== undefined ? resolveRunDisplayName(displayRun) : runId
  const modeLabel =
    displayRun === undefined
      ? undefined
      : displayRun.conversationId !== undefined
        ? libRunsConvBadge(displayRun.conversationId, locale)
        : t(COPY.libRunsStandaloneBadge)

  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = useMemo(() => {
    if (displayRun === undefined) return []
    const items: Array<{ key: ReactNode; value: ReactNode }> = [
      { key: t(COPY.runKvRunId), value: <MonoId value={displayRun.id} /> },
      { key: t(COPY.runKvStatus), value: runStatusLabel(displayRun.status, locale) },
      {
        key: t(COPY.runDrawerMode),
        value:
          displayRun.conversationId !== undefined ? (
            <Button
              variant="inline"
              size="xs"
              onClick={() => ctx.openScreen(`conversation:${displayRun.conversationId}`)}
            >
              {`#${displayRun.conversationId}`}
            </Button>
          ) : (
            t(COPY.libRunsStandaloneBadge)
          ),
      },
      {
        key: t(COPY.runKvCreatedAt),
        value: <span className="tabular-nums">{formatCompactTimestamp(displayRun.createdAt)}</span>,
      },
    ]
    if (displayRun.status !== 'running') {
      items.push({
        key: t(COPY.runKvSettledAt),
        value: <span className="tabular-nums">{formatCompactTimestamp(displayRun.updatedAt)}</span>,
      })
    }
    if (displayRun.savedName !== undefined) {
      items.push({
        key: t(COPY.runKvSavedDef),
        value:
          onOpenWorkflow !== undefined ? (
            <Button variant="inline" size="xs" onClick={() => onOpenWorkflow(displayRun.savedName!)}>
              {displayRun.savedName}
            </Button>
          ) : (
            <span className="mono">{displayRun.savedName}</span>
          ),
      })
    }
    if (displayRun.nodeId !== undefined) {
      items.push({ key: t(COPY.runDrawerNode), value: <span className="mono">{displayRun.nodeId}</span> })
    }
    if (displayRun.cwd !== undefined) {
      items.push({ key: t(COPY.runDrawerCwd), value: <span className="mono">{displayRun.cwd}</span> })
    }
    if (displayRun.profileId !== undefined) {
      items.push({ key: t(COPY.runDrawerProfile), value: <span className="mono">{displayRun.profileId}</span> })
    }
    if (displayRun.carrierConversationId !== undefined) {
      items.push({
        key: t(COPY.runDrawerCarrier),
        value: (
          <Button
            variant="inline"
            size="xs"
            onClick={() => ctx.openConversationDrawer(displayRun.carrierConversationId!)}
          >
            {`#${displayRun.carrierConversationId}`}
          </Button>
        ),
      })
    }
    if (displayRun.replayedFrom !== undefined) {
      items.push({
        key: t(COPY.runKvSourceRun),
        value:
          onSelectRun !== undefined ? (
            <Button variant="inline" size="xs" onClick={() => onSelectRun(displayRun.replayedFrom!)}>
              {displayRun.replayedFrom}
            </Button>
          ) : (
            <MonoId value={displayRun.replayedFrom} />
          ),
      })
    }
    if (displayRun.resumedByRunId !== undefined) {
      items.push({
        key: t(COPY.runKvResumedBy),
        value:
          onSelectRun !== undefined ? (
            <Button variant="inline" size="xs" onClick={() => onSelectRun(displayRun.resumedByRunId!)}>
              {displayRun.resumedByRunId}
            </Button>
          ) : (
            <MonoId value={displayRun.resumedByRunId} />
          ),
      })
    } else if (displayRun.resumable === false && displayRun.nonResumableCode !== undefined) {
      items.push({
        key: t(COPY.runKvResumability),
        value: nonResumableReasonLabel(displayRun.nonResumableCode, locale),
      })
    }
    return items
  }, [displayRun, locale, onOpenWorkflow, onSelectRun, ctx])

  return (
    <DetailDrawer
      open
      inline={inline}
      onClose={onClose}
      className="wf-lib-drawer wf-run-drawer"
      title={
        <span className="wf-run-drawer-title">
          <StatusLight
            status={executionLightStatus(selfStatus)}
            aria-label={statusLabel(selfStatus, locale)}
          />
          <span>{title}</span>
        </span>
      }
      titleExtra={
        displayRun !== undefined ? (
          <>
            <Badge tone={displayRun.conversationId === undefined ? 'neutral' : 'ok'}>
              {modeLabel}
            </Badge>
            <WorkflowTimingClock run={displayRun} />
          </>
        ) : undefined
      }
      meta={runId}
      closeLabel={t(COPY.close)}
      footer={
        <>
          {displayRun?.status === 'running' ? (
            <Button
              variant="danger"
              size="sm"
              icon="square"
              pending={actionCtl.pendingKey === `abort:${displayRun.id}`}
              disabled={actionCtl.pending}
              onClick={handleAbort}
            >
              {t(COPY.abort)}
            </Button>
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
          {canReplay && displayRun !== undefined ? (
            <PopoverRoot open={replayOpen} onOpenChange={setReplayOpen}>
              <PopoverTrigger asChild>
                <Button variant="secondary" size="sm" icon="rotate-cw" disabled={actionCtl.pending}>
                  {t(COPY.replay)}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="wf-replay-popover">
                <div className="wf-replay-form">
                  <div className="wf-replay-meta">
                    {replayMetaText(displayRun.id, displayRun.conversationId, displayRun.savedName, locale)}
                  </div>
                  <div className="wf-replay-hint">{t(COPY.replayHint)}</div>
                  <div className="wf-replay-row">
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
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      pending={actionCtl.pendingKey === `replay:${displayRun.id}`}
                      disabled={actionCtl.pending}
                      onClick={handleReplay}
                    >
                      {t(COPY.replaySubmit)}
                    </Button>
                  </div>
                  {replayError ? <Callout tone="err">{replayError}</Callout> : null}
                </div>
              </PopoverContent>
            </PopoverRoot>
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

      {pendingAskConversations.length > 0 ? (
        <Callout tone="warn" title={t(COPY.runDrawerPendingAskTitle)}>
          <div className="wf-pending-ask-list">
            {pendingAskConversations.map((conv) => (
              <div key={conv.id} className="wf-pending-ask-row">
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

      {displayRun !== undefined ? (
        <>
          <KvGrid items={kvItems} />

          {displayRun.error ? (
            <div className="wf-drawer-section">
              <div className="trace-section-label">{t(COPY.nodeSectionError)}</div>
              <Callout tone={displayRun.status === 'aborted' ? 'warn' : 'err'}>{displayRun.error}</Callout>
            </div>
          ) : null}

          <div className="wf-drawer-section">
            <div className="trace-section-label">{t(COPY.runDrawerPhases)}</div>
            {(displayRun.nodes?.length ?? 0) === 0 ? (
              <div className="wf-empty-note">{t(COPY.runNoNodes)}</div>
            ) : (
              <div className="wf-phase-list">
                {sections.map((section) => (
                  <div key={section.key} className="wf-phase-section">
                    {section.title !== undefined ? (
                      <div className="wf-phase-header">
                        <span className="wf-phase-title">{section.title}</span>
                      </div>
                    ) : null}
                    <div className="wf-phase-nodes">
                      {section.nodes.map((node: WorkflowNodeState) => (
                        <ExecutionNodeRow
                          key={node.id}
                          node={node}
                          run={displayRun}
                          parentConversationId={displayRun.conversationId ?? displayRun.carrierConversationId}
                          childrenNodes={childrenByNodeId.get(node.id)}
                          inspectedNode={node}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {logs.length > 0 ? (
            <div className="wf-drawer-section">
              <div className="trace-section-label">{t(COPY.runLogsSection)}</div>
              <div className="wf-log-list tabular-nums">
                {logs.map((line) => (
                  <div key={line.key} className="wf-log-row">
                    <span className="wf-log-offset">{formatOffsetMs(Math.max(0, line.at - displayRun.createdAt))}</span>
                    <span className="wf-log-msg">{line.message}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {displayRun.status === 'completed' && resultCopyText !== undefined ? (
            <div className="wf-drawer-section">
              <div className="wf-section-head">
                <span className="trace-section-label">{t(COPY.runResultSection)}</span>
                <CopyButton text={resultCopyText} label={t(COPY.runDrawerCopyResult)} />
              </div>
              {typeof displayRun.result === 'string' ? (
                <MarkdownView
                  text={displayRun.result}
                  conversationId={ownerConvId}
                  className="wf-result-markdown selectable"
                />
              ) : (
                <pre className="code-block-pre wf-pre selectable">
                  <code>{resultPretty}</code>
                </pre>
              )}
            </div>
          ) : null}
        </>
      ) : null}
    </DetailDrawer>
  )
}
