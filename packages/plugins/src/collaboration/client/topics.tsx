import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ConversationRelation, ConversationTrackingDoc, ConversationThreadsSlotProps as Props } from '@helmx/protocol/browser'
import { isConversationArchived, PluginQueryState, useDirectoryMembership, useConversationSummaries, usePluginClientHost, usePluginContext, usePluginDocState } from '@helmx/plugin-client'
import { Button, EmptyState, LoadingState } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { TopicList } from '../topics.ts'
import type { ScopeDirectory } from '../discussion.ts'
import { useSharedQuery, type QueryRevision } from './work-query.ts'
import { useConversationPaths, useText } from './model.ts'
import { branches, matchesAnchor, topicKey, workBranches, type Branch, type Directory, type Membership, type DiscussionTopic } from './topic-model.ts'
import { groupAssignments, relatedRows } from './related-work.ts'
import { pendingAsk } from './use-attention-target.ts'
import { BranchCard } from './topic-card.tsx'
import { BringBack } from './bring-back.tsx'
import { WorkHistoryDialog } from './history.tsx'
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
    body = binding.data ? <Scoped key={current.id} {...context} binding={binding.data} /> : <Topics key={current.id} {...context} />
  }
  return body
}

function Scoped({ binding, ...props }: Context & { binding: ScopeDirectory }) {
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

function HeaderAnchors({ items, register, topics, registerRelated, id }: {
  id: number; items: Branch<DiscussionTopic>[]; topics: Branch[]; registerRelated: Props['registerRelated']; register: Props['registerAnchors']
}) {
  const projection = usePluginDocState<ConversationTrackingDoc>('tracking-index')
  const receipts = projection.data?.completions?.[id] ?? []
  const { byId } = useConversationSummaries(receipts.map(([target]) => target))
  const ids = JSON.stringify([...new Set(topics.filter(b => !b.restricted).map(b => b.peer.id))].sort((a, b) => a - b))
  const completions = JSON.stringify(receipts.filter(([target, seq]) => {
    const worker = byId.get(target)?.summary
    return worker?.unread && worker.completionSeq === seq && seq > 0 && !isConversationArchived(worker)
  }))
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
  const query = useSharedQuery<TopicList>('topics', { conversationId: id, preview: true }, revision)
  const anchored = mode === 'inline' && (entryIds !== undefined || callIds !== undefined)
  const include = (row: DiscussionTopic) => mode !== 'inline' || matchesAnchor(row, entryIds, callIds)
  const related = query.data?.topics.filter(row => row.sourceConversationId === id ? include(row) : !anchored) ?? []
  const { byId } = useConversationSummaries(related.map(row => row.sourceConversationId === id ? row.targetConversationId : row.sourceConversationId))
  const membership = useDirectoryMembership(members?.pluginId, members?.doc, members?.directory,
    [id, ...related.flatMap(row => [row.sourceConversationId, row.targetConversationId])])
  const topics = branches(related, id, members && { ...members, get: membership.get }, peer => peer === id ? conversation : byId.get(peer)?.summary)
  const cards = topics.filter(b => !b.incoming)
  const editor = { ready: query.ready, refresh: query.retry, workReady: false, refreshWork: query.retry }
  if (anchored) return <Cards {...props} editor={editor} items={cards} />
  if (mode === 'header') {
    const group = members?.directory.groups.find(g => g.id === members.get(id))
    return <>
      <HeaderAnchors register={props.registerAnchors} items={cards} topics={topics} id={id} registerRelated={props.registerRelated} />
      {!group?.archived && <BringBack conversation={conversation} mobile={mobile} inbound={topics.filter(b => b.incoming)}
        group={group?.label} ready={query.ready} refresh={query.retry} />}
    </>
  }
  return <>
    {query.error && <PluginQueryState query={query} />}
    {(membership.error || membership.pending) && <PluginQueryState query={membership} />}
    {mode === 'changes' ? <RelatedItems {...props} editor={editor} topics={topics} read={query} />
      : <Cards {...props} editor={editor} items={cards} />}
  </>
}

type WithEditor = Context & { editor: { workReady: boolean; refreshWork: () => void; ready: boolean; refresh: () => void } }

type RelatedProps = WithEditor & { topics: Branch<DiscussionTopic>[]; read: ReturnType<typeof useSharedQuery> }

// A pending request may resolve before the next ledger revision arrives.
function useRegisteredChanges(rows: ReturnType<typeof relatedRows>, register: Props['registerChanges'], current: number) {
  const host = usePluginClientHost()
  const { discussions, assignments } = rows
  const ids = JSON.stringify([...new Set(assignments.flatMap(({ change }) => change.work?.ask?.conversationId ?? []))])
  const subscribe = useCallback((notify: () => void) => {
    const release = (JSON.parse(ids) as number[]).map(id => host.subscribeConversationPendingAsks(id, notify))
    return () => release.forEach(off => off())
  }, [host, ids])
  const refs = assignments.flatMap(({ key, change }) => change.work.ask ? [{ key, ...change.work.ask }] : [])
  const read = () => JSON.stringify(refs.flatMap(({ key, conversationId, askId }) => pendingAsk(host, conversationId, askId) ? [key] : []))
  const pending = new Set<string>(JSON.parse(useSyncExternalStore(subscribe, read, read)))
  const changes: ConversationRelation[] = discussions.map(row => row.change)
  for (const { key, change } of assignments) {
    if (!pending.has(key)) change.work.ask = undefined
    changes.push(change)
  }
  const signature = JSON.stringify(changes)
  useLayoutEffect(() => register?.(JSON.parse(signature)), [signature, register])
  return groupAssignments(assignments, current)
}

function RelatedItems({ topics, read, ...props }: RelatedProps) {
  const { conversation, revision, members } = props
  const t = useText()
  const query = useSharedQuery<WorkPage>('work', { conversationId: conversation.id, includeClosed: true, limit }, revision)
  const items = query.data?.items ?? []
  const { byId } = useConversationSummaries(items.flatMap(({ sourceConversationId, targetConversationId, local }) =>
    conversation.id === targetConversationId && !local ? [sourceConversationId] : [targetConversationId]).filter(id => id !== conversation.id))
  const getPeer = (id: number) => id === conversation.id ? conversation : byId.get(id)?.summary
  const membership = useDirectoryMembership(members?.pluginId, members?.doc, members?.directory,
    [conversation.id, ...items.flatMap(item => [item.sourceConversationId, item.targetConversationId, ...(item.ownerConversationId ? [item.ownerConversationId] : [])])])
  const work = workBranches(items, conversation, members && { ...members, get: membership.get }, getPeer)
  const paths = useConversationPaths(work.flatMap(({ work, incoming, peer }) => {
    const worker = incoming ? conversation : peer
    return work.phase === 'waiting' && work.ask && worker.id === work.targetConversationId ? [{ id: work.ask.conversationId, root: worker.id }] : []
  }))
  const projection = usePluginDocState<ConversationTrackingDoc>('tracking-index')
  const { pluginId } = usePluginContext()
  const ready = read.ready && query.ready
  const rows = relatedRows(topics, work, conversation, pluginId, ready, id => paths.byId.get(id)?.summary ?? getPeer(id), projection.data?.work)
  const { registerChanges, actionsOutlet, outlets, cardActions, resolvedCards, onNavigate, representedAsks } = props
  const [history, setHistory] = useState<{ id: number; transfers: boolean } | 'all'>()
  const groups = useRegisteredChanges(rows, registerChanges, conversation.id)
  const [preview, setPreview] = useState<string>()
  // Keep a mounted preview on the selected work when a newer request takes over the card.
  const visible = rows.assignments.filter(({ key, branch }) => key === preview || groups.get(branch.peer.id)?.row.key === key)
  const editor = { ...props.editor, workReady: ready, refreshWork: query.retry }
  const selected = typeof history === 'object' ? groups.get(history.id) : undefined
  const transfers = typeof history === 'object' && history.transfers
  return <>
    {actionsOutlet && createPortal(<Button size="sm" variant="ghost" icon="history" aria-haspopup="dialog" onClick={() => setHistory('all')}>
      {t('Work history', '工作记录')}
    </Button>, actionsOutlet)}
    {(history === 'all' || selected) && <WorkHistoryDialog conversationId={conversation.id} related={query} mobile={props.mobile}
      revision={revision} peer={selected && { id: selected.row.branch.peer.id, items: transfers ? selected.transfers : selected.items, transfers, unread: selected.unread }}
      close={() => setHistory(undefined)} onNavigate={onNavigate} />}
    {query.error && <PluginQueryState query={query} />}
    {(membership.error || membership.pending) && <PluginQueryState query={membership} />}
    {!query.data && !query.error && <LoadingState label={t('Loading…', '加载中…')} />}
    {query.data && <WorkWarning unavailable={query.data.unavailable} />}
    {rows.discussions.map(({ branch, key }) => <BranchCard key={key} {...branch} {...editor} mobile={props.mobile}
      change={{ outlet: outlets?.get(branch.peer.id), onNavigate }} conversation={conversation} revision={revision} />)}
    {visible.map(({ key, branch, change, live }) => {
      const id = branch.peer.id
      const group = groups.get(id)!
      const highlighted = group.row.key === key
      return <BranchCard key={key} {...branch} {...editor} mobile={props.mobile} conversation={conversation} revision={revision}
        change={{ outlet: highlighted ? outlets?.get(id) : undefined, cardAction: highlighted ? cardActions?.get(id) : undefined,
          live, resolved: resolvedCards?.has(id), ask: change.work.ask, completionSeq: change.completionSeq,
          total: group.items.length, transfers: group.transfers.length, urgent: group.urgent, transferUrgent: group.transferUrgent, showAll: transfers => setHistory({ id, transfers }), setPreview, representedAsks, onNavigate }} />
    })}
  </>
}

function Cards({ items, conversation, revision, editor, mobile }: WithEditor & { items: Branch<DiscussionTopic>[] }) {
  if (!items.length) return null
  return <div className="collab-inline">
    {items.map(branch => <BranchCard key={topicKey(branch.relation)}
      {...branch} {...editor} mobile={mobile} conversation={conversation} revision={revision} />)}
  </div>
}
