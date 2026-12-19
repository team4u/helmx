/**
 * Auxiliary timeline rows: ContextDivider, ForkContextBoundary, PluginCard,
 * TimelineQueuedHead, TurnErrorNotice, QueuedIdleNotice, and TimelineLiveWaitingRow.
 */
import { useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Button, Callout, CopyButton, HelmxIcon, Stack, TimelineRow } from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { formatDurationMs, formatFullTimestamp, resolveConversationTiming } from '../lib/format.js'
import { useHelmxExternalStore } from '../lib/store-context.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { MarkdownView } from './MarkdownView.js'
import { isStringRecord } from './timeline-model.js'
import { TurnLiveIndicator } from './TurnLiveIndicator.js'
import { useQueuedInputFull } from './use-queued-input-full.js'
import { assistantModelFullLabel, type DividerItem, type EditRequestTarget, type PluginCardItem, type TurnFailureSegment } from './timeline-model.js'
import { diagnoseTurnError } from './turn-error-recovery-model.js'

export interface TimelineQueuedHeadProps {
  mode: 'steer' | 'followUp'
  submissionId: number
  conversation: ConversationSummary
  onPromoteQueued?: (subId: number) => Promise<void>
}

export function TimelineQueuedHead({ mode, submissionId, conversation, onPromoteQueued }: TimelineQueuedHeadProps) {
  const { t } = useWebLocale()
  const [promoting, setPromoting] = useState(false)
  const isPausedQueue =
    conversation.status !== 'working' && conversation.status !== 'blocked' && conversation.contextUsage?.compacting !== true
  const canPromoteQueued = mode === 'followUp' && !isPausedQueue && onPromoteQueued !== undefined

  return (
    <div className="msg-queued-head">
      <span className="msg-origin-tag" role="status">
        <HelmxIcon name={isPausedQueue ? 'clock' : mode === 'steer' ? 'corner-down-right' : 'clock'} size={11} />
        {isPausedQueue ? t('conv.queued.paused') : mode === 'steer' ? t('conv.queued.steer') : t('conv.queued.followUp')}
      </span>
      {canPromoteQueued ? (
        <Button
          variant="ghost"
          size="xs"
          icon="corner-down-right"
          className="msg-queued-promote-btn"
          pending={promoting}
          title={t('conv.queued.flushNowHint')}
          onClick={() => {
            setPromoting(true)
            void onPromoteQueued(submissionId).finally(() => setPromoting(false))
          }}
        >
          {t('conv.queued.flushNow')}
        </Button>
      ) : null}
    </div>
  )
}

export function ContextDivider({ item, conversationId }: { item: DividerItem; conversationId?: number }) {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const expandable = item.divider === 'reset' ? item.handoff : item.summary
  const expandLabel = item.divider === 'reset' ? t('conv.divider.handoffSummary') : t('conv.divider.compactionSummary')
  return (
    <div className="context-divider-wrap">
      <div className="context-divider">
        <span className="context-divider-label">
          <HelmxIcon
            name={item.pending === true ? 'loader' : item.divider === 'reset' ? 'rotate-ccw' : 'archive'}
            size={11}
            className={item.pending === true ? 'spin-slow' : undefined}
          />
          <span>
            {item.pending === true
              ? t('conv.divider.compacting')
              : item.divider === 'reset'
                ? t('conv.context.resetDone')
                : t('conv.divider.compacted')}
          </span>
        </span>
      </div>
      {expandable !== undefined ? (
        <>
          <div className="context-divider-summary">
            <TimelineRow
              title={open ? t('conv.divider.collapse', { label: expandLabel }) : t('conv.divider.expand', { label: expandLabel })}
              disclosure={{ open, controls: bodyId, label: expandLabel, onToggle: () => setOpen((v) => !v) }}
            />
          </div>
          <div id={bodyId} hidden={!open}>
            {open ? (
              <div tabIndex={0} role="region" aria-label={expandLabel} className="trace-expanded-body trace-expanded-body-flush context-divider-expanded">
                <div className="trace-section-label">{expandLabel}</div>
                <MarkdownView text={expandable} conversationId={conversationId} />
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  )
}

export function ForkContextBoundary({
  boundaryRef, inheritedCount, hasOlderHistory, collapsible, collapsed, onToggle,
}: {
  boundaryRef?: RefObject<HTMLDivElement | null>
  inheritedCount: number
  hasOlderHistory: boolean
  collapsible: boolean
  collapsed: boolean
  onToggle?: () => void
}) {
  const { t } = useWebLocale()
  if (!collapsible) {
    return (
      <div ref={boundaryRef} className="fork-context-boundary" data-fork-context-state="static">
        <span className="context-divider-label">
          <HelmxIcon name="git-fork" size={11} />
          <span>{t('conv.forkContext.aboveLabel')}</span>
        </span>
      </div>
    )
  }
  const key = collapsed
    ? hasOlderHistory ? 'conv.forkContext.collapsedMore' : 'conv.forkContext.collapsed'
    : hasOlderHistory ? 'conv.forkContext.collapseMore' : 'conv.forkContext.collapse'
  const label = t(key, { count: inheritedCount })
  return (
    <div ref={boundaryRef} className="fork-context-boundary" data-fork-context-state={collapsed ? 'collapsed' : 'expanded'}>
      <TimelineRow title={label} icon="git-fork" disclosure={onToggle !== undefined ? { open: !collapsed, label, onToggle } : undefined} />
    </div>
  )
}

export function PluginCard({
  item, conversationId, conversation, onPromoteQueued,
}: {
  item: PluginCardItem
  conversationId: number
  conversation?: ConversationSummary
  onPromoteQueued?: (subId: number) => Promise<void>
}) {
  const { t } = useWebLocale()
  const isQueued = item.queuedMode !== undefined
  const subId = item.queuedSubmissionId
  const queuedFull = useQueuedInputFull(conversationId, subId, isQueued && subId !== undefined, item.queuedTruncated)
  // 超限预览只带 renderer 标识：就绪后用完整输入重建 entry.data（含完整 meta），插件组件零改动。
  const entry = queuedFull.full !== undefined
    ? { ...item.entry, data: { ...(isStringRecord(item.entry.data) ? item.entry.data : {}), text: queuedFull.full.text, ...(queuedFull.full.meta !== undefined ? { meta: queuedFull.full.meta } : {}) } }
    : item.entry
  const previewPending = isQueued && item.queuedTruncated === true && queuedFull.full === undefined
  return (
    <div className={`plugin-card timeline-plugin-card${isQueued ? ' timeline-plugin-card-queued' : ''}`}>
      {item.queuedMode !== undefined && subId !== undefined && conversation !== undefined ? (
        <TimelineQueuedHead mode={item.queuedMode} submissionId={subId} conversation={conversation} onPromoteQueued={onPromoteQueued} />
      ) : null}
      {previewPending ? (
        <div className="msg-queued-head" role="status">
          <span className="msg-origin-tag">
            <HelmxIcon name={queuedFull.error ? 'x' : 'loader'} size={11} className={queuedFull.error ? undefined : 'spin-slow'} />
            {queuedFull.error ? t('conv.human.loadFullMessageFailed') : t('conv.queued.previewOnly')}
          </span>
        </div>
      ) : null}
      {previewPending && queuedFull.error !== undefined ? null : (
        <PluginUiView
          pluginId={item.renderer.pluginId}
          spec={item.renderer.spec}
          conversationId={conversationId}
          label={t('conv.timeline.cardsLabel')}
          slotProps={{ entry, ...(item.entries !== undefined ? { entries: item.entries } : {}), conversationId }}
        />
      )}
    </div>
  )
}

export function TurnFailureHistoryRow({ failure }: { failure: TurnFailureSegment }) {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  const detailId = useId()
  const message = failure.attempts.at(-1)?.message ?? t('conv.turnFailed.fallback')
  return (
    <>
      <TimelineRow title={message.replace(/\s+/g, ' ')} icon="x" error errorLabel={t('conv.turnFailed.label')}
        trailing={failure.attempts.length > 1 ? t('conv.turnFailed.attemptCount', { count: failure.attempts.length }) : undefined}
        disclosure={{ open, controls: detailId, label: t('conv.turnFailed.details'), onToggle: () => setOpen((value) => !value) }} />
      <TurnFailureDetails id={detailId} failure={failure} open={open} />
    </>
  )
}

function TurnFailureDetails({ id, failure, open }: { id: string; failure: TurnFailureSegment; open: boolean }) {
  const { t } = useWebLocale()
  return (
    <div id={id} hidden={!open}>
      {open ? (
        <div className="trace-expanded-body trace-expanded-body-flush" role="region" aria-label={t('conv.turnFailed.details')}>
          {failure.attempts.map((attempt) => {
            const meta = [formatFullTimestamp(attempt.time), attempt.model && assistantModelFullLabel(attempt.model, t),
              attempt.durationMs !== undefined ? formatDurationMs(attempt.durationMs) : undefined].filter(Boolean).join(' · ')
            return (
              <Stack key={attempt.key} gap="xs">
                {meta ? <span className="trace-section-label">{meta}</span> : null}
                <pre className="selectable break-word">{attempt.message ?? t('conv.turnFailed.fallback')}</pre>
              </Stack>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

export interface TurnErrorNoticeProps {
  failure?: TurnFailureSegment
  conversation: ConversationSummary
  editTarget: EditRequestTarget | undefined
  onRequestEdit: (target: EditRequestTarget) => void
  onContinueTurn: () => Promise<void>
  onClearTurnError: () => Promise<void>
}

export function TurnErrorNotice({ failure, conversation, editTarget, onRequestEdit, onContinueTurn, onClearTurnError }: TurnErrorNoticeProps) {
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const detailsId = useId()
  const [busyAction, setBusyAction] = useState<'retry' | 'ignore' | 'compact' | null>(null)
  const inFlightRef = useRef(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const diagnosis = diagnoseTurnError(conversation)
  const anyBusy = busyAction !== null

  const runGuarded = (action: 'retry' | 'ignore' | 'compact', fn: () => Promise<void>): void => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setBusyAction(action)
    void fn().finally(() => { inFlightRef.current = false; setBusyAction(null) })
  }

  const handleCompactContext = async (): Promise<void> => {
    try {
      await conversationsApi.compact(conversation.id, undefined, { expectedStateSeq: conversation.stateChangeSeq })
      store?.pushNotice({ type: 'notification', level: 'info', title: t('conv.turnFailed.compactSubmitted'), target: { kind: 'conversation', conversationId: conversation.id } })
    } catch (err) {
      store?.pushNotice({ type: 'notification', level: 'error', title: t('conv.context.compactionFailed'), body: errorText(err), target: { kind: 'conversation', conversationId: conversation.id } })
    }
  }

  const handleSwitchModel = (): void => {
    if (typeof window === 'undefined') return
    const panel = rootRef.current?.closest('[data-helmx-panel="split"]') ? 'split' : 'primary'
    window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail: { action: 'toggle-model-picker', panel } }))
  }

  const suggested = diagnosis.suggestedAction
  let suggestedButton: ReactNode = null
  if (suggested?.kind === 'open_models' && store !== null) {
    suggestedButton = <Button variant="ghost" size="xs" icon="sliders" disabled={anyBusy} onClick={() => store.actions.openTarget({ kind: 'models' })}>{t('conv.turnFailed.actionCheckModels')}</Button>
  } else if (suggested?.kind === 'inspect_node' && store !== null) {
    suggestedButton = <Button variant="ghost" size="xs" icon="server" disabled={anyBusy} onClick={() => store.actions.openTarget({ kind: 'nodes', nodeId: suggested.nodeId })}>{t('conv.turnFailed.actionInspectNode')}</Button>
  } else if (suggested?.kind === 'compact_context') {
    suggestedButton = <Button variant="ghost" size="xs" icon="archive" pending={busyAction === 'compact'} disabled={busyAction === 'retry' || busyAction === 'ignore'} onClick={() => runGuarded('compact', handleCompactContext)}>{t('conv.context.compact')}</Button>
  } else if (suggested?.kind === 'switch_model') {
    suggestedButton = <Button variant="ghost" size="xs" icon="sparkles" disabled={anyBusy} onClick={handleSwitchModel}>{t('conv.turnFailed.actionSwitchModel')}</Button>
  }

  return (
    <div ref={rootRef} className="turn-error-notice-wrap">
      <Callout tone="err" title={t('conv.turnFailed.label')}>
        <Stack direction="vertical" gap="sm">
          <div className="selectable break-word" role="alert">{diagnosis.rawError ?? t('conv.turnFailed.fallback')}</div>
          {failure && failure.attempts.length > 1 ? (
            <div>
              <Button variant="inline" size="xs" aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => setDetailsOpen((open) => !open)}>
                {t('conv.turnFailed.details')} · {t('conv.turnFailed.attemptCount', { count: failure.attempts.length })}
              </Button>
              <TurnFailureDetails id={detailsId} failure={failure} open={detailsOpen} />
            </div>
          ) : null}
          {diagnosis.hintKey !== undefined ? <div className="turn-error-hint">{t(diagnosis.hintKey, diagnosis.hintParams)}</div> : null}
          <Stack direction="horizontal" gap="sm" wrap>
            <Button
              variant="secondary"
              size="xs"
              icon="rotate-cw"
              pending={busyAction === 'retry'}
              disabled={busyAction === 'ignore' || busyAction === 'compact'}
              title={t('conv.turnFailed.retryTitle')}
              aria-label={t('conv.turnFailed.retryTitle')}
              onClick={() => runGuarded('retry', onContinueTurn)}
            >
              {t('conv.turnFailed.retryNow')}
            </Button>
            {suggestedButton}
            {editTarget !== undefined ? (
              <Button variant="ghost" size="xs" title={t('conv.turnFailed.editLatest')} aria-label={t('conv.turnFailed.editLatest')} disabled={anyBusy} onClick={() => onRequestEdit(editTarget)}>
                {t('conv.human.editAndResend')}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="xs"
              pending={busyAction === 'ignore'}
              disabled={busyAction === 'retry' || busyAction === 'compact'}
              title={t('conv.turnFailed.ignoreTitle')}
              onClick={() => runGuarded('ignore', onClearTurnError)}
            >
              {t('conv.turnFailed.ignore')}
            </Button>
            {diagnosis.rawError !== undefined ? (
              <CopyButton text={diagnosis.rawError} className="btn btn-ghost btn-icon-xs" title={t('conv.turnFailed.copyError')} />
            ) : null}
          </Stack>
        </Stack>
      </Callout>
    </div>
  )
}

export function QueuedIdleNotice({ count, onContinueTurn }: { count: number; onContinueTurn: () => Promise<void> }) {
  const { t } = useWebLocale()
  const [sending, setSending] = useState(false)
  return (
    <Callout tone="info">
      <Stack direction="vertical" gap="sm">
        <div className="selectable break-word" role="status">{t('conv.queued.idleNotice', { count })}</div>
        <Stack direction="horizontal" gap="sm" wrap>
          <Button
            variant="secondary"
            size="xs"
            icon="play"
            pending={sending}
            title={t('conv.queued.continueTitle')}
            aria-label={t('conv.queued.continueTitle')}
            onClick={() => { setSending(true); void onContinueTurn().finally(() => setSending(false)) }}
          >
            {t('conv.queued.continueNow')}
          </Button>
        </Stack>
      </Stack>
    </Callout>
  )
}

export function TimelineLiveWaitingRow({ conversation, isWorking }: { conversation: ConversationSummary; isWorking: boolean }) {
  const clockActive = isWorking && typeof conversation.runStartedAt === 'number' && Number.isFinite(conversation.runStartedAt) && conversation.runStartedAt >= 0
  const nowMs = useSharedNowMs(clockActive)
  const currentRunMs = clockActive ? resolveConversationTiming(conversation, nowMs).currentRunMs : undefined
  return (
    <div className="msg-ai-block msg-live-waiting">
      <TurnLiveIndicator status="generating" elapsedMs={currentRunMs} />
    </div>
  )
}
