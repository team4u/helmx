import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ConversationThreadsSlotProps as Props } from '@helmx/protocol/browser'
import { PluginQueryState, useConversationAttention, useConversations, usePluginClientHost, usePluginDocState } from '@helmx/plugin-client'
import { Button, EmptyState, HelmxIcon, LoadingState } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { TopicList } from '../topics.ts'
import type { ScopeDirectory } from '../discussion.ts'
import { useSharedQuery, type QueryRevision } from './dispatch-query.ts'
import { useText } from './model.ts'
import { branches, matchesAnchor, workBranches, type Request, type Branch, type Directory, type Membership, type Relation, type Requests } from './topic-model.ts'
import { branchKey, orderBranches, type MapOrder } from './topic-order.ts'
import { BranchCard } from './topic-card.tsx'
import { BringBack } from './bring-back.tsx'
import { WorkWarning } from './work-detail.tsx'
import type { WorkPage } from './work-model.ts'
import './topics.css'

type Context = Props & { revision: QueryRevision; members?: Membership }

function MapSurface({ mobile, onBack, children }: Props & { children: ReactNode }) {
  const t = useText()
  return <div className="collab-map" data-mobile={mobile || undefined} tabIndex={0} role="region" aria-label={t('Topic map', '工作脉络')}>
    <div className="collab-map-content">{children}
      <Button size="sm" icon="arrow-left" onClick={onBack}>{t('Back to conversation', '返回对话')}</Button>
    </div>
  </div>
}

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
  if (unavailable) body = mode === 'map' && <EmptyState compact title={t('Conversation unavailable', '会话不可用')} />
  else if (issue || !changes.data) body = issue && (mode === 'map' || (mode === 'inline' && !props.entryIds && issue.error))
    ? <PluginQueryState query={issue} /> : null
  else {
    const context = { ...props, conversation: current, revision: changes.data }
    body = binding.data ? <Scoped key={current.id} {...context} binding={binding.data} /> : <Topics key={current.id} {...context} />
  }
  return mode === 'map' ? <MapSurface {...props}>{body}</MapSurface> : body
}

function Scoped({ binding, ...props }: Context & { binding: ScopeDirectory }) {
  const directory = usePluginDocState<Directory>(binding.doc, binding.pluginId)
  const scopeId = directory.data?.byConversation[props.conversation.id]
  const revision = useMemo(() => ({ ...props.revision, directoryRevision: directory.data?.revision,
    generation: JSON.stringify([props.revision.generation, binding.pluginId, binding.doc, scopeId]),
  }), [props.revision, binding.pluginId, binding.doc, scopeId, directory.data?.revision])
  if (directory.status !== 'ready' || !directory.data) return props.mode === 'map' || (props.mode === 'inline' && !props.entryIds && directory.error)
    ? <PluginQueryState query={directory} /> : null
  return <Topics {...props} members={{ pluginId: binding.pluginId, directory: directory.data }} revision={revision} />
}

function HeaderAnchors({ items, register }: { items: Branch[]; register: Props['registerAnchors'] }) {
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
    && (mode === 'map' || (d.placement === 'inline' && include(d)))) ?? [], id, members, host.getConversationSummary)
  const cards = [...topics.filter(b => !b.incoming), ...outgoing]
  const editor = { workReady: requests.ready, refreshWork: requests.retry, ready: query.ready, monitorRequests: requests.ready && !!members, refresh: query.retry }
  if (anchored) return <Cards {...props} editor={editor} items={cards} />
  if (mode === 'header') {
    const group = members?.directory.groups.find(g => g.id === members.directory.byConversation[id])
    return <>
      <HeaderAnchors register={props.registerAnchors} items={cards} />
      {!group?.archived && <BringBack conversation={conversation} mobile={mobile} inbound={topics.filter(b => b.incoming)}
        group={group?.label} ready={query.ready} refresh={query.retry} />}
    </>
  }
  return <>
    {query.error && <PluginQueryState query={query} />}
    {requests.error && <PluginQueryState query={requests} />}
    {mode === 'map' ? <MapBranches {...props} editor={editor} topics={topics} outgoing={outgoing} reads={[query, requests]} />
      : <Cards {...props} editor={editor} items={cards} />}
  </>
}

type WithEditor = Context & { editor: { workReady: boolean; refreshWork: () => void; ready: boolean; monitorRequests: boolean; refresh: () => void } }

type MapProps = WithEditor & { topics: Branch[]; outgoing: Branch<Request>[]; reads: ReturnType<typeof useSharedQuery>[] }

function MapBranches({ topics, outgoing, reads, ...props }: MapProps) {
  const { conversation, revision, members } = props
  const t = useText()
  const host = usePluginClientHost()
  const query = useSharedQuery<WorkPage>('work', { conversationId: conversation.id, includeClosed: true, limit }, revision)
  const work = workBranches(query.data?.items ?? [], outgoing, conversation, members, host.getConversationSummary)
  const attention = useConversationAttention()
  const [order, setOrder] = useState<MapOrder>()
  const queries = [...reads, query]
  const ready = queries.every(q => q.ready)
  const complete = queries.every(q => q.data)
  const failed = queries.some(q => q.error)
  const items = [...topics, ...work]
  const view = order || ready ? orderBranches(items, attention, order) : undefined
  // A missing page during reconnect or retry is not evidence of a deleted relation.
  if (complete && view && (order || attention) && view.order !== order) setOrder(view.order)
  const toggle = complete && view?.toggle
  const hidden = view?.order.hidden.size ?? 0
  const returned = topics.filter(b => 'conclusion' in b.relation && b.relation.conclusion).length
  const requests = work.length
  const unavailable = query.data?.unavailable.length
  const editor = { ...props.editor, workReady: ready, monitorRequests: ready && !!members, refreshWork() { query.retry(); props.editor.refreshWork() } }
  return <>
    <div className="collab-root">
      <span><HelmxIcon name="git-branch" size={15} /> {t('Current conversation', '当前会话')} · <span className="mono">#{conversation.id}</span></span>
      <h2>{conversation.title || `#${conversation.id}`}</h2>
      {complete && !unavailable && items.length > 0 && <div className="tabular-nums">{[
        topics.length && t(`Related topics: ${topics.length}`, `${topics.length} 个关联话题`),
        returned && t(`Conclusions: ${returned}`, `已带回 ${returned} 条结论`),
        requests && t(`Work: ${requests}`, `${requests} 项工作`),
      ].filter(Boolean).join(' · ')}</div>}
    </div>
    {query.error && <PluginQueryState query={query} />}
    {!view && !failed && <LoadingState label={t('Loading…', '加载中…')} />}
    {query.data && <WorkWarning unavailable={query.data.unavailable} />}
    {ready && !unavailable && !items.length && <EmptyState compact title={t('No related topics or work', '暂无关联话题或工作')} />}
    <Cards {...props} editor={editor} items={view?.items ?? (failed ? items : [])} />
    {toggle && <Button size="sm" variant="ghost" className="collab-history tabular-nums" icon={hidden ? 'chevron-down' : 'chevron-up'}
      aria-expanded={!hidden} onClick={() => setOrder(toggle())}>
      {hidden ? t(`Show earlier results · ${hidden}`, `展开较早的结果 · ${hidden}`) : t('Hide earlier results', '收起较早的结果')}
    </Button>}
  </>
}

function Cards({ items, mode, conversation, onBack, revision, editor, mobile }: WithEditor & { items: Branch[] }) {
  if (!items.length) return null
  const map = mode === 'map'
  const columns = Math.min(items.length, 3)
  return <div className={map ? 'collab-tree' : 'collab-inline'} data-columns={columns}>
    {map && <svg className="collab-links" viewBox="0 0 900 82" preserveAspectRatio="none" aria-hidden="true">
      {Array.from({ length: columns }, (_, i) => {
        const x = (i + 0.5) * 900 / columns
        return <path key={i} d={`M450 10C450 53 ${x} 25 ${x} 82`} vectorEffect="non-scaling-stroke" />
      })}
      <circle cx="450" cy="9" r="5" />
    </svg>}
    {items.map(branch => <BranchCard key={branchKey(branch)}
      {...branch} {...editor} mobile={mobile} map={map} conversation={conversation} onBack={onBack} revision={revision} />)}
  </div>
}
