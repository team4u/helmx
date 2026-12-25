import { useCallback, useRef, useState } from 'react'
import type { ConversationSummary, WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  PluginQueryState, usePluginAction, usePluginContext, usePluginDocState, usePluginQuery, usePluginSessionDocState,
} from '@helmx/plugin-client'
import {
  Badge, Button, Callout, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
  EmptyState, HelmxIcon, IconButton, List, ListRow, PaneToolbar, SearchBox, SegmentedControl, Stack,
  isImeComposingEvent, usePersistedState,
} from '@helmx/ui'
import type { Project, ProjectDirectory, ProjectMembership } from '../contracts.ts'
import { ProjectConversations, ProjectHistory } from './activity.tsx'
import { projectTarget, projectsTarget, useProjectConversationLink, useProjectStandby, useText } from './project-model.ts'
import { ProjectQuickResources } from './resources.tsx'

type OverviewProps = { conversation: ConversationSummary; mobile?: boolean; onNavigate?: () => void }
type OverviewTab = 'overview' | 'resources'

function Unassigned({ conversationId, directory, refresh, open }: {
  conversationId: number; directory?: ProjectDirectory; refresh: () => void; open: (target: string) => void
}) {
  const t = useText()
  const action = usePluginAction({ onSuccess: refresh })
  const groups = directory?.groups.filter(g => !g.archived) ?? []
  const label = t('Link this conversation to a project', '将当前会话关联到项目')
  const create = t('New project', '新建项目')
  return <Stack gap="sm">
    <PaneToolbar label={t('Projects', '项目')} meta={<span className="helmx-pane-toolbar-title">{label}</span>} actions={<>
      <IconButton size="sm" icon="folder" label={t('All projects', '全部项目')} onClick={() => open(projectsTarget)} />
      <Button size="sm" variant="primary" icon="plus" aria-label={create} title={create} onClick={() => open(`${projectsTarget}?dialog=create`)}>
        <span className="pane-action-label">{create}</span>
      </Button>
    </>} />
    {action.error && <Callout tone="err">{action.error}</Callout>}
    {directory && (!groups.length ? <EmptyState compact title={t('No active projects', '没有活跃项目')} />
      : <List density="compact" label={label}>{groups.map(g => <ListRow key={g.id} title={g.label} description={g.cwd}
        leading={<HelmxIcon name="folder" size={14} />} trailing={<HelmxIcon name="link" size={13} />} disabled={action.pending}
        onSelect={() => void action.run('attach', { projectId: g.id, conversationId })} />)}</List>)}
  </Stack>
}

function OverviewBody({ conversation, project, directory, revision, refresh, mobile, open, onNavigate }: OverviewProps & {
  project: Project; directory?: ProjectDirectory; revision: string; refresh: () => void; open: (target: string) => void
}) {
  const t = useText()
  const link = useProjectConversationLink()
  const standby = useProjectStandby(project)
  const [selected, select] = useState<number>()
  const [tab, setTab] = usePersistedState<OverviewTab>('overview-tab', 'overview', {
    tier: 'session', scopeKey: `conv:${conversation.id}`, parse: value => value === 'resources' ? value : 'overview',
  })
  const [query, setQuery] = useState<string>()
  const searchButton = useRef<HTMLButtonElement>(null)
  const focusRequested = useRef(false)
  const focusSearch = useCallback((input: HTMLInputElement | null) => {
    if (input && focusRequested.current) { input.focus(); focusRequested.current = false }
  }, [])
  const searching = tab === 'overview' && query !== undefined
  const search = t('Search project history', '搜索项目历史')
  const q = query?.trim()
  const archived = project.archivedAt !== undefined
  const manage = `${projectTarget(project.id)}&tab=overview`
  const openConversation = (target: string) => { onNavigate?.(); link(target) }
  const details = (id?: number) => {
    // A sheet unmounts its children on close. Let the destination screen own the dialog and focus.
    if (mobile && id !== undefined) open(`${manage}&dialog=conversation-${id}`)
    else select(id)
  }
  const closeSearch = () => { setQuery(undefined); searchButton.current?.focus() }
  return <>
    <PaneToolbar label={t('Project overview', '项目总览')} density="compact"
      start={<SegmentedControl<OverviewTab> size="sm" aria-label={t('Project content', '项目内容')} value={tab}
        items={[{ value: 'overview', label: t('Conversations', '会话') }, { value: 'resources', label: t('Resources', '资料') }]}
        onValueChange={next => { setQuery(undefined); setTab(next) }} />}
      actions={<>
        {tab === 'overview' && <IconButton ref={searchButton} size="sm" icon={searching ? 'x' : 'search'} aria-expanded={searching}
          label={searching ? t('Close search', '关闭搜索') : search} onClick={() => {
            if (searching) closeSearch()
            else { focusRequested.current = true; setQuery('') }
          }} />}
        {archived ? <Badge>{t('Archived', '已归档')}</Badge> : <IconButton size="sm" icon="plus" label={t('New topic', '新话题')}
          disabled={!!standby.issue} onClick={() => { onNavigate?.(); standby.open() }} />}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><IconButton size="sm" icon="more-horizontal" label={t('Project actions', '项目操作')} /></DropdownMenuTrigger>
          <DropdownMenuContent portalled align="end">
            <DropdownMenuItem icon="settings" onSelect={() => open(`${manage}&dialog=settings`)}>{t('Project settings', '项目设置')}</DropdownMenuItem>
            {!archived && <DropdownMenuItem icon="link" onSelect={() => open(`${manage}&dialog=attach`)}>{t('Link conversation', '关联已有会话')}</DropdownMenuItem>}
            <DropdownMenuItem icon="message-square" onSelect={() => open(manage)}>{t('Manage conversations', '管理会话')}</DropdownMenuItem>
            <DropdownMenuItem icon="folder" onSelect={() => open(`${projectTarget(project.id)}&tab=resources`)}>{t('Manage resources', '管理资料')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </>} />
    {!archived && standby.issue && <Callout tone="warn">{standby.issue}</Callout>}
    {searching && <SearchBox size="sm" inputRef={focusSearch} ariaLabel={search} placeholder={search}
      clearOnEscape value={query} onChange={setQuery} onKeyDown={event => {
        if (event.key !== 'Escape' || query || isImeComposingEvent(event)) return
        event.preventDefault()
        event.stopPropagation()
        closeSearch()
      }} />}
    {tab === 'resources' ? <ProjectQuickResources project={project} onNavigate={onNavigate} />
      : q ? <ProjectHistory key={q} projectId={project.id} q={q} revision={revision} openConversation={openConversation} />
      : <ProjectConversations project={project} directory={directory} refresh={refresh} revision={revision}
        currentId={conversation.id} selectedId={selected} select={details} openConversation={openConversation} />}
  </>
}

export function ProjectOverview(props: OverviewProps) {
  const { conversation, onNavigate } = props
  const ctx = usePluginContext()
  const t = useText()
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const membership = usePluginSessionDocState<ProjectMembership>('membership', conversation.id)
  const revision = `${directory.data?.revision}/${membership.data?.projectId}/${membership.data?.tracking}`
  const current = usePluginQuery<{ project: Project | null; membership: ProjectMembership | null }>('current', { conversationId: conversation.id }, { revision })
  const candidate = current.data?.project
  const root = directory.data?.byConversation[conversation.id]
  // Membership, directory and action responses can arrive in any order during a transfer.
  const matches = candidate && candidate.id === root && candidate.id === current.data?.membership?.projectId
    && (!membership.data || candidate.id === membership.data.projectId)
  const project = matches ? candidate : undefined
  const open = (target: string) => { onNavigate?.(); ctx.openScreen(target) }
  return <Stack gap="sm">
    {(directory.error || candidate === null) && <PluginQueryState query={directory} />}
    {membership.error && <PluginQueryState query={membership} />}
    <PluginQueryState query={current} />
    {current.ready && candidate && !matches && <Callout tone="warn">{t('Project membership changed', '项目归属已变更')}
      <Button variant="inline" size="xs" onClick={current.retry}>{t('Retry', '重试')}</Button>
    </Callout>}
    {current.ready && candidate === null && <Unassigned conversationId={conversation.id} directory={directory.data} refresh={current.retry} open={open} />}
    {project && current.ready && <OverviewBody key={project.id} {...props} project={project} directory={directory.data} refresh={current.retry} revision={revision} open={open} />}
  </Stack>
}

export function ProjectsPanel({ conversation }: WorkbenchPanelProps) {
  return <ProjectOverview conversation={conversation} />
}
