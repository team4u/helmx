import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { PluginQueryState, usePluginDoc, usePluginQuery, useConversation, useConversations, usePluginAction, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import type { AskSpec, ConversationSearchResponse, ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, ConfirmDialog, EmptyState, HelmxIcon, IconButton, KvGrid, List, ListRow, ModalDialog,
  MonoId, ScreenSection, SearchBox, Stack, StatusLight, formatTime,
} from '@helmx/ui'
import type { DispatchList } from '../dispatch-actions.ts'
import type { Project, ProjectActivity, ProjectActivityItem, ProjectDirectory } from '../contracts.ts'
import { questionLabel, useProjectLink, useText, type Text } from './project-model.ts'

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

type ConversationLink = (target: string) => void

export function ProjectHistory({ projectId, q, revision, openConversation }: {
  projectId: string; q: string; revision: string; openConversation?: ConversationLink
}) {
  const t = useText()
  const openLink = useProjectLink()
  const [offset, setOffset] = useState(0)
  const limit = 30
  const search = usePluginQuery<ConversationSearchResponse>('search', { projectId, q, offset, limit }, { delay: 200, revision })
  if (!search.data) return <PluginQueryState query={search} />
  const { hits, hasMore } = search.data
  return <ScreenSection title={t('Project history', '项目历史')} count={hits.length} rule>
    {hits.length === 0 ? <EmptyState compact icon="search" title={t('No matching messages', '没有匹配的消息')} />
      : <List density={openConversation ? 'compact' : 'default'} label={t('Search results', '搜索结果')}>{hits.map((hit, i) => <ListRow key={i}
        title={hit.title || `#${hit.conversationId}`} description={hit.snippet}
        leading={<HelmxIcon name="message-square" size={14} />} trailing={<HelmxIcon name="arrow-up-right" size={13} />}
        onSelect={() => (openConversation ?? openLink)(target(hit.conversationId, hit.entryId))} />)}</List>}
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

function DispatchHistory({ projectId, targetConversationId, revision, saved, jump }: {
  projectId: string; targetConversationId: number; revision: string; saved: () => void; jump: ConversationLink
}) {
  const t = useText()
  const [offset, setOffset] = useState(0)
  const [closing, setClosing] = useState<string>()
  const action = usePluginAction({ onSuccess: saved })
  const limit = 10
  const directory = usePluginDoc<ProjectDirectory>('directory')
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
      const source = directory?.byConversation[d.sourceConversationId] === projectId
      const recipient = report?.delivery === 'delivered' ? report.recipientConversationId : undefined
      const pending = report?.delivery === 'pending'
      const status = pending ? t('Report delivery pending', '回报待投递') : labels[d.status]
      const receiver = recipient ? t(`Delivered to #${recipient}`, `已送达 #${recipient}`) : undefined
      return <ListRow key={d.dispatchId} title={d.text} meta={[status, receiver].filter(Boolean).join(' · ')} description={d.error ?? report?.error ?? report?.summary}
        leading={<span className="mono">#{d.sourceConversationId}</span>} onSelect={source ? () => jump(target(d.sourceConversationId)) : undefined}
        trailing={(d.status === 'pending' || d.status === 'blocked') && <Button size="xs" disabled={action.pending} onClick={() => setClosing(d.dispatchId)}>{close}</Button>} />
    })}</List>
    <Pager offset={offset} size={limit} more={offset + limit < history.data.total} change={setOffset} />
    <ConfirmDialog open={!!closing} title={close} confirmText={close} onOpenChange={open => { if (!open) setClosing(undefined) }}
      description={t('Stop waiting for a report and withdraw this request if still queued. Running work will continue.', '停止等待回报，并撤回仍在排队的委托。已经开始的工作会继续。')}
      onConfirm={() => { if (closing) void action.run('close_dispatch', { projectId, dispatchId: closing }); setClosing(undefined) }} />
  </ScreenSection>
}

function ConversationDialog({ project, item, compact, close, saved, revision, openConversation }: {
  project: Project; item: ProjectActivityItem; compact: boolean; openConversation: ConversationLink; revision: string; close: () => void; saved: () => void
}) {
  const t = useText()
  const openLink = useProjectLink()
  const [detach, setDetach] = useState(false)
  const action = usePluginAction({ onSuccess: saved })
  const { conversation: c, membership, targetConversationId, report, executions } = item
  const main = project.mainConversationId === c.id
  const canEdit = project.archivedAt === undefined
  const ids = { projectId: project.id, conversationId: c.id }
  const jump = (address: string) => {
    close()
    if (address.startsWith('conversation:')) openConversation(address)
    else openLink(address)
  }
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
      <DispatchHistory jump={jump} projectId={project.id} targetConversationId={c.id} revision={revision} saved={saved} />
      {!!executions.length && <List density="compact" label={t('Executions', '执行详情')}>{executions.map(e => <ListRow key={`${e.kind}:${e.id}`}
        title={e.title} meta={e.kind} description={e.status} onSelect={e.target ? () => jump(e.target!) : undefined} />)}</List>}
    </Stack>
    <ConfirmDialog danger open={detach} onOpenChange={setDetach} title={remove} confirmText={t('Remove', '移出')} cancelText={t('Cancel', '取消')}
      description={t(`Remove #${c.id} from “${project.name}”? The conversation will be kept.`, `将 #${c.id} 移出「${project.name}」？会话会保留。`)}
      onConfirm={() => { setDetach(false); void action.run('detach', ids) }} />
  </ModalDialog>
}

// Include execution descendants, even if a new approval hasn't reached the activity page yet.
function activityVersion(byId: Map<number, ConversationSummary>, projectId: string, directory?: ProjectDirectory, data?: ProjectActivity) {
  const members = new Set(data?.items.flatMap(i => [i.conversation.id, i.targetConversationId]))
  const versions: string[] = []
  for (const c of byId.values()) {
    let id: number | undefined = c.id
    // Bound the walk even if a stale host snapshot contains a parent cycle.
    for (let depth = 0; id !== undefined && depth <= byId.size; depth++) {
      if (directory?.byConversation[id] === projectId || members.has(id)) {
        // Tool-by-tool progress updates come straight from the live summary.
        versions.push([c.id, c.status, c.pendingAskCount, c.completionSeq, c.status === 'working' ? '' : c.updatedAt].join(':'))
        break
      }
      id = byId.get(id)?.parentConversationId
    }
  }
  return versions.sort().join(',')
}

function useActivitySummaries(projectId: string, directory: ProjectDirectory | undefined, data: ProjectActivity | undefined, retry: () => void) {
  const conversations = useConversations()
  const byId = useMemo(() => new Map(conversations.map(c => [c.id, c])), [conversations])
  const version = useMemo(() => activityVersion(byId, projectId, directory, data), [byId, projectId, directory, data])
  const seen = useRef({ byId, version })
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    const previous = seen.current
    seen.current = { byId, version }
    // Changing pages or receiving unrelated events must not restart a pending refresh.
    if (previous.byId === byId || previous.version === version) return
    clearTimeout(timer.current)
    timer.current = setTimeout(retry, 200)
  }, [byId, version, retry])
  useEffect(() => () => clearTimeout(timer.current), [projectId])
  return byId
}

function AttentionRow({ id, render }: { id: number; render: (ask?: AskSpec) => ReactNode }) {
  const { pendingAsks } = useConversation(id, { includeDetail: false, includeLive: false })
  return render(pendingAsks[0])
}

export function ProjectConversations({ project, directory, refresh, revision, currentId, selectedId, select, home, openConversation }: {
  project: Project; directory?: ProjectDirectory; refresh: () => void; revision: string
  currentId?: number; selectedId?: number; select: (id?: number) => void; home?: boolean; openConversation?: ConversationLink
}) {
  const t = useText()
  const translate = usePluginTranslator()
  const locale = usePluginLocale()
  const openLink = useProjectLink()
  const compact = currentId !== undefined
  const jump = compact && openConversation ? openConversation : openLink
  const [pageOffset, setOffset] = useState(0)
  const offset = home ? 0 : pageOffset
  const limit = 100
  const page = home ? { previewLimit: 3 } : { offset, limit }
  const activity = usePluginQuery<ProjectActivity>('activity', { projectId: project.id, ...page }, { revision })
  const { data, retry } = activity
  const byId = useActivitySummaries(project.id, directory, data, retry)
  useEffect(() => { if (data && offset > 0 && offset >= data.total) setOffset(0) }, [data, offset])
  const labels = bucketLabels(t)
  const items = useMemo(() => (data?.items ?? []).map(item => {
    const current = item.conversation
    const live = byId.get(current.id)
    if (live && (live.updatedAt > current.updatedAt || (live.updatedAt === current.updatedAt && live.stateChangeSeq > current.stateChangeSeq))) {
      return { ...item, conversation: live }
    }
    return item
  }).sort((a, b) => b.conversation.updatedAt - a.conversation.updatedAt || b.conversation.id - a.conversation.id), [data, byId])
  const visible = items.find(i => i.conversation.id === selectedId)
  const lookup = !!data && !visible && selectedId !== undefined
  const detail = usePluginQuery<ProjectActivity>('activity', { projectId: project.id, rootId: selectedId }, { enabled: lookup, revision })
  const selected = visible ?? (lookup && detail.ready ? detail.data?.items.find(i => i.conversation.id === selectedId) : undefined)
  const mainId = project.mainConversationId
  const multipleProfiles = items.some(i => i.conversation.profileId !== items[0]?.conversation.profileId)
  // The main conversation can be outside this page. Only offer management for real activity items.
  const row = (id: number, item?: ProjectActivityItem) => {
    const c = item?.conversation ?? byId.get(id)
    const reviewId = item?.bucket === 'attention' ? item.targetConversationId : undefined
    const subject = reviewId && reviewId !== id ? byId.get(reviewId) ?? c : c
    const info = [(multipleProfiles || subject?.profileId !== c?.profileId) && subject?.profileId,
      subject?.nodeId && subject.nodeId !== 'local' && subject.nodeId, !compact && !home && c && formatTime(c.updatedAt)]
    const render = (ask?: AskSpec) => {
      const pending = (subject?.pendingAskCount ?? 0) > 0
      const review = ask?.kind === 'question' ? t('Answer', '前往回答') : ask || pending ? t('Review approval', '前往审批') : t('Review', '前往处理')
      const reason = (ask && (questionLabel(ask, locale) ?? translate(ask.title))) || (subject?.status === 'error' && subject.lastError)
        || (reviewId && item?.report?.kind === 'blocked' && item.report.summary)
        || (reviewId && pending && t('Awaiting a response', '等待回复'))
        || subject?.doing || item?.executions[0]?.title || item?.report?.summary
      return <ListRow key={id} data-conversation-id={id} selected={currentId === id}
        leading={mainId === id && <Badge tone="accent">{t('Main', '主会话')}</Badge>}
        title={c?.title || `#${id}`} description={[reason, ...info].filter(Boolean).join(' · ') || undefined}
        onSelect={() => jump(target(id))}
        trailing={reviewId && <Button size="xs" variant="inline" onClick={() => jump(target(reviewId))}>{review}</Button>}
        actions={item && <IconButton size="xs" icon="info" label={t(`Conversation details #${id}`, `会话详情 #${id}`)} onClick={() => select(id)} />}
        status={subject && <StatusLight status={ask || pending ? 'blocked' : subject.status} label={item && labels[item.bucket]} />} />
    }
    return reviewId ? <AttentionRow key={id} id={reviewId} render={render} /> : render()
  }
  const groups = home ? ['attention', 'recent'] as const : buckets
  const groupRows = (bucket: ProjectActivityItem['bucket']) => {
    if (!home) return items.filter(i => i.conversation.id !== mainId && i.bucket === bucket)
    // An active or tracked conversation can be recent, but must not repeat an attention row.
    return items.filter(i => bucket === 'attention' ? i.bucket === 'attention' : i.bucket !== 'attention' && i.bucket !== 'resolved')
  }
  if (home && data && !data.unavailable.length && !data.total) return null
  return <Stack gap={compact || home ? 'sm' : 'md'}>
    {!data ? <PluginQueryState query={activity} /> : <>
      {!!data.unavailable.length && <Callout tone="warn">{t('Unavailable', '暂不可用')} · {data.unavailable.join(', ')} <Button variant="inline" size="xs" onClick={retry}>{t('Retry', '重试')}</Button></Callout>}
      {!home && mainId && <List density="compact" label={t('Main conversation', '主会话')}>
        {row(mainId, items.find(i => i.conversation.id === mainId))}
      </List>}
      {!home && !data.total && <EmptyState compact icon="message-square" title={t('No conversations yet', '还没有会话')}
        hint={project.archivedAt === undefined ? t('Start a conversation or link an existing one.', '新建会话或关联已有会话。') : undefined} />}
      {groups.map(bucket => {
        const rows = groupRows(bucket)
        if (!rows.length) return null
        return <ScreenSection key={bucket} collapsible={!home} rule title={labels[bucket]} count={home ? undefined : rows.length}
          defaultOpen={!compact || bucket !== 'resolved'}>
          <List density={compact || home ? 'compact' : 'default'} label={labels[bucket]}>{rows.map(i => row(i.conversation.id, i))}</List>
        </ScreenSection>
      })}
      {!home && <Pager offset={offset} size={limit} more={offset + limit < data.total} change={setOffset} />}
    </>}
    {lookup && !selected && <>
      <PluginQueryState query={detail} />
      {detail.ready && <Callout tone="warn">{t('Conversation unavailable', '会话不可用')} <Button size="xs" variant="inline" onClick={() => select()}>{t('Close', '关闭')}</Button></Callout>}
    </>}
    {selected && <ConversationDialog key={selected.conversation.id} project={project} item={selected} revision={revision} compact={compact}
      openConversation={jump} close={() => select()} saved={() => { select(); retry(); refresh() }} />}
  </Stack>
}
