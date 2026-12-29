import { useCallback, useEffect, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  PluginQueryState, ResourceListRow, ResourceEditorDialog, type ResourceEditorDialogProps, isConversationArchived, nodeIssue, usePluginQuery,
  DirectoryPickerModal, formatErrorMessage,
  useConversationQuery, useConversationSummaries, useDirectoryMembership, useHostNodes, usePluginAction, usePluginContext, usePluginDoc, usePluginDocState, usePlugins, type UseScreenDialogResult,
} from '@helmx/plugin-client'
import {
  Badge, Button, Callout, Card, ConfirmDialog, EmptyState, Field, HelmxIcon, IconButton, List, ListRow,
  LoadingState, ModalDialog, ScreenSection, Select, Stack,
} from '@helmx/ui'
import type { ProjectSettingsState } from './use-project-settings.ts'
import type { ProjectFileConversation, ReadResourceResult } from '../context.js'
import type { Project, ProjectDirectory, ProjectResource } from '../contracts.ts'
import { isConsultation } from '../visibility.js'
import type { NoteScopeChoice, NotesSourcesDoc, NotesVaultsResult } from '../../notes/contracts.js'
import { projectSettingsTarget, useProjectLink, useProjectStandby, useText, type Workspace } from './project-model.ts'

type FileResource = Extract<ProjectResource, { kind: 'file' }>
type ReadableResource = Extract<ProjectResource, { kind: 'file' | 'reference' }>
type ScopeResource = Extract<ProjectResource, { kind: 'noteScope' }>
const notesId = 'builtin:notes'
const scopeLabel = ({ vault, folder }: ScopeResource | NoteScopeChoice) => folder ? `${vault} / ${folder}` : vault
const scopeChoice = ({ vault, folder, nodeId, vaultPath, name }: ScopeResource): NoteScopeChoice => ({
  kind: 'noteScope', vault, folder, nodeId, vaultPath, label: name,
})
const scopeEditor: ResourceEditorDialogProps<ScopeResource, NoteScopeChoice>['extra'] = {
  is: (item): item is ScopeResource => item.kind === 'noteScope',
  choice: scopeChoice,
  describe: choice => ({
    label: choice.folder.split('/').at(-1) || choice.label, hint: scopeLabel(choice),
    key: JSON.stringify([choice.vault, choice.folder, choice.nodeId, choice.vaultPath]),
  }),
  resource: ({ kind, vault, folder, nodeId, vaultPath }, fields) => ({ ...fields, kind, vault, folder, nodeId, vaultPath }),
  pickerProps: disabledScopes => ({ includeScopes: true, disabledScopes }),
}

interface ResourceDialogProps extends Pick<ProjectSettingsState, 'resourceAction' | 'resourcesSaved'> {
  project: Project; dialog: UseScreenDialogResult; onDirtyChange: (dirty: boolean) => void
}

function ResourceEditor({ project, itemId, close, resourceAction: action, resourcesSaved, onDirtyChange }: Omit<ResourceDialogProps, 'dialog'> & {
  itemId: string; close: () => void
}) {
  const t = useText()
  const [base] = useState(project)
  const original = base.resources.find(r => itemId === `edit-${r.id}`)
  const archived = project.archivedAt !== undefined
  const [saved, setSaved] = useState(false)
  useEffect(action.clearError, [action.clearError])
  useEffect(() => { if (saved) close() }, [saved, close])
  if (!original && itemId !== 'add-workspace' && itemId !== 'add-resource') return null
  const isDefault = !!original && original.id === base.defaultWorkspaceId
  return <ResourceEditorDialog<ScopeResource, NoteScopeChoice> resources={base.resources} item={original} extra={scopeEditor}
    picker={{ target: `${notesId}/picker`, label: t('Note', '笔记'), unavailable: t('Notes is unavailable.', '笔记插件不可用。') }}
    allowWorkspace={itemId === 'add-workspace' ? 'only' : false} onDirtyChange={onDirtyChange}
    pending={action.pending || saved} readOnly={archived} closeWatcher={false} onClose={close}
    error={archived ? t('Project archived. This draft cannot be saved.', '项目已归档，当前草稿无法保存。') : action.error}
    removeDescription={isDefault ? t('This also clears the default working directory. Files stay on disk.', '同时清除默认工作目录，磁盘文件会保留。') : undefined}
    onChange={resources => void action.run('update', {
      projectId: base.id, expectedUpdatedAt: base.updatedAt, resources,
      ...(isDefault && !resources.some(r => r.id === base.defaultWorkspaceId) ? { defaultWorkspaceId: null } : {}),
    }).then(next => {
      // A hidden tab still owns its settings draft. Delay only navigation until it wakes.
      if (next) { resourcesSaved(base, next); setSaved(true) }
    })} />
}

function canReadReference(c: Pick<ConversationSummary, 'parentConversationId' | 'tags' | 'ownedBy'>) {
  return c.parentConversationId === undefined && !isConversationArchived(c) && !isConsultation(c)
}

function ResourceConversationPicker({ members, source, select }: {
  members: ReturnType<typeof useConversationQuery>; source?: { id: number; title: string }; select: (id: number) => void
}) {
  const t = useText()
  const { rows, pending: loading, error, retry, previous, next } = members
  const choices = (rows ?? []).map(row => row.root).filter(canReadReference)
  const options = source && !choices.some(c => c.id === source.id) ? [source, ...choices] : choices
  return <>
    {error ? <PluginQueryState query={{ error, retry }} /> : loading && <LoadingState />}
    {options.length > 0 && <Field label={t('Read using a project conversation', '选择项目会话解析引用')}>
      <Select searchable value={source ? String(source.id) : ''} placeholder={t('Choose a conversation', '选择会话')}
        options={options.map(c => ({ value: String(c.id), label: `${c.title} #${c.id}` }))}
        onChange={event => select(Number(event.target.value))} />
    </Field>}
    {(previous || next) && <Stack direction="horizontal" gap="sm">
      <Button size="sm" disabled={!previous} onClick={previous}>{t('Previous page', '上一页')}</Button>
      <Button size="sm" disabled={!next} onClick={next}>{t('Next page', '下一页')}</Button>
    </Stack>}
    {!options.length && !loading && !error && !next && <Callout tone="warn">{t('Start an active conversation in this project to read this reference.', '请先在项目中新建一个会话，再读取此引用。')}</Callout>}
  </>
}

function ResourceReader({ projectId, resource, directory, close }: {
  projectId: string; resource: ReadableResource; directory?: ProjectDirectory; close: () => void
}) {
  const t = useText()
  const [pages, setPages] = useState([1])
  const offset = pages.at(-1)!
  const limit = 200
  const [selected, setSelected] = useState<number>()
  const reference = resource.kind === 'reference'
  const { pluginId } = usePluginContext()
  const groupBy = `groups:${pluginId}/directory` as const
  const members = useConversationQuery(reference && directory ? { groupBy, scope: `${groupBy}/${projectId}` } : undefined, directory?.revision)
  const selection = selected === undefined ? [] : [selected]
  const membership = useDirectoryMembership(pluginId, 'directory', directory, selection)
  const summaries = useConversationSummaries(selection)
  const sourceState = selected === undefined ? undefined : summaries.byId.get(selected)
  const candidate = sourceState?.summary
  const owner = selected === undefined ? undefined : membership.get(selected)
  const source = candidate && candidate.id === selected && owner === projectId && canReadReference(candidate) ? candidate : undefined
  const memberStatus = selected === undefined ? undefined : membership.status(selected)
  const conversationId = source?.id
  const query = usePluginQuery<ReadResourceResult>('read_resource', {
    projectId, resourceId: resource.id, offset, limit, ...(conversationId && { conversationId }),
  }, { enabled: !reference || !!conversationId })
  const { data } = query
  return <ModalDialog open size="lg" allowFullscreen mobilePreview closeWatcher={false} title={resource.name} onClose={close}
    meta={<span className="mono">{reference ? resource.reference.provider : `${resource.nodeId} · ${resource.path}`}</span>}
    footer={<>
      {data && <span className="tabular-nums">{data.totalLines ? `${offset}–${(data.nextOffset ?? data.totalLines + 1) - 1} / ` : ''}{data.totalLines}</span>}
      <div className="flex-1" />
      <IconButton size="sm" label={t('Previous page', '上一页')} disabled={offset === 1} icon="chevron-left" onClick={() => setPages(pages.slice(0, -1))} />
      <IconButton size="sm" label={t('Next page', '下一页')} disabled={!data?.nextOffset} icon="chevron-right" onClick={() => { if (data?.nextOffset) setPages([...pages, data.nextOffset]) }} />
    </>}>
    {reference && <ResourceConversationPicker members={members} source={source} select={id => { setSelected(id); setPages([1]) }} />}
    {reference && selected !== undefined && membership.error && <PluginQueryState query={membership} />}
    {reference && selected !== undefined && sourceState?.loadError && <PluginQueryState query={{ error: sourceState.loadError, retry: summaries.reload }} />}
    {reference && selected !== undefined && (sourceState?.missing || memberStatus === 'missing' || memberStatus === 'child'
      || (owner !== undefined && owner !== projectId) || (candidate && !canReadReference(candidate))) &&
      <Callout tone="warn">{t('Conversation unavailable', '会话不可用')}</Callout>}
    {(!reference || conversationId !== undefined) && <PluginQueryState query={query} />}
    {data && <><pre className="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{data.content}</pre>
      {data.truncated && <Badge>{t('Partial preview', '部分预览')}</Badge>}
      {data.readMoreHint && <Callout tone="info">{data.readMoreHint}</Callout>}</>}
  </ModalDialog>
}

interface RowOptions { edit?: React.ReactNode; onNavigate?: () => void }

function DirectoryRow({ resource, project, edit, quick, onNavigate }: RowOptions & { resource: Workspace; project: Project; quick: boolean }) {
  const t = useText()
  const standby = useProjectStandby(project, resource)
  const [browsing, setBrowsing] = useState(false)
  const here = t('New conversation here', '在此新建会话')
  const create = t(`New conversation in ${resource.name}`, `在「${resource.name}」新建会话`)
  const start = () => { if (standby.open()) onNavigate?.() }
  return <>
    <ListRow leading={<HelmxIcon name={quick ? 'plus' : 'folder'} size={15} />}
      title={<>{resource.name} {project.defaultWorkspaceId === resource.id && <Badge tone="accent">{t('Default', '默认')}</Badge>}</>}
      meta={standby.issue ? <Badge tone="warn">{standby.issue}</Badge> : resource.nodeId} description={<span className="mono">{resource.cwd}</span>}
      disabled={!!standby.issue} onSelect={quick ? start : () => setBrowsing(true)} aria-label={quick ? create : t(`Browse ${resource.name}`, `浏览「${resource.name}」`)}
      trailing={!quick && <IconButton size="xs" label={create} icon="plus" disabled={!!standby.issue} onClick={start} />} actions={edit} />
    {browsing && !standby.issue && <DirectoryPickerModal open nodeId={resource.nodeId} initialPath={resource.cwd}
      copy={{ title: `${resource.name} · ${resource.nodeId}`, confirm: here, pickRow: t('New conversation', '新建会话') }}
      onClose={() => setBrowsing(false)} onSelect={cwd => { setBrowsing(false); standby.open(cwd) }} />}
  </>
}

function ScopeRow({ resource, active, edit, onNavigate }: RowOptions & { resource: ScopeResource; active: boolean }) {
  const t = useText()
  if (!active) return <ListRow title={resource.name} disabled description={scopeLabel(resource)} actions={edit}
    meta={<Badge tone="warn">{t('Notes is unavailable.', '笔记插件不可用。')}</Badge>} />
  return <ActiveScopeRow resource={resource} edit={edit} onNavigate={onNavigate} />
}

function ActiveScopeRow({ resource, edit, onNavigate }: RowOptions & { resource: ScopeResource }) {
  const t = useText()
  const { notify } = usePluginContext()
  const openLink = useProjectLink()
  const nodes = useHostNodes()
  const sources = usePluginDocState<NotesSourcesDoc>('sources', notesId)
  const { vault, nodeId, vaultPath, folder } = resource
  const source = sources.data?.vaults.find(v => v.id === vault)
  const unavailable = t('Vault unavailable or changed', '笔记库不可用或已变更')
  const changed = vault !== 'default' && sources.data && (!source || source.nodeId !== nodeId || source.path !== vaultPath)
  const issue = nodeIssue(nodes, nodeId, t) ?? (changed ? unavailable : undefined)
  const open = usePluginAction<NotesVaultsResult>({ notifyError: true, onSuccess: ({ vaults }) => {
    const current = vaults.find(v => v.id === vault)
    if (!current?.online || !current.exists || current.nodeId !== nodeId || current.path !== vaultPath) {
      notify(unavailable, 'warning')
      return
    }
    const target = `screen:${notesId}/library?vault=${encodeURIComponent(vault)}`
    openLink(folder ? `${target}&folder=${encodeURIComponent(folder)}` : target)
    onNavigate?.()
  } })
  return <ListRow leading={<HelmxIcon name={folder ? 'folder' : 'book-open'} size={15} />} title={resource.name}
    description={<span className="mono">{nodeId} · {scopeLabel(resource)}</span>} actions={edit}
    meta={<Badge tone={issue ? 'warn' : undefined}>{issue ?? (folder ? t('Notes folder', '笔记目录') : t('Vault', '笔记库'))}</Badge>}
    disabled={!!issue || open.pending} onSelect={() => void open.run('vaults', {}, { pluginId: notesId })} />
}

interface ResourceGroupProps {
  project: Project; onNavigate?: () => void; dialog?: UseScreenDialogResult; disabled?: boolean
}

function ResourceGroup<R extends ProjectResource>({ project, dialog, disabled, workspaces, resources, children }: ResourceGroupProps & {
  workspaces?: boolean; resources: R[]; children: (resource: R, edit: React.ReactNode) => React.ReactNode
}) {
  const t = useText()
  const label = workspaces ? t('Working directories', '工作目录') : t('Reference materials', '参考资料')
  const add = workspaces ? t('Add working directory', '添加工作目录') : t('Add resource', '添加资料')
  const full = project.resources.length >= 64
  const editable = dialog && project.archivedAt === undefined
  if (!dialog && !resources.length) return null
  const actions = editable && <Button size="sm" icon="plus" aria-label={add} disabled={disabled || full}
    onClick={() => dialog.openItem(workspaces ? 'add-workspace' : 'add-resource')}
    title={full ? t('Limit of 64 resources', '最多添加 64 项资料') : add}>{t('Add', '添加')}</Button>
  const content = resources.length ? <List label={label} density="compact">{resources.map(r => children(r, editable &&
    <IconButton size="xs" icon="pencil" disabled={disabled} label={t(`Edit ${r.name}`, `编辑「${r.name}」`)} onClick={() => dialog.openItem(`edit-${r.id}`)} />))}</List>
    : <EmptyState compact title={workspaces ? t('No working directories', '还没有工作目录') : t('No reference materials', '还没有参考资料')} />
  if (!dialog) return <ScreenSection title={label} count={resources.length} rule>{content}</ScreenSection>
  const heading = <>{label} <span className="text-muted tabular-nums">{resources.length}</span></>
  return workspaces ? <Stack gap="sm">
    <Stack direction="horizontal" justify="between" align="center"><span className="helmx-field-label">{heading}</span>{actions}</Stack>
    {content}
  </Stack> : <Card variant="subtle" title={heading} actions={actions}>{content}</Card>
}

export function ProjectDirectories({ setDefault, ...props }: ResourceGroupProps & { setDefault?: (id: string) => void }) {
  const t = useText()
  const { project, dialog, disabled, onNavigate } = props
  return <ResourceGroup {...props} workspaces resources={project.resources.filter(r => r.kind === 'workspace')}>
    {(r, edit) => <DirectoryRow key={r.id} project={project} resource={r} quick={!dialog} onNavigate={onNavigate}
      edit={edit && <>
        {setDefault && <IconButton size="xs" icon="star" disabled={disabled || r.id === project.defaultWorkspaceId}
          label={t(`Set ${r.name} as default`, `将「${r.name}」设为默认`)} onClick={() => setDefault(r.id)} />}
        {edit}
      </>} />}
  </ResourceGroup>
}

export function ProjectReferences({ directory, ...props }: ResourceGroupProps & { directory?: ProjectDirectory }) {
  const { project, dialog, onNavigate } = props
  const { plugins } = usePlugins()
  const ctx = usePluginContext()
  const openLink = useProjectLink()
  const preview = (file: ReadableResource) => {
    if (dialog) return dialog.openItem(`file-${file.id}`)
    openLink(projectSettingsTarget(project.id, `file-${file.id}`))
    onNavigate?.()
  }
  const absolutePath = /^(\/|[a-z]:[\\/]|\\\\)/i
  const [fileToOpen, setFileToOpen] = useState<FileResource>()
  const fileSource = usePluginQuery<ProjectFileConversation>('file_conversation', {
    projectId: project.id, resourceId: fileToOpen?.id,
  }, { enabled: fileToOpen !== undefined, revision: directory?.revision })
  useEffect(() => {
    const source = fileSource.data
    if (!fileToOpen || !fileSource.ready || !source) return
    setFileToOpen(undefined)
    const file = project.resources.find(r => r.id === fileToOpen.id)
    if (file?.kind !== 'file' || file.path !== fileToOpen.path || file.nodeId !== fileToOpen.nodeId) return
    if (source.conversationId === null || !ctx.openWorkspaceFile) { preview(file); return }
    const openWorkspaceFile = ctx.openWorkspaceFile
    const { path } = file
    async function open(conversationId: number) {
      try {
        if (await openWorkspaceFile({ conversationId, path, ...(onNavigate && { mode: 'modal' }) })) onNavigate?.()
      } catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
    }
    void open(source.conversationId)
  }, [fileToOpen, fileSource, project.resources, ctx, onNavigate, preview])
  const openFile = (file: FileResource) => {
    // Relative files cannot be resolved from another conversation's working directory.
    if (absolutePath.test(file.path) && ctx.openWorkspaceFile) setFileToOpen(file)
    else { setFileToOpen(undefined); preview(file) }
  }
  return <>
    {fileToOpen && <PluginQueryState query={fileSource} />}
    <ResourceGroup {...props} resources={project.resources.filter(r => r.kind !== 'workspace')}>
      {(r, edit) => {
        if (r.kind === 'noteScope') return <ScopeRow key={r.id} resource={r} active={plugins.some(p => p.id === notesId && p.enabled)} edit={edit} onNavigate={onNavigate} />
        return <ResourceListRow key={r.id} resource={r} actions={edit} onOpen={() => {
          if (r.kind === 'file') return openFile(r)
          if (!r.reference.target) return preview(r)
          openLink(r.reference.target)
          onNavigate?.()
        }} />
      }}
    </ResourceGroup>
  </>
}

export function ProjectQuickResources({ project, onNavigate }: { project: Project; onNavigate?: () => void }) {
  const directory = usePluginDoc<ProjectDirectory>('directory')
  const t = useText()
  if (!project.resources.length) return <EmptyState compact icon="folder" title={t('No resources yet', '还没有资料')} />
  return <Stack gap="sm">
    <ProjectDirectories project={project} onNavigate={onNavigate} />
    <ProjectReferences project={project} directory={directory} onNavigate={onNavigate} />
  </Stack>
}

export function ProjectResourceDialogs({ directory, ...props }: ResourceDialogProps & { directory?: ProjectDirectory }) {
  const { project, dialog, resourceAction, onDirtyChange } = props
  const t = useText()
  const [draft, setDraft] = useState<string>()
  const itemId = draft ?? dialog.itemId
  const dirtyChanged = useCallback((dirty: boolean) => {
    setDraft(dirty ? itemId : undefined)
    onDirtyChange(dirty)
  }, [itemId, onDirtyChange])
  const leaving = !!draft && draft !== dialog.itemId
  const close = () => {
    dirtyChanged(false)
    if (!leaving) dialog.close()
  }
  const preview = project.resources.find(r => itemId === `file-${r.id}`)
  if (preview?.kind === 'file' || preview?.kind === 'reference') return <ResourceReader key={preview.id} projectId={project.id}
    resource={preview} directory={directory} close={() => dialog.close()} />
  if (!itemId || (!draft && project.archivedAt !== undefined)) return null
  return <>
    <ResourceEditor key={itemId} {...props} itemId={itemId} close={close} onDirtyChange={dirtyChanged} />
    <ConfirmDialog danger open={leaving && !resourceAction.pending}
      title={t('Discard resource edits?', '放弃资料修改？')} description={t('This removes your unsaved changes.', '未保存的资料修改将丢失。')}
      confirmText={t('Discard', '放弃修改')} cancelText={t('Cancel', '取消')}
      onOpenChange={() => {}} onCancel={() => dialog.openItem(itemId)} onConfirm={close} />
  </>
}
