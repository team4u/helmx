import { useMemo, useState } from 'react'
import {
  PluginQueryState, PluginSlot, nodeIssue, usePluginQuery,
  DirectoryInput, DirectoryPickerModal, buildNodeSelectOptions, formatErrorMessage, resolveSchemaFieldCopy, useConversations,
  useHostNodes, useHostProfiles, usePluginAction, usePluginClientHost, usePluginContext, usePluginDoc, usePluginDocState, usePlugins, type UseScreenDialogResult,
} from '@helmx/plugin-client'
import {
  Badge, Button, Callout, ConfirmDialog, EmptyState, Field, HelmxIcon, IconButton, Input, List, ListRow,
  ModalDialog, ScreenSection, SegmentedControl, Select, Stack,
} from '@helmx/ui'
import type { Project, ProjectDirectory, ProjectResource } from '../contracts.ts'
import { nameKey, suggestResourceNames } from '../resource-names.js'
import type { NoteScopeChoice, NoteSelection, NotesPickerProps, NotesSourcesDoc, NotesVaultsResult } from '../../notes/contracts.js'
import { projectTarget, useProjectLink, useProjectStandby, useText, type Workspace } from './project-model.ts'
import { ProjectArtifacts } from './artifacts.tsx'
import { SaveButtons } from './shared.tsx'

type FileResource = Extract<ProjectResource, { kind: 'file' }>
type ScopeResource = Extract<ProjectResource, { kind: 'noteScope' }>
type EditorKind = Exclude<ProjectResource['kind'], 'noteScope'>
const notesId = 'builtin:notes'
const editorKind = (item: ProjectResource): EditorKind => item.kind === 'noteScope' ? 'reference' : item.kind
const scopeLabel = ({ vault, folder }: ScopeResource | NoteScopeChoice) => folder ? `${vault} / ${folder}` : vault
const scopeChoice = ({ vault, folder, nodeId, vaultPath, name }: ScopeResource): NoteScopeChoice => ({
  kind: 'noteScope', vault, folder, nodeId, vaultPath, label: name,
})
const selectionLabel = (item: NoteSelection) => 'reference' in item ? item.reference.label : item.folder.split('/').at(-1) || item.label
const selectionHint = (item: NoteSelection) => 'reference' in item ? item.reference.hint ?? item.reference.id : scopeLabel(item)
function changedSelection(item: ProjectResource, choice?: NoteSelection) {
  if (!choice) return false
  if ('reference' in choice) return item.kind !== 'reference' || item.reference.provider !== choice.reference.provider || item.reference.id !== choice.reference.id
  return item.kind !== 'noteScope' || item.vault !== choice.vault || item.folder !== choice.folder
    || item.nodeId !== choice.nodeId || item.vaultPath !== choice.vaultPath
}
function noteResource(choice: NoteSelection, id: string, name: string): ProjectResource {
  if ('reference' in choice) return { id, name, kind: 'reference', reference: choice.reference }
  const { kind, vault, folder, nodeId, vaultPath } = choice
  return { id, name, kind, vault, folder, nodeId, vaultPath }
}

const newId = () => crypto.getRandomValues(new Uint32Array(4)).join('-')

function ResourceEditor({ project, item, close, saved, notesEnabled }: {
  project: Project; item?: ProjectResource; close: () => void; saved: () => void; notesEnabled: boolean
}) {
  const t = useText()
  const ctx = usePluginContext()
  const nodes = useHostNodes()
  const [base] = useState(project)
  const [original] = useState(item)
  const [kind, setKind] = useState<EditorKind>(item ? editorKind(item) : 'workspace')
  const [name, setName] = useState(item?.name ?? '')
  const [node, setNode] = useState(item && item.kind !== 'reference' ? item.nodeId : '')
  const [path, setPath] = useState(item?.kind === 'workspace' ? item.cwd : item?.kind === 'file' ? item.path : '')
  const [choices, setChoices] = useState<NoteSelection[]>(() => item?.kind === 'reference' ? [{ reference: item.reference }]
    : item?.kind === 'noteScope' ? [scopeChoice(item)] : [])
  const disabledScopes = useMemo(() => base.resources.flatMap(r => r.kind === 'noteScope' && r.id !== original?.id ? [scopeChoice(r)] : []), [base, original])
  const [selectionValid, setSelectionValid] = useState(false)
  const disabledIds = useMemo(() => base.resources.flatMap(r => r.kind === 'reference' && r.id !== original?.id && r.reference.provider === notesId
    ? [r.reference.id] : []), [base, original])
  const [removing, setRemoving] = useState(false)
  const action = usePluginAction({ onSuccess: saved })
  const workspace = kind === 'workspace'
  const reference = kind === 'reference'
  const issue = !reference && node ? nodeIssue(nodes, node, t) : undefined
  const choice = choices.length === 1 ? choices[0] : undefined
  const available = 64 - base.resources.length
  const remaining = Math.max(0, available - choices.length)
  const overLimit = !original && (reference ? choices.length : 1) > available
  const existing = base.resources.filter(r => r.id !== original?.id).map(r => r.name)
  const suggested = reference && !overLimit ? suggestResourceNames(existing, choices.map(selectionLabel)) : []
  const display = name.trim() || (reference ? suggested[0] : path.trim().split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 120))
  const duplicate = display && existing.some(n => nameKey(n) === nameKey(display))
  const changed = !original || display !== original.name || (original.kind === 'reference' || original.kind === 'noteScope'
    ? changedSelection(original, choice) : node !== original.nodeId || path.trim() !== (original.kind === 'workspace' ? original.cwd : original.path))
  const valid = !!display && changed && !overLimit && !duplicate && (reference
    ? choices.length > 0 && (notesEnabled ? selectionValid : !!original && !changedSelection(original, choice))
    : !!node && !issue && !!path.trim() && path.trim().length <= 2048)
  const update = (resources: ProjectResource[], clearDefault = false) => void action.run('update', {
    projectId: base.id, expectedUpdatedAt: base.updatedAt, resources, ...(clearDefault ? { defaultWorkspaceId: null } : {}),
  })
  const submit = () => {
    if (!valid || action.pending || !display) return
    const items: ProjectResource[] = reference
      ? choices.map((item, i) => noteResource(item, original?.id ?? newId(), choice ? display : suggested[i]!))
      : [workspace ? { id: original?.id ?? newId(), name: display, kind, nodeId: node, cwd: path.trim() }
        : { id: original?.id ?? newId(), name: display, kind, nodeId: node, path: path.trim() }]
    update(original ? base.resources.map(r => r.id === original.id ? items[0]! : r) : [...base.resources, ...items])
  }
  const remove = t('Remove resource', '移除资料')
  const isDefault = !!original && original.id === base.defaultWorkspaceId
  return <ModalDialog open fullscreenOnMobile closeWatcher={false} initialFocus="first-field" onClose={close} closeDisabled={action.pending}
    title={original?.name ?? t('Add resource', '添加资料')} onSubmit={valid ? submit : undefined}
    footer={<>
      {original && <Button variant="danger" size="sm" disabled={action.pending} onClick={() => setRemoving(true)}>{remove}</Button>}
      <SaveButtons close={close} submit={submit} disabled={!valid} pending={action.pending} />
    </>}>
    <Stack gap="md">
      {action.error && <Callout tone="err">{action.error}</Callout>}
      {!original && <SegmentedControl<EditorKind> value={kind} aria-label={t('Resource type', '资料类型')}
        onValueChange={next => { setKind(next); setName(''); setPath(''); setChoices([]) }} items={[
          { value: 'workspace', label: t('Directory', '工作目录') }, { value: 'file', label: t('File', '文件') },
          { value: 'reference', label: t('Note', '笔记') },
        ]} />}
      {!reference && <>
        <Field required label={t('Node', '节点')} error={issue}>
          <Select value={node} searchable placeholder={t('Choose a node', '选择节点')} disabled={!nodes}
            options={buildNodeSelectOptions(nodes ?? [], node, resolveSchemaFieldCopy(ctx.locale), { allowUnset: false })}
            onChange={e => { setNode(e.target.value); setPath('') }} />
        </Field>
        <Field required label={workspace ? t('Working directory', '工作目录') : t('File path', '文件路径')}>
          <DirectoryInput key={node} value={path} onChange={setPath} nodeId={node} mode={workspace ? 'directory' : 'file'} disabled={!node || !!issue} />
        </Field>
      </>}
      {reference && <PluginSlot name={`${notesId}/picker`} mode="single"
        fallback={<Callout tone="warn">{t('Notes is unavailable.', '笔记插件不可用。')}</Callout>}
        slotProps={{
          includeScopes: true, multiple: !original, disabledScopes, disabledIds, disabledReason: t('Already added', '已添加'), value: choices,
          onValidityChange: setSelectionValid,
          onChange: next => { setChoices(next); if (!original) setName('') },
        } satisfies NotesPickerProps} />}
      {reference && !original && <div className="flex-row">
        <span className="text-muted tabular-nums flex-1" role="status">{t(`${choices.length} selected · ${remaining} remaining`, `已选 ${choices.length} 项 · 剩余 ${remaining} 项`)}</span>
        {!!choices.length && <Button size="xs" variant="ghost" onClick={() => { setChoices([]); setName('') }}>{t('Clear selection', '清空选择')}</Button>}
      </div>}
      {overLimit && <Callout tone="warn"><span role="alert">{t(`Limit of 64 resources. You can add ${available} more.`, `项目资料最多 64 项，还可添加 ${available} 项。`)}</span></Callout>}
      {(!reference || choice) && <Field label={t('Display name', '显示名称')} hint={choice && selectionHint(choice)}
        error={duplicate ? t('This name is already in use.', '该名称已被使用。') : undefined}>
        <Input value={name} maxLength={120} placeholder={display} onChange={e => setName(e.target.value)} />
      </Field>}
    </Stack>
    {original && <ConfirmDialog danger open={removing} onOpenChange={setRemoving} title={remove}
      description={isDefault ? t('This also clears the default working directory. Files stay on disk.', '同时清除默认工作目录，磁盘文件会保留。')
        : t('The source will be kept.', '原始资料会保留。')} confirmText={t('Remove', '移除')} cancelText={t('Cancel', '取消')}
      onConfirm={() => { setRemoving(false); update(base.resources.filter(r => r.id !== original.id), isDefault) }} />}
  </ModalDialog>
}

function FileReader({ projectId, file, close }: { projectId: string; file: FileResource; close: () => void }) {
  const t = useText()
  const [pages, setPages] = useState([1])
  const offset = pages.at(-1)!
  const limit = 200
  const query = usePluginQuery<{ content: string; totalLines: number; truncated: boolean; nextOffset?: number }>('read_resource', { projectId, resourceId: file.id, offset, limit })
  const { data } = query
  return <ModalDialog open fullscreenOnMobile size="lg" dockable closeWatcher={false} title={file.name} onClose={close}
    meta={<span className="mono">{file.nodeId} · {file.path}</span>}
    footer={<>
      {data && <span className="tabular-nums">{data.totalLines ? `${offset}–${(data.nextOffset ?? data.totalLines + 1) - 1} / ` : ''}{data.totalLines}</span>}
      <div className="flex-1" />
      <IconButton size="sm" label={t('Previous page', '上一页')} disabled={offset === 1} icon="chevron-left" onClick={() => setPages(pages.slice(0, -1))} />
      <IconButton size="sm" label={t('Next page', '下一页')} disabled={!data?.nextOffset} icon="chevron-right" onClick={() => { if (data?.nextOffset) setPages([...pages, data.nextOffset]) }} />
    </>}>
    <PluginQueryState query={query} />
    {data && <><pre className="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{data.content}</pre>
      {data.truncated && <Badge>{t('Partial preview', '部分预览')}</Badge>}</>}
  </ModalDialog>
}

interface RowOptions { edit?: React.ReactNode; onNavigate?: () => void }

function DirectoryRow({ resource, project, edit, quick, onNavigate }: RowOptions & { resource: Workspace; project: Project; quick: boolean }) {
  const t = useText()
  const ctx = usePluginContext()
  const standby = useProjectStandby(project, resource)
  const [browsing, setBrowsing] = useState(false)
  const here = t('New conversation here', '在此新建会话')
  const create = t(`New conversation in ${resource.name}`, `在「${resource.name}」新建会话`)
  const start = () => {
    if (!onNavigate) return standby.open()
    // The mobile sheet must stay open if the host rejects the standby target.
    try {
      ctx.openAgentStandby(project.defaultProfileId, {
        nodeId: resource.nodeId, cwd: resource.cwd, draftScope: { pluginId: ctx.pluginId, id: project.id },
      })
      onNavigate()
    } catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
  }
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
  const profiles = useHostProfiles()
  const sources = usePluginDocState<NotesSourcesDoc>('sources', notesId)
  const { vault, nodeId, vaultPath, folder } = resource
  const source = sources.data?.vaults.find(v => v.id === vault)
  const profile = profiles?.find(p => p.id === 'notes')
  const unavailable = t('Vault unavailable or changed', '笔记库不可用或已变更')
  const changed = vault === 'default'
    ? profile && (profile.nodeId || 'local') !== nodeId
    : sources.data && (!source || source.nodeId !== nodeId || source.path !== vaultPath)
  const issue = nodeIssue(nodes, nodeId, t) ?? (changed ? unavailable : undefined)
  const open = usePluginAction<NotesVaultsResult>({ notifyError: true, onSuccess: ({ vaults }) => {
    // Compare resolved vault paths here. Profile cwd may use a different path spelling.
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

function ResourceRows({ project, directory, plugins, quick = false, preview, editResource, onNavigate }: {
  project: Project; directory?: ProjectDirectory; plugins: ReturnType<typeof usePlugins>['plugins']; quick?: boolean; preview: (file: FileResource) => void
  editResource?: (item: ProjectResource) => void; onNavigate?: () => void
}) {
  const t = useText()
  const ctx = usePluginContext()
  const nodes = useHostNodes()
  const conversations = useConversations()
  const openLink = useProjectLink()
  const projectId = project.id
  const openFile = async (file: FileResource) => {
    // Relative files cannot be resolved from another conversation's working directory.
    const absolute = /^(\/|[a-z]:[\\/]|\\\\)/i.test(file.path)
    const member = absolute && conversations.find(c => (directory ? directory.byConversation[c.id] === projectId : c.id === project.mainConversationId)
      && (c.nodeId ?? 'local') === file.nodeId)
    if (!member || !ctx.openWorkspaceFile) { preview(file); return }
    try {
      if (await ctx.openWorkspaceFile({ conversationId: member.id, path: file.path, ...(onNavigate && { mode: 'modal' }) })) onNavigate?.()
    } catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
  }
  const labels = { workspace: t('Working directories', '工作目录'), file: t('Files', '文件'), reference: t('Notes and references', '笔记与引用'),
    allReferences: t('Reference materials', '参考资料') }
  const groups = quick ? ['workspace', 'allReferences'] as const : ['workspace', 'file', 'reference'] as const
  return <>
    {!project.resources.length && <EmptyState compact icon="folder" title={t('No resources yet', '还没有资料')} hint={t('Keep working directories, files and notes here.', '在这里集中管理工作目录、文件和笔记。')} />}
    {groups.map(kind => {
      const resources = project.resources.filter(r => kind === 'allReferences' ? r.kind !== 'workspace' : editorKind(r) === kind)
      if (!resources.length) return null
      return <ScreenSection key={kind} title={labels[kind]} count={resources.length} rule>
        <List label={labels[kind]} density={quick ? 'compact' : 'default'}>{resources.map(r => {
          const edit = editResource && <IconButton size="xs" icon="edit" label={t(`Edit ${r.name}`, `编辑「${r.name}」`)} onClick={() => editResource(r)} />
          if (r.kind === 'noteScope') return <ScopeRow key={r.id} resource={r} active={plugins.some(p => p.id === notesId && p.enabled)} edit={edit} onNavigate={onNavigate} />
          if (r.kind === 'workspace') return <DirectoryRow key={r.id} project={project} resource={r} edit={edit} quick={quick} onNavigate={onNavigate} />
          const issue = r.kind === 'file' ? nodeIssue(nodes, r.nodeId, t)
            : !r.reference.target || !plugins.some(p => p.id === r.reference.provider && p.enabled) ? t('Reference unavailable', '引用不可用') : undefined
          return <ListRow key={r.id} leading={<HelmxIcon name={r.kind === 'file' ? 'file' : 'file-text'} size={15} />} title={r.name}
            meta={issue ? <Badge tone="warn">{issue}</Badge> : r.kind === 'file' ? r.nodeId : undefined}
            description={<span className="mono">{r.kind === 'file' ? r.path : r.reference.hint ?? r.reference.id}</span>}
            disabled={!!issue} onSelect={() => {
              if (r.kind === 'file') return void openFile(r)
              openLink(r.reference.target!)
              onNavigate?.()
            }} actions={edit} />
        })}</List>
      </ScreenSection>
    })}
  </>
}

export function ProjectQuickResources({ project, onNavigate }: { project: Project; onNavigate?: () => void }) {
  const t = useText()
  const directory = usePluginDoc<ProjectDirectory>('directory')
  const openLink = useProjectLink()
  const { plugins } = usePlugins()
  const { slots } = usePluginClientHost()
  const manage = (file?: FileResource) => {
    const target = `${projectTarget(project.id)}&tab=resources`
    openLink(file ? `${target}&dialog=file-${encodeURIComponent(file.id)}` : target)
    onNavigate?.()
  }
  return <Stack gap="sm">
    <ResourceRows plugins={plugins} quick project={project} directory={directory} preview={manage} onNavigate={onNavigate} />
    <ProjectArtifacts compact projectId={project.id} onNavigate={onNavigate} />
    <Stack direction="horizontal" wrap gap="sm">
      {!!slots.collectItems('builtin:projects/memory', undefined).length &&
        <Button size="sm" icon="book-open" onClick={() => manage()}>{t('Project memory', '项目记忆')}</Button>}
      <Button size="sm" icon="settings" onClick={() => manage()}>{t('Manage resources', '集中管理资料')}</Button>
    </Stack>
  </Stack>
}

export function ProjectResources({ project, directory, dialog, refresh }: {
  project: Project; directory?: ProjectDirectory; dialog: UseScreenDialogResult; refresh: () => void
}) {
  const { plugins } = usePlugins()
  const notesEnabled = plugins.some(p => p.id === notesId && p.enabled)
  const projectId = project.id
  const canEdit = project.archivedAt === undefined
  const editing = project.resources.find(r => dialog.itemId === `edit-${r.id}`)
  const preview = project.resources.find(r => dialog.itemId === `file-${r.id}`)
  return <Stack gap="md">
    <ResourceRows plugins={plugins} project={project} directory={directory} preview={file => dialog.openItem(`file-${file.id}`)}
      editResource={canEdit ? r => dialog.openItem(`edit-${r.id}`) : undefined} />
    {canEdit && (dialog.itemId === 'add-resource' || editing) && <ResourceEditor key={dialog.itemId} project={project} item={editing}
      notesEnabled={notesEnabled} close={() => dialog.close()} saved={() => { dialog.close(); refresh() }} />}
    {preview?.kind === 'file' && <FileReader key={preview.id} projectId={projectId} file={preview} close={() => dialog.close()} />}
  </Stack>
}
