import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, EmptyState, IconButton, List, VirtualRows } from '@helmx/ui'
import { usePluginClientHost } from '@helmx/plugin-client'
import type { ConversationRelation, ConversationSummary } from '@helmx/protocol/browser'
import { ConversationRowMenuHost } from '../ui/ConversationRowMenuPlugins.js'
import { useProfilesSlice } from '../lib/store-context.js'
import { useExpandedCards } from '../shell/use-collapsible-groups.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ConversationSection } from '../overview/ConversationCard.js'
import { ConversationList, ConversationRequests } from '../overview/ConversationList.js'
import { conversationItemTitle, conversationSections } from '../overview/overview-model.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { trackingWithHistory, useTrackingHistory } from '../overview/use-tracking-history.js'
import { ActivityEntry } from './ActivityEntry.js'
import { useActivityCopy } from './activity-copy.js'
import { relatedConversations, type RelatedDetails, type useRelationOutlets } from './related-conversations.js'
import type { ActivityItem } from './activity-model.js'

// A batch of read receipts can move dozens of results through the first screen.
// Keep showing current summaries while waiting for the visible set to settle.
function usePreviewIds(ids: number[]) {
  const next = ids.join(',')
  const [current, setCurrent] = useState(next)
  useEffect(() => {
    if (next === current) return
    const timer = setTimeout(() => setCurrent(next), 250)
    return () => clearTimeout(timer)
  }, [current, next])
  return useMemo(() => new Set(current.split(',').map(Number)), [current])
}

function requests(card: RelatedDetails) {
  return card.requests.map(({ ask, work, source, project, root }) => ({ ask, isCurrent: work?.isCurrent,
    context: [...new Set([project, root.id !== source.id && source.title, work?.title])].filter(Boolean).join(' / ') }))
}

interface Actions {
  attachActions: ReturnType<typeof useRelationOutlets>['attachActions']
  expanded?: string | null; pinned?: string
  onExpand: (key: string | null) => void; onLeave: () => void; onPreview: (id: number) => void
  attach: ReturnType<typeof useRelationOutlets>['attach']
}

function ChangeDetails({ card, actions, previews, resolved = false }: { card: RelatedDetails; actions: Actions; previews: ReadonlySet<number>; resolved?: boolean }) {
  const { root, items } = card
  const { t } = useWebLocale()
  const title = conversationItemTitle(root, t)
  const { attach, onLeave, expanded, onExpand } = actions
  const outlet = useCallback((node: HTMLDivElement | null) => attach(root.id, node, resolved), [attach, root.id, resolved])
  return <>
    {!!items.length && <List className="assistant-list" label={title}>
      <VirtualRows count={items.length}
        getKey={i => items[i]!.key} estimateSize={() => 54} anchorKey={String(root.id)} renderRow={i => {
          const item = items[i]!
          return <ActivityEntry item={item} preview={previews.has(item.source.id)} expanded={expanded === item.key} onLeave={onLeave}
            onToggle={() => onExpand(expanded === item.key ? null : item.key)} />
        }} />
    </List>}
    {card.related && <div ref={outlet} className="assistant-relations" />}
  </>
}

function CardActions({ id, attach }: { id: number; attach: Actions['attachActions'] }) {
  const outlet = useCallback((node: HTMLSpanElement | null) => attach(id, node), [id, attach])
  return <span ref={outlet} className="assistant-card-actions" />
}

export function RelatedConversations({ items, relations, actions, include, sources, currentId, showEmpty, scopeKey }: {
  currentId?: number; showEmpty?: boolean; scopeKey?: string
  items: ActivityItem[]; relations: readonly ConversationRelation[]; actions: Actions; include?: readonly ConversationSummary[]; sources: ConversationActivity
}) {
  const { t } = useWebLocale()
  const host = usePluginClientHost()
  const copy = useActivityCopy()
  const { profiles } = useProfilesSlice()
  const names = useMemo(() => new Map(profiles.map(p => [p.id, p.name ?? p.id])), [profiles])
  const model = useMemo(() => relatedConversations(items, relations, t, sources, names, include, currentId),
    [items, relations, t, sources, names, include, currentId])
  const { local, details } = model
  const { resolved, error, retry } = useTrackingHistory(sources.trackingDocs,
    model.cards.flatMap(({ root }) => details.get(root.id)?.visible && root.parentConversationId === undefined ? [root.id] : []))
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>()
  const expandedCards = useExpandedCards('related-expanded-cards')
  const sections = useMemo(() => {
    const tracking = { get: (id: number) => trackingWithHistory(model.tracking.get(id), resolved, id) }
    const sections = conversationSections(model.cards, t, { ...model, tracking, collapsed: collapsed ?? new Set() })
    if (!collapsed && sections.length > 1) for (const section of sections) section.collapsed = section.key === 'bucket:resolved'
    return sections
  }, [model, t, collapsed, resolved])
  const resolvedCards = useMemo(() => new Set(sections.filter(s => s.group?.trackingGroup === 'resolved').flatMap(s => s.items.map(card => card.root.id))), [sections])
  const previews = usePreviewIds(sections.flatMap(s => s.collapsed ? [] : s.items.filter(c => details.get(c.root.id)?.result).map(c => c.root.id)).slice(0, 4))
  const toggle = (key: string) => setCollapsed(new Set(sections.filter(section => section.key === key ? !section.collapsed : section.collapsed).map(section => section.key)))
  const open = (id: number, entry?: number) => {
    actions.onLeave()
    host.openTarget(`conversation:${id}${entry ? `?entry=${entry}` : ''}`)
  }
  if (showEmpty && !sections.length && !local) return <EmptyState compact title={copy.quiet} />
  return <ConversationRowMenuHost roots={model.cards.filter(card => details.get(card.root.id)?.visible).map(card => card.root)}>
    {error && <EmptyState compact title={t('shell.overview.trackingUnavailable')} action={<Button size="sm" onClick={retry}>{t('common.retry')}</Button>} />}
    <ConversationList key={scopeKey} sections={sections} toggleGroup={toggle} anchorKey={scopeKey ?? String(currentId)}
      viewed={sources.viewed} scopeKey={scopeKey} onTarget={req => open(req.conversationId, req.highlightEntryId)}
      onSplit={id => { actions.onLeave(); host.openConversationInSplit(id) }}
      embedded={{ ...expandedCards, resolvedTracking: resolved, viewerId: sources.scope?.id, receipt: id => {
        const card = details.get(id)
        return !card?.visible && card?.resultShown ? card.root.completionSeq : undefined
      }, preview: actions.onPreview, previewLabel: copy.preview, leave: actions.onLeave, focusedRequest: actions.pinned,
        supplement: ({ root }) => {
          const card = details.get(root.id)!
          const result = card.result
          const preview = result && card.visible && !card.resultShown && (!result.work || card.resultInWork)
          return {
            restricted: !card.visible, work: result?.work, workLabel: card.visible ? sources.workLabels.get(root.id) : undefined,
            previewResult: !!preview && previews.has(root.id),
            actions: <>
              {card.related && <CardActions id={root.id} attach={actions.attachActions} />}
              <IconButton size="sm" variant="ghost" icon="arrow-up-right" tabIndex={-1} label={`${copy.open} · #${root.id}`} onClick={() => open(root.id)} />
            </>,
            requests: requests(card),
            content: <ChangeDetails card={card} actions={actions} previews={previews} resolved={resolvedCards.has(root.id)} />,
          }
        } }} />
    {local && <ConversationSection title={copy.localWork} className={sections.length ? 'overview-section-next' : undefined}>
      {!!local.requests.length && <ConversationRequests asks={requests(local)} focus={actions.pinned} leave={actions.onLeave} />}
      <ChangeDetails card={local} actions={actions} previews={previews} />
    </ConversationSection>}
  </ConversationRowMenuHost>
}
