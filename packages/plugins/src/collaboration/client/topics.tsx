import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ConversationRelation, ConversationThreadsSlotProps as Props } from '@helmx/protocol/browser'
import { PluginQueryState, useDirectoryMembership, useConversationSummaries, usePluginClientHost, usePluginDocState } from '@helmx/plugin-client'
import { Button, EmptyState, ModalDialog } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { TopicList } from '../topics.ts'
import type { ScopeDirectory } from '../discussion.ts'
import { useSharedQuery, type QueryRevision } from './shared-query.ts'
import { useText } from './model.ts'
import { branches, matchesAnchor, topicKey, type Branch, type Directory, type Membership, type DiscussionTopic } from './topic-model.ts'
import { BranchCard } from './topic-card.tsx'
import { BringBack } from './bring-back.tsx'
import { MessageHistory } from './history.tsx'
import { RequestList } from './requests.tsx'
import './topics.css'

type Context = Props & { revision: QueryRevision; members: Membership }

export function TopicView(props: Props) {
  const host = usePluginClientHost()
  const authenticated = useSyncExternalStore(host.subscribeAuthenticated, host.getAuthenticated, host.getAuthenticated)
  const changes = usePluginDocState<CollaborationRevision>('revision')
  const binding = usePluginDocState<ScopeDirectory | null>('scope-directory')
  const { conversation, mode } = props
  const t = useText()
  const summaries = useConversationSummaries(authenticated ? [conversation.id] : [])
  const state = summaries.byId.get(conversation.id)
  const current = state?.summary
  const unavailable = !authenticated || state?.missing || (current && (current.id !== conversation.id || current.parentConversationId !== undefined))
  const issue = changes.status !== 'ready' ? changes : binding.status !== 'ready' ? binding : undefined
  let body: ReactNode
  if (unavailable) body = mode === 'changes' && <EmptyState compact title={t('Conversation unavailable', '会话不可用')} />
  else if (!current) body = (mode === 'changes' || (mode === 'inline' && !props.entryIds && state?.loadError))
    && <PluginQueryState query={{ error: state?.loadError, retry: summaries.reload }} />
  else if (issue || !changes.data) body = issue && (mode === 'changes' || (mode === 'inline' && !props.entryIds && issue.error))
    ? <PluginQueryState query={issue} /> : null
  else {
    const context = { ...props, conversation: current, revision: changes.data }
    body = binding.data ? <Scoped key={current.id} {...context} binding={binding.data} /> : mode === 'changes' && <EmptyState compact title={t('Project unavailable', '项目不可用')} />
  }
  return body
}

function Scoped({ binding, ...props }: Omit<Context, 'members'> & { binding: ScopeDirectory }) {
  const directory = usePluginDocState<Directory>(binding.doc, binding.pluginId)
  const membership = useDirectoryMembership(binding.pluginId, binding.doc, directory.status === 'ready' ? directory.data : undefined, [props.conversation.id])
  const scopeId = membership.get(props.conversation.id)
  const revision = useMemo(() => ({ ...props.revision, directoryRevision: directory.data?.revision,
    generation: JSON.stringify([props.revision.generation, binding.pluginId, binding.doc, scopeId]),
  }), [props.revision, binding.pluginId, binding.doc, scopeId, directory.data?.revision])
  if (directory.status !== 'ready' || !directory.data) return props.mode === 'changes' || (props.mode === 'inline' && !props.entryIds && directory.error)
    ? <PluginQueryState query={directory} /> : null
  if (scopeId === undefined) return props.mode === 'changes' || (props.mode === 'inline' && !props.entryIds && membership.error)
    ? <PluginQueryState query={membership} /> : null
  return <Topics {...props} members={{ ...binding, directory: directory.data, get: membership.get }} revision={revision} />
}

function HeaderAnchors({ items, register, topics, registerRelated, id, revision }: {
  id: number; revision: QueryRevision; items: Branch<DiscussionTopic>[]; topics: Branch[]; registerRelated: Props['registerRelated']; register: Props['registerAnchors']
}) {
  const query = useSharedQuery<{ items: ConversationRelation[] }>('relations', { conversationId: id }, revision)
  const peers = query.error ? [] : query.data?.items.filter(row => !row.restricted) ?? []
  const ids = JSON.stringify([...new Set([...topics.filter(b => !b.restricted).map(b => b.peer.id),
    ...peers.map(row => row.conversationId)])].sort((a, b) => a - b))
  const changes = JSON.stringify(peers.filter(row => row.activity === 'needs_attention').map(row => row.conversationId))
  useEffect(() => registerRelated?.(JSON.parse(ids), [], JSON.parse(changes)), [registerRelated, ids, changes])
  const entryIds = new Set<number>(), callIds = new Set<string>()
  for (const { relation } of items) {
    if (relation.sourceCallId) callIds.add(relation.sourceCallId)
    if (relation.sourceEntryId) entryIds.add(relation.sourceEntryId)
  }
  const key = entryIds.size || callIds.size ? JSON.stringify({ entryIds: [...entryIds].sort((a, b) => a - b), callIds: [...callIds].sort() }) : ''
  useEffect(() => {
    if (register && key) return register(JSON.parse(key))
  }, [register, key])
  return null
}

function Topics(props: Context) {
  const { conversation, revision, mode, mobile, members, entryIds, callIds } = props
  const { id } = conversation
  const query = useSharedQuery<TopicList>('topics', { conversationId: id, preview: true }, revision)
  const anchored = mode === 'inline' && (entryIds !== undefined || callIds !== undefined)
  const include = (row: DiscussionTopic) => mode !== 'inline' || matchesAnchor(row, entryIds, callIds)
  const related = query.data?.topics.filter(row => row.sourceConversationId === id ? include(row) : !anchored) ?? []
  const { byId } = useConversationSummaries(related.map(row => row.sourceConversationId === id ? row.targetConversationId : row.sourceConversationId))
  const membership = useDirectoryMembership(members.pluginId, members.doc, members.directory,
    [id, ...related.flatMap(row => [row.sourceConversationId, row.targetConversationId])])
  const topics = branches(related, id, { ...members, get: membership.get }, peer => peer === id ? conversation : byId.get(peer)?.summary)
  const cards = topics.filter(b => !b.incoming)
  const editor = { ready: query.ready, refresh: query.retry }
  if (anchored) return <Cards {...props} editor={editor} items={cards} />
  if (mode === 'header') {
    const group = members.directory.groups.find(g => g.id === members.get(id))
    return <>
      <HeaderAnchors revision={revision} register={props.registerAnchors} items={cards} topics={topics} id={id} registerRelated={props.registerRelated} />
      {!group?.archived && <BringBack conversation={conversation} mobile={mobile} inbound={topics.filter(b => b.incoming)}
        group={group?.label} ready={query.ready} refresh={query.retry} />}
    </>
  }
  return <>
    {query.error && <PluginQueryState query={query} />}
    {(membership.error || membership.pending) && <PluginQueryState query={membership} />}
    {mode === 'changes' ? <RelatedItems {...props} editor={editor} topics={topics} />
      : <Cards {...props} editor={editor} items={cards} />}
  </>
}

type WithEditor = Context & { editor: { ready: boolean; refresh: () => void } }

function RelatedItems({ topics, conversation, revision, editor, mobile, registerChanges, actionsOutlet, outlets, onNavigate }: WithEditor & { topics: Branch[] }) {
  const t = useText()
  const [history, showHistory] = useState<true | string>()
  // Cards remount while changing groups or refreshing the relation snapshot.
  const [pages, setPages] = useState<ReadonlyMap<number, number>>(new Map())
  const pageFor = (id: number, page?: number) => setPages(previous => {
    const next = new Map(previous)
    if (page === undefined) next.delete(id)
    else next.set(id, page)
    return next
  })
  const close = () => showHistory(undefined)
  const query = useSharedQuery<{ items: ConversationRelation[] }>('relations', { conversationId: conversation.id }, revision)
  const rows = new Map<number, ConversationRelation>()
  for (const { peer, relation, restricted, incoming } of topics) {
    rows.set(peer.id, { conversationId: peer.id, source: incoming || undefined, restricted, updatedAt: relation.conclusion?.createdAt ?? relation.createdAt })
  }
  for (const item of query.error ? [] : query.data?.items ?? []) {
    const existing = rows.get(item.conversationId)
    rows.set(item.conversationId, existing ? { ...item, source: existing.source || item.source, restricted: existing.restricted || item.restricted,
      updatedAt: Math.max(existing.updatedAt, item.updatedAt) } : item)
  }
  const signature = JSON.stringify([...rows.values()])
  useLayoutEffect(() => registerChanges?.(JSON.parse(signature)), [registerChanges, signature])
  return <>
    <PluginQueryState query={query} />
    {actionsOutlet && createPortal(<Button size="sm" variant="ghost" icon="history" onClick={() => showHistory(true)}>{t('History', '历史记录')}</Button>, actionsOutlet)}
    {history && <ModalDialog open sheet={mobile} allowFullscreen title={t('Conversation history', '关联历史')} onClose={close}>
      <MessageHistory targetConversationId={conversation.id} initialId={history === true ? undefined : history} close={close} />
    </ModalDialog>}
    {outlets && Array.from(outlets, ([id, outlet]) => {
      const peer = rows.get(id)
      return peer?.requestCount && !peer.restricted ? <RequestList key={id} actor={conversation.id} peer={peer} outlet={outlet} revision={revision}
        onNavigate={onNavigate} page={pages.get(id)} setPage={page => pageFor(id, page)} select={showHistory} /> : null
    })}
    {topics.map(branch => <BranchCard key={topicKey(branch.relation)} {...branch} {...editor} conversation={conversation} mobile={mobile}
      outlet={outlets?.get(branch.peer.id)} inline={false} revision={revision} />)}
  </>
}

function Cards({ items, conversation, revision, editor, mobile }: WithEditor & { items: Branch<DiscussionTopic>[] }) {
  if (!items.length) return null
  return <div className="collab-inline">
    {items.map(branch => <BranchCard key={topicKey(branch.relation)}
      {...branch} {...editor} mobile={mobile} conversation={conversation} revision={revision} />)}
  </div>
}
