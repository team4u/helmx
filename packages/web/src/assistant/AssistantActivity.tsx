import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Badge, Button, EmptyState, List, ListRow, LoadingState, ModalDialog, SegmentedControl, HelmxIcon, useIsomorphicLayoutEffect, VirtualRows } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { ConversationPreview, PluginSlot } from '@helmx/plugin-client'
import { CONVERSATION_THREADS_SLOT, type ConversationThreadsSlotProps } from '@helmx/protocol/browser'
import { useConversationSummary, useHelmxExternalStore } from '../lib/store-context.js'
import { conversationRootFilter } from '../overview/conversation-groups.js'
import { ChangesList } from './ChangesList.js'
import { useRelationOutlets } from './related-conversations.js'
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

function ChangesDialog({ broad, sources, close }: { broad: Activity; sources: ConversationActivity; close: () => void }) {
  const { scope } = sources
  const conversation = scope?.conversation
  const { relations, outlets, registerChanges, attach } = useRelationOutlets()
  const [range, setRange] = useState<'related' | 'wide'>('related')
  const selectable = !!conversation && (sources.global || !!scope.project)
  const wide = !conversation || (selectable && range === 'wide')
  const relatedIds = useMemo(() => {
    const include = conversationRootFilter(scope?.project, sources.directories)
    return new Set(relations.filter(row => !row.work && (!include || include({ id: row.conversationId }))).map(row => row.conversationId))
  }, [relations, scope?.project, sources.directories])
  const completed = useMemo(() => new Map(relations.flatMap(row => row.completionSeq ? [[row.conversationId, row.completionSeq] as const] : [])), [relations])
  const local = useActivity(sources, relatedIds, completed)
  const activity = wide ? broad : local
  const store = useHelmxExternalStore()
  const right = store?.getNavSlice().rightTarget
  const primary = store?.getNavSlice().primaryTarget
  const [previewId, setPreviewId] = useState<number>()
  const preview = useConversationSummary(previewId)
  const show = (id: number) => {
    const visible = primary?.kind === 'conversation' && primary.conversationId === id || right?.kind === 'conversation' && right.conversationId === id
    if (visible || id === conversation?.id || store?.getConversationDraftPanel(id)) {
      close()
      if (id !== conversation?.id) store?.actions.openTarget(`conversation:${id}`, { split: visible || store.getConversationDraftPanel(id) === 'split' })
    } else setPreviewId(id)
  }
  const include = useMemo(() => {
    if (!wide || !conversation || sources.directoryIssue) return
    const project = scope?.project
    return sources.trees.flatMap(({ root }) => root.ownedBy === 'human' && (sources.global || project && project.directory.byConversation.get(root.id) === project.group) ? [root] : [])
  }, [sources, wide, conversation, scope])
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const { t } = useWebLocale()
  const copy = useActivityCopy()
  const { items, unavailable, directoryIssue } = activity
  const read = useMarkRead(activity)
  const title = wide && scope?.project?.group ? `${copy.changes} · ${scope.project.group.label}` : copy.changes
  const tabs = selectable && <SegmentedControl<'related' | 'wide'> size="sm" aria-label={copy.changes} value={wide ? 'wide' : 'related'} onValueChange={setRange}
    items={[{ value: 'related', label: `${copy.here} ${local.count}` }, { value: 'wide', label: `${sources.global ? copy.all : copy.projectScope} ${broad.count}` }]} />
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
  const ordered = useMemo(() => pending.concat(items.filter(item => !isPending(item))), [items, pending])
  const previews = usePreviewIds(items.filter(item => item.kind === 'done').slice(0, 4))
  const action = (read.available || read.pending) && <Button size="sm" icon="check" pending={read.pending} onClick={read.mark}>{copy.read}</Button>
  const body = <div className="assistant-changes" ref={bodyRef} onFocusCapture={event => {
    focused.current = event.target
    setPinned(event.target.closest<HTMLElement>('[data-request-key]')?.dataset.requestKey)
  }}>
    {tabs}
    {conversation && <PluginSlot name={CONVERSATION_THREADS_SLOT} ownerPluginId="builtin:conversation" conversationId={conversation.id}
      slotProps={{ conversation, mode: 'changes', mobile, isSplit: right?.kind === 'conversation' && right.conversationId === conversation.id,
        registerChanges, outlets, onNavigate: close } satisfies ConversationThreadsSlotProps} />}
    {read.error && <p role="alert">{read.error}</p>}
    {directoryIssue?.status === 'error' && <EmptyState compact title={copy.directoryError} action={<Button size="sm" onClick={directoryIssue.retry}>{t('common.retry')}</Button>} />}
    {directoryIssue?.status === 'loading' && !items.length && <LoadingState />}
    {!directoryIssue && !items.length && !unavailable.length && (wide || !relations.length) && !include?.length && <EmptyState compact title={copy.quiet} />}
    <ChangesList key={wide ? 'wide' : 'related'} items={ordered} relations={wide ? [] : relations} tracking={sources.tracking} include={include}
      actions={{ assistantId: activity.assistantId, onLeave: close, onPreview: show, previews, expanded, pinned, onExpand: setSelected, attach }} />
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
  return <>
    <ModalDialog open sheet={mobile} onClose={close} title={title} headerActions={mobile && action} footer={!mobile && action}>{body}</ModalDialog>
    {preview && <ConversationPreview conversationId={preview.id} title={preview.title || `#${preview.id}`} mobile={mobile} view="chat"
      onClose={navigating => { setPreviewId(undefined); if (navigating) close() }} />}
  </>
}

type Related = { ids: ReadonlySet<number>; completed: ReadonlyMap<number, number> }
export function ChangesButton({ conversationId, related }: { conversationId?: number; related?: Related }) {
  const shared = useContext(ConversationActivityContext)
  return shared && shared.scope?.id === conversationId ? <Changes sources={shared} related={related} /> : <StandaloneChanges conversationId={conversationId} />
}

function StandaloneChanges({ conversationId }: { conversationId?: number }) {
  return <Changes sources={useConversationActivity(conversationId)} />
}

function Changes({ sources, related }: { sources: ConversationActivity; related?: Related }) {
  const conversationId = sources.scope?.id
  const local = sources.global || sources.scope?.project ? undefined : related
  const activity = useActivity(sources, local?.ids, local?.completed)
  const [open, setOpen] = useState(false)
  const copy = useActivityCopy()
  const { count, items } = activity
  const pending = useMemo(() => items.filter(isPending).length, [items])
  const label = sources.global ? copy.global : sources.scope?.project ? copy.project : copy.related
  const summary = `${label} · ${copy.changesSummary(pending, count)}`
  return <>
    <Button className="conversation-changes-trigger" size="sm" icon={<HelmxIcon name="history" size={12} />} title={summary} aria-description={summary}
      aria-label={count ? `${label} ${count}` : label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <span className="pane-action-label">{copy.changes}</span>
      {count > 0 && <Badge className="tabular-nums" tone={pending ? 'accent' : 'neutral'} icon={pending ? 'help-circle' : undefined}>{count}</Badge>}
    </Button>
    {open && <ChangesDialog key={conversationId} broad={activity} sources={sources} close={() => setOpen(false)} />}
  </>
}
