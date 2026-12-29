import { useContext, useMemo, useRef, useState } from 'react'
import { Badge, Button, EmptyState, LoadingState, ModalDialog, SegmentedControl, useIsomorphicLayoutEffect } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { ConversationPreview, PluginSlot, useConversationSummaries } from '@helmx/plugin-client'
import { CONVERSATION_THREADS_SLOT, CONVERSATION_TREE_DEFAULT_LIMIT, type ConversationSummary, type ConversationThreadsSlotProps } from '@helmx/protocol/browser'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { useConversationQuery, type ConversationQuery } from '../lib/store/use-conversation-query.js'
import { conversationScopeKey } from '../overview/conversation-groups.js'
import { useDirectoryMembers } from '../overview/use-conversation-grouping.js'
import { RelatedConversations } from './RelatedConversations.js'
import { hasUnreadMessage, peerInScope, useRelationOutlets } from './related-conversations.js'
import { useActivityCopy } from './activity-copy.js'
import type { ActivityItem } from './activity-model.js'
import { ConversationActivityContext, useConversationActivity, type ConversationActivity } from '../overview/use-conversation-activity.js'
import { useActivity } from './use-activity.js'
import './assistant-activity.css'

function isPending(item: ActivityItem) {
  return item.ask?.status === 'pending'
}

// The live set retains active trees and unread roots. Page only the missing idle range,
// independently of membership lookups for the rows in that page.
function useWideIdle(viewer: ConversationActivity, wide: boolean) {
  const store = useHelmxExternalStore()
  const sparse = useHelmxSelector(() => store?.hasSparseConversationSnapshot())
  const { locale } = useWebLocale()
  const project = viewer.scope?.project
  const scope = project && conversationScopeKey(project.directory, project.group?.id)
  const enabled = sparse && wide && !!viewer.scope?.conversation && !viewer.directoryIssue && (viewer.global || !!scope)
  const query = useMemo<ConversationQuery | undefined>(() => enabled ? {
    scope, locale, bucket: 'idle', source: 'human', rootsOnly: true, includeOptions: false, limit: CONVERSATION_TREE_DEFAULT_LIMIT,
  } : undefined, [enabled, scope, locale])
  return useConversationQuery(query, {})
}

function ChangesDialog({ viewer, close }: { viewer: ConversationActivity; close: () => void }) {
  const conversationId = viewer.scope?.id
  const forkId = viewer.scope?.conversation?.forkedFrom?.conversationId
  const [range, setRange] = useState<'related' | 'wide'>('related')
  const page = useWideIdle(viewer, range === 'wide')
  const { relations: registered, outlets, registerChanges, attach, cardActions, attachActions } = useRelationOutlets()
  const peerIds = registered.map(row => row.conversationId)
  if (forkId) peerIds.push(forkId)
  if (conversationId && !viewer.scope?.conversation) peerIds.push(conversationId)
  const { byId, reload } = useConversationSummaries(peerIds)
  const { peers, descendantCounts } = useMemo(() => {
    const rows = new Map<number, ConversationSummary>()
    const descendantCounts = new Map<number, number>()
    if (page.result) for (const { row } of page.hotRows) {
      rows.set(row.root.id, row.root)
      descendantCounts.set(row.root.id, row.descendantCount)
    }
    for (const [id, state] of byId) if (state.summary) rows.set(id, state.summary)
    return { peers: [...rows.values()], descendantCounts }
  }, [byId, page.result, page.hotRows])
  const peerError = Array.from(byId.values()).find(row => row.loadError)?.loadError
  const loading = peerIds.some(id => !byId.has(id))
  const sources = useConversationActivity(conversationId, peers)
  const { scope } = sources
  const conversation = scope?.conversation
  const [actionsOutlet, setActionsOutlet] = useState<HTMLDivElement | null>(null)
  const selectable = !!conversation && (sources.global || !!scope.project)
  const wide = conversationId === undefined || (selectable && range === 'wide')
  const relations = useMemo(() => {
    if (sources.directoryIssue || !conversation) return []
    const include = peerInScope(sources)
    const rows = registered.filter(row => {
      const peer = sources.byRoot.get(row.conversationId)?.root
      return peer && peer.id !== conversation.id && (row.restricted || include(peer))
    })
    const fork = forkId && sources.byRoot.get(forkId)?.root
    if (fork && include(fork)) rows.push({ conversationId: fork.id, updatedAt: fork.updatedAt, source: true })
    return rows
  }, [registered, sources, conversation, forkId])
  const changeIds = useMemo(() => new Set(relations.filter(row => !row.restricted && (row.activity === 'needs_attention' || hasUnreadMessage(row))).map(row => row.conversationId)), [relations])
  const broad = useActivity(sources, undefined, undefined, changeIds)
  const relatedIds = useMemo(() => new Set(relations.filter(row => !row.restricted).map(row => row.conversationId)), [relations])
  const completed = useMemo(() => new Map(relations.flatMap(row => row.completionSeq && row.completionSeq === sources.byRoot.get(row.conversationId)?.root.completionSeq
    ? [[row.conversationId, row.completionSeq] as const] : [])), [relations, sources.byRoot])
  const local = useActivity(sources, relatedIds, completed, changeIds)
  const activity = wide ? broad : local
  const store = useHelmxExternalStore()
  const right = store?.getNavSlice().rightTarget
  const primary = store?.getNavSlice().primaryTarget
  const [previewId, setPreviewId] = useState<number>()
  const preview = previewId === undefined ? undefined : sources.byRoot.get(previewId)?.root ?? store?.getConversationSummary(previewId)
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
  const { items, directoryIssue } = activity
  const project = wide ? activity.scope?.project : scope?.project
  const scopeKey = project ? conversationScopeKey(project.directory, project.group?.id) : !wide && sources.directories.length ? 'independent' : undefined
  const visibleRelations = useMemo(() => {
    if (!wide) return relations
    // Attach relations to the wide list without adding peers outside that list or pinning its source.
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
        registerChanges, actionsOutlet: actionsOutlet ?? undefined, outlets, cardActions, representedAsks, onNavigate: close } satisfies ConversationThreadsSlotProps} />}
    {directoryIssue?.status === 'error' && <EmptyState compact title={copy.directoryError} action={<Button size="sm" onClick={directoryIssue.retry}>{t('common.retry')}</Button>} />}
    {peerError && <EmptyState compact title={peerError} action={<Button size="sm" onClick={reload}>{t('common.retry')}</Button>} />}
    {(loading || directoryIssue?.status === 'loading' || page.loading) && !items.length && <LoadingState />}
    <RelatedConversations key={wide ? 'wide' : 'related'} items={items} scopeKey={scopeKey} currentId={wide ? undefined : conversation?.id}
      showEmpty={!directoryIssue && !loading && !peerError && !page.loading && !page.error} relations={visibleRelations} sources={sources} include={include}
      descendantCounts={descendantCounts} actions={{ attachActions, onLeave: close, onPreview: show, expanded, pinned, onExpand: setExpanded, attach }} />
    {page.error ? <EmptyState compact title={page.error} action={<Button size="sm" onClick={() => page.load(undefined, true)}>{t('common.retry')}</Button>} />
      : page.hasMore && <Button variant="inline" size="sm" pending={page.loading} onClick={() => page.load()}>
        {t('shell.overview.loadMore', { count: page.loadedCount, total: page.result?.counts.idle ?? 0 })}
      </Button>}
  </div>
  return <>
    <ModalDialog open sheet={mobile} onClose={close} title={title}
      titleExtra={conversation && <div className="assistant-changes-actions" ref={setActionsOutlet} />}>{body}</ModalDialog>
    {preview && <ConversationPreview conversationId={preview.id} title={preview.title || `#${preview.id}`} mobile={mobile} view="chat"
      onClose={navigating => { setPreviewId(undefined); if (navigating) close() }} />}
  </>
}

type Related = { ids: ReadonlySet<number>; completed: ReadonlyMap<number, number>; changeIds?: ReadonlySet<number> }
export function ChangesButton({ conversationId, related }: { conversationId?: number; related?: Related }) {
  const shared = useContext(ConversationActivityContext)
  return shared && shared.scope?.id === conversationId ? <Changes sources={shared} related={related} /> : <StandaloneChanges conversationId={conversationId} related={related} />
}

function StandaloneChanges({ conversationId, related }: { conversationId?: number; related?: Related }) {
  return <Changes sources={useConversationActivity(conversationId)} related={related} />
}

function Changes({ sources, related }: { sources: ConversationActivity; related?: Related }) {
  const conversationId = sources.scope?.id
  const live = useHelmxSelector(s => s.summaryById)
  const cold = useMemo(() => [...(related?.changeIds ?? [])].filter(id => !live.has(id) && id !== conversationId), [related, live, conversationId])
  const membership = useDirectoryMembers(sources.directories, sources.directoryIssue ? [] : cold)
  const { ids, changeIds } = useMemo(() => {
    const ids = new Set<number>()
    const changeIds = new Set<number>()
    const include = peerInScope(sources)
    const forkId = sources.scope?.conversation?.forkedFrom?.conversationId
    if (sources.scope?.conversation && !sources.directoryIssue) {
      for (const id of related?.ids ?? []) {
        const peer = sources.byRoot.get(id)?.root
        if (peer && include(peer)) ids.add(id)
      }
      // Look up only cold peers with changes, without downloading their histories or retaining all peers.
      if (!membership.pending && !membership.error) {
        const includeCold = peerInScope(sources, membership.directories)
        for (const id of cold) if (includeCold({ id })) changeIds.add(id)
      }
      for (const id of related?.changeIds ?? []) {
        const peer = sources.byRoot.get(id)?.root
        if (peer && include(peer)) changeIds.add(id)
      }
      const fork = forkId && sources.byRoot.get(forkId)?.root
      if (fork && include(fork)) ids.add(fork.id)
    }
    return { ids, changeIds }
  }, [sources, related, cold, membership.pending, membership.error, membership.directories])
  const local = !sources.global && !sources.scope?.project
  const activity = useActivity(sources, local ? ids : undefined, local ? related?.completed : undefined, changeIds)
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
    {open && <ChangesDialog key={conversationId} viewer={sources} close={() => setOpen(false)} />}
  </>
}
