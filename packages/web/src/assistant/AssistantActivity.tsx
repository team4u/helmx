import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Badge, Button, EmptyState, List, ListRow, LoadingState, ModalDialog, useIsomorphicLayoutEffect, VirtualRows } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { ActivityEntry } from './ActivityEntry.js'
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

function ActivityList({ items, title, assistantId, onLeave, previews, expanded, onExpand, pinned }: {
  items: ActivityItem[]; title: string; assistantId?: number; onLeave: () => void; previews?: ReadonlySet<number>
  expanded?: string | null; pinned?: string; onExpand: (key: string | null) => void
}) {
  return (
    <List className="assistant-list" label={title}>
      <VirtualRows count={items.length} pinnedIndices={pinned ? [items.findIndex(item => item.key === pinned)] : undefined} getKey={i => items[i]!.key} estimateSize={() => 66} anchorKey={title}
        renderRow={i => {
          const item = items[i]!
          return <ActivityEntry item={item} assistantId={assistantId} preview={!!previews?.has(item.source.id)} expanded={expanded === item.key} onLeave={onLeave}
            onToggle={() => onExpand(expanded === item.key ? null : item.key)} />
        }} />
    </List>
  )
}

function ChangesDialog({ activity, label, close }: { activity: Activity; label: string; close: () => void }) {
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const { t } = useWebLocale()
  const copy = useActivityCopy()
  const { scope, items, unavailable, directoryIssue } = activity
  const read = useMarkRead(activity)
  const scopeName = scope && (scope.project?.group?.label || scope.conversation?.title || `#${scope.id}`)
  const title = scopeName ? `${label} · ${scopeName}` : label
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
      const name = item.work?.phase === 'review' && !item.work.requiresUser ? copy.phases.review!
        : item.kind === 'running' ? (item.seen ? copy.ongoing : copy.progress) : titles[item.kind]
      const section = sections.get(name)
      if (section) section.push(item)
      else sections.set(name, [item])
    }
    const order = [copy.decide, copy.phases.review!, copy.attention, copy.completed, copy.progress, copy.following, copy.ongoing]
    return order.flatMap(label => sections.has(label) ? [[label, sections.get(label)!] as const] : [])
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
    {!directoryIssue && !items.length && !unavailable.length && <EmptyState compact title={copy.quiet} />}
    {groups.map(([label, rows]) => <section key={label}>
      <h3>{label} <span>{rows.length}</span></h3>
      <ActivityList title={label} assistantId={activity.assistantId} items={rows} onLeave={close} previews={previews} expanded={expanded} pinned={rows === pending ? pinned : undefined} onExpand={setSelected} />
    </section>)}
    {!!unavailable.length && <section>
      <h3>{copy.unavailable} <span>{unavailable.length}</span></h3>
      <List label={copy.unavailable} density="compact">
        <VirtualRows count={unavailable.length} getKey={i => unavailable[i]!.key} estimateSize={() => 60} anchorKey={copy.unavailable}
          renderRow={i => {
            const row = unavailable[i]!
            return <ListRow title={row.title} description={`${row.workId} · #${row.targetConversationId}`}
              trailing={<Badge tone="warn">{row.phase === 'blocked' ? copy.interrupted : copy.phases[row.phase]}</Badge>} />
          }} />
      </List>
    </section>}
  </div>
  return <ModalDialog open sheet={mobile} onClose={close} title={title} headerActions={mobile && action} footer={!mobile && action}>{body}</ModalDialog>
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
  const label = sources.global ? copy.global : sources.scope?.project ? copy.project : copy.related
  const summary = `${label} · ${copy.changesSummary(pending, count)}`
  return <>
    <Button variant="ghost" size="sm" icon="history" title={summary} aria-description={summary}
      aria-label={count ? `${label} ${count}` : label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <span className="pane-action-label">{label}</span>
      {count > 0 && <Badge className="tabular-nums" tone={pending ? 'accent' : 'neutral'} icon={pending ? 'help-circle' : undefined}>{count}</Badge>}
    </Button>
    {open && <ChangesDialog key={conversationId} activity={activity} label={label} close={() => setOpen(false)} />}
  </>
}
