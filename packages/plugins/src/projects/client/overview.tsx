import { useCallback, useRef, useState } from 'react'
import type { ConversationSummary, OpenScreenOptions, WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  PluginQueryState, useConversationLink, usePluginContext, usePluginDocState, usePluginQuery, usePluginSessionDocState,
} from '@helmx/plugin-client'
import {
  Badge, Button, Callout, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
  IconButton, PaneToolbar, SearchBox, Stack, isImeComposingEvent,
} from '@helmx/ui'
import type { CurrentProject } from '../actions.js'
import type { Project, ProjectDirectory, ProjectMembership } from '../contracts.ts'
import { ProjectHistory, ProjectProgress } from './activity.tsx'
import { ProjectDetailState } from './detail-state.tsx'
import { projectResourcesTarget, projectNavigation, useProjectStandby, useText } from './project-model.ts'
import { ProjectQuickResources } from './resources.tsx'

type OverviewProps = { conversation: ConversationSummary; openProject?: (target: string) => void; onNavigate?: () => void }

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
            {!archived && <DropdownMenuItem icon="link" onSelect={() => open(projectResourcesTarget(project.id, 'move'))}>{t('Move conversation here', '移入会话')}</DropdownMenuItem>}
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
  const root = membership.status === 'ready' ? membership.data?.projectId : undefined
  const matches = candidate && candidate.id === root && candidate.id === current.data?.membership?.projectId
    && directory.status === 'ready' && directory.data?.groups.some(group => group.id === root)
  const project = matches ? candidate : undefined
  const open = (target: string) => { onNavigate?.(); ctx.openScreen(target) }
  return <Stack gap="sm">
    {directory.error && <PluginQueryState query={directory} />}
    {membership.error && <PluginQueryState query={membership} />}
    <ProjectDetailState query={current} />
    {current.ready && membership.status === 'ready' && !matches && <Callout tone="warn">{t('Project membership changed', '项目归属已变更')}
      <Button variant="inline" size="xs" onClick={current.retry}>{t('Retry', '重试')}</Button>
    </Callout>}
    {project && <OverviewBody key={project.id} {...props} project={project} revision={revision} open={open} />}
  </Stack>
}

export function ProjectsPanel({ conversation, primaryConversationId }: WorkbenchPanelProps) {
  const ctx = usePluginContext()
  return <ProjectOverview conversation={conversation} openProject={conversation.id === primaryConversationId ? ctx.openScreen : ctx.openSplitScreen} />
}
