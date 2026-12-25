import { useMemo, useState } from 'react'
import {
  PluginQueryState, PluginSlot, usePluginQuery,
  DirectoryInput, DirectoryPickerModal, buildNodeSelectOptions, formatErrorMessage, resolveSchemaFieldCopy, useConversations,
  useHostNodes, usePluginAction, usePluginContext, usePlugins, type UseScreenDialogResult,
} from '@helmx/plugin-client'
import {
  Badge, Button, Callout, ConfirmDialog, EmptyState, Field, HelmxIcon, IconButton, Input, List, ListRow,
  ModalDialog, ScreenSection, SegmentedControl, Select, Stack,
} from '@helmx/ui'
import type { Project, ProjectDirectory, ProjectResource } from '../contracts.ts'
import { nameKey, suggestResourceNames } from '../resource-names.js'
import type { NoteChoice, NotesPickerProps } from '../../notes/contracts.js'
import { nodeIssue, useProjectStandby, useText, type Workspace } from './project-model.ts'
import { SaveButtons } from './shared.tsx'

type FileResource = Extract<ProjectResource, { kind: 'file' }>
const notesId = 'builtin:notes'
const newId = () => crypto.getRandomValues(new Uint32Array(4)).join('-')

function ResourceEditor({ project, item, close, saved, notesEnabled }: {
  project: Project; item?: ProjectResource; close: () => void; saved: () => void; notesEnabled: boolean
}) {
  const t = useText()
  const ctx = usePluginContext()
  const nodes = useHostNodes()
  const [base] = useState(project)
  const [original] = useState(item)
  const [kind, setKind] = useState<ProjectResource['kind']>(item?.kind ?? 'workspace')
  const [name, setName] = useState(item?.name ?? '')
  const [node, setNode] = useState(item && item.kind !== 'reference' ? item.nodeId : '')
  const [path, setPath] = useState(item?.kind === 'workspace' ? item.cwd : item?.kind === 'file' ? item.path : '')
  const [choices, setChoices] = useState<NoteChoice[]>(item?.kind === 'reference' ? [{ reference: item.reference }] : [])
  const disabledIds = useMemo(() => base.resources.flatMap(r => r.kind === 'reference' && r.id !== original?.id && r.reference.provider === notesId
    ? [r.reference.id] : []), [base, original])
  const [removing, setRemoving] = useState(false)
  const action = usePluginAction({ onSuccess: saved })
  const workspace = kind === 'workspace'
  const reference = kind === 'reference'
  const issue = !reference && node ? nodeIssue(nodes, node, t) : undefined
  const note = choices.length === 1 ? choices[0]!.reference : undefined
  const available = 64 - base.resources.length
  const remaining = Math.max(0, available - choices.length)
  const overLimit = !original && (reference ? choices.length : 1) > available
  const existing = base.resources.filter(r => r.id !== original?.id).map(r => r.name)
  const suggested = reference && !overLimit ? suggestResourceNames(existing, choices.map(c => c.reference.label)) : []
  const display = name.trim() || (reference ? suggested[0] : path.trim().split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 120))
  const duplicate = display && existing.some(n => nameKey(n) === nameKey(display))
  const offline = choices.some(c => c.nodeId && nodes?.some(n => n.id === c.nodeId && !n.online))
  const changed = !original || display !== original.name || (original.kind === 'reference'
    ? note?.id !== original.reference.id : node !== original.nodeId || path.trim() !== (original.kind === 'workspace' ? original.cwd : original.path))
  const valid = !!display && changed && !overLimit && !duplicate && (reference
    ? choices.length > 0 && !offline && (notesEnabled || (original?.kind === 'reference' && note === original.reference))
    : !!node && !issue && !!path.trim() && path.trim().length <= 2048)
  const update = (resources: ProjectResource[], clearDefault = false) => void action.run('update', {
    projectId: base.id, expectedUpdatedAt: base.updatedAt, resources, ...(clearDefault ? { defaultWorkspaceId: null } : {}),
  })
  const submit = () => {
    if (!valid || action.pending || !display) return
    const items: ProjectResource[] = reference
      ? choices.map(({ reference }, i) => ({ id: original?.id ?? newId(), kind: 'reference', name: note ? display : suggested[i]!, reference }))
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
      {!original && <SegmentedControl<ProjectResource['kind']> value={kind} aria-label={t('Resource type', '资料类型')}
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
          multiple: !original, disabledIds, disabledReason: t('Already added', '已添加'), value: choices,
          onChange: next => { setChoices(next); if (!original) setName('') },
        } satisfies NotesPickerProps} />}
      {reference && !original && <div className="flex-row">
        <span className="text-muted tabular-nums flex-1" role="status">{t(`${choices.length} selected · ${remaining} remaining`, `已选 ${choices.length} 篇 · 剩余 ${remaining} 项`)}</span>
        {!!choices.length && <Button size="xs" variant="ghost" onClick={() => { setChoices([]); setName('') }}>{t('Clear selection', '清空选择')}</Button>}
      </div>}
      {overLimit && <Callout tone="warn"><span role="alert">{t(`Limit of 64 resources. You can add ${available} more.`, `项目资料最多 64 项，还可添加 ${available} 项。`)}</span></Callout>}
      {offline && <Callout tone="warn">{t('A selected vault is offline. Clear or change your selection.', '已选笔记所在的库已离线，请清空或更改选择。')}</Callout>}
      {(!reference || note) && <Field label={t('Display name', '显示名称')} hint={reference ? note?.hint ?? note?.id : undefined}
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

function DirectoryRow({ resource, project, edit }: { resource: Workspace; project: Project; edit: React.ReactNode }) {
  const t = useText()
  const standby = useProjectStandby(project, resource)
  const [browsing, setBrowsing] = useState(false)
  const here = t('New conversation here', '在此新建会话')
  return <>
    <ListRow leading={<HelmxIcon name="folder" size={15} />}
      title={<>{resource.name} {project.defaultWorkspaceId === resource.id && <Badge tone="accent">{t('Default', '默认')}</Badge>}</>}
      meta={standby.issue ? <Badge tone="warn">{standby.issue}</Badge> : resource.nodeId} description={<span className="mono">{resource.cwd}</span>}
      disabled={!!standby.issue} onSelect={() => setBrowsing(true)} aria-label={t(`Browse ${resource.name}`, `浏览「${resource.name}」`)}
      trailing={<IconButton size="xs" label={t(`New conversation in ${resource.name}`, `在「${resource.name}」新建会话`)} icon="plus"
        disabled={!!standby.issue} onClick={() => standby.open()} />} actions={edit} />
    {browsing && !standby.issue && <DirectoryPickerModal open nodeId={resource.nodeId} initialPath={resource.cwd}
      copy={{ title: `${resource.name} · ${resource.nodeId}`, confirm: here, pickRow: t('New conversation', '新建会话') }}
      onClose={() => setBrowsing(false)} onSelect={cwd => { setBrowsing(false); standby.open(cwd) }} />}
  </>
}

export function ProjectResources({ project, directory, dialog, refresh }: {
  project: Project; directory?: ProjectDirectory; dialog: UseScreenDialogResult; refresh: () => void
}) {
  const t = useText()
  const ctx = usePluginContext()
  const nodes = useHostNodes()
  const conversations = useConversations()
  const { plugins } = usePlugins()
  const notesEnabled = plugins.some(p => p.id === notesId && p.enabled)
  const projectId = project.id
  const canEdit = project.archivedAt === undefined
  const editing = project.resources.find(r => dialog.itemId === `edit-${r.id}`)
  const preview = project.resources.find(r => dialog.itemId === `file-${r.id}`)
  const openFile = async (file: FileResource) => {
    // Relative files cannot be resolved from another conversation's working directory.
    const absolute = /^(\/|[a-z]:[\\/]|\\\\)/i.test(file.path)
    const member = absolute && conversations.find(c => (c.id === project.mainConversationId || directory?.byConversation[c.id] === projectId)
      && (c.nodeId ?? 'local') === file.nodeId)
    if (!member || !ctx.openWorkspaceFile) { dialog.openItem(`file-${file.id}`); return }
    try { await ctx.openWorkspaceFile({ conversationId: member.id, path: file.path }) }
    catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
  }
  const labels = { workspace: t('Working directories', '工作目录'), file: t('Files', '文件'), reference: t('Notes and references', '笔记与引用') }
  return <Stack gap="md">
    {!project.resources.length && <EmptyState compact icon="folder" title={t('No resources yet', '还没有资料')} hint={t('Keep working directories, files and notes here.', '在这里集中管理工作目录、文件和笔记。')} />}
    {(['workspace', 'file', 'reference'] as const).map(kind => {
      const resources = project.resources.filter(r => r.kind === kind)
      if (!resources.length) return null
      return <ScreenSection key={kind} title={labels[kind]} count={resources.length} rule>
        <List label={labels[kind]}>{resources.map(r => {
          const edit = canEdit && <IconButton size="xs" icon="edit" label={t(`Edit ${r.name}`, `编辑「${r.name}」`)} onClick={() => dialog.openItem(`edit-${r.id}`)} />
          if (r.kind === 'workspace') return <DirectoryRow key={r.id} project={project} resource={r} edit={edit} />
          const issue = r.kind === 'file' ? nodeIssue(nodes, r.nodeId, t)
            : !r.reference.target || !plugins.some(p => p.id === r.reference.provider && p.enabled) ? t('Reference unavailable', '引用不可用') : undefined
          return <ListRow key={r.id} leading={<HelmxIcon name={r.kind === 'file' ? 'file' : 'file-text'} size={15} />} title={r.name}
            meta={issue ? <Badge tone="warn">{issue}</Badge> : r.kind === 'file' ? r.nodeId : undefined}
            description={<span className="mono">{r.kind === 'file' ? r.path : r.reference.hint ?? r.reference.id}</span>}
            disabled={!!issue} onSelect={() => r.kind === 'file' ? void openFile(r) : ctx.openScreen(r.reference.target!)} actions={edit} />
        })}</List>
      </ScreenSection>
    })}
    {canEdit && (dialog.itemId === 'add-resource' || editing) && <ResourceEditor key={dialog.itemId} project={project} item={editing}
      notesEnabled={notesEnabled} close={() => dialog.close()} saved={() => { dialog.close(); refresh() }} />}
    {preview?.kind === 'file' && <FileReader key={preview.id} projectId={projectId} file={preview} close={() => dialog.close()} />}
  </Stack>
}
