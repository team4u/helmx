import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  GroupActivity, PluginQueryState, PluginSlot, questionLabel, useConversation, useConversations, usePluginAction,
  usePluginDoc, usePluginDocState, usePluginLocale, usePluginQuery, usePlugins, usePluginTranslator,
  type GroupAttentionItem, type UseScreenDialogResult,
} from '@helmx/plugin-client'
import type { ConversationSearchResponse, ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, ConfirmDialog, EmptyState, HelmxIcon, IconButton, KvGrid, List, ListRow, ModalDialog,
  MonoId, ScreenSection, SearchBox, Stack, StatusLight, formatTime,
} from '@helmx/ui'
import type { Project, ProjectActivity, ProjectActivityItem, ProjectDirectory } from '../contracts.ts'
import { projectConversationsTarget, useProjectLink, useText, type Text } from './project-model.ts'

export function ProjectResults({ projectId, dialog, jump }: {
  projectId: string; dialog?: UseScreenDialogResult; jump: (target: string) => void
}) {
  const route = dialog && {
    item: dialog.itemId?.startsWith('results-') ? dialog.itemId.slice('results-'.length) : undefined,
    open: (item: string) => dialog.openItem(`results-${item}`, { tab: 'home' }),
    close: () => dialog.close({ tab: 'home' }),
  }
  return <PluginSlot name="builtin:collaboration/results" slotProps={{
    scope: { pluginId: 'builtin:projects', id: projectId }, directoryDoc: 'directory', compact: !dialog, jump, route,
  }} />
}

const previewLimit = 3
const bucketLabels = (t: Text) => ({
  attention: t('Needs attention', '需处理'), running: t('Running', '进行中'), tracking: t('Following', '跟进中'),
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

export function ProjectHistory({ projectId, q, revision, openConversation }: {
  projectId: string; q: string; revision: string; openConversation?: (target: string) => void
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

function ConversationDialog({ project, item, close, saved, revision }: {
  project: Project; item: ProjectActivityItem; revision: string; close: () => void; saved: () => void
}) {
  const t = useText()
  const openLink = useProjectLink()
  const [detach, setDetach] = useState(false)
  const action = usePluginAction({ onSuccess: saved })
  const { conversation: c, tracking, targetConversationId, report, executions } = item
  const main = project.mainConversationId === c.id
  const canEdit = project.archivedAt === undefined
  const ids = { projectId: project.id, conversationId: c.id }
  const jump = (address: string) => {
    close()
    openLink(address)
  }
  const remove = t('Remove from project', '移出项目')
  const setMain = main ? t('Unset main conversation', '取消主会话') : project.mainConversationId
    ? t(`Replace main conversation #${project.mainConversationId}`, `替换主会话 #${project.mainConversationId}`) : t('Set as main conversation', '设为主会话')
  return <ModalDialog open fullscreenOnMobile closeWatcher={false} title={c.title || `#${c.id}`} meta={<MonoId value={`#${c.id}`} />}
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
        <Button size="sm" icon="star" disabled={action.pending} onClick={() => void action.run('set_main', { ...ids, conversationId: main ? null : c.id, expectedMainConversationId: project.mainConversationId ?? null })}>{setMain}</Button>
        <PluginSlot name="builtin:collaboration/tracking" conversationId={c.id} inline slotProps={{ conversationId: c.id, tracking, saved }} />
      </Stack>}
      {c.lastError && <Callout tone="err">{c.lastError}</Callout>}
      {(item.bucket === 'attention' || targetConversationId !== c.id) && <Button size="sm" onClick={() => jump(target(targetConversationId))}>
        {t(`Review #${targetConversationId}`, `前往处理 #${targetConversationId}`)}</Button>}
      {report && <Callout tone={report.kind === 'blocked' ? 'warn' : 'info'}>{report.summary} {report.entryId &&
        <Button variant="inline" size="xs" onClick={() => jump(target(c.id, report.entryId))}>{t('View source', '查看原文')}</Button>}</Callout>}
      <PluginSlot name="builtin:collaboration/requests" conversationId={c.id} slotProps={{
        scope: { pluginId: 'builtin:projects', id: project.id }, directoryDoc: 'directory', targetConversationId: c.id, jump, revision, saved,
      }} />
      {!!executions.length && <List density="compact" label={t('Executions', '执行详情')}>{executions.map(e => <ListRow key={`${e.kind}:${e.id}`}
        title={e.title} meta={e.kind} description={e.status} onSelect={e.target ? () => jump(e.target!) : undefined} />)}</List>}
    </Stack>
    <ConfirmDialog danger open={detach} onOpenChange={setDetach} title={remove} confirmText={t('Remove', '移出')} cancelText={t('Cancel', '取消')}
      description={t(`Remove #${c.id} from “${project.name}”? The conversation will be kept.`, `将 #${c.id} 移出「${project.name}」？会话会保留。`)}
      onConfirm={() => { setDetach(false); void action.run('detach', ids) }} />
  </ModalDialog>
}

// An approval in a descendant can bring a previously hidden root into the preview.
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
    // Unrelated events must not restart a pending refresh.
    if (previous.byId === byId || previous.version === version) return
    clearTimeout(timer.current)
    timer.current = setTimeout(retry, 200)
  }, [byId, version, retry])
  useEffect(() => () => clearTimeout(timer.current), [projectId])
  return byId
}

function AttentionRow({ root, targetId, main, multipleProfiles, report, execution, jump, select }: {
  root: ConversationSummary; targetId: number; main: boolean; multipleProfiles?: boolean
  report?: ProjectActivityItem['report']; execution?: string; jump: (address: string) => void; select?: () => void
}) {
  const t = useText()
  const translate = usePluginTranslator()
  const locale = usePluginLocale()
  const { pendingAsks, summary } = useConversation(targetId, { includeDetail: false, includeLive: false })
  const subject = targetId === root.id ? root : summary
  const ask = pendingAsks[0]
  const pending = !!subject?.pendingAskCount
  const review = ask?.kind === 'question' ? t('Answer', '前往回答') : ask?.kind === 'approval' ? t('Review approval', '前往审批') : t('Review', '前往处理')
  const reason = (ask && (questionLabel(ask, locale) ?? translate(ask.title))) || (pending && t('Awaiting a response', '等待回复'))
    || (subject?.status === 'error' && (subject.lastError || t('Conversation failed', '会话出错')))
    || (report?.kind === 'blocked' && report.summary) || subject?.doing || execution || report?.summary
  const info = [reason, (multipleProfiles || subject?.profileId !== root.profileId) && subject?.profileId,
    subject?.nodeId && subject.nodeId !== 'local' && subject.nodeId].filter(Boolean).join(' · ')
  const reviewTarget = () => jump(target(targetId))
  return <ListRow data-conversation-id={root.id} leading={main && <Badge tone="accent">{t('Main', '主会话')}</Badge>}
    title={root.title || `#${root.id}`} description={select ? info || undefined : info && <span className="project-attention-reason line-clamp-2" title={info}>{info}</span>}
    onSelect={select ? () => jump(target(root.id)) : reviewTarget}
    trailing={<Button size="xs" variant="inline" onClick={reviewTarget}>{review}</Button>}
    actions={select && <IconButton size="xs" icon="info" label={t(`Conversation details #${root.id}`, `会话详情 #${root.id}`)} onClick={select} />}
    status={<StatusLight status={!ask && !pending && subject?.status === 'error' ? 'error' : 'blocked'} label={bucketLabels(t).attention} />} />
}

type ProgressProps = { project: Project; jump: (address: string) => void }

function AttentionPreview({ project, jump, rows, items }: ProgressProps & {
  rows: readonly GroupAttentionItem[]; items?: ProjectActivityItem[]
}) {
  const t = useText()
  return <List density="compact" label={t('Needs your attention', '需要你处理')}>{rows.map(({ root, target }) => {
    const item = items?.find(i => i.conversation.id === root.id && i.bucket === 'attention' && i.targetConversationId === target.id)
    return <AttentionRow key={root.id} root={root} targetId={target.id} main={project.mainConversationId === root.id}
      report={item?.report?.kind === 'blocked' ? item.report : undefined} jump={jump} />
  })}</List>
}

// Questions and errors are already in the host snapshot. Only explicit blockers need a scoped report lookup.
function WithBlockers(props: ProgressProps & { rows: readonly GroupAttentionItem[] }) {
  const changes = usePluginDocState<{ revision: number }>('revision', 'builtin:collaboration')
  const revision = `${changes.data?.revision}/${props.rows.map(row => row.root.id).join(',')}`
  const query = usePluginQuery<ProjectActivity>('activity', { projectId: props.project.id, previewLimit, limit: previewLimit }, {
    revision, enabled: changes.status === 'ready',
  })
  return <>
    {changes.error && <PluginQueryState query={changes} />}
    {query.error && <PluginQueryState query={query} />}
    <AttentionPreview {...props} items={query.data?.items} />
  </>
}

export function ProjectProgress({ project, jump, open }: ProgressProps & { open: (address: string) => void }) {
  const t = useText()
  const { plugins } = usePlugins()
  const collaboration = plugins.some(p => p.id === 'builtin:collaboration' && p.enabled)
  return <GroupActivity groupId={project.id} directoryDoc="directory" attentionLimit={previewLimit}>{counts => {
    const rows = counts?.attention ?? []
    const Preview = collaboration && rows.some(({ tracked, target }) => tracked && !target.pendingAskCount && target.status !== 'error')
      ? WithBlockers : AttentionPreview
    return <>
      <Stack direction="horizontal" gap="xs" align="center" wrap>
        {counts && <>
          <Button variant="ghost" size="sm" onClick={() => open(projectConversationsTarget(project.id, 'needs_attention'))}>
            {t('Needs attention', '需处理')} <span className="tabular-nums">{counts.needsAttention}</span>
          </Button>
          <Button variant="ghost" size="sm" onClick={() => open(projectConversationsTarget(project.id, 'running'))}>
            {t('Running', '进行中')} <span className="tabular-nums">{counts.running}</span>
          </Button>
        </>}
        <ProjectResults projectId={project.id} jump={jump} />
      </Stack>
      {!!rows.length && <Preview project={project} rows={rows} jump={jump} />}
    </>
  }}</GroupActivity>
}

interface ActivityProps {
  project: Project; directory?: ProjectDirectory; refresh: () => void; revision: string
  selectedId?: number; select: (id?: number) => void; preview: boolean
}

export function ProjectConversationActivity(props: ActivityProps) {
  const { plugins } = usePlugins()
  return plugins.some(p => p.id === 'builtin:collaboration' && p.enabled)
    ? <CollaborativeActivity {...props} /> : <Activity {...props} />
}

function CollaborativeActivity(props: ActivityProps) {
  const changes = usePluginDoc<{ revision: number }>('revision', 'builtin:collaboration')
  return <Activity {...props} revision={`${props.revision}/${changes?.revision}`} />
}

function Activity({ project, directory, refresh, revision, selectedId, select, preview }: ActivityProps) {
  const t = useText()
  const projectId = project.id
  const open = useProjectLink()
  const activity = usePluginQuery<ProjectActivity>('activity', { projectId, previewLimit }, { enabled: preview, revision })
  const { data, retry } = activity
  const visible = data?.items.find(i => i.conversation.id === selectedId)
  const lookup = selectedId !== undefined && !visible
  const detail = usePluginQuery<ProjectActivity>('activity', { projectId, rootId: selectedId }, { enabled: lookup, revision })
  const retryDetail = detail.retry
  const reload = useCallback(() => { retry(); retryDetail() }, [retry, retryDetail])
  const byId = useActivitySummaries(projectId, directory, data, reload)
  const latest = (item: ProjectActivityItem) => {
    const current = item.conversation
    const live = byId.get(current.id)
    if (live && (live.updatedAt > current.updatedAt || (live.updatedAt === current.updatedAt && live.stateChangeSeq > current.stateChangeSeq))) {
      return { ...item, conversation: live }
    }
    return item
  }
  const rows = (data?.items ?? []).filter(i => i.bucket === 'attention').map(latest)
    .sort((a, b) => b.conversation.updatedAt - a.conversation.updatedAt || b.conversation.id - a.conversation.id).slice(0, previewLimit)
  const multipleProfiles = rows.some(i => i.conversation.profileId !== rows[0]?.conversation.profileId)
  const attention = bucketLabels(t).attention
  // The query retains data only for the same project and root during a refresh.
  const selected = visible ?? detail.data?.items.find(i => i.conversation.id === selectedId)
  return <>
    {preview && <PluginQueryState query={activity} />}
    {!!data?.unavailable.length && <Callout tone="warn">{t('Unavailable', '暂不可用')} · {data.unavailable.join(', ')} <Button variant="inline" size="xs" onClick={retry}>{t('Retry', '重试')}</Button></Callout>}
    {!!rows.length && <ScreenSection rule title={attention} titleExtra={rows.length === previewLimit &&
      <Button size="sm" variant="inline" onClick={() => open(projectConversationsTarget(projectId, 'needs_attention'))}>{t('View all', '查看全部')}</Button>}>
      <List density="compact" label={attention}>{rows.map(item => <AttentionRow key={item.conversation.id} root={item.conversation}
        targetId={item.targetConversationId} report={item.report} execution={item.executions[0]?.title} jump={open} main={project.mainConversationId === item.conversation.id}
        multipleProfiles={multipleProfiles} select={() => select(item.conversation.id)} />)}</List>
    </ScreenSection>}
    {lookup && !selected && <>
      <PluginQueryState query={detail} />
      {detail.ready && <Callout tone="warn">{t('Conversation unavailable', '会话不可用')} <Button size="xs" variant="inline" onClick={() => select()}>{t('Close', '关闭')}</Button></Callout>}
    </>}
    {selected && <ConversationDialog key={selected.conversation.id} project={project} item={latest(selected)} revision={revision}
      close={() => select()} saved={() => { select(); retry(); refresh() }} />}
  </>
}
