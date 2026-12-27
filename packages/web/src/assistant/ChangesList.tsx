import { useCallback, useMemo, useState } from 'react'
import { EmptyState, IconButton, List, TriageCardGrid, VirtualRows } from '@helmx/ui'
import { usePluginClientHost } from '@helmx/plugin-client'
import type { ConversationRelation, ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxSelector } from '../lib/store-context.js'
import { ConversationCard, ConversationLiveSummary, ConversationReadActions, ConversationSection, MarkAllReadButton } from '../overview/ConversationCard.js'
import { conversationItemTitle } from '../overview/conversation-item-model.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { isVisibleRun } from '../shell/conversation-status-model.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import { ConversationUpdatedTime } from '../ui/ConversationItemPrimitives.js'
import { resolveUnreadFinalResultTarget } from '../overview/overview-actions-model.js'
import { useTaskPreviewTail } from '../shell/task-preview-tail.js'
import { stripInlineMarkdown } from '../conversation/outline-model.js'
import type { useMarkRead } from './use-activity.js'
import { resultPreview } from './result-preview.js'
import { ActivityEntry } from './ActivityEntry.js'
import { useActivityCopy } from './activity-copy.js'
import { changeGroups, type ChangeCard, type useRelationOutlets } from './related-conversations.js'
import type { ActivityItem } from './activity-model.js'

interface Actions {
  read: ReturnType<typeof useMarkRead>
  expanded?: string | null; pinned?: string; previews: ReadonlySet<number>
  onExpand: (key: string | null) => void; onLeave: () => void; onPreview: (id: number) => void
  attach: ReturnType<typeof useRelationOutlets>['attach']
}

function ChangeDetails({ card, actions }: { card: ChangeCard; actions: Actions }) {
  const { root, items } = card
  const { t } = useWebLocale()
  const title = conversationItemTitle(root, t)
  const { attach, onLeave, previews, expanded, onExpand, pinned } = actions
  const outlet = useCallback((node: HTMLDivElement | null) => attach(root.id, node), [attach, root.id])
  return <>
    {!!items.length && <List className="assistant-list" label={title}>
      <VirtualRows count={items.length} pinnedIndices={pinned ? [items.findIndex(item => item.key === pinned)] : undefined}
        getKey={i => items[i]!.key} estimateSize={() => 54} anchorKey={String(root.id)} renderRow={i => {
          const item = items[i]!
          return <ActivityEntry item={item} preview={previews.has(item.source.id)} expanded={expanded === item.key} onLeave={onLeave}
            onToggle={() => onExpand(expanded === item.key ? null : item.key)} />
        }} />
    </List>}
    {card.related && <div ref={outlet} className="assistant-relations" />}
  </>
}

function ChangesCard({ card, actions }: { card: ChangeCard; actions: Actions }) {
  const { root, bucket, signal, live } = card
  const { t } = useWebLocale()
  const copy = useActivityCopy()
  const host = usePluginClientHost()
  const { read, onLeave, onPreview, previews } = actions
  const status = signal === 'failed' ? 'error' : signal
  const active = live && isVisibleRun(live)
  const title = conversationItemTitle(root, t)
  const done = card.receipts.find(item => item.kind === 'done')
  const source = done?.source ?? root
  const preview = done && !done.work && !card.resultShown ? done : undefined
  const tail = useTaskPreviewTail(source.id, !!preview && previews.has(source.id))
  const target = done && resolveUnreadFinalResultTarget(source, { entries: tail })
  const summary = useMemo(() => {
    if (!preview) return
    const text = resultPreview(preview, tail)?.text
    return text && stripInlineMarkdown(text.slice(0, 640))
  }, [preview, tail])
  const jump = () => {
    const entry = done?.work?.resultEntryId ?? target?.highlightEntryId
    onLeave()
    host.openTarget(`conversation:${source.id}${entry ? `?entry=${entry}` : ''}`)
  }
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
    subtitle={active ? <ConversationLiveSummary conversationId={live.id} /> : done || bucket === 'quiet' ? <>
      {summary && <span className="overview-card-sub-summary" title={summary}>{summary}</span>}
      <ConversationUpdatedTime updatedAt={source.updatedAt} />
    </> : undefined}>
    {!!card.receipts.length && <ConversationReadActions onJump={done ? jump : undefined}
      hasResult={!!done?.work?.resultEntryId || target?.hasAssistantResult} pending={read.pending === root.id}
      disabled={read.pending !== undefined} onMark={() => read.mark(root.id, card.receipts)} />}
    <ChangeDetails card={card} actions={actions} />
  </ConversationCard>
}

export function ChangesList({ items, relations, actions, include, tracking, currentId, showEmpty }: {
  currentId?: number; showEmpty?: boolean
  items: ActivityItem[]; relations: readonly ConversationRelation[]; actions: Actions; include?: readonly ConversationSummary[]; tracking?: ConversationActivity['tracking']
}) {
  const { t } = useWebLocale()
  const summaries = useHelmxSelector(s => s.summaryById)
  const [order, setOrder] = useState<ReadonlyMap<number, number>>(new Map())
  const copy = useActivityCopy()
  const { groups, local } = useMemo(() => changeGroups(items, relations, summaries, t, order, include, tracking, currentId),
    [items, relations, summaries, t, order, include, tracking, currentId])
  const ids = groups.flatMap(group => group.cards.map(card => card.root.id))
  if (ids.length !== order.size || ids.some((id, i) => order.get(id) !== i)) setOrder(new Map(ids.map((id, i) => [id, i])))
  const { read } = actions
  if (showEmpty && !groups.length && !local) return <EmptyState compact title={copy.quiet} />
  const sections = groups.map(({ key, label, cards, bucket }, index) => {
    const unread = cards.filter(card => card.receipts.length)
    return <ConversationSection key={key} data-section={key} bucket={bucket} title={label} count={cards.length}
      className={index ? 'overview-section-next' : undefined} defaultOpen={key !== 'bucket:resolved' || groups.length === 1}
      titleExtra={unread.length > 0 && <MarkAllReadButton count={unread.length} pending={read.pending === key}
        disabled={read.pending !== undefined} onMark={() => read.mark(key, unread.flatMap(card => card.receipts))} />}>
      <TriageCardGrid className="overview-grid" keyboardNav={false}>
        <VirtualRows count={cards.length} getKey={i => cards[i]!.root.id} estimateSize={() => 116} anchorKey={key}
          className="overview-windowed-cards" renderRow={i => <ChangesCard card={cards[i]!} actions={actions} />} />
      </TriageCardGrid>
    </ConversationSection>
  })
  return <>
    {sections}
    {local && <ConversationSection title={copy.localWork} className={groups.length ? 'overview-section-next' : undefined}
      titleExtra={local.receipts.length > 0 && <ConversationReadActions pending={read.pending === local.root.id}
        disabled={read.pending !== undefined} onMark={() => read.mark(local.root.id, local.receipts)} />}>
      <ChangeDetails card={local} actions={actions} />
    </ConversationSection>}
  </>
}
