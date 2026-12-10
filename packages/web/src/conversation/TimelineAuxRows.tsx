/**
 * Auxiliary timeline rows extracted from ConversationTimeline:
 * ContextDivider, PluginCard, TurnErrorNotice, QueuedIdleNotice, and TimelineLiveWaitingRow.
 */
import { useId, useState, type ReactNode, type RefObject } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Button, Callout, HelmxIcon, Stack, TimelineRow } from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatStopwatchMs, resolveConversationTiming } from '../lib/format.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { MarkdownView } from './MarkdownView.js'
import { TimelineQueuedHead } from './TimelineQueuedHead.js'
import type { DividerItem, EditRequestTarget, PluginCardItem } from './timeline-model.js'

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
          {item.pending === true ? (
            <>
              <HelmxIcon name="loader" size={11} className="spin-slow" />
              <span>{t('conv.divider.compacting')}</span>
            </>
          ) : (
            <>
              <HelmxIcon name={item.divider === 'reset' ? 'rotate-ccw' : 'archive'} size={11} />
              <span>{item.divider === 'reset' ? t('conv.divider.reset') : t('conv.divider.compacted')}</span>
            </>
          )}
        </span>
      </div>
      {expandable !== undefined ? (
        <>
          <div className="context-divider-summary">
            <TimelineRow
              title={open ? t('conv.divider.collapse', { label: expandLabel }) : t('conv.divider.expand', { label: expandLabel })}
              disclosure={{ open, controls: bodyId, label: expandLabel, onToggle: () => setOpen((value) => !value) }}
            />
          </div>
          <div id={bodyId} hidden={!open}>
            {open ? (
              <div
                tabIndex={0}
                role="region"
                aria-label={expandLabel}
                className="trace-expanded-body trace-expanded-body-flush context-divider-expanded"
              >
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
  boundaryRef,
  inheritedCount,
  hasOlderHistory,
  collapsible,
  collapsed,
  onToggle,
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
      <div
        ref={boundaryRef}
        className="fork-context-boundary"
        data-fork-context-state="static"
      >
        <span className="context-divider-label">
          <HelmxIcon name="git-fork" size={11} />
          <span>{t('conv.forkContext.aboveLabel')}</span>
        </span>
      </div>
    )
  }
  const label = collapsed
    ? hasOlderHistory
      ? t('conv.forkContext.collapsedMore', { count: inheritedCount })
      : t('conv.forkContext.collapsed', { count: inheritedCount })
    : hasOlderHistory
      ? t('conv.forkContext.collapseMore', { count: inheritedCount })
      : t('conv.forkContext.collapse', { count: inheritedCount })
  return (
    <div
      ref={boundaryRef}
      className="fork-context-boundary"
      data-fork-context-state={collapsed ? 'collapsed' : 'expanded'}
    >
      <TimelineRow
        title={label}
        icon="git-fork"
        disclosure={onToggle !== undefined ? { open: !collapsed, label, onToggle } : undefined}
      />
    </div>
  )
}

export function PluginCard({
  item,
  conversationId,
  conversation,
  onPromoteQueued,
}: {
  item: PluginCardItem
  conversationId: number
  conversation?: ConversationSummary
  onPromoteQueued?: (subId: string) => Promise<void>
}) {
  const { t } = useWebLocale()
  const isQueued = item.queuedMode !== undefined
  const subId =
    item.queuedSubmissionId ??
    (item.entryId.startsWith('queued:') ? item.entryId.slice('queued:'.length) : item.entryId)
  return (
    <div className={`plugin-card timeline-plugin-card${isQueued ? ' timeline-plugin-card-queued' : ''}`}>
      {isQueued && conversation !== undefined ? (
        <TimelineQueuedHead
          mode={item.queuedMode!}
          origin={item.origin ?? 'agent'}
          submissionId={subId}
          conversation={conversation}
          onPromoteQueued={onPromoteQueued}
        />
      ) : null}
      <PluginUiView
        pluginId={item.renderer.pluginId}
        spec={item.renderer.spec}
        conversationId={conversationId}
        label={t('conv.timeline.cardsLabel')}
        slotProps={{
          entry: item.entry,
          ...(item.entries !== undefined ? { entries: item.entries } : {}),
          conversationId,
        }}
      />
    </div>
  )
}

/** 时间线提示统一排版：Callout 的「标题 / 正文 / 操作行」（文件内局部组件，不对外导出以保持 Fast Refresh 约定）。 */
function TimelineNotice({
  tone,
  title,
  role,
  body,
  actions,
}: {
  tone: 'err' | 'info'
  title?: string
  role: 'alert' | 'status'
  body: ReactNode
  actions: ReactNode
}) {
  return (
    <Callout tone={tone} title={title}>
      <Stack direction="vertical" gap="sm">
        <div className="selectable break-word" role={role}>
          {body}
        </div>
        <Stack direction="horizontal" gap="sm" wrap>
          {actions}
        </Stack>
      </Stack>
    </Callout>
  )
}

export function TurnErrorNotice({
  conversation,
  editTarget,
  onRequestEdit,
  onContinueTurn,
  onClearTurnError,
}: {
  conversation: ConversationSummary
  editTarget: EditRequestTarget | undefined
  onRequestEdit: (target: EditRequestTarget) => void
  onContinueTurn: () => Promise<void>
  onClearTurnError: () => Promise<void>
}) {
  const { t } = useWebLocale()
  const [retrying, setRetrying] = useState(false)
  const [ignoring, setIgnoring] = useState(false)
  return (
    <TimelineNotice
      tone="err"
      title={t('conv.turnFailed.label')}
      role="alert"
      body={conversation.lastError?.trim() || t('conv.turnFailed.fallback')}
      actions={
        <>
          <Button
            variant="secondary"
            size="xs"
            icon="rotate-cw"
            pending={retrying}
            disabled={ignoring}
            title={t('conv.turnFailed.retryTitle')}
            aria-label={t('conv.turnFailed.retryTitle')}
            onClick={() => {
              setRetrying(true)
              void onContinueTurn().finally(() => setRetrying(false))
            }}
          >
            {t('conv.turnFailed.retryNow')}
          </Button>
          {editTarget !== undefined ? (
            <Button
              variant="ghost"
              size="xs"
              title={t('conv.turnFailed.editLatest')}
              aria-label={t('conv.turnFailed.editLatest')}
              disabled={retrying || ignoring}
              onClick={() => onRequestEdit(editTarget)}
            >
              {t('conv.human.editAndResend')}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="xs"
            pending={ignoring}
            disabled={retrying}
            title={t('conv.turnFailed.ignoreTitle')}
            onClick={() => {
              setIgnoring(true)
              void onClearTurnError().finally(() => setIgnoring(false))
            }}
          >
            {t('conv.turnFailed.ignore')}
          </Button>
        </>
      }
    />
  )
}

export function QueuedIdleNotice({
  count,
  onContinueTurn,
}: {
  count: number
  onContinueTurn: () => Promise<void>
}) {
  const { t } = useWebLocale()
  const [sending, setSending] = useState(false)
  return (
    <TimelineNotice
      tone="info"
      role="status"
      body={t('conv.queued.idleNotice', { count })}
      actions={
        <Button
          variant="secondary"
          size="xs"
          icon="play"
          pending={sending}
          title={t('conv.queued.continueTitle')}
          aria-label={t('conv.queued.continueTitle')}
          onClick={() => {
            setSending(true)
            void onContinueTurn().finally(() => setSending(false))
          }}
        >
          {t('conv.queued.continueNow')}
        </Button>
      }
    />
  )
}

/** 首 token 前等待行：独立挂载共享秒表（不触发整条时间线每秒重渲染），缺少起点绝不编造。 */
export function TimelineLiveWaitingRow({
  conversation,
  isWorking,
}: {
  conversation: ConversationSummary
  isWorking: boolean
}) {
  const { t } = useWebLocale()
  const clockActive =
    isWorking &&
    typeof conversation.runStartedAt === 'number' &&
    Number.isFinite(conversation.runStartedAt) &&
    conversation.runStartedAt >= 0
  const nowMs = useSharedNowMs(clockActive)
  const currentRunMs = clockActive ? resolveConversationTiming(conversation, nowMs).currentRunMs : undefined
  return (
    <div className="msg-ai-block" role="status" aria-live="polite">
      <span className="msg-origin-tag msg-live-waiting" aria-label={t('conv.timeline.generating')}>
        <span className="msg-live-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        {currentRunMs !== undefined ? (
          <span className="msg-live-meta">
            <span className="msg-live-label">{t('conv.turn.generatingShort')}</span>
            <span className="msg-live-sep" aria-hidden="true">{' · '}</span>
            <span className="msg-live-elapsed mono tabular-nums">{formatStopwatchMs(currentRunMs)}</span>
          </span>
        ) : (
          <span className="msg-live-label">{t('conv.timeline.generating')}</span>
        )}
      </span>
    </div>
  )
}
