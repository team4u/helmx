import { useEffect, useState } from 'react'
import type { ConversationDetail, ScreenActivityPreviewProps } from '@helmx/protocol/browser'
import { EmptyState, LoadingState, StatusLight, resolveLocalizedText, type StatusLightTone } from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import { ConversationActivityLineView } from '../conversation/ConversationActivityLine.js'
import { useConversationPaneTimeline } from '../conversation/conversation-pane/pane-hooks.js'
import { isConversationTailTrimmed } from '../conversation/entry-window-model.js'
import { selectConversationActivity } from '../conversation/tool-execution-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { formatStopwatchMs, resolveConversationTiming } from '../lib/format.js'
import type { RightStageFrame } from '../lib/right-stage-model.js'
import { useConversationDetail, useConversationSummary, useGroupedUi, useHelmxSelector, usePluginClientHash, usePrimaryTarget } from '../lib/store-context.js'
import { PluginClientLoader } from '../ui/PluginClientLoader.js'
import { miniTaskToolProgress, resolveMiniTaskPreview } from './mini-task-model.js'
import './mini-task.css'

export function MiniTaskContent({ target }: { target: RightStageFrame }) {
  const { screens } = useGroupedUi()
  const primaryTarget = usePrimaryTarget()
  const preview = resolveMiniTaskPreview(target, screens)
  const expectedHash = usePluginClientHash(preview?.pluginId ?? '', preview?.clientRef.module)
  const { t } = useWebLocale()
  if (target.kind === 'conversation') {
    return <div className="mini-task"><ConversationMiniTask key={target.conversationId} id={target.conversationId} /></div>
  }
  if (!preview) return null
  const conversationId = target.kind === 'workbench'
    ? target.conversationId ?? (primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined)
    : undefined
  return (
    <div className="mini-task">
      <PluginClientLoader<ScreenActivityPreviewProps>
        pluginId={preview.pluginId}
        clientRef={preview.clientRef}
        expectedHash={expectedHash}
        conversationId={conversationId}
        loading={() => <LoadingState label={t('common.loadingPreview')} iconSize={13} />}
        error={(message) => <EmptyState compact title={t('modals.omnibox.previewLoadFailed', { error: message })} />}
        ready={(Preview) => <Preview {...preview.props} />}
      />
    </div>
  )
}

function ConversationMiniTask({ id }: { id: number }) {
  const { locale, t } = useWebLocale()
  const summary = useConversationSummary(id)
  const cached = useConversationDetail(id)
  const ask = useHelmxSelector((state) => state.pendingAsksByConv.get(id)?.[0])
  const [snapshot, setSnapshot] = useState<ConversationDetail>()
  const [error, setError] = useState<string>()
  const cachedTail = isConversationTailTrimmed(cached) ? undefined : cached
  const entryId = summary?.lastEntryId
  const completionSeq = summary?.completionSeq
  const cacheMatches = cachedTail !== undefined && cachedTail.lastEntryId === entryId && cachedTail.completionSeq === completionSeq
  const detail = cacheMatches || !snapshot || (cachedTail && (cachedTail.lastEntryId ?? 0) > (snapshot.lastEntryId ?? 0)) ? cachedTail : snapshot
  const tailCurrent = detail !== undefined && detail.lastEntryId === entryId && detail.completionSeq === completionSeq
  useEffect(() => {
    if (completionSeq === undefined || tailCurrent) return
    const controller = new AbortController()
    setError(undefined)
    void conversationsApi.getDetail(id, { turns: 2, signal: controller.signal }).then(
      (result) => { if (!controller.signal.aborted) setSnapshot(result) },
      (reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)) },
    )
    return () => controller.abort()
  }, [id, entryId, completionSeq, tailCurrent])

  const blocked = summary?.status === 'blocked' || (summary?.pendingAskCount ?? 0) > 0 || ask !== undefined
  const working = summary?.status === 'working'
  const compacting = summary?.contextUsage?.compacting === true
  const { timelineItems, live } = useConversationPaneTimeline(id, detail, true, working, compacting)
  const liveTurn = timelineItems.findLast((item) => item.kind === 'assistant' && item.live)
  const turn = liveTurn?.kind === 'assistant' ? liveTurn : undefined
  const reply = timelineItems.findLast((item) => item.kind === 'assistant' && item.segments.some((segment) => segment.kind === 'text' && segment.text.trim()))
  const text = reply?.kind === 'assistant' ? reply.segments.flatMap((segment) => segment.kind === 'text' ? [segment.text] : []).join('\n').trim() : ''
  const progress = working || blocked ? miniTaskToolProgress(live) : undefined
  const now = useSharedNowMs((working || blocked) && (summary?.runStartedAt !== undefined || summary?.pendingAskSince !== undefined))
  if (!summary) return <EmptyState compact title={locale === 'zh-CN' ? '会话不可用' : 'Conversation unavailable'} />
  const timing = resolveConversationTiming(summary, now)
  const latestTurn = timelineItems.findLast((item) => item.kind === 'assistant')
  const elapsed = timing.currentRunMs ?? timing.waitingMs ?? (working || blocked ? turn?.durationMs : latestTurn?.kind === 'assistant' ? latestTurn.durationMs : undefined)
  const tone: StatusLightTone = blocked ? 'blocked' : summary.status === 'error' ? 'failed' : summary.status === 'done' ? 'done' : working || compacting ? 'working' : 'idle'
  const label = compacting && tone === 'working' ? (locale === 'zh-CN' ? '压缩上下文中' : 'Compacting context') :
    t(tone === 'blocked' ? 'status.awaitingApproval' : tone === 'failed' ? 'status.failed' : tone === 'done' ? 'status.completed' : tone === 'working' ? 'status.running' : 'status.idle')
  const waitReason = ask ? resolveLocalizedText(ask.title, locale) : summary.doing
  const activity = selectConversationActivity(turn, live)
  return (
    <div className="mini-task-conversation">
      <div className="mini-task-status">
        <span>{label}</span>
        {elapsed !== undefined && <span className="mono tabular-nums" aria-label={locale === 'zh-CN' ? '耗时' : 'Elapsed'}>{formatStopwatchMs(elapsed)}</span>}
        <StatusLight tone={tone} size="sm" decorative />
      </div>
      {blocked ? (waitReason && <p className="mini-task-action truncate">{waitReason}</p>) :
        working && !compacting && <ConversationActivityLineView activity={activity.kind === 'generating' && text ? { kind: 'generating' } : activity} className="mini-task-action" />}
      {summary.status === 'error' && summary.lastError && <p className="mini-task-error mini-task-excerpt">{summary.lastError}</p>}
      {progress && <p className="mini-task-progress tabular-nums">{locale === 'zh-CN' ? `已结束工具调用 ${progress.finished}/${progress.observed}` : `Tool calls finished ${progress.finished}/${progress.observed}`}</p>}
      {text ? <div className="mini-task-reply">
        <p aria-label={locale === 'zh-CN' ? '最近回复' : 'Latest reply'}>{text.slice(-1600)}</p>
      </div> : detail === undefined && !error && <LoadingState label={t('common.loadingPreview')} iconSize={13} />}
      {error && !tailCurrent && <p className="mini-task-error mini-task-excerpt">{t('modals.omnibox.previewLoadFailed', { error })}</p>}
    </div>
  )
}
