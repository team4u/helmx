import type { MouseEvent, ReactNode } from 'react'
import { OVERVIEW_CARD_PROGRESS_SLOT, type ConversationSummary } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import { List, ListRow } from '@helmx/ui'
import { ConversationActivityLine } from '../conversation/ConversationActivityLine.js'
import { publicLine } from '../conversation/tool-line.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxSelector } from '../lib/store-context.js'
import { conversationStatusLabel, isVisibleRun } from '../shell/conversation-status-model.js'
import { ElapsedTimer } from '../shell/ElapsedTimer.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import { buildConversationDescendantModel, conversationItemTitle } from './conversation-item-model.js'
import { isRunningOverviewDescendant, type OverviewDescendant } from './overview-model.js'

export function OverviewRunningActivity({ rootId, conversation, showProgress, overview }: {
  rootId: number; conversation: ConversationSummary; showProgress: boolean; overview: boolean
}) {
  const { t } = useWebLocale()
  const background = useHelmxSelector(state => state.conversationBackground.snapshot.byConversation.get(conversation.id))
  const foreground = isVisibleRun(conversation)
  const child = conversation.id !== rootId
  const source = child && !overview ? t('shell.overview.childActivity', { title: conversationItemTitle(conversation, t) }) : undefined
  const backgroundLabel = t('shell.overview.runningInBackground')
  const backgroundText = overview ? backgroundLabel : publicLine(background?.summary) || t('status.running')
  return <>
    {source && <div className="overview-running-source truncate" title={source}>{source}</div>}
    {foreground && showProgress && <PluginSlot ownerPluginId="builtin:overview" name={OVERVIEW_CARD_PROGRESS_SLOT}
      conversationId={conversation.id} slotProps={{ conversation }} mode="single" className="overview-card-progress-slot" />}
    {foreground
      ? <ConversationActivityLine conversationId={conversation.id} status="working" className="overview-running-activity" maxLines={overview ? 2 : 1} compact />
      : <span className="overview-running-activity truncate" title={backgroundText}>{backgroundText}</span>}
  </>
}

export function OverviewRunningDescendants({ descendants, viewed, label, onSelect }: {
  descendants: readonly OverviewDescendant[]; viewed: ReadonlySet<number>; label: string
  onSelect: (event: MouseEvent<HTMLElement>, conversationId: number) => void
}) {
  const { t } = useWebLocale()
  return <List density="compact" label={label}>
    {descendants.map(descendant => {
      const { conv, titleText, anchor, status } = buildConversationDescendantModel(descendant, viewed, t)
      const phase = conv.status === 'error' ? 'error' : conv.pendingAskCount > 0 || conv.status === 'blocked' ? 'blocked'
        : isRunningOverviewDescendant(descendant) ? 'working' : conv.status === 'working' ? 'idle' : conv.status
      let trailing: ReactNode = conversationStatusLabel(phase, t)
      if (anchor) trailing = <>{trailing}<ElapsedTimer since={anchor.since} className="mono tabular-nums" /></>
      return <ListRow key={conv.id} title={<span title={titleText}>{titleText}</span>} trailing={trailing}
        status={<ConversationStatusLight conv={conv} background={status.background} showDone={status.showDone} />}
        onSelect={event => { event.stopPropagation(); onSelect(event, conv.id) }} />
    })}
  </List>
}
