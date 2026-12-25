import { useCallback, useRef, useState } from 'react'
import type { ScreenProps, WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  PluginSlot, useConversations, usePluginAction, usePluginContext, usePluginDocState, usePluginSessionDocState,
  useScreenDialog, useScreenParams, type ScreenParamsScope, type UseScreenDialogResult,
} from '@helmx/plugin-client'
import {
  Badge, Button, Callout, ConfirmDialog, EmptyState, HelmxIcon, IconButton, List, ListRow, PaneToolbar, Screen, ScreenToolbar,
  SearchBox, SegmentedControl, Stack, TabCount, Tabs, TabsList, TabsTrigger, formatTime, useScreenTabHost,
} from '@helmx/ui'
import type { Project, ProjectDirectory, ProjectMembership } from '../contracts.ts'
import { AttachConversation, ProjectConversations, ProjectHistory } from './activity.tsx'
import { projectTarget, projectsTarget, useProjectStandby, useQuery, useText } from './project-model.ts'
import { ProjectResources } from './resources.tsx'
import { CreateProject, ProjectSettings } from './settings.tsx'
import { QueryState } from './shared.tsx'

function PrimaryAction({ label, onClick, disabled, hint }: { label: string; onClick: () => void; disabled?: boolean; hint?: string }) {
  return <Button variant="primary" size="sm" icon="plus" aria-label={label} title={hint ?? label} disabled={disabled} onClick={onClick}>
    <span className="pane-action-label">{label}</span>
  </Button>
}

interface PageProps {
  scope: ScreenParamsScope
  directory?: ProjectDirectory
  dialog: UseScreenDialogResult
}

function ProjectList({ scope, directory, dialog }: PageProps) {
  const t = useText()
  const { params, setParams } = scope
  const conversations = useConversations()
  const result = useQuery<{ projects: Project[] }>('list', { includeArchived: true }, { revision: directory?.revision })
  const projects = result.data?.projects ?? []
  const archived = params.archived === '1'
  const filter = params.filter ?? ''
  const count = projects.filter(p => p.archivedAt !== undefined).length
  const latest = new Map<string, number>()
  const counts = new Map<string, number>()
  for (const id of Object.values(directory?.byConversation ?? {})) counts.set(id, (counts.get(id) ?? 0) + 1)
  for (const c of conversations) {
    const id = directory?.byConversation[c.id]
    if (id) latest.set(id, Math.max(latest.get(id) ?? 0, c.updatedAt))
  }
  const updated = (p: Project) => Math.max(p.updatedAt, latest.get(p.id) ?? 0)
  const visible = projects.filter(p => (p.archivedAt !== undefined) === archived
    && `${p.name} ${p.description ?? ''}`.toLowerCase().includes(filter.trim().toLowerCase())).sort((a, b) => updated(b) - updated(a))
  const label = t('Projects', '项目')
  const search = t('Search projects', '搜索项目')
  return <Screen layout="contained" title={label} tabTitle={label} icon="folder"
    actions={<PrimaryAction label={t('New project', '新建项目')} onClick={() => dialog.openItem('create')} />}
    toolbar={<ScreenToolbar label={label} actions={<SearchBox size="sm" variant="toolbar" ariaLabel={search} placeholder={search}
      value={filter} onChange={value => setParams({ filter: value || undefined })} />}>
      <Tabs variant="pills" size="sm" value={archived ? 'archived' : 'active'} onValueChange={v => setParams({ archived: v === 'archived' ? '1' : undefined })}>
        <TabsList aria-label={label}>
          <TabsTrigger value="active">{t('Active', '活跃')}<TabCount>{projects.length - count}</TabCount></TabsTrigger>
          <TabsTrigger value="archived">{t('Archived', '已归档')}<TabCount>{count}</TabCount></TabsTrigger>
        </TabsList>
      </Tabs>
    </ScreenToolbar>}>
    <QueryState query={result} />
    {result.data && (visible.length ? <List label={label}>{visible.map(p => <ListRow key={p.id} data-project-id={p.id}
      leading={<HelmxIcon name={archived ? 'archive' : 'folder'} size={16} />} title={p.name} description={p.description}
      meta={<>{directory && <Badge icon="message-square">{counts.get(p.id) ?? 0}</Badge>}<span className="tabular-nums">{formatTime(updated(p))}</span></>}
      trailing={<HelmxIcon name="chevron-right" size={13} />} onSelect={() => setParams({ projectId: p.id, tab: undefined, q: undefined }, { push: true })} />)}</List>
      : <EmptyState prominent icon={filter ? 'search' : 'folder'} title={filter ? t('No matching projects', '没有匹配的项目')
        : archived ? t('No archived projects', '没有已归档的项目') : t('No projects yet', '还没有项目')}
        hint={!filter && !archived ? t('Create a project to keep related conversations and resources together.', '新建项目，集中管理相关会话和资料。') : undefined} />)}
  </Screen>
}

function ProjectPage({ scope, projectId, directory, dialog }: PageProps & { projectId: string }) {
  const t = useText()
  const ctx = usePluginContext()
  const { params, setParams } = scope
  const result = useQuery<Project>('get', { projectId }, { revision: directory?.revision })
  const { data: project, retry } = result
  const standby = useProjectStandby(project)
  const [linked, setLinked] = useState(0)
  const { closeTab } = useScreenTabHost()
  const [memoryDirty, setMemoryDirty] = useState(false)
  const dirtyRef = useRef(false)
  const onDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty
    setMemoryDirty(dirty)
  }, [])
  const [discard, setDiscard] = useState<'back' | 'close'>()
  const resources = params.tab === 'resources'
  const q = params.q ?? ''
  const back = (push: boolean) => setParams({ projectId: undefined, tab: undefined, dialog: undefined, q: undefined }, { push })
  const backButton = <IconButton size="sm" icon="arrow-left" label={t('All projects', '全部项目')} onClick={() => memoryDirty ? setDiscard('back') : back(true)} />
  const archived = project?.archivedAt !== undefined
  const saved = () => { dialog.close(); retry() }
  const revision = `${directory?.revision}/${linked}`
  const search = t('Search project history', '搜索项目历史')
  const full = (project?.resources.length ?? 0) >= 64
  const main = project?.mainConversationId
  const title = project?.name ?? t('Projects', '项目')
  return <Screen layout="contained" title={title} tabTitle={title} icon="folder" tabDirty={memoryDirty}
    onBeforeTabClose={memoryDirty ? () => {
      // A hosted tab can outlive this project's slot when the same screen returns to the directory.
      if (!dirtyRef.current) return true
      setDiscard('close')
      return false
    } : undefined}
    actions={!project ? backButton : <>
      {backButton}
      <IconButton size="sm" icon="settings" label={t('Project settings', '项目设置')} onClick={() => dialog.openItem('settings')} />
      {!archived && (resources ? <PrimaryAction label={t('Add resource', '添加资料')} disabled={full} hint={full ? t('Limit of 64 resources', '最多添加 64 项资料') : undefined}
        onClick={() => dialog.openItem('add-resource')} /> : <>
        <IconButton size="sm" icon="link" label={t('Link conversation', '关联已有会话')} onClick={() => dialog.openItem('attach')} />
        <PrimaryAction label={t('New conversation', '新建会话')} onClick={() => standby.open()} disabled={!!standby.issue} hint={standby.issue} />
      </>)}
    </>}
    toolbar={project && <ScreenToolbar label={project.name} actions={!resources ? <SearchBox size="sm" variant="toolbar" ariaLabel={search} placeholder={search}
      value={q} onChange={value => setParams({ q: value || undefined })} /> : undefined}>
      <SegmentedControl size="sm" aria-label={project.name} value={resources ? 'resources' : 'conversations'}
        items={[{ value: 'conversations', label: t('Conversations', '会话') }, { value: 'resources', label: t('Resources', '资料') }]}
        onValueChange={value => setParams({ tab: value === 'resources' ? value : undefined, q: undefined, dialog: undefined })} />
    </ScreenToolbar>}>
    <Stack gap="md">
      <QueryState query={result} />
      {project && !archived && !resources && standby.issue && <Callout tone="warn">{standby.issue}</Callout>}
      {project && (archived || !!project.description || !!main) && <Stack direction="horizontal" align="center" wrap>
        {archived && <Badge>{t('Archived', '已归档')}</Badge>}
        {main && <Button size="xs" icon="pin" onClick={() => ctx.openScreen(`conversation:${main}`)}>{t('Main conversation', '主会话')} #{main}</Button>}
        {project.description && <span className="text-muted">{project.description}</span>}
      </Stack>}
      {((resources && project) || memoryDirty) && <div hidden={!resources} style={resources ? { display: 'contents' } : undefined}>
        <PluginSlot name="memory" slotProps={{ projectId, onDirtyChange }} />
      </div>}
      {project && (resources ? <ProjectResources project={project} directory={directory} dialog={dialog} refresh={retry} />
        : q.trim() ? <ProjectHistory key={q.trim()} projectId={projectId} q={q.trim()} revision={revision} />
        : <ProjectConversations project={project} directory={directory} refresh={retry} revision={revision}
          selectedId={dialog.itemId?.startsWith('conversation-') ? Number(dialog.itemId.slice('conversation-'.length)) : undefined}
          select={id => id ? dialog.openItem(`conversation-${id}`) : dialog.close()} />)}
    </Stack>
    <ConfirmDialog open={!!discard} danger onOpenChange={open => { if (!open) setDiscard(undefined) }}
      title={t('Discard project memory edits?', '放弃项目记忆的修改？')} confirmText={t('Discard', '放弃修改')} cancelText={t('Cancel', '取消')}
      description={t('Leaving this project will discard unsaved memory and topic drafts.', '离开项目将丢弃未保存的记忆和主题草稿。')}
      onConfirm={() => { if (discard === 'close') closeTab?.({ force: true }); else back(true) }} />
    {project && !archived && dialog.itemId === 'attach' && <AttachConversation project={project} directory={directory} close={() => dialog.close()} saved={() => { setLinked(n => n + 1); saved() }} />}
    {project && dialog.itemId === 'settings' && <ProjectSettings project={project} close={() => dialog.close()} saved={saved} deleted={() => back(false)} />}
  </Screen>
}

export function ProjectsScreen(props: ScreenProps) {
  const scope = useScreenParams() ?? props
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const projectId = scope.params.projectId
  const dialog = useScreenDialog({ param: 'dialog', scope })
  return <>
    {directory.error && <QueryState query={directory} />}
    {projectId ? <ProjectPage dialog={dialog} key={projectId} projectId={projectId} directory={directory.data} scope={scope} />
      : <ProjectList dialog={dialog} scope={scope} directory={directory.data} />}
    {dialog.itemId === 'create' && <CreateProject close={() => dialog.close()}
      created={p => dialog.close({ projectId: p.id, q: undefined, filter: undefined, archived: undefined, tab: undefined })} />}
  </>
}

function Unassigned({ conversationId, directory, refresh }: { conversationId: number; directory?: ProjectDirectory; refresh: () => void }) {
  const ctx = usePluginContext()
  const t = useText()
  const action = usePluginAction({ onSuccess: refresh })
  const groups = directory?.groups.filter(g => !g.archived) ?? []
  const label = t('Link this conversation to a project', '将当前会话关联到项目')
  return <Stack gap="sm">
    <PaneToolbar label={t('Projects', '项目')} meta={<span className="helmx-pane-toolbar-title">{label}</span>} actions={<>
      <IconButton size="sm" icon="folder" label={t('All projects', '全部项目')} onClick={() => ctx.openScreen(projectsTarget)} />
      <PrimaryAction label={t('New project', '新建项目')} onClick={() => ctx.openScreen(`${projectsTarget}?dialog=create`)} />
    </>} />
    {action.error && <Callout tone="err">{action.error}</Callout>}
    {directory && (!groups.length ? <EmptyState compact title={t('No active projects', '没有活跃项目')} />
      : <List density="compact" label={label}>{groups.map(g => <ListRow key={g.id} title={g.label} description={g.cwd}
        leading={<HelmxIcon name="folder" size={14} />} trailing={<HelmxIcon name="link" size={13} />} disabled={action.pending}
        onSelect={() => void action.run('attach', { projectId: g.id, conversationId })} />)}</List>)}
  </Stack>
}

export function ProjectsPanel({ conversation }: WorkbenchPanelProps) {
  const t = useText()
  const ctx = usePluginContext()
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const membership = usePluginSessionDocState<ProjectMembership>('membership', conversation.id)
  const [selected, select] = useState<number>()
  const revision = `${directory.data?.revision}/${membership.data?.projectId}/${membership.data?.tracking}`
  const current = useQuery<{ project: Project | null; membership: ProjectMembership | null }>('current', { conversationId: conversation.id }, { revision })
  const project = current.data?.project
  const standby = useProjectStandby(project ?? undefined)
  return <Stack gap="sm">
    {(directory.error || project === null) && <QueryState query={directory} />}
    {membership.error && <QueryState query={membership} />}
    <QueryState query={current} />
    {project === null && <Unassigned conversationId={conversation.id} directory={directory.data} refresh={current.retry} />}
    {project && <>
      <PaneToolbar label={t('Project', '项目')} density="compact" meta={<span className="helmx-pane-toolbar-title" title={project.name}>{project.name}</span>}
        actions={<>
          <IconButton size="sm" icon="external-link" label={t('Open project', '打开项目')} onClick={() => ctx.openScreen(projectTarget(project.id))} />
          <IconButton size="sm" icon="folder" label={t('Resources', '资料')} onClick={() => ctx.openScreen(`${projectTarget(project.id)}&tab=resources`)} />
          {project.archivedAt === undefined ? <PrimaryAction label={t('New conversation', '新建会话')} onClick={() => standby.open()} disabled={!!standby.issue} hint={standby.issue} /> : <Badge>{t('Archived', '已归档')}</Badge>}
        </>} />
      {project.archivedAt === undefined && standby.issue && <Callout tone="warn">{standby.issue}</Callout>}
      <ProjectConversations key={project.id} project={project} directory={directory.data} refresh={current.retry} revision={revision}
        currentId={conversation.id} selectedId={selected} select={select} />
    </>}
  </Stack>
}
