import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ConversationRelation, ConversationTrackingDoc, ConversationThreadsSlotProps as Props } from '@helmx/protocol/browser'
import { isConversationArchived, PluginQueryState, useConversations, usePluginClientHost, usePluginContext, usePluginDocState } from '@helmx/plugin-client'
import { Button, EmptyState, LoadingState } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { TopicList } from '../topics.ts'
import type { ScopeDirectory } from '../discussion.ts'
import { useSharedQuery, type QueryRevision } from './dispatch-query.ts'
import { useText } from './model.ts'
import { branches, matchesAnchor, topicKey, workBranches, type Branch, type Directory, type Membership, type DiscussionTopic, type Requests } from './topic-model.ts'
import { relatedRows } from './related-work.ts'
import { pendingAsk } from './use-attention-target.ts'
import { BranchCard } from './topic-card.tsx'
import { BringBack } from './bring-back.tsx'
import { DispatchDialog } from './history.tsx'
import { WorkWarning } from './work-detail.tsx'
import type { WorkPage } from './work-model.ts'
import './topics.css'

type Context = Props & { revision: QueryRevision; members?: Membership }

export function TopicView(props: Props) {
  const host = usePluginClientHost()
  const authenticated = useSyncExternalStore(host.subscribeAuthenticated, host.getAuthenticated, host.getAuthenticated)
  const changes = usePluginDocState<CollaborationRevision>('revision')
  const binding = usePluginDocState<ScopeDirectory | null>('scope-directory')
  const { conversation, mode } = props
  const t = useText()
  useConversations()
  const current = host.getConversationSummary(conversation.id)
  const unavailable = !authenticated || current?.id !== conversation.id || current.parentConversationId !== undefined
  const issue = changes.status !== 'ready' ? changes : binding.status !== 'ready' ? binding : undefined
  let body: ReactNode
  if (unavailable) body = mode === 'changes' && <EmptyState compact title={t('Conversation unavailable', '会话不可用')} />
  else if (issue || !changes.data) body = issue && (mode === 'changes' || (mode === 'inline' && !props.entryIds && issue.error))
    ? <PluginQueryState query={issue} /> : null
  else {
    const context = { ...props, conversation: current, revision: changes.data }
    body = binding.data ? <Scoped key={current.id} {...context} binding={binding.data} /> : <Topics key={current.id} {...context} />
  }
  return body
}

function Scoped({ binding, ...props }: Context & { binding: ScopeDirectory }) {
  const directory = usePluginDocState<Directory>(binding.doc, binding.pluginId)
  const scopeId = directory.data?.byConversation[props.conversation.id]
  const revision = useMemo(() => ({ ...props.revision, directoryRevision: directory.data?.revision,
    generation: JSON.stringify([props.revision.generation, binding.pluginId, binding.doc, scopeId]),
  }), [props.revision, binding.pluginId, binding.doc, scopeId, directory.data?.revision])
  if (directory.status !== 'ready' || !directory.data) return props.mode === 'changes' || (props.mode === 'inline' && !props.entryIds && directory.error)
    ? <PluginQueryState query={directory} /> : null
  return <Topics {...props} members={{ pluginId: binding.pluginId, directory: directory.data }} revision={revision} />
}

function HeaderAnchors({ items, register, topics, registerRelated, id }: {
  id: number; items: Branch<DiscussionTopic>[]; topics: Branch[]; registerRelated: Props['registerRelated']; register: Props['registerAnchors']
}) {
  const projection = usePluginDocState<ConversationTrackingDoc>('tracking-index')
  const host = usePluginClientHost()
  const ids = JSON.stringify([...new Set(topics.filter(b => !b.restricted).map(b => b.peer.id))].sort((a, b) => a - b))
  const completions = JSON.stringify(projection.data?.completions?.[id]?.filter(([target, seq]) => {
    const worker = host.getConversationSummary(target)
    return worker?.unread && worker.completionSeq === seq && seq > 0 && !isConversationArchived(worker)
  }) ?? [])
  useEffect(() => registerRelated?.(JSON.parse(ids), JSON.parse(completions)), [registerRelated, ids, completions])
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

const limit = 100
function Topics(props: Context) {
  const { conversation, revision, mode, mobile, members, entryIds, callIds } = props
  const { id } = conversation
  const host = usePluginClientHost()
  const query = useSharedQuery<TopicList>('topics', { conversationId: id, preview: true }, revision)
  const anchored = mode === 'inline' && (entryIds !== undefined || callIds !== undefined)
  const include = (row: DiscussionTopic) => mode !== 'inline' || matchesAnchor(row, entryIds, callIds)
  const related = query.data?.topics.filter(row => row.sourceConversationId === id ? include(row) : !anchored) ?? []
  const topics = branches(related, id, members, host.getConversationSummary)
  const cards = topics.filter(b => !b.incoming)
  const editor = { ready: query.ready, refresh: query.retry, workReady: false, refreshWork: query.retry }
  if (anchored) return <Cards {...props} editor={editor} items={cards} />
  if (mode === 'header') {
    const group = members?.directory.groups.find(g => g.id === members.directory.byConversation[id])
    return <>
      <HeaderAnchors register={props.registerAnchors} items={cards} topics={topics} id={id} registerRelated={props.registerRelated} />
      {!group?.archived && <BringBack conversation={conversation} mobile={mobile} inbound={topics.filter(b => b.incoming)}
        group={group?.label} ready={query.ready} refresh={query.retry} />}
    </>
  }
  return <>
    {query.error && <PluginQueryState query={query} />}
    {mode === 'changes' ? <RelatedItems {...props} editor={editor} topics={topics} read={query} />
      : <Cards {...props} editor={editor} items={cards} />}
  </>
}

type WithEditor = Context & { editor: { workReady: boolean; refreshWork: () => void; ready: boolean; refresh: () => void } }

type RelatedProps = WithEditor & { topics: Branch<DiscussionTopic>[]; read: ReturnType<typeof useSharedQuery> }

// A pending request may resolve before the next ledger revision arrives.
function useRegisteredChanges(rows: ReturnType<typeof relatedRows>, register: Props['registerChanges']) {
  const host = usePluginClientHost()
  const ids = JSON.stringify([...new Set(rows.flatMap(({ change }) => change.work?.ask?.conversationId ?? []))])
  const subscribe = useCallback((notify: () => void) => {
    const release = (JSON.parse(ids) as number[]).map(id => host.subscribeConversationPendingAsks(id, notify))
    return () => release.forEach(off => off())
  }, [host, ids])
  const read = () => JSON.stringify(rows.map(({ change }): ConversationRelation => {
    const { work } = change
    if (!work?.ask || pendingAsk(host, work.ask.conversationId, work.ask.askId)) return change
    const { ask: _resolved, ...remaining } = work
    return { ...change, work: remaining }
  }))
  const signature = useSyncExternalStore(subscribe, read, read)
  useLayoutEffect(() => register?.(JSON.parse(signature)), [signature, register])
}

function RelatedItems({ topics, read, ...props }: RelatedProps) {
  const { conversation, revision, members } = props
  const t = useText()
  const host = usePluginClientHost()
  const requests = useSharedQuery<Requests>('dispatches', { sourceConversationId: conversation.id, limit }, revision)
  const outgoing = branches(requests.data?.dispatches.filter(d => d.sourceConversationId === conversation.id) ?? [], conversation.id, members, host.getConversationSummary)
  const query = useSharedQuery<WorkPage>('work', { conversationId: conversation.id, includeClosed: true, limit }, revision)
  const work = workBranches(query.data?.items ?? [], outgoing, conversation, members, host.getConversationSummary)
  const projection = usePluginDocState<ConversationTrackingDoc>('tracking-index')
  const { pluginId } = usePluginContext()
  const ready = read.ready && requests.ready && query.ready
  const rows = relatedRows(topics, work, conversation, pluginId, ready, host.getConversationSummary, projection.data?.work)
  const { registerChanges, actionsOutlet, outlets, onNavigate, representedAsks } = props
  const [history, setHistory] = useState(false)
  const counts = new Map<number, number>()
  for (const { branch: { peer } } of rows) counts.set(peer.id, (counts.get(peer.id) ?? 0) + 1)
  useRegisteredChanges(rows, registerChanges)
  const editor = { ...props.editor, workReady: ready, refreshWork() { query.retry(); requests.retry() } }
  return <>
    {actionsOutlet && createPortal(<Button size="sm" variant="ghost" icon="history" aria-haspopup="dialog" onClick={() => setHistory(true)}>
      {t('Work history', '工作记录')}
    </Button>, actionsOutlet)}
    {history && <DispatchDialog conversationId={conversation.id} related={query} mobile={props.mobile}
      close={() => setHistory(false)} onNavigate={onNavigate} />}
    {requests.error && <PluginQueryState query={requests} />}
    {query.error && <PluginQueryState query={query} />}
    {!query.data && !query.error && <LoadingState label={t('Loading…', '加载中…')} />}
    {query.data && <WorkWarning unavailable={query.data.unavailable} />}
    {rows.map(({ key, branch, change, live }) => <BranchCard key={key} {...branch} {...editor} mobile={props.mobile}
      change={{ outlet: outlets?.get(branch.peer.id), live, ask: change.work?.ask, completionSeq: change.completionSeq,
        shared: counts.get(branch.peer.id)! > 1, representedAsks, onNavigate }} conversation={conversation} revision={revision} />)}
  </>
}

function Cards({ items, conversation, revision, editor, mobile }: WithEditor & { items: Branch<DiscussionTopic>[] }) {
  if (!items.length) return null
  return <div className="collab-inline">
    {items.map(branch => <BranchCard key={topicKey(branch.relation)}
      {...branch} {...editor} mobile={mobile} conversation={conversation} revision={revision} />)}
  </div>
}
