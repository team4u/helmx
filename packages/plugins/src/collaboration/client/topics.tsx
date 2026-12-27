import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { ConversationThreadsSlotProps as Props } from '@helmx/protocol/browser'
import { PluginQueryState, useConversationAttention, useConversations, usePluginClientHost, usePluginContext, usePluginDocState } from '@helmx/plugin-client'
import { EmptyState, LoadingState } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { TopicList } from '../topics.ts'
import type { ScopeDirectory } from '../discussion.ts'
import { useSharedQuery, type QueryRevision } from './dispatch-query.ts'
import { useText } from './model.ts'
import { branches, matchesAnchor, workBranches, type Request, type Branch, type Directory, type Membership, type Relation, type Requests } from './topic-model.ts'
import { branchKey, classify } from './topic-order.ts'
import { BranchCard } from './topic-card.tsx'
import { BringBack } from './bring-back.tsx'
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

function HeaderAnchors({ items, register, topics, outgoing, registerRelated }: { outgoing: Branch<Request>[]; items: Branch[]; topics: Branch[]; registerRelated: Props['registerRelated']; register: Props['registerAnchors'] }) {
  const ids = JSON.stringify(topics.filter(b => !b.project).map(b => b.peer.id).sort((a, b) => a - b))
  const completions = JSON.stringify(outgoing.flatMap(({ relation, peer }) => relation.phase === 'completed' && peer.unread &&
    relation.completionSeq && relation.completionSeq === peer.completionSeq ? [[peer.id, relation.completionSeq]] : []))
  useEffect(() => registerRelated?.(JSON.parse(ids), JSON.parse(completions)), [registerRelated, ids, completions])
  const entryIds = new Set<number>(), callIds = new Set<string>()
  for (const { relation } of items) {
    if ('sourceCallId' in relation && relation.sourceCallId) callIds.add(relation.sourceCallId)
    if ('sourceEntryId' in relation && relation.sourceEntryId) entryIds.add(relation.sourceEntryId)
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
  const requests = useSharedQuery<Requests>('dispatches', { sourceConversationId: id, limit }, revision)
  const anchored = mode === 'inline' && (entryIds !== undefined || callIds !== undefined)
  const include = (row: Relation) => mode !== 'inline' || matchesAnchor(row, entryIds, callIds)
  const related = query.data?.topics.filter(row => row.sourceConversationId === id ? include(row) : !anchored) ?? []
  const topics = branches(related, id, members, host.getConversationSummary)
  const outgoing = branches(requests.data?.dispatches.filter(d => d.sourceConversationId === id
    && (mode !== 'inline' || (d.placement === 'inline' && include(d)))) ?? [], id, members, host.getConversationSummary)
  const cards = [...topics.filter(b => !b.incoming), ...outgoing.filter(b => b.relation.placement === 'inline')]
  const editor = { workReady: requests.ready, refreshWork: requests.retry, ready: query.ready, monitorRequests: requests.ready && !!members, refresh: query.retry }
  if (anchored) return <Cards {...props} editor={editor} items={cards} />
  if (mode === 'header') {
    const group = members?.directory.groups.find(g => g.id === members.directory.byConversation[id])
    return <>
      <HeaderAnchors register={props.registerAnchors} items={cards} topics={topics} outgoing={outgoing} registerRelated={props.registerRelated} />
      {!group?.archived && <BringBack conversation={conversation} mobile={mobile} inbound={topics.filter(b => b.incoming)}
        group={group?.label} ready={query.ready} refresh={query.retry} />}
    </>
  }
  return <>
    {query.error && <PluginQueryState query={query} />}
    {requests.error && <PluginQueryState query={requests} />}
    {mode === 'changes' ? <RelatedItems {...props} editor={editor} topics={topics} outgoing={outgoing} reads={[query, requests]} />
      : <Cards {...props} editor={editor} items={cards} />}
  </>
}

type WithEditor = Context & { editor: { workReady: boolean; refreshWork: () => void; ready: boolean; monitorRequests: boolean; refresh: () => void } }

type RelatedProps = WithEditor & { topics: Branch[]; outgoing: Branch<Request>[]; reads: ReturnType<typeof useSharedQuery>[] }

function RelatedItems({ topics, outgoing, reads, ...props }: RelatedProps) {
  const { conversation, revision, members } = props
  const t = useText()
  const host = usePluginClientHost()
  const query = useSharedQuery<WorkPage>('work', { conversationId: conversation.id, includeClosed: true, limit }, revision)
  const work = workBranches(query.data?.items ?? [], outgoing, conversation, members, host.getConversationSummary)
  const attention = useConversationAttention()
  const { pluginId } = usePluginContext()
  const ready = reads.every(q => q.ready) && query.ready
  const rows = [...topics, ...work].map(branch => classify(branch, attention, conversation))
  const { registerChanges, outlets, onNavigate } = props
  // Re-register only when relation metadata changes, never on outlet mounts or token updates.
  const signature = JSON.stringify(rows.map(({ branch, tracking, time, signal }) => ({
    conversationId: branch.peer.id, tracking, signal, updatedAt: time,
    work: branch.work && { pluginId, trackingDoc: 'tracking-index', workId: branch.work.workId },
    completionSeq: signal === 'done' && branch.work ? branch.work.completionSeq : undefined,
  })))
  useLayoutEffect(() => registerChanges?.(JSON.parse(signature)), [signature, registerChanges])
  const editor = { ...props.editor, workReady: ready, monitorRequests: ready && !!members, refreshWork() { query.retry(); props.editor.refreshWork() } }
  return <>
    {query.error && <PluginQueryState query={query} />}
    {!query.data && !query.error && <LoadingState label={t('Loading…', '加载中…')} />}
    {query.data && <WorkWarning unavailable={query.data.unavailable} />}
    {rows.map(({ key, branch, signal }) => <BranchCard key={key} {...branch} {...editor} mobile={props.mobile}
      change={{ outlet: outlets?.get(branch.peer.id), signal, onNavigate }} conversation={conversation} revision={revision} />)}
  </>
}

function Cards({ items, conversation, revision, editor, mobile }: WithEditor & { items: Branch[] }) {
  if (!items.length) return null
  return <div className="collab-inline">
    {items.map(branch => <BranchCard key={branchKey(branch)}
      {...branch} {...editor} mobile={mobile} conversation={conversation} revision={revision} />)}
  </div>
}
