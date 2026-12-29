import { useCallback, useEffect, useRef, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  PluginQueryState, PluginSlot, usePluginDocState,
  useScreenDialog, useScreenParams, type ScreenParamsScope, type UseScreenDialogResult,
} from '@helmx/plugin-client'
import {
  Button, Callout, ConfirmDialog, IconButton, Screen, ScreenToolbar, SearchBox, Stack, useKeepAliveCleanup, useScreenTabHost,
} from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.ts'
import { MoveConversation, ProjectConversationDetails, ProjectHistory } from './activity.tsx'
import { ProjectList } from './catalog.tsx'
import { ProjectDetailState } from './detail-state.tsx'
import { projectConversationsTarget, useProjectLink, useText } from './project-model.ts'
import { ProjectReferences, ProjectResourceDialogs } from './resources.tsx'
import { CreateProject, ProjectManagement, ProjectSettings } from './settings.tsx'
import { useProjectSettings } from './use-project-settings.ts'

interface PageProps {
  scope: ScreenParamsScope
  directory?: ProjectDirectory
  dialog: UseScreenDialogResult
}

function ProjectSettingsPage({ scope, projectId, directory, dialog }: PageProps & { projectId: string }) {
  const t = useText()
  const { params, setParams } = scope
  const settings = useProjectSettings(projectId, directory?.revision)
  const { project, query, form, archived, action, pending } = settings
  const [moves, setMoves] = useState(0)
  const openLink = useProjectLink()
  const { active, closeTab, pinTab } = useScreenTabHost()
  const [memoryDirty, setMemoryDirty] = useState(false)
  const [resourceDirty, setResourceDirty] = useState(false)
  const dirty = settings.dirty || memoryDirty || resourceDirty
  const [discard, setDiscard] = useState<'back' | 'close' | 'settings'>()
  const guard = useCallback((event: BeforeUnloadEvent) => event.preventDefault(), [])
  useEffect(() => {
    if (dirty) {
      pinTab?.()
      window.addEventListener('beforeunload', guard)
    } else window.removeEventListener('beforeunload', guard)
  }, [dirty, guard, pinTab])
  useKeepAliveCleanup(() => window.removeEventListener('beforeunload', guard))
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
  const back = (push: boolean) => setParams({ projectId: undefined, dialog: undefined, q: undefined, section: undefined }, { push })
  const leave = () => dirty ? setDiscard('back') : back(true)
  const exit = (push: boolean) => {
    back(push)
    // The directory has its own tab key. Navigating there can leave a pinned editor alive.
    closeTab?.({ force: true })
  }
  const selectedId = dialog.itemId?.startsWith('conversation-') ? Number(dialog.itemId.slice('conversation-'.length)) : undefined
  const closeDialog = () => dialog.close()
  const saved = () => { closeDialog(); query.retry() }
  const revision = `${directory?.revision}/${moves}`
  const title = t('Project settings', '项目设置')
  const save = t('Save settings', '保存设置')
  const returnLabel = t('View all conversations', '查看全部会话')
  const term = q.trim()
  return <Screen layout="contained" title={title} tabTitle={project ? `${project.name} · ${title}` : title} icon="settings" tabDirty={dirty}
    onBeforeTabClose={dirty || pending ? () => {
      if (!pending) setDiscard('close')
      return false
    } : undefined}
    actions={<>
      {project && <Button size="sm" variant="ghost" icon="list" aria-label={returnLabel} title={returnLabel} onClick={() => openLink(projectConversationsTarget(projectId))}>
        <span className="pane-action-label">{returnLabel}</span>
      </Button>}
      {project && <IconButton size="sm" icon="search" label={search} aria-expanded={showSearch} onClick={toggleSearch} />}
      <IconButton size="sm" icon="layout-grid" label={t('All projects', '全部项目')} disabled={pending} onClick={leave} />
      {project && !archived && <Button variant="primary" size="sm" icon="save" aria-label={save} title={save} disabled={!settings.canSave}
        pending={action.pendingKey === 'update'} onClick={() => void settings.save()}><span className="pane-action-label">{save}</span></Button>}
    </>}
    toolbar={project && showSearch && <ScreenToolbar label={search} actions={<SearchBox size="sm" variant="toolbar" ariaLabel={search} placeholder={search}
      inputRef={focusSearch} value={q} onChange={changeQuery} />} />}>
    <Stack gap="xl" style={{ maxWidth: 'var(--conversation-max-width)', width: '100%', marginInline: 'auto' }}>
      <ProjectDetailState query={query} />
      {archived && <Callout tone="warn">{t('This project is archived. Restore it to edit settings.', '项目已归档，恢复后可修改设置。')}</Callout>}
      {action.error && <Callout tone="err">{action.error}</Callout>}
      {settings.dirty && <Stack direction="horizontal" align="center" wrap gap="sm">
        <span className="text-muted" role="status">{settings.stale
          ? t('This project changed elsewhere. Your unsaved settings are still here.', '项目已在其他位置更新。这里保留了你尚未保存的设置。')
          : t('Unsaved settings. Directories and reference materials save separately.', '设置尚未保存。工作目录和参考资料在各自的编辑框中单独保存。')}</span>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => setDiscard('settings')}>{t('Discard settings', '放弃设置修改')}</Button>
      </Stack>}
      {project && term && <ProjectHistory key={term} projectId={projectId} q={term} revision={revision} />}
      {project && form && <ProjectSettings project={project} form={form} dialog={dialog} />}
      {project && <PluginSlot name="memory" slotProps={{ projectId, disabled: archived || action.pendingKey === 'delete' || action.pendingKey === 'archive', onDirtyChange: setMemoryDirty }} />}
      {project && <ProjectReferences project={project} directory={directory} dialog={dialog} disabled={form?.disabled} />}
      {project && directory?.defaultGroupId && project.id !== directory.defaultGroupId && <ProjectManagement project={project}
        directory={directory} dirty={dirty} disabled={!query.ready || pending} action={action} accept={settings.accept} deleted={() => exit(false)} />}
    </Stack>
    {project && <ProjectResourceDialogs project={project} directory={directory} dialog={dialog}
      resourceAction={settings.resourceAction} resourcesSaved={settings.resourcesSaved} onDirtyChange={setResourceDirty} />}
    {project && !resourceDirty && selectedId !== undefined && <ProjectConversationDetails key={selectedId}
      project={project} revision={revision} selectedId={selectedId} close={closeDialog} saved={saved} />}
    {project && !resourceDirty && !archived && dialog.itemId === 'move' && <MoveConversation project={project} close={closeDialog} saved={() => { setMoves(n => n + 1); saved() }} />}
    <ConfirmDialog open={!!discard} danger onOpenChange={open => { if (!open) setDiscard(undefined) }}
      title={t('Discard changes?', '放弃修改？')} confirmText={t('Discard', '放弃修改')} cancelText={t('Cancel', '取消')}
      description={discard === 'settings' ? t('Reload saved settings and discard your changes to these fields?', '重新加载已保存的项目设置并放弃字段修改？')
        : t('Leaving this page will discard all unsaved project changes.', '离开此页会丢弃项目中所有未保存的修改。')}
      onConfirm={() => {
        setDiscard(undefined)
        if (discard === 'settings') settings.reset()
        else if (discard === 'close') closeTab?.({ force: true })
        else exit(true)
      }} />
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
    {projectId ? <ProjectSettingsPage dialog={dialog} key={projectId} projectId={projectId} directory={directory} scope={scope} />
      : <ProjectList dialog={dialog} scope={scope} directory={directory} />}
    {dialog.itemId === 'create' && <CreateProject close={() => dialog.close()}
      created={p => { dialog.close(); open(projectConversationsTarget(p.id)) }} />}
  </>
}

export { ProjectsPanel } from './overview.tsx'
export { ProjectReferencePreview } from './reference-preview.tsx'
