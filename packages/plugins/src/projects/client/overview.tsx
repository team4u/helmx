import { useCallback, useRef, useState } from 'react'
import type { ConversationSummary, OpenScreenOptions, WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  PluginQueryState, useConversationLink, usePluginContext, usePluginDocState, usePluginQuery, usePluginSessionDocState,
} from '@helmx/plugin-client'
import {
  Badge, Button, Callout, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
  EmptyState, HelmxIcon, IconButton, List, ListRow, PaneToolbar, SearchBox, Stack, isImeComposingEvent,
} from '@helmx/ui'
import type { CurrentProject } from '../actions.js'
import type { Project, ProjectDirectory, ProjectMembership } from '../contracts.ts'
import { ProjectAssignment } from './assignment.tsx'
import { ProjectHistory, ProjectProgress } from './activity.tsx'
import { ProjectDetailState } from './detail-state.tsx'
import { projectResourcesTarget, projectNavigation, projectsTarget, useProjectStandby, useText } from './project-model.ts'
import { ProjectQuickResources } from './resources.tsx'

type OverviewProps = { conversation: ConversationSummary; openProject?: (target: string) => void; onNavigate?: () => void }

function Unassigned({ conversation, refresh, open }: {
  conversation: ConversationSummary; refresh: () => void; open: (target: string) => void
}) {
  const t = useText()
  const label = t('Link this conversation to a project', '将当前会话关联到项目')
  const create = t('New project', '新建项目')
  return <Stack gap="sm">
    <PaneToolbar label={t('Projects', '项目')} meta={<span className="helmx-pane-toolbar-title">{label}</span>} actions={<>
      <IconButton size="sm" icon="folder" label={t('All projects', '全部项目')} onClick={() => open(projectsTarget)} />
      <Button size="sm" variant="primary" icon="plus" aria-label={create} title={create} onClick={() => open(`${projectsTarget}?dialog=create`)}>
        <span className="pane-action-label">{create}</span>
      </Button>
    </>} />
    <ProjectAssignment saved={refresh}>{({ directory, selected, pending, notice, choose }) => {
      const groups = directory?.groups.filter(g => !g.archived) ?? []
      return <>
        {notice}
        {directory && (!groups.length ? <EmptyState compact title={t('No active projects', '没有活跃项目')} />
          : <List density="compact" label={label}>{groups.map(g => <ListRow key={g.id} title={g.label} description={g.cwd}
            leading={<HelmxIcon name="folder" size={14} />} trailing={<HelmxIcon name="link" size={13} />} disabled={pending}
            selected={selected?.target.id === g.id} onSelect={() => choose(conversation, g)} />)}</List>)}
      </>
    }}</ProjectAssignment>
  </Stack>
}

function OverviewBody({ conversation, project, revision, open, openProject = open, onNavigate }: OverviewProps & {
  project: Project; revision: string; open: (target: string) => void
}) {
  const t = useText()
  const link = useConversationLink()
  const standby = useProjectStandby(project)
  const [query, setQuery] = useState<string>()
  const searchButton = useRef<HTMLButtonElement>(null)
  const focusRequested = useRef(false)
  const focusSearch = useCallback((input: HTMLInputElement | null) => {
    if (input && focusRequested.current) { input.focus(); focusRequested.current = false }
  }, [])
  const searching = query !== undefined
  const search = t('Search project history', '搜索项目历史')
  const q = query?.trim()
  const archived = project.archivedAt !== undefined
  const { conversations, details } = projectNavigation(t, project.id, conversation.id, openProject)
  const openConversation = (target: string, options?: OpenScreenOptions) => { onNavigate?.(); link(target, options) }
  const closeSearch = () => { setQuery(undefined); searchButton.current?.focus() }
  return <>
    <PaneToolbar label={t('Project overview', '项目总览')} density="compact"
      start={<Button size="sm" variant="ghost" icon={conversations.icon} onClick={conversations.onSelect}>{conversations.label}</Button>}
      actions={<>
        <IconButton ref={searchButton} size="sm" icon={searching ? 'x' : 'search'} aria-expanded={searching}
          label={searching ? t('Close search', '关闭搜索') : search} onClick={() => {
            if (searching) closeSearch()
            else { focusRequested.current = true; setQuery('') }
          }} />
        {archived ? <Badge>{t('Archived', '已归档')}</Badge> : <IconButton size="sm" icon="plus" label={t('New topic', '新话题')}
          disabled={!!standby.issue} onClick={() => { if (standby.open()) onNavigate?.() }} />}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><IconButton size="sm" icon="more-horizontal" label={t('Project actions', '项目操作')} /></DropdownMenuTrigger>
          <DropdownMenuContent portalled align="end">
            <DropdownMenuItem icon={details.icon} onSelect={details.onSelect}>{details.label}</DropdownMenuItem>
            <DropdownMenuItem icon="settings" onSelect={() => open(projectResourcesTarget(project.id, 'settings'))}>{t('Project settings', '项目设置')}</DropdownMenuItem>
            {!archived && <DropdownMenuItem icon="link" onSelect={() => open(projectResourcesTarget(project.id, 'attach'))}>{t('Link conversation', '关联已有会话')}</DropdownMenuItem>}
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
    {q ? <ProjectHistory key={q} projectId={project.id} q={q} revision={revision} openConversation={openConversation} />
      : <>
        <ProjectProgress project={project} open={open} jump={openConversation} />
        <ProjectQuickResources project={project} onNavigate={onNavigate} />
      </>}
  </>
}

export function ProjectOverview(props: OverviewProps) {
  const { conversation, onNavigate } = props
  const ctx = usePluginContext()
  const t = useText()
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const membership = usePluginSessionDocState<ProjectMembership>('membership', conversation.id)
  const revision = `${directory.data?.revision}/${membership.data?.projectId}`
  const current = usePluginQuery<CurrentProject>('current', { conversationId: conversation.id }, { revision })
  const candidate = current.data?.project
  const root = directory.data?.byConversation[conversation.id]
  // Membership, directory and action responses can arrive in any order during a transfer.
  const matches = candidate && candidate.id === root && candidate.id === current.data?.membership?.projectId
    && (membership.status === 'loading' || candidate.id === membership.data?.projectId)
  // A directory refresh for another project must not unmount the report the user is reading.
  const confirmed = current.ready || (membership.status === 'ready' && membership.data?.projectId === root)
  const project = matches && confirmed ? candidate : undefined
  const independent = candidate === null && !root && !membership.data
  const open = (target: string) => { onNavigate?.(); ctx.openScreen(target) }
  return <Stack gap="sm">
    {directory.error && !independent && <PluginQueryState query={directory} />}
    {membership.error && <PluginQueryState query={membership} />}
    <ProjectDetailState query={current} />
    {current.ready && !matches && !independent && <Callout tone="warn">{t('Project membership changed', '项目归属已变更')}
      <Button variant="inline" size="xs" onClick={current.retry}>{t('Retry', '重试')}</Button>
    </Callout>}
    {independent && !membership.error && <Unassigned key={conversation.id} conversation={conversation} refresh={current.retry} open={open} />}
    {project && <OverviewBody key={project.id} {...props} project={project} revision={revision} open={open} />}
  </Stack>
}

export function ProjectsPanel({ conversation, primaryConversationId }: WorkbenchPanelProps) {
  const ctx = usePluginContext()
  return <ProjectOverview conversation={conversation} openProject={conversation.id === primaryConversationId ? ctx.openScreen : ctx.openSplitScreen} />
}
