import { useCallback, useRef, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  PluginQueryState, PluginSlot, usePluginDocState,
  useScreenDialog, useScreenParams, type ScreenParamsScope, type UseScreenDialogResult,
} from '@helmx/plugin-client'
import {
  Badge, Button, ConfirmDialog, IconButton, Screen, ScreenToolbar,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, SearchBox, Stack, useScreenTabHost,
} from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.ts'
import { AttachConversation, ProjectConversationDetails, ProjectHistory, ProjectResults } from './activity.tsx'
import { ProjectArtifacts } from './artifacts.tsx'
import { ProjectList } from './catalog.tsx'
import { ProjectDetailState } from './detail-state.tsx'
import { projectConversationsTarget, useProjectDetails, useProjectLink, useText } from './project-model.ts'
import { ProjectResources } from './resources.tsx'
import { CreateProject, ProjectSettings } from './settings.tsx'

interface PageProps {
  scope: ScreenParamsScope
  directory?: ProjectDirectory
  dialog: UseScreenDialogResult
}

function ProjectResourcesPage({ scope, projectId, directory, dialog }: PageProps & { projectId: string }) {
  const t = useText()
  const { params, setParams } = scope
  const result = useProjectDetails(projectId, directory?.revision)
  const { data: project, retry } = result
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
  const [expanded, setExpanded] = useState(false)
  const requestFocus = useRef(false)
  const search = t('Search project history', '搜索项目历史')
  const showSearch = expanded || !!q
  const changeQuery = (value: string) => setParams({ q: value || undefined })
  const toggleSearch = () => {
    if (q) changeQuery('')
    requestFocus.current = !showSearch
    setExpanded(!showSearch)
  }
  const focusSearch = useCallback((input: HTMLInputElement | null) => {
    if (input && active && requestFocus.current) input.focus()
    requestFocus.current = false
  }, [active])
  const back = (push: boolean) => setParams({ projectId: undefined, dialog: undefined, q: undefined }, { push })
  const all = t('All projects', '全部项目')
  const showDirectoryButton = !mergedNavigation
  const leave = () => memoryDirty ? setDiscard('back') : back(true)
  const selectedId = dialog.itemId?.startsWith('conversation-') ? Number(dialog.itemId.slice('conversation-'.length)) : undefined
  const closeDialog = () => dialog.close()
  const saved = () => { closeDialog(); retry() }
  const revision = `${directory?.revision}/${linked}`
  const full = (project?.resources.length ?? 0) >= 64
  const title = project?.name ?? t('Projects', '项目')
  const addResource = t('Add resource', '添加资料')
  const returnLabel = t('View all conversations', '查看全部会话')
  const term = q.trim()
  return <Screen layout="contained" title={title} tabTitle={project ? `${title} · ${t('Resources', '资料')}` : title} icon="folder" tabDirty={memoryDirty}
    onBeforeTabClose={memoryDirty ? () => {
      // A hosted tab can outlive this project's slot when the same screen returns to the directory.
      if (!dirtyRef.current) return true
      setDiscard('close')
      return false
    } : undefined}
    actions={!project ? <IconButton size="sm" icon={mergedNavigation ? 'layout-grid' : 'arrow-left'} label={all} onClick={leave} /> : <>
      <Button size="sm" variant="ghost" icon="list" aria-label={returnLabel} title={returnLabel} onClick={() => openLink(projectConversationsTarget(projectId))}>
        <span className="pane-action-label">{returnLabel}</span>
      </Button>
      <IconButton size="sm" icon="search" label={search} aria-expanded={showSearch} onClick={toggleSearch} />
      {showDirectoryButton && <IconButton size="sm" icon="layout-grid" label={all} onClick={leave} />}
      <DropdownMenu>
        <DropdownMenuTrigger asChild><IconButton size="sm" icon="more-horizontal" label={t('Project actions', '项目操作')} /></DropdownMenuTrigger>
        <DropdownMenuContent portalled align="end">
          {!archived && <DropdownMenuItem icon="link" onSelect={() => dialog.openItem('attach')}>{t('Link conversation', '关联已有会话')}</DropdownMenuItem>}
          <DropdownMenuItem icon="settings" onSelect={() => dialog.openItem('settings')}>{t('Project settings', '项目设置')}</DropdownMenuItem>
          {!showDirectoryButton && <DropdownMenuItem icon="layout-grid" onSelect={leave}>{all}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      {!archived && <Button variant="primary" size="sm" icon="plus" aria-label={addResource} disabled={full}
        title={full ? t('Limit of 64 resources', '最多添加 64 项资料') : addResource} onClick={() => dialog.openItem('add-resource')}>
        <span className="pane-action-label">{addResource}</span>
      </Button>}
    </>}
    toolbar={project && showSearch && <ScreenToolbar label={search} actions={<SearchBox size="sm" variant="toolbar" ariaLabel={search} placeholder={search}
      inputRef={focusSearch} value={q} onChange={changeQuery} />} />}>
    <Stack gap="md">
      <ProjectDetailState query={result} />
      {archived && <div><Badge>{t('Archived', '已归档')}</Badge></div>}
      {project && term && <ProjectHistory key={term} projectId={projectId} q={term} revision={revision} />}
      {(project || memoryDirty) && <PluginSlot name="memory" slotProps={{ projectId, onDirtyChange }} />}
      {project && <>
        <ProjectResults projectId={project.id} jump={openLink} dialog={dialog} />
        <ProjectResources project={project} directory={directory} dialog={dialog} refresh={retry} />
        <ProjectArtifacts projectId={project.id} compact={false} />
      </>}
      {project && selectedId !== undefined && <ProjectConversationDetails key={selectedId}
        project={project} directory={directory} revision={revision} selectedId={selectedId} close={closeDialog} saved={saved} />}
    </Stack>
    <ConfirmDialog open={!!discard} danger onOpenChange={open => { if (!open) setDiscard(undefined) }}
      title={t('Discard project memory edits?', '放弃项目记忆的修改？')} confirmText={t('Discard', '放弃修改')} cancelText={t('Cancel', '取消')}
      description={t('Leaving this page will discard unsaved project memory edits.', '离开此页会丢弃未保存的项目记忆修改。')}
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
  const open = useProjectLink()
  const dialog = useScreenDialog({ param: 'dialog', scope })
  return <>
    {doc.error && <PluginQueryState query={doc} />}
    {projectId ? <ProjectResourcesPage dialog={dialog} key={projectId} projectId={projectId} directory={directory} scope={scope} />
      : <ProjectList dialog={dialog} scope={scope} directory={directory} />}
    {dialog.itemId === 'create' && <CreateProject close={() => dialog.close()}
      created={p => { dialog.close(); open(projectConversationsTarget(p.id)) }} />}
  </>
}

export { ProjectsPanel } from './overview.tsx'
export { ProjectReferencePreview } from './reference-preview.tsx'
