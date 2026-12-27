import { useCallback, useRef, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  GroupComposer, PluginQueryState, PluginSlot, usePluginDocState,
  useScreenDialog, useScreenParams, type ScreenParamsScope, type UseScreenDialogResult,
} from '@helmx/plugin-client'
import {
  Badge, Button, Callout, ConfirmDialog, IconButton, Screen, ScreenSection, ScreenToolbar,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, SearchBox, Stack, useScreenTabHost,
} from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.ts'
import { AttachConversation, ProjectConversationActivity, ProjectHistory, ProjectResults } from './activity.tsx'
import { ProjectArtifacts } from './artifacts.tsx'
import { ProjectList } from './catalog.tsx'
import { ProjectDetailState } from './detail-state.tsx'
import { projectConversationsTarget, useProjectDetails, useProjectLink, useProjectStandby, useText } from './project-model.ts'
import { ProjectResourceLinks, ProjectResources } from './resources.tsx'
import { CreateProject, ProjectSettings } from './settings.tsx'

interface PageProps {
  scope: ScreenParamsScope
  directory?: ProjectDirectory
  dialog: UseScreenDialogResult
}

function ProjectPage({ scope, projectId, directory, dialog }: PageProps & { projectId: string }) {
  const t = useText()
  const { params, setParams } = scope
  const result = useProjectDetails(projectId, directory?.revision)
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
  const archived = project?.archivedAt !== undefined
  const q = params.q ?? ''
  const resources = params.tab === 'resources'
  const tab = resources ? 'resources' : 'home'
  const [expanded, setExpanded] = useState(false)
  const requestFocus = useRef(false)
  const search = t('Search project history', '搜索项目历史')
  const showSearch = expanded || !!q
  const changeQuery = (value: string) => setParams({ q: value || undefined, tab })
  const toggleSearch = () => {
    if (q) changeQuery('')
    requestFocus.current = !showSearch
    setExpanded(!showSearch)
  }
  const focusSearch = useCallback((input: HTMLInputElement | null) => {
    if (input && active && requestFocus.current) input.focus()
    requestFocus.current = false
  }, [active])
  const navigate = (tab: 'home' | 'resources') => {
    setExpanded(false)
    setParams({ tab, dialog: undefined, q: undefined }, { push: true })
  }
  const back = (push: boolean) => setParams({ projectId: undefined, tab: undefined, dialog: undefined, q: undefined }, { push })
  const all = t('All projects', '全部项目')
  const showDirectoryButton = resources && !mergedNavigation
  const leave = () => memoryDirty ? setDiscard('back') : back(true)
  const selectedId = dialog.itemId?.startsWith('conversation-') ? Number(dialog.itemId.slice('conversation-'.length)) : undefined
  const closeDialog = () => dialog.close({ tab })
  const saved = () => { closeDialog(); retry() }
  const revision = `${directory?.revision}/${linked}`
  const full = (project?.resources.length ?? 0) >= 64
  const title = project?.name ?? t('Projects', '项目')
  const files = t('Resources', '资料')
  const addResource = t('Add resource', '添加资料')
  const returnLabel = t('Project home', '项目首页')
  const term = q.trim()
  const showHome = tab === 'home' && !term
  return <Screen layout="contained" title={title} tabTitle={title} icon="folder" tabDirty={memoryDirty}
    onBeforeTabClose={memoryDirty ? () => {
      // A hosted tab can outlive this project's slot when the same screen returns to the directory.
      if (!dirtyRef.current) return true
      setDiscard('close')
      return false
    } : undefined}
    actions={!project ? <IconButton size="sm" icon={mergedNavigation ? 'layout-grid' : 'arrow-left'} label={all} onClick={leave} /> : <>
      {resources ? <Button size="sm" variant="ghost" icon="home" aria-label={returnLabel} title={returnLabel} onClick={() => navigate('home')}>
        <span className="pane-action-label">{returnLabel}</span>
      </Button> : term && <Button size="sm" variant="ghost" icon="folder" aria-label={files} title={files} onClick={() => navigate('resources')}>
        <span className="pane-action-label">{files}</span>
      </Button>}
      <IconButton size="sm" icon="search" label={search} aria-expanded={showSearch} onClick={toggleSearch} />
      {showDirectoryButton && <IconButton size="sm" icon="layout-grid" label={all} onClick={leave} />}
      <DropdownMenu>
        <DropdownMenuTrigger asChild><IconButton size="sm" icon="more-horizontal" label={t('Project actions', '项目操作')} /></DropdownMenuTrigger>
        <DropdownMenuContent portalled align="end">
          <DropdownMenuItem icon="list" onSelect={() => openLink(projectConversationsTarget(projectId))}>{t('View all conversations', '查看全部会话')}</DropdownMenuItem>
          {!archived && <DropdownMenuItem icon="link" onSelect={() => dialog.openItem('attach', { tab })}>{t('Link conversation', '关联已有会话')}</DropdownMenuItem>}
          <DropdownMenuItem icon="settings" onSelect={() => dialog.openItem('settings', { tab })}>{t('Project settings', '项目设置')}</DropdownMenuItem>
          {!showDirectoryButton && <DropdownMenuItem icon="layout-grid" onSelect={leave}>{all}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      {!archived && resources && <Button variant="primary" size="sm" icon="plus" aria-label={addResource} disabled={full}
        title={full ? t('Limit of 64 resources', '最多添加 64 项资料') : addResource} onClick={() => dialog.openItem('add-resource')}>
        <span className="pane-action-label">{addResource}</span>
      </Button>}
    </>}
    toolbar={project && showSearch && <ScreenToolbar label={search} actions={<SearchBox size="sm" variant="toolbar" ariaLabel={search} placeholder={search}
      inputRef={focusSearch} value={q} onChange={changeQuery} />} />}>
    <Stack gap="md">
      <ProjectDetailState query={result} />
      {archived && <div><Badge>{t('Archived', '已归档')}</Badge></div>}
      {project && showHome && <>
        {project.description && <span className="text-muted line-clamp-2" title={project.description}>{project.description}</span>}
        {!archived && <ScreenSection title={t('New topic', '新话题')}>
          {standby.issue ? <Callout tone="warn">{standby.issue}</Callout> : directory && <GroupComposer groupId={project.id} />}
        </ScreenSection>}
        <ProjectResourceLinks home open={() => navigate('resources')} />
      </>}
      {project && term && <ProjectHistory key={term} projectId={projectId} q={term} revision={revision} />}
      {((resources && project) || memoryDirty) && <div hidden={!resources} style={resources ? { display: 'contents' } : undefined}>
        <PluginSlot name="memory" slotProps={{ projectId, onDirtyChange }} />
      </div>}
      {project && resources && <>
        <ProjectResources project={project} directory={directory} dialog={dialog} refresh={retry} />
        <ProjectArtifacts projectId={project.id} compact={false} />
      </>}
      {project && (showHome || selectedId !== undefined) && <ProjectConversationActivity
        preview={showHome} project={project} directory={directory} revision={revision}
        details={{ refresh: retry, selectedId, select: id => id ? dialog.openItem(`conversation-${id}`, { tab }) : closeDialog() }} />}
      {project && showHome && <>
        <ProjectResults projectId={project.id} jump={openLink} dialog={dialog} />
        <ProjectArtifacts compact projectId={project.id} />
      </>}
    </Stack>
    <ConfirmDialog open={!!discard} danger onOpenChange={open => { if (!open) setDiscard(undefined) }}
      title={t('Discard project memory edits?', '放弃项目记忆的修改？')} confirmText={t('Discard', '放弃修改')} cancelText={t('Cancel', '取消')}
      description={t('Leaving this project will discard unsaved memory and topic drafts.', '离开项目将丢弃未保存的记忆和主题草稿。')}
      onConfirm={() => { if (discard === 'close') closeTab?.({ force: true }); else back(true) }} />
    {project && !archived && dialog.itemId === 'attach' && <AttachConversation project={project} close={closeDialog} saved={() => { setLinked(n => n + 1); saved() }} />}
    {project && dialog.itemId === 'settings' && <ProjectSettings project={project} close={closeDialog} saved={saved} deleted={() => back(false)} />}
  </Screen>
}

export function ProjectsScreen(props: ScreenProps) {
  const scope = useScreenParams() ?? props
  const doc = usePluginDocState<ProjectDirectory>('directory')
  const directory = doc.status === 'ready' ? doc.data : undefined
  const projectId = scope.params.projectId
  const dialog = useScreenDialog({ param: 'dialog', scope })
  return <>
    {doc.error && <PluginQueryState query={doc} />}
    {projectId ? <ProjectPage dialog={dialog} key={projectId} projectId={projectId} directory={directory} scope={scope} />
      : <ProjectList dialog={dialog} scope={scope} directory={directory} />}
    {dialog.itemId === 'create' && <CreateProject close={() => dialog.close()}
      created={p => dialog.close({ projectId: p.id, q: undefined, filter: undefined, archived: undefined, tab: undefined })} />}
  </>
}

export { ProjectsPanel } from './overview.tsx'
export { ProjectReferencePreview } from './reference-preview.tsx'
