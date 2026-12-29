import { useEffect, useState } from 'react'
import { type UseScreenDialogResult, PluginQueryState, usePluginQuery, WorkspaceSelect, buildProfileSelectOptions, resolveSchemaFieldCopy, useHostProfiles, usePluginAction, usePluginLocale } from '@helmx/plugin-client'
import { Button, Card, ConfirmDialog, EditorActions, Field, HelperText, Input, ModalDialog, MonoId, Select, Stack, Textarea } from '@helmx/ui'
import type { ProjectListResult } from '../actions.js'
import type { Project, ProjectDirectory } from '../contracts.ts'
import type { ProjectSettingsState } from './use-project-settings.ts'
import { ProjectDirectories } from './resources.tsx'
import { useText } from './project-model.ts'

export function CreateProject({ close, created }: { close: () => void; created: (p: Project) => void }) {
  const [name, setName] = useState('')
  const t = useText()
  const action = usePluginAction<Project>({ onSuccess: created })
  const trimmed = name.trim()
  const submit = () => { if (trimmed && !action.pending) void action.run('create', { name: trimmed }) }
  return <ModalDialog open size="sm" closeWatcher={false} initialFocus="first-field"
    title={t('New project', '新建项目')} onClose={close} closeDisabled={action.pending} onSubmit={submit}
    footer={<EditorActions onCancel={close} cancelLabel={t('Cancel', '取消')} onSave={submit} saveLabel={t('Create', '创建')} saving={action.pending} saveDisabled={!trimmed} />}>
    <Field label={t('Name', '名称')} required error={action.error}>
      <Input value={name} disabled={action.pending} maxLength={120} onChange={event => setName(event.target.value)} />
    </Field>
  </ModalDialog>
}

export function ProjectSettings({ project, form, dialog }: {
  project: Project; form: NonNullable<ProjectSettingsState['form']>; dialog: UseScreenDialogResult
}) {
  const profiles = useHostProfiles()
  const locale = usePluginLocale()
  const t = useText()
  const { values, change, disabled } = form
  const { name, description, instructions, profile, workspace } = values
  const workspaces = project.resources.filter(r => r.kind === 'workspace')
  const selectWorkspace = (id: string) => change({ workspace: id })
  const instructionsLabel = t('Project instructions', '项目指令')
  return <>
    <Card variant="subtle" title={t('Basic information', '基本信息')} actions={<MonoId value={project.id} />}>
      <Field label={t('Name', '名称')} required error={!name.trim() ? t('Enter a project name.', '请填写项目名称。') : undefined}>
        <Input disabled={disabled} maxLength={120} value={name} onChange={e => change({ name: e.target.value })} />
      </Field>
      <Field label={t('Description', '说明')}><Textarea disabled={disabled} rows={2} maxLength={1000} value={description} onChange={e => change({ description: e.target.value })} /></Field>
    </Card>
    <Card variant="subtle" title={t('Defaults', '默认配置')}>
      <Field label={t('Default profile', '默认角色')}>
        <Select value={profile} searchable disabled={disabled || !profiles} onChange={e => change({ profile: e.target.value })}
          options={buildProfileSelectOptions(profiles ?? [], profile, resolveSchemaFieldCopy(locale), { unsetLabel: t('Use app default', '使用系统默认角色') })} />
      </Field>
      {workspaces.length > 0 && <Field label={t('Default working directory', '默认工作目录')}>
        <WorkspaceSelect value={workspace} workspaces={workspaces} disabled={disabled} onChange={selectWorkspace}
          unsetLabel={t('Use system default', '使用系统默认环境')} />
      </Field>}
      <ProjectDirectories project={{ ...project, defaultWorkspaceId: workspace }} dialog={dialog} disabled={disabled}
        setDefault={project.archivedAt === undefined ? selectWorkspace : undefined} />
    </Card>
    <Card variant="subtle" title={instructionsLabel}>
      <Textarea aria-label={instructionsLabel} disabled={disabled} rows={5} maxLength={8000} value={instructions} onChange={e => change({ instructions: e.target.value })} />
    </Card>
  </>
}

export function ProjectManagement({ project, directory, dirty, disabled, action, accept, deleted }: {
  project: Project; directory: ProjectDirectory; dirty: boolean; disabled: boolean; deleted: () => void
} & Pick<ProjectSettingsState, 'action' | 'accept'>) {
  const t = useText()
  const [confirm, setConfirm] = useState<'archive' | 'delete'>()
  const archived = project.archivedAt !== undefined
  const deleting = confirm === 'delete'
  const list = usePluginQuery<ProjectListResult>('list', { includeActivity: true, includeArchived: true }, { enabled: deleting, revision: directory.revision })
  const count = list.ready ? list.data?.summaries?.find(row => row.projectId === project.id)?.count : undefined
  const destination = list.data?.projects.find(row => row.id === directory.defaultGroupId)?.name
  const reviewReady = count !== undefined && !!destination
  const remove = t('Delete project', '删除项目')
  const archive = t('Archive project', '归档项目')
  const [removed, setRemoved] = useState(false)
  useEffect(() => { if (removed) deleted() }, [removed, deleted])
  const locked = dirty || disabled || removed
  const run = (operation: 'archive' | 'delete') => {
    if (locked) return
    setConfirm(undefined)
    const input = { projectId: project.id }
    if (operation === 'delete') void action.run<{ deleted: true }>('delete', input).then(result => { if (result) setRemoved(true) })
    else void action.run(operation, input).then(result => { if (result) accept(result) })
  }
  return <Card variant="subtle" title={t('Project management', '项目管理')}>
    {dirty && <HelperText>{t('Save or discard changes before managing this project.', '请先保存或放弃修改，再管理项目。')}</HelperText>}
    <Stack direction="horizontal" wrap gap="sm">
      <Button size="sm" variant="danger" icon="trash-2" disabled={locked || deleting} pending={action.pendingKey === 'delete'} onClick={() => setConfirm('delete')}>{remove}</Button>
      <div className="flex-1" />
      {archived ? <Button size="sm" icon="rotate-ccw" disabled={disabled} pending={action.pendingKey === 'restore'}
        onClick={() => void action.run('restore', { projectId: project.id }, { onSuccess: accept })}>{t('Restore project', '恢复项目')}</Button>
        : <Button size="sm" icon="archive" disabled={locked} pending={action.pendingKey === 'archive'} onClick={() => setConfirm('archive')}>{archive}</Button>}
      {deleting && !reviewReady && <Button size="sm" variant="ghost" onClick={() => setConfirm(undefined)}>{t('Cancel', '取消')}</Button>}
    </Stack>
    {deleting && !reviewReady && <PluginQueryState query={list.ready
      ? { error: t('Unable to verify the conversation count or destination.', '无法核对会话数量或目标项目。'), retry: list.retry } : { error: list.error, retry: list.retry }} />}
    <ConfirmDialog open={!locked && !!confirm && (deleting ? reviewReady : !archived)} danger={deleting} onOpenChange={open => { if (!open) setConfirm(undefined) }}
      title={deleting ? remove : archive} confirmText={deleting ? remove : archive} cancelText={t('Cancel', '取消')}
      description={deleting ? t(`Delete “${project.name}”? All ${count} top-level conversations will move to “${destination}”, where their full history will be searchable. Project memory will be deleted. Files, directories and notes will remain.`,
        `永久删除「${project.name}」？全部 ${count} 个顶层会话将移入「${destination}」，完整历史可在该项目中检索。原项目记忆将被清理，外部文件、目录和笔记保留。`)
        : t(`Archive “${project.name}”? Running work will continue. You can restore it from Archived.`, `归档「${project.name}」？正在执行的工作会继续，稍后可从已归档列表恢复。`)}
      onConfirm={() => { if (confirm) run(confirm) }} />
  </Card>
}
