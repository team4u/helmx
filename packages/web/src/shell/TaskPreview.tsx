import type { ScreenActivityPreviewProps } from '@helmx/protocol/browser'
import { resolveLocalizedText, type StatusLightTone } from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import { ConversationActivityLineView } from '../conversation/ConversationActivityLine.js'
import { useTimelineItems } from '../conversation/conversation-pane/pane-hooks.js'
import { useTaskPreviewTail } from './task-preview-tail.js'
import { selectConversationActivity } from '../conversation/conversation-activity-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatStopwatchMs, resolveConversationTiming } from '../lib/format.js'
import type { RightStageFrame } from '../lib/right-stage-model.js'
import { useConversationLive, useConversationSummary, useGroupedUi, useHelmxSelector, usePluginClientHash, usePrimaryTarget } from '../lib/store-context.js'
import { PluginClientLoader } from '../ui/PluginClientLoader.js'
import { taskToolProgress, resolveTaskPreview } from './task-preview-model.js'
import './task-preview.css'

interface TaskPreviewProps {
  target: RightStageFrame
  summary?: string
}

export function TaskPreview({ target, summary }: TaskPreviewProps) {
  return (
    <div className="task-preview" inert>
      {target.kind === 'conversation'
        ? <ConversationPreview key={target.conversationId} id={target.conversationId} fallback={summary} />
        : <PagePreview target={target} summary={summary} />}
    </div>
  )
}

function PagePreview({ target, summary }: TaskPreviewProps) {
  const { screens } = useGroupedUi()
  const primaryTarget = usePrimaryTarget()
  const preview = resolveTaskPreview(target, screens)
  const expectedHash = usePluginClientHash(preview?.pluginId ?? '', preview?.clientRef.module)
  const { locale, t } = useWebLocale()
  const screen = target.kind === 'screen' ? screens.find(({ pluginId, spec }) => pluginId === target.pluginId && spec.id === target.screenId)?.spec : undefined
  const description = screen?.description && resolveLocalizedText(screen.description, locale)
  const excerpt = description || summary?.trim() || (target.kind === 'file' ? target.path : undefined)
  const fallback = <p className="task-preview-excerpt">{excerpt}</p>
  if (!preview) return excerpt ? fallback : null
  const conversationId = target.kind === 'workbench'
    ? target.conversationId ?? (primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined)
    : undefined
  return (
    <PluginClientLoader<ScreenActivityPreviewProps>
      pluginId={preview.pluginId}
      clientRef={preview.clientRef}
      expectedHash={expectedHash}
      conversationId={conversationId}
      loading={() => excerpt ? fallback : <span>{t('common.loadingPreview')}</span>}
      error={() => null}
      errorContent={fallback}
      ready={(Preview) => <Preview {...preview.props} />}
    />
  )
}

function ConversationPreview({ id, fallback }: { id: number; fallback?: string }) {
  const { locale, t } = useWebLocale()
  const summary = useConversationSummary(id)
  const live = useConversationLive(id)
  const detailEntries = useTaskPreviewTail(id)
  const ask = useHelmxSelector((state) => state.pendingAsksByConv.get(id)?.[0])
  const blocked = summary?.status === 'blocked' || (summary?.pendingAskCount ?? 0) > 0 || ask !== undefined
  const working = summary?.status === 'working'
  const compacting = summary?.contextUsage?.compacting === true
  const timelineItems = useTimelineItems({ conversationId: id, detailEntries, summary, live, working, compacting })
  const liveTurn = timelineItems.findLast((item) => item.kind === 'assistant' && item.live)
  const turn = liveTurn?.kind === 'assistant' ? liveTurn : undefined
  const reply = timelineItems.findLast((item) => item.kind === 'assistant' && item.segments.some((segment) => segment.kind === 'text' && segment.text.trim()))
  const text = reply?.kind === 'assistant' ? reply.segments.flatMap((segment) => segment.kind === 'text' ? [segment.text] : []).join('\n').trim() : ''
  const progress = working || blocked ? taskToolProgress(live) : undefined
  const now = useSharedNowMs((working || blocked) && (summary?.runStartedAt !== undefined || summary?.pendingAskSince !== undefined))
  if (!summary) return <p className="task-preview-excerpt">{fallback || (locale === 'zh-CN' ? '会话不可用' : 'Conversation unavailable')}</p>
  const timing = resolveConversationTiming(summary, now)
  const latestTurn = timelineItems.findLast((item) => item.kind === 'assistant')
  const duration = working || blocked ? turn?.durationMs : latestTurn?.kind === 'assistant' ? latestTurn.durationMs : undefined
  const elapsed = timing.currentRunMs ?? timing.waitingMs ?? duration ?? timing.totalRunMs
  const tone: StatusLightTone = blocked ? 'blocked' : summary.status === 'error' ? 'failed' : summary.status === 'done' ? 'done' : working || compacting ? 'working' : 'idle'
  const label = compacting && tone === 'working' ? (locale === 'zh-CN' ? '压缩上下文中' : 'Compacting context') :
    t(tone === 'blocked' ? 'status.awaitingApproval' : tone === 'failed' ? 'status.failed' : tone === 'done' ? 'status.completed' : tone === 'working' ? 'status.running' : 'status.idle')
  const waitReason = ask ? resolveLocalizedText(ask.title, locale) : summary.doing
  const { current: activity } = selectConversationActivity(turn, live)
  const excerpt = summary.doing || (!working && !compacting ? fallback : undefined)
  return (
    <div className="task-preview-conversation">
      <div className="task-preview-status">
        <span>{label}</span>
        {elapsed !== undefined && <span className="mono tabular-nums" aria-label={locale === 'zh-CN' ? '耗时' : 'Elapsed'}>{formatStopwatchMs(elapsed)}</span>}
      </div>
      {blocked ? (waitReason && <p className="truncate">{waitReason}</p>) :
        working && !compacting && <ConversationActivityLineView activity={activity.kind === 'generating' && text ? { kind: 'generating' } : activity} />}
      {summary.status === 'error' && summary.lastError && <p className="task-preview-error task-preview-excerpt">{summary.lastError}</p>}
      {progress && <p className="tabular-nums">{locale === 'zh-CN' ? `已结束工具调用 ${progress.finished}/${progress.observed}` : `Tool calls finished ${progress.finished}/${progress.observed}`}</p>}
      {text ? <p className="task-preview-excerpt" aria-label={locale === 'zh-CN' ? '最近回复' : 'Latest reply'}>{text.slice(-800)}</p>
        : !blocked && !summary.lastError && excerpt && <p className="task-preview-excerpt">{excerpt}</p>}
    </div>
  )
}
