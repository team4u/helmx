import { useEffect, useState } from 'react'
import { PluginQueryState, usePluginQuery, useConversations, usePluginAction, usePluginContext } from '@helmx/plugin-client'
import type { ConversationSearchResponse, ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, ConfirmDialog, EmptyState, HelmxIcon, IconButton, KvGrid, List, ListRow, ModalDialog,
  MonoId, ScreenSection, SearchBox, Stack, StatusLight, formatTime,
} from '@helmx/ui'
import type { DispatchList } from '../dispatch-actions.ts'
import type { Project, ProjectActivity, ProjectActivityItem, ProjectDirectory } from '../contracts.ts'
import { useProjectLink, useText, type Text } from './project-model.ts'

const buckets = ['attention', 'running', 'tracking', 'recent', 'resolved'] as const
const bucketLabels = (t: Text) => ({
  attention: t('Needs attention', '待处理'), running: t('Running', '进行中'), tracking: t('Following', '跟进中'),
  recent: t('Recent', '最近'), resolved: t('Resolved', '已解决'),
})
const target = (id: number, entry?: number) => `conversation:${id}${entry ? `?entry=${entry}` : ''}`

function Pager({ offset, size, more, change }: { offset: number; size: number; more: boolean; change: (next: number) => void }) {
  const t = useText()
  if (!offset && !more) return null
  return <Stack direction="horizontal" justify="center" align="center">
    <IconButton size="sm" label={t('Previous page', '上一页')} icon="chevron-left" disabled={!offset} onClick={() => change(offset - size)} />
    <span className="tabular-nums">{offset / size + 1}</span>
    <IconButton size="sm" label={t('Next page', '下一页')} icon="chevron-right" disabled={!more} onClick={() => change(offset + size)} />
  </Stack>
}

export function ProjectHistory({ projectId, q, revision }: { projectId: string; q: string; revision: string }) {
  const t = useText()
  const openLink = useProjectLink()
  const [offset, setOffset] = useState(0)
  const limit = 30
  const search = usePluginQuery<ConversationSearchResponse>('search', { projectId, q, offset, limit }, { delay: 200, revision })
  if (!search.data) return <PluginQueryState query={search} />
  const { hits, hasMore } = search.data
  return <ScreenSection title={t('Project history', '项目历史')} count={hits.length} rule>
    {hits.length === 0 ? <EmptyState compact icon="search" title={t('No matching messages', '没有匹配的消息')} />
      : <List label={t('Search results', '搜索结果')}>{hits.map((hit, i) => <ListRow key={i}
        title={hit.title || `#${hit.conversationId}`} description={hit.snippet} meta={<span className="mono">#{hit.conversationId}</span>}
        leading={<HelmxIcon name="message-square" size={14} />} trailing={<HelmxIcon name="arrow-up-right" size={13} />}
        onSelect={() => openLink(target(hit.conversationId, hit.entryId))} />)}</List>}
    <Pager offset={offset} size={limit} more={hasMore} change={setOffset} />
  </ScreenSection>
}

export function AttachConversation({ project, directory, close, saved }: {
  project: Project; directory?: ProjectDirectory; close: () => void; saved: () => void
}) {
  const t = useText()
  const conversations = useConversations()
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(50)
  const [move, setMove] = useState<{ conversation: ConversationSummary; from: string }>()
  const action = usePluginAction({ onSuccess: saved })
  const rows = conversations.filter(c => c.parentConversationId === undefined && directory?.byConversation[c.id] !== project.id
    && `#${c.id} ${c.title} ${c.profileId} ${c.cwd}`.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const group = (id: string) => directory?.groups.find(g => g.id === id)?.label ?? id
  const attach = (conversationId: number, fromProjectId?: string) => void action.run('attach', {
    projectId: project.id, conversationId, ...(fromProjectId ? { fromProjectId } : {}),
  })
  const label = t('Link conversation', '关联已有会话')
  return <ModalDialog open fullscreenOnMobile closeWatcher={false} title={label} initialFocus="first-field" onClose={close} closeDisabled={action.pending}>
    <Stack gap="md">
      <SearchBox value={query} onChange={setQuery} ariaLabel={label} placeholder={t('Title, ID, profile or directory', '标题、编号、角色或目录')} />
      {action.error && <Callout tone="err">{action.error}</Callout>}
      {!rows.length ? <EmptyState compact title={t('No conversations to link', '没有可关联的会话')} />
        : <List density="compact" label={label}>{rows.slice(0, limit).map(c => {
          const from = directory?.byConversation[c.id]
          return <ListRow key={c.id} title={c.title || `#${c.id}`} meta={`#${c.id} · ${c.profileId}`} description={from ? group(from) : c.cwd}
            disabled={action.pending} onSelect={() => from ? setMove({ conversation: c, from }) : attach(c.id)} />
        })}</List>}
      {rows.length > limit && <Button size="sm" onClick={() => setLimit(limit + 50)}>{t('Show more', '显示更多')}</Button>}
    </Stack>
    {move && <ConfirmDialog open onOpenChange={open => { if (!open) setMove(undefined) }} title={t('Move conversation', '移动会话')}
      description={t(`Move #${move.conversation.id} from “${group(move.from)}” to “${project.name}”? All its messages will be searchable there.`, `将 #${move.conversation.id} 从「${group(move.from)}」移至「${project.name}」？新项目将能检索这段会话的全部历史。`)}
      confirmText={t('Move', '移动')} cancelText={t('Cancel', '取消')} onConfirm={() => { attach(move.conversation.id, move.from); setMove(undefined) }} />}
  </ModalDialog>
}

function DispatchHistory({ projectId, targetConversationId, revision, saved }: {
  projectId: string; targetConversationId: number; revision: string; saved: () => void
}) {
  const t = useText()
  const openLink = useProjectLink()
  const [offset, setOffset] = useState(0)
  const [closing, setClosing] = useState<string>()
  const action = usePluginAction({ onSuccess: saved })
  const limit = 10
  const history = usePluginQuery<DispatchList>('dispatches', { projectId, targetConversationId, limit, offset }, { revision })
  if (!history.data) return <PluginQueryState query={history} />
  if (!history.data.total) return null
  const labels = {
    preparing: t('Preparing', '准备中'), sending: t('Sending', '投递中'), failed: t('Failed', '投递失败'),
    pending: t('Awaiting report', '等待回报'), blocked: t('Blocked', '遇到阻塞'), result: t('Reported', '已回报'), closed: t('Closed', '已结束'),
  }
  const close = t('Close request', '结束委托')
  return <ScreenSection title={t('Requests', '委托记录')} count={history.data.total} rule>
    {action.error && <Callout tone="err">{action.error}</Callout>}
    <List density="compact" label={t('Requests', '委托记录')}>{history.data.dispatches.map(d => {
      const report = d.reports.at(-1)
      const pending = report?.delivery === 'pending'
      const status = pending ? t('Report delivery pending', '回报待投递') : labels[d.status]
      return <ListRow key={d.dispatchId} title={d.text} meta={status} description={d.error ?? report?.error ?? report?.summary}
        leading={<span className="mono">#{d.sourceConversationId}</span>} onSelect={() => openLink(target(d.sourceConversationId))}
        trailing={(d.status === 'pending' || d.status === 'blocked') && <Button size="xs" disabled={action.pending} onClick={() => setClosing(d.dispatchId)}>{close}</Button>} />
    })}</List>
    <Pager offset={offset} size={limit} more={offset + limit < history.data.total} change={setOffset} />
    <ConfirmDialog open={!!closing} title={close} confirmText={close} onOpenChange={open => { if (!open) setClosing(undefined) }}
      description={t('Stop waiting for a report and withdraw this request if still queued. Running work will continue.', '停止等待回报，并撤回仍在排队的委托。已经开始的工作会继续。')}
      onConfirm={() => { if (closing) void action.run('close_dispatch', { projectId, dispatchId: closing }); setClosing(undefined) }} />
  </ScreenSection>
}

function ConversationDialog({ project, item, compact, close, saved, revision }: {
  project: Project; item: ProjectActivityItem; compact: boolean; revision: string; close: () => void; saved: () => void
}) {
  const t = useText()
  const openLink = useProjectLink()
  const [detach, setDetach] = useState(false)
  const action = usePluginAction({ onSuccess: saved })
  const { conversation: c, membership, targetConversationId, report, executions } = item
  const main = project.mainConversationId === c.id
  const canEdit = project.archivedAt === undefined
  const ids = { projectId: project.id, conversationId: c.id }
  const jump = (address: string) => { close(); openLink(address) }
  const remove = t('Remove from project', '移出项目')
  const setMain = main ? t('Unset main conversation', '取消主会话') : project.mainConversationId
    ? t(`Replace main conversation #${project.mainConversationId}`, `替换主会话 #${project.mainConversationId}`) : t('Set as main conversation', '设为主会话')
  return <ModalDialog open fullscreenOnMobile closeWatcher={compact} title={c.title || `#${c.id}`} meta={<MonoId value={`#${c.id}`} />}
    titleExtra={<Badge>{bucketLabels(t)[item.bucket]}</Badge>} onClose={close} closeDisabled={action.pending}
    footer={<>
      {canEdit && <Button variant="danger" size="sm" disabled={action.pending} onClick={() => setDetach(true)}>{remove}</Button>}
      <div className="flex-1" />
      <Button size="sm" variant="primary" onClick={() => jump(target(c.id))}>{t('Open conversation', '打开原会话')}</Button>
    </>}>
    <Stack gap="md">
      {action.error && <Callout tone="err">{action.error}</Callout>}
      <KvGrid items={[
        { key: t('Profile', '角色'), value: c.profileId },
        { key: t('Directory', '目录'), value: <span className="mono">{[c.nodeId, c.cwd].filter(Boolean).join(' · ')}</span> },
        { key: t('Updated', '更新于'), value: formatTime(c.updatedAt) },
      ]} />
      {canEdit && <Stack direction="horizontal" wrap>
        <Button size="sm" icon="pin" disabled={action.pending} onClick={() => void action.run('set_main', { ...ids, conversationId: main ? null : c.id })}>{setMain}</Button>
        {membership.tracking !== 'open' && <Button size="sm" icon="bookmark-plus" disabled={action.pending} onClick={() => void action.run('track', { ...ids, tracking: 'open' })}>{t('Follow up', '跟进')}</Button>}
        {membership.tracking !== 'resolved' && <Button size="sm" icon="check" disabled={action.pending} onClick={() => void action.run('track', { ...ids, tracking: 'resolved' })}>{t('Resolve', '标为已解决')}</Button>}
        {membership.tracking && <Button size="sm" disabled={action.pending} onClick={() => void action.run('track', { ...ids, tracking: null })}>
          {membership.tracking === 'open' ? t('Stop following', '取消跟进') : t('Reopen', '取消已解决')}
        </Button>}
      </Stack>}
      {c.lastError && <Callout tone="err">{c.lastError}</Callout>}
      {(item.bucket === 'attention' || targetConversationId !== c.id) && <Button size="sm" onClick={() => jump(target(targetConversationId))}>
        {t(`Review #${targetConversationId}`, `前往处理 #${targetConversationId}`)}</Button>}
      {report && <Callout tone={report.kind === 'blocked' ? 'warn' : 'info'}>{report.summary} {report.entryId &&
        <Button variant="inline" size="xs" onClick={() => jump(target(c.id, report.entryId))}>{t('View source', '查看原文')}</Button>}</Callout>}
      <DispatchHistory projectId={project.id} targetConversationId={c.id} revision={revision} saved={saved} />
      {!!executions.length && <List density="compact" label={t('Executions', '执行详情')}>{executions.map(e => <ListRow key={`${e.kind}:${e.id}`}
        title={e.title} meta={e.kind} description={e.status} onSelect={e.target ? () => jump(e.target!) : undefined} />)}</List>}
    </Stack>
    <ConfirmDialog danger open={detach} onOpenChange={setDetach} title={remove} confirmText={t('Remove', '移出')} cancelText={t('Cancel', '取消')}
      description={t(`Remove #${c.id} from “${project.name}”? The conversation will be kept.`, `将 #${c.id} 移出「${project.name}」？会话会保留。`)}
      onConfirm={() => { setDetach(false); void action.run('detach', ids) }} />
  </ModalDialog>
}

function useInlineWorkbench(compact: boolean) {
  const [inline, setInline] = useState(false)
  useEffect(() => {
    if (!compact || !window.matchMedia) return
    // Match the host's inline right stage. A narrow workbench overlays the conversation.
    const query = '(min-width: 1024px)'
    const desktop = window.matchMedia(query)
    const update = () => setInline(window.matchMedia(query).matches)
    setInline(desktop.matches)
    desktop.addEventListener('change', update)
    return () => desktop.removeEventListener('change', update)
  }, [compact])
  return compact && inline
}

export function ProjectConversations({ project, directory, refresh, revision, currentId, selectedId, select }: {
  project: Project; directory?: ProjectDirectory; refresh: () => void; revision: string
  currentId?: number; selectedId?: number; select: (id?: number) => void
}) {
  const t = useText()
  const openLink = useProjectLink()
  const conversations = useConversations()
  const { openConversationInSplit } = usePluginContext()
  const compact = currentId !== undefined
  const inline = useInlineWorkbench(compact)
  const [offset, setOffset] = useState(0)
  const limit = 100
  const activity = usePluginQuery<ProjectActivity>('activity', { projectId: project.id, offset, limit }, { revision })
  const { data, retry } = activity
  // Runtime updates don't necessarily change project membership. Re-fetch server-owned buckets
  // on member or approval-target changes, without polling or refreshing for unrelated sessions.
  const targets = new Set(data?.items.flatMap(i => [i.conversation.id, i.targetConversationId]))
  const byId = new Map(conversations.map(c => [c.id, c]))
  const changes = conversations.filter(c => {
    const seen = new Set<number>()
    let current: ConversationSummary | undefined = c
    while (current && !seen.has(current.id)) {
      if (directory?.byConversation[current.id] === project.id || targets.has(current.id)) return true
      seen.add(current.id)
      current = current.parentConversationId === undefined ? undefined : byId.get(current.parentConversationId)
    }
    return false
  })
    .map(c => [c.id, c.updatedAt, c.stateChangeSeq, c.status, c.pendingAskCount].join(':')).sort().join(',')
  const [seen, setSeen] = useState(changes)
  useEffect(() => {
    if (seen === changes) return
    const timer = setTimeout(() => { setSeen(changes); retry() }, 200)
    return () => clearTimeout(timer)
  }, [changes, seen, retry])
  useEffect(() => { if (data && offset > 0 && offset >= data.total) setOffset(0) }, [data, offset])
  const labels = bucketLabels(t)
  const items = (data?.items ?? []).map(item => {
    const current = item.conversation
    const live = byId.get(current.id)
    if (live && (live.updatedAt > current.updatedAt || (live.updatedAt === current.updatedAt && live.stateChangeSeq > current.stateChangeSeq))) {
      return { ...item, conversation: live }
    }
    return item
  }).sort((a, b) => b.conversation.updatedAt - a.conversation.updatedAt)
  const selected = items.find(i => i.conversation.id === selectedId)
  const mainId = project.mainConversationId
  // The main conversation can be outside this page. Only show review and details from a real activity item.
  const row = (id: number, item?: ProjectActivityItem) => {
    const c = item?.conversation ?? byId.get(id)
    const reviewId = item?.bucket === 'attention' ? item.targetConversationId : undefined
    const approval = reviewId && (byId.get(reviewId)?.pendingAskCount ?? c?.pendingAskCount ?? 0) > 0
    return <ListRow key={id} data-conversation-id={id} selected={currentId === id}
      leading={project.mainConversationId === id && <Badge tone="accent">{t('Main', '主会话')}</Badge>}
      title={c?.title || `#${id}`}
      meta={!compact && c && <span className="tabular-nums">#{id} · {c.profileId} · {formatTime(c.updatedAt)}</span>}
      description={c?.lastError || c?.doing || item?.report?.summary || item?.executions[0]?.title}
      onSelect={() => openLink(target(id))}
      trailing={<>
        {reviewId && <Button size="xs" onClick={() => openLink(target(reviewId))}>
          {approval ? t('Review approval', '前往审批') : t('Review', '前往处理')}
        </Button>}
        {inline && id !== currentId && <IconButton size="xs" icon="panel-right" label={t(`Open #${id} in split view`, `分屏对照 #${id}`)}
          onClick={() => openConversationInSplit(id)} />}
        {item && <IconButton size="xs" icon="info" label={t(`Conversation details #${id}`, `会话详情 #${id}`)} onClick={() => select(id)} />}
      </>}
      status={c && <StatusLight status={c.status} label={item && labels[item.bucket]} />} />
  }
  return <Stack gap={compact ? 'sm' : 'md'}>
    {mainId && <List density="compact" label={t('Main conversation', '主会话')}>
      {row(mainId, items.find(i => i.conversation.id === mainId))}
    </List>}
    {!data ? <PluginQueryState query={activity} /> : <>
      {!!data.unavailable.length && <Callout tone="warn">{t('Unavailable', '暂不可用')} · {data.unavailable.join(', ')} <Button variant="inline" size="xs" onClick={retry}>{t('Retry', '重试')}</Button></Callout>}
      {!data.total && <EmptyState compact icon="message-square" title={t('No conversations yet', '还没有会话')}
        hint={project.archivedAt === undefined ? t('Start a conversation or link an existing one.', '新建会话或关联已有会话。') : undefined} />}
      {buckets.map(bucket => {
        const rows = items.filter(i => i.conversation.id !== mainId && i.bucket === bucket)
        if (!rows.length) return null
        return <ScreenSection key={bucket} collapsible rule title={labels[bucket]} count={rows.length}
          defaultOpen={!compact || bucket !== 'resolved' || rows.some(i => i.conversation.id === currentId)}>
          <List density={compact ? 'compact' : 'default'} label={labels[bucket]}>{rows.map(i => row(i.conversation.id, i))}</List>
        </ScreenSection>
      })}
      <Pager offset={offset} size={limit} more={offset + limit < data.total} change={setOffset} />
    </>}
    {selected && <ConversationDialog key={selected.conversation.id} project={project} item={selected} revision={revision} compact={compact} close={() => select()}
      saved={() => { select(); retry(); refresh() }} />}
  </Stack>
}
