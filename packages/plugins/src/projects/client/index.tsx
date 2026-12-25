import { useCallback, useEffect, useRef, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  GroupComposer, PluginQueryState, PluginSlot, usePluginDocState, usePluginQuery,
  useScreenDialog, useScreenParams, type ScreenParamsScope, type UseScreenDialogResult,
} from '@helmx/plugin-client'
import {
  Badge, Button, Callout, ConfirmDialog, IconButton, Screen, ScreenToolbar,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, SearchBox, Stack, useScreenTabHost,
} from '@helmx/ui'
import type { Project, ProjectDirectory } from '../contracts.ts'
import { AttachConversation, ProjectConversations, ProjectHistory } from './activity.tsx'
import { ProjectArtifacts } from './artifacts.tsx'
import { ProjectList } from './catalog.tsx'
import { useProjectLink, useProjectStandby, useText } from './project-model.ts'
import { ProjectResources } from './resources.tsx'
import { CreateProject, ProjectSettings } from './settings.tsx'

function PrimaryAction({ label, onClick, disabled, hint }: { label: string; onClick: () => void; disabled?: boolean; hint?: string }) {
  return <Button variant="primary" size="sm" icon="plus" aria-label={label} title={hint ?? label} disabled={disabled} onClick={onClick}>
    <span className="pane-action-label">{label}</span>
  </Button>
}

function mainTarget(project: Project, directory?: ProjectDirectory) {
  const id = project.mainConversationId
  if (project.archivedAt !== undefined || !id || !Number.isSafeInteger(id) || id < 1 || directory?.byConversation[id] !== project.id) return
  const group = directory.groups.find(g => g.id === project.id)
  if (group && !group.archived && group.mainConversationId === id) return `conversation:${id}`
}

interface PageProps {
  scope: ScreenParamsScope
  directory?: ProjectDirectory
  dialog: UseScreenDialogResult
}

function ProjectPage({ scope, projectId, directory, dialog }: PageProps & { projectId: string }) {
  const t = useText()
  const { params, setParams } = scope
  const result = usePluginQuery<Project>('get', { projectId }, { revision: directory?.revision })
  const { data: project, retry } = result
  const standby = useProjectStandby(project)
  const [linked, setLinked] = useState(0)
  const openLink = useProjectLink()
  const { active, closeTab, mergedNavigation } = useScreenTabHost()
  const [memoryDirty, setMemoryDirty] = useState(false)
  const dirtyRef = useRef(false)
  const onDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty
    setMemoryDirty(dirty)
  }, [])
  const [discard, setDiscard] = useState<'back' | 'close'>()
  const resources = params.tab === 'resources'
  const archived = project?.archivedAt !== undefined
  const q = params.q ?? ''
  const main = project && mainTarget(project, directory)
  const overview = !resources && (params.tab === 'overview' || archived || !!main)
  const home = !resources && !overview
  const bare = !params.tab && !params.dialog && !q
  const [entered, setEntered] = useState(false)
  useEffect(() => {
    // A directory refresh or reactivating a kept-alive tab must not interrupt work in progress.
    if (!bare) { setEntered(false); return }
    if (!active || !result.ready || !directory || entered) return
    setEntered(true)
    if (main && !dirtyRef.current) openLink(main, { history: 'replace' })
  }, [active, bare, result.ready, directory, entered, main, openLink])

  const [expanded, setExpanded] = useState(false)
  const requestFocus = useRef(false)
  const search = t('Search project history', '搜索项目历史')
  const showSearch = overview || expanded || !!q
  const changeQuery = (value: string) => setParams({ q: value || undefined, tab: overview ? 'overview' : params.tab })
  const toggleSearch = () => {
    if (q) changeQuery('')
    requestFocus.current = !showSearch
    setExpanded(!showSearch)
  }
  const focusSearch = useCallback((input: HTMLInputElement | null) => {
    if (input && active && requestFocus.current) input.focus()
    requestFocus.current = false
  }, [active])
  const navigate = (tab?: 'resources' | 'overview') => {
    setExpanded(false)
    setParams({ tab, dialog: undefined, q: undefined }, { push: true })
  }
  const back = (push: boolean) => setParams({ projectId: undefined, tab: undefined, dialog: undefined, q: undefined }, { push })
  const all = t('All projects', '全部项目')
  const showDirectoryButton = resources && !mergedNavigation
  const leave = () => memoryDirty ? setDiscard('back') : back(true)
  const selectedId = dialog.itemId?.startsWith('conversation-') ? Number(dialog.itemId.slice('conversation-'.length)) : undefined
  const closeDialog = () => dialog.close(!params.tab && project?.mainConversationId ? { tab: 'overview' } : undefined)
  const saved = () => { closeDialog(); retry() }
  const revision = `${directory?.revision}/${linked}`
  const full = (project?.resources.length ?? 0) >= 64
  const title = project?.name ?? t('Projects', '项目')
  const files = t('Resources', '资料')
  const returnLabel = t('Back to project', '返回项目')
  const allConversations = `overview?scope=${encodeURIComponent(`groups:builtin:projects/directory/${projectId}`)}`
  const term = q.trim()
  // Don't start an embedded draft editor or fetch activity on the way to the main conversation.
  if (bare && main && !entered && !memoryDirty) return null
  return <Screen layout="contained" title={title} tabTitle={title} icon="folder" tabDirty={memoryDirty}
    onBeforeTabClose={memoryDirty ? () => {
      // A hosted tab can outlive this project's slot when the same screen returns to the directory.
      if (!dirtyRef.current) return true
      setDiscard('close')
      return false
    } : undefined}
    actions={!project ? <IconButton size="sm" icon={mergedNavigation ? 'layout-grid' : 'arrow-left'} label={all} onClick={leave} /> : <>
      {resources ? <Button size="sm" variant="ghost" icon={mergedNavigation ? 'message-square' : 'arrow-left'} aria-label={returnLabel} title={returnLabel}
        onClick={() => navigate(main || archived ? 'overview' : undefined)}>
        <span className="pane-action-label">{t('Conversations', '会话')}</span>
      </Button> : <Button size="sm" variant="ghost" icon="folder" aria-label={files} title={files} onClick={() => navigate('resources')}>
        <span className="pane-action-label">{files}</span>
      </Button>}
      {!overview && <IconButton size="sm" icon="search" label={search} aria-expanded={showSearch} onClick={toggleSearch} />}
      {showDirectoryButton && <IconButton size="sm" icon="layout-grid" label={all} onClick={leave} />}
      <DropdownMenu>
        <DropdownMenuTrigger asChild><IconButton size="sm" icon="more-horizontal" label={t('Project actions', '项目操作')} /></DropdownMenuTrigger>
        <DropdownMenuContent portalled align="end">
          {main && <DropdownMenuItem icon="star" onSelect={() => openLink(main)}>{t('Open main conversation', '打开主会话')}</DropdownMenuItem>}
          {home && <DropdownMenuItem icon="list" onSelect={() => navigate('overview')}>{t('Manage conversations', '管理会话')}</DropdownMenuItem>}
          {overview && !main && !archived && <DropdownMenuItem icon="arrow-left" onSelect={() => navigate()}>{returnLabel}</DropdownMenuItem>}
          {!archived && <DropdownMenuItem icon="link" onSelect={() => dialog.openItem('attach')}>{t('Link conversation', '关联已有会话')}</DropdownMenuItem>}
          <DropdownMenuItem icon="settings" onSelect={() => dialog.openItem('settings')}>{t('Project settings', '项目设置')}</DropdownMenuItem>
          {!showDirectoryButton && <DropdownMenuItem icon="layout-grid" onSelect={leave}>{all}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      {!archived && resources && <PrimaryAction label={t('Add resource', '添加资料')} disabled={full} hint={full ? t('Limit of 64 resources', '最多添加 64 项资料') : undefined}
        onClick={() => dialog.openItem('add-resource')} />}
    </>}
    toolbar={project && showSearch && <ScreenToolbar label={search} actions={<SearchBox size="sm" variant="toolbar" ariaLabel={search} placeholder={search}
      inputRef={focusSearch} value={q} onChange={changeQuery} />} />}>
    <Stack gap="md">
      <PluginQueryState query={result} />
      {archived && <div><Badge>{t('Archived', '已归档')}</Badge></div>}
      {project && !resources && !term && <>
        {project.description && <span className="text-muted truncate" title={project.description}>{project.description}</span>}
        {!archived && (standby.issue ? <Callout tone="warn">{standby.issue}</Callout>
          : directory && <GroupComposer groupId={project.id} />)}
      </>}
      {project && term && <ProjectHistory key={term} projectId={projectId} q={term} revision={revision} />}
      {((resources && project) || memoryDirty) && <div hidden={!resources} style={resources ? { display: 'contents' } : undefined}>
        <PluginSlot name="memory" slotProps={{ projectId, onDirtyChange }} />
      </div>}
      {project && resources && <>
        <ProjectResources project={project} directory={directory} dialog={dialog} refresh={retry} />
        <ProjectArtifacts projectId={project.id} compact={false} />
      </>}
      {project && ((!resources && !term) || selectedId !== undefined) && <>
        <ProjectConversations home={home} project={project} directory={directory} refresh={retry} revision={revision}
          selectedId={selectedId} select={id => id ? dialog.openItem(`conversation-${id}`) : closeDialog()} />
        {home && <Stack direction="horizontal" justify="end">
          <Button size="sm" variant="ghost" icon="arrow-up-right" onClick={() => openLink(allConversations)}>
            {t('View all conversations', '查看全部会话')}
          </Button>
        </Stack>}
      </>}
    </Stack>
    <ConfirmDialog open={!!discard} danger onOpenChange={open => { if (!open) setDiscard(undefined) }}
      title={t('Discard project memory edits?', '放弃项目记忆的修改？')} confirmText={t('Discard', '放弃修改')} cancelText={t('Cancel', '取消')}
      description={t('Leaving this project will discard unsaved memory and topic drafts.', '离开项目将丢弃未保存的记忆和主题草稿。')}
      onConfirm={() => { if (discard === 'close') closeTab?.({ force: true }); else back(true) }} />
    {project && !archived && dialog.itemId === 'attach' && <AttachConversation project={project} directory={directory} close={closeDialog} saved={() => { setLinked(n => n + 1); saved() }} />}
    {project && dialog.itemId === 'settings' && <ProjectSettings project={project} close={closeDialog} saved={saved} deleted={() => back(false)} />}
  </Screen>
}

export function ProjectsScreen(props: ScreenProps) {
  const scope = useScreenParams() ?? props
  const doc = usePluginDocState<ProjectDirectory>('directory')
  const directory = doc.status === 'ready' ? doc.data : undefined
  const projectId = scope.params.projectId
  const openLink = useProjectLink()
  const dialog = useScreenDialog({ param: 'dialog', scope })
  const openProject = (project: Project) => {
    const main = mainTarget(project, directory)
    if (main) openLink(main)
    else scope.setParams({ projectId: project.id, tab: undefined, q: undefined }, { push: true })
  }
  return <>
    {doc.error && <PluginQueryState query={doc} />}
    {projectId ? <ProjectPage dialog={dialog} key={projectId} projectId={projectId} directory={directory} scope={scope} />
      : <ProjectList openProject={openProject} dialog={dialog} scope={scope} directory={directory} />}
    {dialog.itemId === 'create' && <CreateProject close={() => dialog.close()}
      created={p => dialog.close({ projectId: p.id, q: undefined, filter: undefined, archived: undefined, tab: undefined })} />}
  </>
}

export { ProjectsPanel } from './overview.tsx'
