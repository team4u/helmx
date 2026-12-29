import { useEffect, useState } from 'react'
import { type UseScreenDialogResult, PluginQueryState, usePluginQuery, buildProfileSelectOptions, resolveSchemaFieldCopy, useHostProfiles, usePluginAction, usePluginLocale } from '@helmx/plugin-client'
import { Button, ConfirmDialog, EditorActions, Field, Input, ModalDialog, MonoId, ScreenSection, Select, Stack, Textarea } from '@helmx/ui'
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
  const [discard, setDiscard] = useState(false)
  const requestClose = () => trimmed ? setDiscard(true) : close()
  return <ModalDialog open size="sm" closeWatcher={false} dirty={!!trimmed} initialFocus="first-field"
    title={t('New project', '新建项目')} onClose={requestClose} closeDisabled={action.pending} onSubmit={submit}
    footer={<EditorActions onCancel={requestClose} cancelLabel={t('Cancel', '取消')} onSave={submit} saveLabel={t('Create', '创建')} saving={action.pending} saveDisabled={!trimmed} />}>
    <Field label={t('Name', '名称')} required error={action.error}>
      <Input value={name} disabled={action.pending} maxLength={120} onChange={event => setName(event.target.value)} />
    </Field>
    <ConfirmDialog open={discard} onOpenChange={setDiscard} danger title={t('Discard changes?', '放弃修改？')}
      confirmText={t('Discard', '放弃修改')} cancelText={t('Cancel', '取消')} onConfirm={close} />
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
  const instructionsLabel = t('Project instructions', '项目指令')
  return <>
    <ScreenSection title={t('Basic information', '基本信息')} actions={<MonoId value={project.id} display={project.id.length > 16 ? `${project.id.slice(0, 8)}…` : project.id} />}>
      <Field label={t('Name', '名称')} required error={!name.trim() ? t('Enter a project name.', '请填写项目名称。') : undefined}>
        <Input disabled={disabled} maxLength={120} value={name} onChange={e => change({ name: e.target.value })} />
      </Field>
      <Field label={t('Description', '说明')}><Textarea disabled={disabled} rows={2} maxLength={1000} value={description} onChange={e => change({ description: e.target.value })} /></Field>
      <Field label={t('Default profile', '默认角色')}>
        <Select value={profile} searchable disabled={disabled || !profiles} onChange={e => change({ profile: e.target.value })}
          options={buildProfileSelectOptions(profiles ?? [], profile, resolveSchemaFieldCopy(locale), { unsetLabel: t('Use app default', '使用系统默认角色') })} />
      </Field>
    </ScreenSection>
    <ProjectDirectories project={{ ...project, defaultWorkspaceId: workspace }} dialog={dialog} disabled={disabled}
      setDefault={id => change({ workspace: id })} />
    <ScreenSection title={instructionsLabel}>
      <Textarea aria-label={instructionsLabel} disabled={disabled} rows={5} maxLength={8000} value={instructions} onChange={e => change({ instructions: e.target.value })} />
    </ScreenSection>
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
  const remove = t('Delete', '删除')
  const archive = t('Archive', '归档')
  const [removed, setRemoved] = useState(false)
  useEffect(() => { if (removed) deleted() }, [removed, deleted])
  const locked = dirty || disabled || removed
  const run = (operation: 'archive' | 'delete') => {
    if (locked || (operation === 'delete' && !reviewReady)) return
    setConfirm(undefined)
    const input = { projectId: project.id }
    if (operation === 'delete') void action.run<{ deleted: true }>('delete', input).then(result => { if (result) setRemoved(true) })
    else void action.run(operation, input).then(result => { if (result) accept(result) })
  }
  return <>
    <Stack direction="horizontal" gap="sm" title={dirty ? t('Save or discard your changes first.', '请先保存或放弃修改。') : undefined}>
      <Button size="sm" variant="danger" icon="trash-2" disabled={locked} pending={action.pendingKey === 'delete'} onClick={() => setConfirm('delete')}>{remove}</Button>
      {archived ? <Button size="sm" icon="rotate-ccw" disabled={disabled} pending={action.pendingKey === 'restore'}
        onClick={() => void action.run('restore', { projectId: project.id }, { onSuccess: accept })}>{t('Restore', '恢复')}</Button>
        : <Button size="sm" icon="archive" disabled={locked} pending={action.pendingKey === 'archive'} onClick={() => setConfirm('archive')}>{archive}</Button>}
    </Stack>
    <ConfirmDialog open={!locked && !!confirm && (deleting || !archived)} danger={deleting} onOpenChange={open => { if (!open) setConfirm(undefined) }}
      title={deleting ? t('Delete project', '删除项目') : t('Archive project', '归档项目')}
      confirmDisabled={deleting && !reviewReady} confirmText={deleting ? remove : archive}
      description={deleting && !reviewReady ? undefined : deleting ? t(`Delete “${project.name}”? All ${count} top-level conversations will move to “${destination}”, where their full history will be searchable. Project memory will be deleted. Files, directories and notes will remain.`,
        `永久删除「${project.name}」？全部 ${count} 个顶层会话将移入「${destination}」，完整历史可在该项目中检索。原项目记忆将被清理，外部文件、目录和笔记保留。`)
        : t(`Archive “${project.name}”? Running work will continue. You can restore it from Archived.`, `归档「${project.name}」？正在执行的工作会继续，稍后可从已归档列表恢复。`)}
      onConfirm={() => { if (confirm) run(confirm) }}>
      {deleting && !reviewReady && <PluginQueryState query={list.ready
        ? { error: t('Unable to verify the conversation count or destination.', '无法核对会话数量或目标项目。'), retry: list.retry } : list} />}
    </ConfirmDialog>
  </>
}
