import type { MouseEvent, ReactNode } from 'react'
import { isConversationRunning, OVERVIEW_CARD_META_SLOT, OVERVIEW_CARD_PROGRESS_SLOT, type ConversationSummary } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import { List, ListRow } from '@helmx/ui'
import { ConversationActivityLine } from '../conversation/ConversationActivityLine.js'
import { publicLine } from '../conversation/tool-line.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { SseCursor } from '../lib/live-state.js'
import { matchesUiScope } from '../lib/types.js'
import { useConversationPluginSummary, useGroupedUi, useHelmxSelector } from '../lib/store-context.js'
import { conversationStatusLabel } from '../shell/conversation-status-model.js'
import { ElapsedTimer } from '../shell/ElapsedTimer.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import { buildConversationDescendantModel, conversationItemTitle } from './conversation-item-model.js'
import { isRunningOverviewDescendant, type OverviewDescendant } from './overview-model.js'

export function OverviewCardSlot({ summary, members, cursor }: {
  summary: ConversationSummary; members?: readonly ConversationSummary[]; cursor?: SseCursor
}) {
  const { pluginSlots } = useGroupedUi()
  const name = members ? OVERVIEW_CARD_META_SLOT : OVERVIEW_CARD_PROGRESS_SLOT
  const enabled = pluginSlots.some(item => item.spec.target === name && matchesUiScope(summary, item.spec.scope))
  const conversation = useConversationPluginSummary(summary, cursor, enabled)
  if (!enabled) return null
  return members
    ? <PluginSlot ownerPluginId="builtin:overview" name={name} conversationId={conversation.id} scopeTarget={conversation}
        slotProps={{ rootConversation: conversation, memberIds: members.map(member => member.id) }} className="overview-card-meta-slot" />
    : <PluginSlot ownerPluginId="builtin:overview" name={name} conversationId={conversation.id} scopeTarget={conversation}
        slotProps={{ conversation }} mode="single" className="overview-card-progress-slot" />
}

export function OverviewRunningActivity({ rootId, conversation, cursor, showProgress, overview }: {
  rootId: number; conversation: ConversationSummary; cursor?: SseCursor; showProgress: boolean; overview: boolean
}) {
  const { t } = useWebLocale()
  const background = useHelmxSelector(state => state.conversationBackground.snapshot.byConversation.get(conversation.id))
  const running = isConversationRunning(conversation)
  const showActivity = running && !conversation.quiet
  const child = conversation.id !== rootId
  const source = child && !overview ? t('shell.overview.childActivity', { title: conversationItemTitle(conversation, t) }) : undefined
  const label = publicLine(background?.summary) || (!running && t('shell.overview.runningInBackground'))
  return <>
    {source && <div className="overview-running-source truncate" title={source}>{source}</div>}
    {running && showProgress && <OverviewCardSlot summary={conversation} cursor={cursor} />}
    {showActivity
      ? <ConversationActivityLine conversationId={conversation.id} status="working" className="overview-running-activity" compact />
      : label && <span className="overview-running-activity truncate" title={label}>{label}</span>}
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
        : isRunningOverviewDescendant(descendant) ? 'working' : status.showDone ? 'done' : 'idle'
      let trailing: ReactNode = conversationStatusLabel(phase, t)
      if (anchor) trailing = <>{trailing}<ElapsedTimer since={anchor.since} className="mono tabular-nums" /></>
      return <ListRow key={conv.id} title={<span title={titleText}>{titleText}</span>} trailing={trailing}
        status={<ConversationStatusLight conv={conv} background={status.background} showDone={status.showDone} />}
        onSelect={event => { event.stopPropagation(); onSelect(event, conv.id) }} />
    })}
  </List>
}
