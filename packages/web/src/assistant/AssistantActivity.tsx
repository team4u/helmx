import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useSharedNowMs } from '@helmx/plugin-client'
import { Badge, Button, Dialog, DialogTitle, EmptyState, HelmxIcon, List, ListRow, LoadingState, MobileSheet, ModalDialog, useIsomorphicLayoutEffect, VirtualRows } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { useConversations, useStoreActions } from '../lib/store-context.js'
import { conversationGroupTarget, conversationScopeKey } from '../overview/conversation-groups.js'
import { isConversationArchived } from '../conversation/archive-model.js'
import { ActivityEntry } from './ActivityEntry.js'
import { Sunrise } from './Sunrise.js'
import { useActivityCopy } from './activity-copy.js'
import type { ActivityItem } from './activity-model.js'
import { ConversationActivityContext, useConversationActivity, type ConversationActivity } from '../overview/use-conversation-activity.js'
import { useActivity, useMarkRead, type Activity } from './use-activity.js'
import './assistant-activity.css'

// A batch of read receipts can move dozens of results through the first screen.
// Keep showing current summaries while waiting for the visible set to settle.
function usePreviewIds(items: ActivityItem[]) {
  const next = items.map(item => item.source.id).join(',')
  const [current, setCurrent] = useState(next)
  useEffect(() => {
    if (next === current) return
    const timer = setTimeout(() => setCurrent(next), 250)
    return () => clearTimeout(timer)
  }, [current, next])
  return useMemo(() => new Set(current.split(',').map(Number)), [current])
}

function isPending(item: ActivityItem) {
  return item.ask?.status === 'pending'
}

// Keep only the order of pending keys. Content and jump targets always come from live items.
function usePendingRows(items: ActivityItem[]) {
  const [order, setOrder] = useState(() => items.filter(isPending).map(item => item.key))
  const rows = useMemo(() => {
    const remaining = new Map(items.filter(isPending).map(item => [item.key, item]))
    const retained: ActivityItem[] = []
    for (const key of order) {
      const row = remaining.get(key)
      if (row) retained.push(row)
      remaining.delete(key)
    }
    return retained.concat(Array.from(remaining.values()))
  }, [items, order])
  if (rows.length !== order.length || rows.some((row, i) => row.key !== order[i])) setOrder(rows.map(row => row.key))
  return rows
}

function ActivityList({ items, title, onLeave, previews, expanded, onExpand, pinned }: {
  items: ActivityItem[]; title: string; onLeave?: () => void; previews?: ReadonlySet<number>
  expanded?: string | null; pinned?: string; onExpand: (key: string | null) => void
}) {
  return (
    <List className="assistant-list" label={title}>
      <VirtualRows count={items.length} pinnedIndices={pinned ? [items.findIndex(item => item.key === pinned)] : undefined} getKey={i => items[i]!.key} estimateSize={() => 66} anchorKey={title}
        renderRow={i => {
          const item = items[i]!
          return <ActivityEntry item={item} preview={!!previews?.has(item.source.id)} expanded={expanded === item.key} onLeave={onLeave}
            onToggle={() => onExpand(expanded === item.key ? null : item.key)} />
        }} />
    </List>
  )
}

function ChangesDialog({ activity, close }: { activity: Activity; close: () => void }) {
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const { t } = useWebLocale()
  const copy = useActivityCopy()
  const { scope, items, directoryIssue } = activity
  const read = useMarkRead(activity)
  const scopeName = scope && (scope.project?.group?.label || scope.conversation?.title || `#${scope.id}`)
  const title = scopeName ? `${copy.changes} · ${scopeName}` : copy.changes
  const pending = usePendingRows(items)
  // Until a row is chosen, follow the first live request. An explicit collapse opts out.
  const [selected, setSelected] = useState<string | null>()
  if (selected && !items.some(item => item.key === selected)) setSelected(undefined)
  const expanded = selected === undefined ? pending[0]?.key : selected
  const bodyRef = useRef<HTMLDivElement>(null)
  const focused = useRef<HTMLElement>(null)
  const [pinned, setPinned] = useState<string>()
  useIsomorphicLayoutEffect(() => {
    const body = bodyRef.current
    if (!body || !focused.current || focused.current.isConnected) return
    const trigger = focused.current.hasAttribute('aria-pressed')
    focused.current = null
    // A live update can remove a focused row. Leave focus alone if it moved elsewhere.
    const dialog = body.closest<HTMLElement>('[role="dialog"]')
    const { activeElement } = body.ownerDocument
    if (activeElement !== body.ownerDocument.body && activeElement !== dialog) return
    // Switching between static and virtual rows remounts even requests that are still pending.
    const row = pinned && Array.from(body.querySelectorAll<HTMLElement>('[data-request-key]')).find(el => el.dataset.requestKey === pinned)
    const sameAction = row && row.querySelector<HTMLElement>(trigger ? 'button[aria-pressed]' : 'button:not([aria-pressed])')
    const next = sameAction || body.querySelector<HTMLElement>('[aria-pressed="true"]') || dialog
    next?.focus({ preventScroll: true })
  }, [items, pinned])
  const groups = useMemo(() => {
    const sections = new Map<string, ActivityItem[]>()
    if (pending.length) sections.set(copy.decide, pending)
    const titles = { question: copy.attention, blocked: copy.attention, error: copy.attention, done: copy.completed, following: copy.following }
    for (const item of items) {
      if (isPending(item)) continue
      const name = item.kind === 'running' ? (item.seen ? copy.ongoing : copy.progress) : titles[item.kind]
      const section = sections.get(name)
      if (section) section.push(item)
      else sections.set(name, [item])
    }
    return Array.from(sections)
  }, [items, pending, copy])
  const previews = usePreviewIds(items.filter(item => item.kind === 'done').slice(0, 4))
  const action = (read.available || read.pending) && <Button size="sm" icon="check" pending={read.pending} onClick={read.mark}>{copy.read}</Button>
  const body = <div className="assistant-changes" ref={bodyRef} onFocusCapture={event => {
    focused.current = event.target
    setPinned(event.target.closest<HTMLElement>('[data-request-key]')?.dataset.requestKey)
  }}>
    {read.error && <p role="alert">{read.error}</p>}
    {directoryIssue?.status === 'error' && <EmptyState compact title={copy.directoryError} action={<Button size="sm" onClick={directoryIssue.retry}>{t('common.retry')}</Button>} />}
    {directoryIssue?.status === 'loading' && !items.length && <LoadingState />}
    {!directoryIssue && !items.length && <EmptyState compact title={copy.quiet} />}
    {groups.map(([label, rows]) => <section key={label}>
      <h3>{label} <span>{rows.length}</span></h3>
      <ActivityList title={label} items={rows} onLeave={close} previews={previews} expanded={expanded} pinned={rows === pending ? pinned : undefined} onExpand={setSelected} />
    </section>)}
  </div>
  return mobile ? (
    <Dialog open onOpenChange={open => { if (!open) close() }}>
      <MobileSheet heading={<DialogTitle className="helmx-modal-title truncate">{title}</DialogTitle>} headerActions={action}>{body}</MobileSheet>
    </Dialog>
  ) : <ModalDialog open onClose={close} title={title} footer={action}>{body}</ModalDialog>
}

export function ChangesButton({ conversationId }: { conversationId?: number }) {
  const shared = useContext(ConversationActivityContext)
  return shared && shared.scope?.id === conversationId ? <Changes sources={shared} /> : <StandaloneChanges conversationId={conversationId} />
}

function StandaloneChanges({ conversationId }: { conversationId?: number }) {
  return <Changes sources={useConversationActivity(conversationId)} />
}

function Changes({ sources }: { sources: ConversationActivity }) {
  const conversationId = sources.scope?.id
  const activity = useActivity(sources)
  const [open, setOpen] = useState(false)
  const copy = useActivityCopy()
  const { count, items } = activity
  const pending = useMemo(() => items.filter(isPending).length, [items])
  const summary = `${copy.changes} · ${copy.changesSummary(pending, count)}`
  return <>
    <Button variant="ghost" size="sm" icon="history" title={summary} aria-description={summary}
      aria-label={`${copy.changes} ${count}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <span className="pane-action-label">{copy.changes}</span>
      <Badge className="tabular-nums" tone={pending ? 'accent' : 'neutral'} icon={pending ? 'help-circle' : undefined}>{count}</Badge>
    </Button>
    {open && <ChangesDialog key={conversationId} activity={activity} close={() => setOpen(false)} />}
  </>
}

function RecentProjects({ directories }: Pick<Activity, 'directories'>) {
  const { locale } = useWebLocale()
  const { openTarget } = useStoreActions()
  const conversations = useConversations()
  const rows = useMemo(() => {
    const active = conversations.filter(c => c.parentConversationId === undefined && c.ownedBy !== 'helmx' && !isConversationArchived(c))
    const byId = new Map(active.map(c => [c.id, c]))
    return directories.flatMap(directory => {
      const latest = new Map<string, number>()
      for (const c of active) {
        const group = directory.byConversation.get(c.id)
        if (group && !group.archived) latest.set(group.id, Math.max(latest.get(group.id) ?? 0, c.updatedAt))
      }
      return [...latest].map(([id, updatedAt]) => {
        const group = directory.groups.get(id)!
        const main = group.mainConversationId && directory.byConversation.get(group.mainConversationId) === group ? byId.get(group.mainConversationId) : undefined
        return { group, directory, updatedAt, main }
      })
    }).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 4)
  }, [directories, conversations])
  if (!rows.length) return null
  const heading = locale === 'zh-CN' ? '最近项目' : 'Recent projects'
  return <section>
    <div className="assistant-recent-heading"><h3>{heading}</h3></div>
    <List label={heading} className="assistant-list">
      {rows.map(({ group, directory, main }) => <ListRow key={conversationScopeKey(directory, group.id)}
        leading={<span className="assistant-symbol"><HelmxIcon name={directory.icon} size={16} /></span>}
        title={<span className="assistant-line"><span className="truncate">{group.label}</span>
          {main && <small className="truncate">{main.title || `#${main.id}`}</small>}</span>}
        trailing={<HelmxIcon name="chevron-right" size={14} />}
        onSelect={() => openTarget(main ? { kind: 'conversation', conversationId: main.id } : conversationGroupTarget(directory, group.id, directory.homeParams))} />)}
    </List>
  </section>
}

export function AssistantActivity() {
  const shared = useContext(ConversationActivityContext)
  return shared && !shared.scope ? <HomeActivity sources={shared} /> : <StandaloneHome />
}

function StandaloneHome() {
  return <HomeActivity sources={useConversationActivity()} />
}

function HomeActivity({ sources }: { sources: ConversationActivity }) {
  const activity = useActivity(sources)
  const copy = useActivityCopy()
  const now = useSharedNowMs(true, 60_000)
  const [initialTime] = useState(Date.now)
  const hour = new Date(now ?? initialTime).getHours()
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<string>()
  const [recentExpanded, setRecentExpanded] = useState<string | null>(null)
  const { items, count } = activity
  const questions = items.filter(isPending).length
  const focus = count ? items[0] : undefined
  const recent = useMemo(() => items.filter(item => item !== focus)
    .sort((a, b) => Number(a.seen) - Number(b.seen) || b.at - a.at).slice(0, 4), [items, focus])
  const previews = usePreviewIds(focus ? [focus, ...recent] : recent)
  return (
    <div className="assistant-activity" role="region" aria-label={copy.home} tabIndex={0}>
      <div className="assistant-inner">
        <div className="assistant-greeting">
          <Sunrise />
          <h1>{copy.greeting(hour)}</h1>
          <p>{questions ? copy.questions(questions) : count ? copy.updates(count) : copy.quiet}</p>
        </div>
        {focus && <ActivityEntry featured item={focus} preview={previews.has(focus.source.id)} expanded={expanded === focus.key}
          onToggle={() => setExpanded(expanded === focus.key ? undefined : focus.key)} />}
        {!focus && !recent.length && !activity.directoryIssue && <RecentProjects directories={activity.directories} />}
        {recent.length > 0 && <section>
          <div className="assistant-recent-heading">
            <h3>{copy.recent}</h3>
            <Button size="sm" variant="ghost" onClick={() => setOpen(true)} aria-haspopup="dialog">{copy.all}<HelmxIcon name="chevron-right" size={13} /></Button>
          </div>
          <ActivityList items={recent} title={copy.recent} previews={previews} expanded={recentExpanded} onExpand={setRecentExpanded} />
        </section>}
      </div>
      {open && <ChangesDialog activity={activity} close={() => setOpen(false)} />}
    </div>
  )
}
