import { useContext, useMemo, useRef, useState } from 'react'
import { Badge, Button, EmptyState, List, ListRow, LoadingState, ModalDialog, SegmentedControl, useIsomorphicLayoutEffect, VirtualRows } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { ConversationPreview, PluginSlot } from '@helmx/plugin-client'
import { CONVERSATION_THREADS_SLOT, type ConversationThreadsSlotProps } from '@helmx/protocol/browser'
import { useConversationSummary, useHelmxExternalStore } from '../lib/store-context.js'
import { conversationRootFilter, conversationScopeKey } from '../overview/conversation-groups.js'
import { ConversationSection } from '../overview/ConversationCard.js'
import { RelatedConversations } from './RelatedConversations.js'
import { useRelationOutlets } from './related-conversations.js'
import { useActivityCopy } from './activity-copy.js'
import type { ActivityItem } from './activity-model.js'
import { ConversationActivityContext, useConversationActivity, type ConversationActivity } from '../overview/use-conversation-activity.js'
import { useActivity, type Activity } from './use-activity.js'
import './assistant-activity.css'

function isPending(item: ActivityItem) {
  return item.ask?.status === 'pending'
}

function ChangesDialog({ broad, sources, close }: { broad: Activity; sources: ConversationActivity; close: () => void }) {
  const { scope } = sources
  const conversation = scope?.conversation
  const { relations: registered, outlets, registerChanges, attach, cardActions, resolvedCards, attachActions } = useRelationOutlets()
  const [actionsOutlet, setActionsOutlet] = useState<HTMLDivElement | null>(null)
  const [range, setRange] = useState<'related' | 'wide'>('related')
  const selectable = !!conversation && (sources.global || !!scope.project)
  const wide = !conversation || (selectable && range === 'wide')
  const relations = useMemo(() => {
    if (sources.directoryIssue || !conversation) return []
    const include = conversationRootFilter(scope?.project, sources.directories)
    return registered.filter(row => row.restricted || !include || include({ id: row.conversationId }))
  }, [registered, scope?.project, sources.directories, sources.directoryIssue, conversation])
  const relatedIds = useMemo(() => new Set(relations.filter(row => !row.restricted).map(row => row.conversationId)), [relations])
  const completed = useMemo(() => new Map(relations.flatMap(row => row.completionSeq && row.completionSeq === sources.byRoot.get(row.conversationId)?.root.completionSeq
    ? [[row.conversationId, row.completionSeq] as const] : [])), [relations, sources.byRoot])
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
  const project = wide ? activity.scope?.project : scope?.project
  const scopeKey = project ? conversationScopeKey(project.directory, project.group?.id) : !wide && sources.directories.length ? 'independent' : undefined
  const visibleRelations = useMemo(() => {
    if (!wide) return relations
    // Attach work to the wide list without adding peers outside that list or pinning its source.
    const ids = new Set(include?.map(c => c.id))
    return relations.filter(row => !row.restricted && ids.has(row.conversationId)).map(row => ({ ...row, source: undefined }))
  }, [relations, wide, include])
  const title = wide && scope?.project?.group ? `${copy.changes} · ${scope.project.group.label}` : copy.changes
  const tabs = selectable && <SegmentedControl<'related' | 'wide'> size="sm" aria-label={copy.changes} value={wide ? 'wide' : 'related'} onValueChange={setRange}
    items={[{ value: 'related', label: `${copy.here} ${local.count}` }, { value: 'wide', label: `${sources.global ? copy.all : copy.projectScope} ${broad.count}` }]} />
  const pending = useMemo(() => items.filter(isPending), [items])
  const representedAsks = useMemo(() => new Map(pending.map(({ ask }) => [ask!.id, ask!.conversationId])), [pending])
  const [expanded, setExpanded] = useState<string | null>(null)
  if (expanded && !items.some(item => item.key === expanded)) setExpanded(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const focused = useRef<HTMLElement>(null)
  const [pinned, setPinned] = useState<string>()
  useIsomorphicLayoutEffect(() => {
    const body = bodyRef.current
    if (!body || !focused.current || focused.current.isConnected) return
    focused.current = null
    // A live update can remove a focused row. Leave focus alone if it moved elsewhere.
    const dialog = body.closest<HTMLElement>('[role="dialog"]')
    const { activeElement } = body.ownerDocument
    if (activeElement !== body.ownerDocument.body && activeElement !== dialog) return
    // Switching between static and virtual rows remounts even requests that are still pending.
    const rows = Array.from(body.querySelectorAll<HTMLElement>('[data-request-key]'))
    const row = rows.find(el => el.dataset.requestKey === pinned) ?? rows[0]
    const next = row?.querySelector('button') ?? dialog
    next?.focus({ preventScroll: true })
  }, [items, pinned])
  const body = <div className="assistant-changes" ref={bodyRef} onFocusCapture={event => {
    focused.current = event.target
    setPinned(event.target.closest<HTMLElement>('[data-request-key]')?.dataset.requestKey)
  }}>
    {tabs}
    {conversation && <PluginSlot name={CONVERSATION_THREADS_SLOT} ownerPluginId="builtin:conversation" conversationId={conversation.id}
      slotProps={{ conversation, mode: 'changes', mobile, isSplit: right?.kind === 'conversation' && right.conversationId === conversation.id,
        registerChanges, actionsOutlet: actionsOutlet ?? undefined, outlets, cardActions, resolvedCards, representedAsks, onNavigate: close } satisfies ConversationThreadsSlotProps} />}
    {directoryIssue?.status === 'error' && <EmptyState compact title={copy.directoryError} action={<Button size="sm" onClick={directoryIssue.retry}>{t('common.retry')}</Button>} />}
    {directoryIssue?.status === 'loading' && !items.length && <LoadingState />}
    <RelatedConversations key={wide ? 'wide' : 'related'} items={items} scopeKey={scopeKey} currentId={wide ? undefined : conversation?.id}
      showEmpty={!directoryIssue && !unavailable.length} relations={visibleRelations} sources={sources} include={include}
      actions={{ attachActions, onLeave: close, onPreview: show, expanded, pinned, onExpand: setExpanded, attach }} />
    {!!unavailable.length && <ConversationSection title={copy.unavailable} count={unavailable.length} className="overview-section-next">
      <List label={copy.unavailable} density="compact">
        <VirtualRows count={unavailable.length} getKey={i => unavailable[i]!.key} estimateSize={() => 60} anchorKey={copy.unavailable}
          renderRow={i => {
            const row = unavailable[i]!
            return <ListRow title={row.title} description={`${row.workId} · #${row.targetConversationId}`}
              trailing={<Badge tone="warn">{row.phase === 'blocked' ? copy.interrupted : copy.phases[row.phase]}</Badge>} />
          }} />
      </List>
    </ConversationSection>}
  </div>
  return <>
    <ModalDialog open sheet={mobile} onClose={close} title={title}
      titleExtra={conversation && <div className="assistant-changes-actions" ref={setActionsOutlet} />}>{body}</ModalDialog>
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
    <Button className="conversation-changes-trigger" size="sm" icon="link" title={summary} aria-description={summary}
      aria-label={count ? `${label} ${count}` : label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <span className="pane-action-label">{copy.changes}</span>
      {count > 0 && <Badge className="tabular-nums" tone={pending ? 'accent' : 'neutral'} icon={pending ? 'help-circle' : undefined}>{count}</Badge>}
    </Button>
    {open && <ChangesDialog key={conversationId} broad={activity} sources={sources} close={() => setOpen(false)} />}
  </>
}
