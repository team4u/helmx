import { useCallback, useMemo, useState } from 'react'
import { Button, IconButton, List, VirtualRows } from '@helmx/ui'
import { usePluginClientHost } from '@helmx/plugin-client'
import type { ConversationRelation, ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxSelector } from '../lib/store-context.js'
import { ConversationCard, ConversationLiveSummary } from '../overview/ConversationCard.js'
import { conversationItemTitle } from '../overview/conversation-item-model.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { isVisibleRun } from '../shell/conversation-status-model.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import { ActivityEntry } from './ActivityEntry.js'
import { useActivityCopy } from './activity-copy.js'
import { changeGroups, type ChangeCard, type useRelationOutlets } from './related-conversations.js'
import type { ActivityItem } from './activity-model.js'

interface Actions {
  assistantId?: number; expanded?: string | null; pinned?: string; previews: ReadonlySet<number>
  onExpand: (key: string | null) => void; onLeave: () => void; onPreview: (id: number) => void
  attach: ReturnType<typeof useRelationOutlets>['attach']
}

function ChangesCard({ card, actions }: { card: ChangeCard; actions: Actions }) {
  const { root, items, bucket, signal, live } = card
  const { t } = useWebLocale()
  const copy = useActivityCopy()
  const host = usePluginClientHost()
  const { attach, assistantId, onLeave, onPreview, previews, expanded, onExpand, pinned } = actions
  const outlet = useCallback((node: HTMLDivElement | null) => attach(root.id, node), [attach, root.id])
  const status = signal === 'failed' ? 'error' : signal
  const active = live && isVisibleRun(live)
  const title = conversationItemTitle(root, t)
  const open = (split: boolean) => {
    onLeave()
    if (split) host.openConversationInSplit(root.id)
    else host.openTarget(`conversation:${root.id}`)
  }
  return <ConversationCard conversationId={root.id} bucket={bucket} title={title} data-conversation-id={root.id}
    triggerProps={{ title: `${copy.preview} · ${title}`, 'aria-haspopup': 'dialog' }}
    onActivate={() => onPreview(root.id)} onSplitOpen={() => open(true)}
    actions={<IconButton size="sm" variant="ghost" icon="arrow-up-right" label={`${copy.open} · #${root.id}`} onClick={() => open(false)} />}
    status={status && <ConversationStatusLight conv={{ status, pendingAskCount: 0 }}
      aggregate={signal === 'blocked' ? { needsAttention: true } : undefined} />}
    subtitle={active ? <ConversationLiveSummary conversationId={live.id} /> : undefined}>
    {!!items.length && <List className="assistant-list" label={title}>
      <VirtualRows count={items.length} pinnedIndices={pinned ? [items.findIndex(item => item.key === pinned)] : undefined}
        getKey={i => items[i]!.key} estimateSize={() => 54} anchorKey={String(root.id)} renderRow={i => {
          const item = items[i]!
          return <ActivityEntry item={item} assistantId={assistantId} preview={previews.has(item.source.id)} expanded={expanded === item.key} onLeave={onLeave}
            onToggle={() => onExpand(expanded === item.key ? null : item.key)} />
        }} />
    </List>}
    {card.related && <div ref={outlet} className="assistant-relations" />}
  </ConversationCard>
}

export function ChangesList({ items, relations, actions, include, tracking }: {
  items: ActivityItem[]; relations: readonly ConversationRelation[]; actions: Actions; include?: readonly ConversationSummary[]; tracking?: ConversationActivity['tracking']
}) {
  const { t } = useWebLocale()
  const summaries = useHelmxSelector(s => s.summaryById)
  const [order, setOrder] = useState<ReadonlyMap<number, number>>(new Map())
  const groups = useMemo(() => changeGroups(items, relations, summaries, t, order, include, tracking),
    [items, relations, summaries, t, order, include, tracking])
  const ids = groups.flatMap(group => group.cards.map(card => card.root.id))
  if (ids.length !== order.size || ids.some((id, i) => order.get(id) !== i)) setOrder(new Map(ids.map((id, i) => [id, i])))
  const [history, setHistory] = useState<boolean>()
  return groups.map(({ key, label, cards }) => {
    const resolved = key === 'bucket:resolved'
    const open = !resolved || (history ?? groups.length === 1)
    const heading = <>{label} <span>{cards.length}</span></>
    return <section key={key} data-section={key}>
      <h3>{resolved ? <Button variant="inline" size="sm" icon={open ? 'chevron-down' : 'chevron-right'} aria-expanded={open} onClick={() => setHistory(!open)}>{heading}</Button> : heading}</h3>
      {open && <VirtualRows count={cards.length} getKey={i => cards[i]!.root.id} estimateSize={() => 116} anchorKey={key}
        renderRow={i => <ChangesCard card={cards[i]!} actions={actions} />} />}
    </section>
  })
}
