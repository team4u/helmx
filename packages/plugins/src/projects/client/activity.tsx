import { useEffect, useMemo, useRef, useState } from 'react'
import {
  GroupActivity, PluginQueryState, PluginSlot, questionLabel, useConversation, useConversations, useConversationSummaries, usePluginAction,
  usePluginDoc, usePluginDocState, usePluginLocale, usePluginQuery, usePlugins, usePluginTranslator,
  type GroupAttentionItem, type UseScreenDialogResult,
} from '@helmx/plugin-client'
import type { ConversationSearchResponse, ConversationSummary, OpenScreenOptions } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, ConfirmDialog, EmptyState, HelmxIcon, KvGrid, List, ListRow, ModalDialog,
  MonoId, ScreenSection, SearchBox, Stack, StatusLight, formatTime,
} from '@helmx/ui'
import type { Project, ProjectActivity, ProjectActivityItem, ProjectDirectory } from '../contracts.ts'
import { isConsultation } from '../visibility.js'
import { ProjectAssignment } from './assignment.tsx'
import { ProjectReadError } from './detail-state.tsx'
import { ConversationChoices, ProjectPager } from './shared.tsx'
import { projectAncestor, projectConversationsTarget, useProjectLink, useText, type Text } from './project-model.ts'

export function ProjectResults({ projectId, dialog, jump }: {
  projectId: string; dialog?: UseScreenDialogResult; jump: (target: string) => void
}) {
  const route = dialog && {
    item: dialog.itemId?.startsWith('results-') ? dialog.itemId.slice('results-'.length) : undefined,
    open: (item: string) => dialog.openItem(`results-${item}`),
    close: () => dialog.close(),
  }
  return <PluginSlot name="builtin:collaboration/results" slotProps={{
    scope: { pluginId: 'builtin:projects', id: projectId }, directoryDoc: 'directory', jump, route,
  }} />
}

const previewLimit = 3
const bucketLabels = (t: Text) => ({
  attention: t('Needs attention', '需处理'), running: t('Running', '进行中'), tracking: t('Following', '跟进中'),
  recent: t('Recent', '最近'), resolved: t('Resolved', '已解决'),
})
const target = (id: number, entry?: number) => `conversation:${id}${entry ? `?entry=${entry}` : ''}`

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
    <ProjectPager offset={offset} size={limit} more={hasMore} change={setOffset} />
  </ScreenSection>
}

export function AttachConversation({ project, close, saved }: {
  project: Project; close: () => void; saved: () => void
}) {
  const t = useText()
  const conversations = useConversations()
  const [query, setQuery] = useState('')
  const label = t('Link conversation', '关联已有会话')
  return <ProjectAssignment saved={saved}>{({ directory, selected, pending, notice, choose }) => {
    const target = directory?.groups.find(g => g.id === project.id && !g.archived)
    const rows = conversations.filter(c => c.parentConversationId === undefined && !isConsultation(c) && directory?.byConversation[c.id] !== project.id
      && `#${c.id} ${c.title} ${c.profileId} ${c.cwd}`.toLowerCase().includes(query.trim().toLowerCase()))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    return <ModalDialog open closeWatcher={false} title={label} initialFocus="first-field" onClose={close} closeDisabled={pending}>
      <Stack gap="md">
        <SearchBox value={query} onChange={setQuery} ariaLabel={label} placeholder={t('Title, ID, profile or directory', '标题、编号、角色或目录')} />
        {notice}
        {directory && (target ? <ConversationChoices rows={rows} label={label} empty={t('No conversations to link', '没有可关联的会话')}
          disabled={pending} selectedId={selected?.conversation.id} select={c => choose(c, target)} describe={c => {
            const from = directory.byConversation[c.id]
            return from ? directory.groups.find(g => g.id === from)?.label ?? from : c.cwd
          }} /> : <Callout tone="warn">{t('Project unavailable', '项目不可用')}</Callout>)}
      </Stack>
    </ModalDialog>
  }}</ProjectAssignment>
}

function ConversationDialog({ project, item, close, saved, revision }: {
  project: Project; item: ProjectActivityItem; revision: string; close: () => void; saved: () => void
}) {
  const t = useText()
  const openLink = useProjectLink()
  const [detach, setDetach] = useState(false)
  const action = usePluginAction({ onSuccess: saved })
  const { conversation: c, tracking, targetConversationId, report, executions } = item
  const canEdit = project.archivedAt === undefined
  const ids = { projectId: project.id, conversationId: c.id }
  const jump = (address: string) => {
    close()
    openLink(address)
  }
  const remove = t('Remove from project', '移出项目')
  return <ModalDialog open closeWatcher={false} title={c.title || `#${c.id}`} meta={<MonoId value={`#${c.id}`} />}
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
      {canEdit && <PluginSlot name="builtin:collaboration/tracking" conversationId={c.id} inline slotProps={{ conversationId: c.id, tracking, saved }} />}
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

function activityVersion(c: ConversationSummary | undefined) {
  // Tool-by-tool progress updates come straight from the live summary.
  return c && [c.id, c.status, c.quiet, c.contextUsage?.compacting, c.pendingAskCount, c.completionSeq, c.status === 'working' ? '' : c.updatedAt].join(':')
}

type ActivityQuery = ReturnType<typeof usePluginQuery<ProjectActivity>>

function ActivityRefresh({ projectId, directory, query: { data, retry }, scoped, rootId }: {
  projectId: string; directory?: ProjectDirectory; query: ActivityQuery
  scoped: ReturnType<typeof useConversationSummaries>['byId']; rootId?: number
}) {
  // An approval in a descendant outside the result can change the selected target or bring another root into the preview.
  const conversations = useConversations()
  const version = useMemo(() => {
    const byId = new Map(conversations.map(c => [c.id, c]))
    const visible = new Set(data?.items.flatMap(i => [i.conversation.id, i.targetConversationId]))
    const belongs = (id: number) => visible.has(id) || (rootId === undefined ? directory?.byConversation[id] === projectId : id === rootId)
    return conversations.filter(c => {
      const { current, missing } = projectAncestor(byId, c, belongs)
      return belongs(missing ?? current.id)
    }).map(activityVersion).sort().join(',')
  }, [conversations, projectId, directory, data, rootId])
  const seen = useRef({ conversations, version, scoped })
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    const previous = seen.current
    seen.current = { conversations, version, scoped }
    const changed = previous.conversations !== conversations && previous.version !== version
    const scopedChanged = previous.scoped !== scoped && [...scoped].some(([id, state]) => {
      const before = previous.scoped.get(id)
      return before?.summary && activityVersion(before.summary) !== activityVersion(state.summary)
    })
    if (!changed && !scopedChanged) return
    clearTimeout(timer.current)
    timer.current = setTimeout(retry, 200)
  }, [conversations, version, scoped, retry])
  useEffect(() => () => clearTimeout(timer.current), [projectId, rootId])
  return null
}

function visibleRequest({ root, target, askId }: GroupAttentionItem) {
  return !isConsultation(root) || !!askId || target.pendingAskCount > 0
}

function AttentionRow({ root, targetId, askId, multipleProfiles, report, execution, jump }: {
  root: ConversationSummary; targetId: number; askId?: string; multipleProfiles?: boolean
  report?: ProjectActivityItem['report']; execution?: string; jump: (address: string, options?: OpenScreenOptions) => void
}) {
  const t = useText()
  const translate = usePluginTranslator()
  const locale = usePluginLocale()
  const { pendingAsks, summary } = useConversation(targetId, { includeDetail: false, includeLive: false })
  const subject = targetId === root.id ? root : summary
  const ask = pendingAsks.find(a => a.status === 'pending' && a.conversationId === targetId && (askId === undefined || a.id === askId))
  if (askId !== undefined && !ask) return null
  const pending = !!subject?.pendingAskCount
  const review = ask?.kind === 'question' ? t('Answer', '前往回答') : ask?.kind === 'approval' ? t('Review approval', '前往审批') : t('Review', '前往处理')
  const reason = (ask && (questionLabel(ask, locale) ?? translate(ask.title))) || (pending && t('Awaiting a response', '等待回复'))
    || (subject?.status === 'error' && (subject.lastError || t('Conversation failed', '会话出错')))
    || (report?.kind === 'blocked' && report.summary) || (!subject?.quiet && subject?.doing) || execution || report?.summary
  const info = [reason, (multipleProfiles || subject?.profileId !== root.profileId) && subject?.profileId,
    subject?.nodeId && subject.nodeId !== 'local' && subject.nodeId].filter(Boolean).join(' · ')
  const reviewTarget = () => jump(target(targetId), ask && { askId: ask.id })
  return <ListRow key={`${targetId}/${ask?.id ?? ''}`} data-conversation-id={root.id}
    title={root.title || `#${root.id}`} description={info && <span className="project-attention-reason line-clamp-2" title={info}>{info}</span>}
    onSelect={reviewTarget}
    trailing={<Button size="xs" variant="inline" onClick={reviewTarget}>{review}</Button>}
    status={<StatusLight status={!ask && !pending && subject?.status === 'error' ? 'error' : 'blocked'} label={bucketLabels(t).attention} />} />
}

type ProgressProps = { project: Project; jump: (address: string, options?: OpenScreenOptions) => void }
type ActivityNavigation = Pick<ProgressProps, 'jump'> & { open: (address: string) => void }

function ActivityCounts({ projectId, counts, open }: {
  projectId: string; counts: { needsAttention: number; running: number }; open: ActivityNavigation['open']
}) {
  const t = useText()
  return <>
    <Button variant="ghost" size="sm" onClick={() => open(projectConversationsTarget(projectId, 'needs_attention'))}>
      {t('Needs attention', '需处理')} <span className="tabular-nums">{counts.needsAttention}</span>
    </Button>
    <Button variant="ghost" size="sm" onClick={() => open(projectConversationsTarget(projectId, 'running'))}>
      {t('Running', '进行中')} <span className="tabular-nums">{counts.running}</span>
    </Button>
  </>
}

// Only explicit blockers need a scoped lookup. The host already selected the visible roots.
function BlockerRow({ projectId, ...row }: { projectId: string; root: ConversationSummary; jump: ProgressProps['jump'] }) {
  const changes = usePluginDocState<{ revision: number }>('revision', 'builtin:collaboration')
  const rootId = row.root.id
  const query = usePluginQuery<ProjectActivity>('activity', { projectId, rootId }, {
    revision: changes.data?.revision, enabled: changes.status === 'ready',
  })
  const item = query.ready && query.data?.items.find(i => i.conversation.id === rootId && i.bucket === 'attention')
  const report = item && item.report?.kind === 'blocked' ? item.report : undefined
  return <>
    {changes.error && <PluginQueryState query={changes} />}
    {query.error && <PluginQueryState query={query} />}
    <AttentionRow {...row} targetId={rootId} report={report} />
  </>
}

export function ProjectProgress({ project, jump, open }: ProgressProps & ActivityNavigation) {
  const t = useText()
  const { plugins } = usePlugins()
  const collaboration = plugins.some(p => p.id === 'builtin:collaboration' && p.enabled)
  return <GroupActivity groupId={project.id} directoryDoc="directory" attentionLimit={previewLimit}>{counts => {
    const rows = counts?.attention.filter(visibleRequest) ?? []
    return <>
      <Stack direction="horizontal" gap="xs" align="center" wrap>
        {counts && <ActivityCounts projectId={project.id} counts={counts} open={open} />}
        <ProjectResults projectId={project.id} jump={jump} />
      </Stack>
      {!!rows.length && <List density="compact" label={t('Needs your attention', '需要你处理')}>{rows.map(({ root, target, tracked, askId }) => {
        const props = { root, jump }
        return collaboration && tracked && !askId && target.id === root.id && !target.pendingAskCount && target.status !== 'error'
          ? <BlockerRow key={root.id} {...props} projectId={project.id} />
          : <AttentionRow key={root.id} {...props} targetId={target.id} askId={askId} />
      })}</List>}
    </>
  }}</GroupActivity>
}

type ActivityProps = { project: Project; directory?: ProjectDirectory; revision: string }
type DetailsProps = ActivityProps & { selectedId: number; close: () => void; saved: () => void }

function useLatestActivity(data: ProjectActivity | undefined) {
  const ids = data?.items.flatMap(i => [i.conversation.id, i.targetConversationId]) ?? []
  const { byId } = useConversationSummaries(ids)
  const latest = (item: ProjectActivityItem) => {
    const current = item.conversation
    const live = byId.get(current.id)?.summary
    return live && (live.updatedAt > current.updatedAt || (live.updatedAt === current.updatedAt && live.stateChangeSeq > current.stateChangeSeq))
      ? { ...item, conversation: live } : item
  }
  return { byId, latest }
}

export function ProjectConversationDetails({ project, directory, revision, selectedId, close, saved }: DetailsProps) {
  const t = useText()
  const changes = usePluginDoc<{ revision: number }>('revision', 'builtin:collaboration')
  const detailRevision = `${revision}/${changes?.revision}`
  const detail = usePluginQuery<ProjectActivity>('activity', { projectId: project.id, rootId: selectedId }, { revision: detailRevision })
  const { byId, latest } = useLatestActivity(detail.data)
  const selected = detail.data?.items.find(i => i.conversation.id === selectedId)
  return <>
    <ActivityRefresh projectId={project.id} directory={directory} query={detail} scoped={byId} rootId={selectedId} />
    {selected ? <ConversationDialog project={project} item={latest(selected)} revision={detailRevision} close={close} saved={saved} /> : <>
      <PluginQueryState query={detail} />
      {detail.ready && <Callout tone="warn">{t('Conversation unavailable', '会话不可用')} <Button size="xs" variant="inline" onClick={close}>{t('Close', '关闭')}</Button></Callout>}
    </>}
  </>
}

function ProjectConversationCount({ projectId, directory }: { projectId: string; directory: ProjectDirectory }) {
  const t = useText()
  const conversations = useConversations()
  const count = useMemo(() => {
    const roots = new Map(conversations.map(c => [c.id, c]))
    return Object.entries(directory.byConversation).filter(([id, group]) => {
      const root = roots.get(Number(id))
      return group === projectId && (!root || !isConsultation(root))
    }).length
  }, [directory, conversations, projectId])
  return <span className="text-muted tabular-nums">{t(count === 1 ? '1 conversation' : `${count} conversations`, `${count} 个会话`)}</span>
}

export function ProjectReferenceActivity({ project, directory, revision, navigation }: ActivityProps & { navigation: ActivityNavigation }) {
  const t = useText()
  const projectId = project.id
  const { open, jump } = navigation
  const changes = usePluginDoc<{ revision: number }>('revision', 'builtin:collaboration')
  const activity = usePluginQuery<ProjectActivity>('activity', { projectId, previewLimit }, { revision: `${revision}/${changes?.revision}` })
  const { data, retry } = activity
  const { byId, latest } = useLatestActivity(data)
  const labels = bucketLabels(t)
  const attention = labels.attention
  const recentTitle = t('Recent topics', '最近话题')
  const recent = data?.items.filter(i => i.bucket !== 'attention' && i.bucket !== 'resolved').map(latest) ?? []
  return <GroupActivity groupId={projectId} directoryDoc="directory" attentionLimit={previewLimit}>{counts => {
    const rows = counts?.attention.filter(visibleRequest) ?? []
    const topics = recent.filter(({ conversation: c }) => !isConsultation(c) && !rows.some(r => r.root.id === c.id))
    const multipleProfiles = rows.some(i => i.root.profileId !== rows[0]?.root.profileId)
    return <>
      <ActivityRefresh projectId={projectId} directory={directory} query={activity} scoped={byId} />
      {(counts || directory) && <Stack direction="horizontal" gap="xs" align="center" wrap>
        {counts && <ActivityCounts projectId={projectId} counts={counts} open={open} />}
        {directory && <ProjectConversationCount projectId={projectId} directory={directory} />}
      </Stack>}
      {activity.error ? <ProjectReadError message={t('Could not load recent activity.', '无法加载近期动态。')} detail={activity.error} retry={retry} />
        : <PluginQueryState query={activity} />}
      {!!data?.unavailable.length && <ProjectReadError message={t('Some project activity is unavailable.', '部分项目动态暂不可用。')}
        detail={data.unavailable.join('\n')} retry={retry} warning />}
      {!!rows.length && <ScreenSection rule title={attention}>
        <List density="compact" label={attention}>{rows.map(({ root, target, askId }) => {
          const item = data?.items.find(i => i.conversation.id === root.id && i.targetConversationId === target.id)
          return <AttentionRow key={root.id} root={root} targetId={target.id} askId={askId} report={item?.report}
            execution={item?.executions[0]?.title} jump={jump} multipleProfiles={multipleProfiles} />
        })}</List>
      </ScreenSection>}
      {!!topics.length && <ScreenSection rule title={recentTitle}>
        <List density="compact" label={recentTitle}>{topics.map(({ conversation: c, bucket, report, executions }) =>
          <ListRow key={c.id} data-conversation-id={c.id} title={c.title || `#${c.id}`} meta={bucket !== 'recent' && labels[bucket]}
            description={(!c.quiet && c.doing) || executions[0]?.title || report?.summary} trailing={<span className="text-muted tabular-nums">{formatTime(c.updatedAt)}</span>}
            onSelect={() => jump(target(c.id))} />)}
        </List>
      </ScreenSection>}
      {data && !topics.length && <EmptyState compact title={t('No recent topics', '暂无近期话题')} />}
    </>
  }}</GroupActivity>
}
