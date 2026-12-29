import { useState } from 'react'
import { PluginQueryState, usePluginQuery, WorkspaceSelect, buildProfileSelectOptions, resolveSchemaFieldCopy, useHostProfiles, usePluginAction, usePluginLocale } from '@helmx/plugin-client'
import { Badge, Button, Callout, ConfirmDialog, Field, Input, ModalDialog, MonoId, Select, Stack, Textarea } from '@helmx/ui'
import type { ProjectListResult } from '../actions.js'
import type { Project } from '../contracts.ts'
import { useText } from './project-model.ts'
import { SaveButtons } from './shared.tsx'

export function CreateProject({ close, created }: { close: () => void; created: (p: Project) => void }) {
  const [name, setName] = useState('')
  const t = useText()
  const action = usePluginAction<Project>({ onSuccess: created })
  const trimmed = name.trim()
  const submit = () => { if (trimmed && !action.pending) void action.run('create', { name: trimmed }) }
  return <ModalDialog open size="sm" closeWatcher={false} initialFocus="first-field"
    title={t('New project', '新建项目')} onClose={close} closeDisabled={action.pending} onSubmit={submit}
    footer={<SaveButtons close={close} submit={submit} label={t('Create', '创建')} pending={action.pending} disabled={!trimmed} />}>
    <Field label={t('Name', '名称')} required error={action.error}>
      <Input value={name} maxLength={120} onChange={event => setName(event.target.value)} />
    </Field>
  </ModalDialog>
}

export function ProjectSettings({ project, defaultGroupId, revision, close, saved, deleted }: {
  project: Project; defaultGroupId?: string; revision?: number; close: () => void; saved: () => void; deleted: () => void
}) {
  // Keep the revision the user actually edited, including across concurrent directory updates.
  const [base] = useState(project)
  const [name, setName] = useState(base.name)
  const [description, setDescription] = useState(base.description ?? '')
  const [instructions, setInstructions] = useState(base.instructions ?? '')
  const [profile, setProfile] = useState(base.defaultProfileId ?? '')
  const [workspace, setWorkspace] = useState(base.defaultWorkspaceId ?? '')
  const [confirm, setConfirm] = useState<'archive' | 'delete'>()
  const profiles = useHostProfiles()
  const locale = usePluginLocale()
  const t = useText()
  const action = usePluginAction({ onSuccess: (_, id) => id === 'delete' ? deleted() : saved() })
  const archived = project.archivedAt !== undefined
  const dirty = name.trim() !== base.name || description !== (base.description ?? '') || instructions !== (base.instructions ?? '')
    || profile !== (base.defaultProfileId ?? '') || workspace !== (base.defaultWorkspaceId ?? '')
  const canSave = dirty && !!name.trim() && !archived && !action.pending
  const submit = () => {
    if (canSave) void action.run('update', {
      projectId: base.id, expectedUpdatedAt: base.updatedAt, name: name.trim(), description: description.trim() || null,
      instructions: instructions.trim() ? instructions : null, defaultProfileId: profile || null, defaultWorkspaceId: workspace || null,
    })
  }
  const personal = !defaultGroupId || project.id === defaultGroupId
  const deleting = confirm === 'delete'
  const list = usePluginQuery<ProjectListResult>('list', { includeActivity: true, includeArchived: true }, { enabled: deleting, revision })
  const count = list.ready ? list.data?.summaries?.find(row => row.projectId === project.id)?.count : undefined
  const destination = list.data?.projects.find(row => row.id === defaultGroupId)?.name
  const reviewReady = count !== undefined && !!destination
  const remove = t('Delete project', '删除项目')
  const archive = t('Archive project', '归档项目')
  const workspaces = base.resources.filter(r => r.kind === 'workspace')
  return <ModalDialog open closeWatcher={false} initialFocus={archived ? 'container' : 'first-field'}
    title={project.name} titleExtra={<Badge>{archived ? t('Archived', '已归档') : t('Settings', '设置')}</Badge>}
    meta={<MonoId value={project.id} />} onClose={close} closeDisabled={action.pending} onSubmit={canSave ? submit : undefined}
    footer={<>
      {!personal && <Button size="sm" variant="danger" disabled={action.pending} onClick={() => setConfirm('delete')}>{remove}</Button>}
      {archived ? <><div className="flex-1" /><Button variant="primary" size="sm" pending={action.pendingKey === 'restore'}
        onClick={() => void action.run('restore', { projectId: project.id })}>{t('Restore project', '恢复项目')}</Button></>
        : <SaveButtons close={close} submit={submit} disabled={!canSave} pending={action.pendingKey === 'update'} />}
    </>}>
    <Stack gap="md">
      {action.error && <Callout tone="err">{action.error}</Callout>}
      <Field label={t('Name', '名称')} required><Input disabled={archived} maxLength={120} value={name} onChange={e => setName(e.target.value)} /></Field>
      <Field label={t('Description', '说明')}><Textarea disabled={archived} rows={2} maxLength={1000} value={description} onChange={e => setDescription(e.target.value)} /></Field>
      <Field label={t('Project instructions', '项目指令')}><Textarea disabled={archived} rows={5} maxLength={8000} value={instructions} onChange={e => setInstructions(e.target.value)} /></Field>
      <Field label={t('Default profile', '默认角色')}>
        <Select value={profile} searchable disabled={archived || !profiles} onChange={e => setProfile(e.target.value)}
          options={buildProfileSelectOptions(profiles ?? [], profile, resolveSchemaFieldCopy(locale), { unsetLabel: t('Use app default', '使用系统默认角色') })} />
      </Field>
      <Field label={t('Default working directory', '默认工作目录')} hint={!workspaces.length && t('Add a directory in Resources first.', '请先在资料页添加工作目录。')}>
        <WorkspaceSelect value={workspace} workspaces={workspaces} disabled={archived} onChange={setWorkspace}
          unsetLabel={t('Use system default', '使用系统默认环境')} />
      </Field>
      {deleting && !reviewReady && <PluginQueryState query={list.ready
        ? { error: t('Unable to verify the conversation count or destination.', '无法核对会话数量或目标项目。'), retry: list.retry } : { error: list.error, retry: list.retry }} />}
      {!personal && !archived && <div><Button size="sm" icon="archive" disabled={action.pending} onClick={() => setConfirm('archive')}>{archive}</Button></div>}
    </Stack>
    <ConfirmDialog open={!personal && !!confirm && (!deleting || reviewReady)} danger={deleting} onOpenChange={open => { if (!open) setConfirm(undefined) }}
      title={deleting ? remove : archive} confirmText={deleting ? remove : archive} cancelText={t('Cancel', '取消')}
      description={deleting ? t(`Delete “${project.name}”? All ${count} top-level conversations will move to “${destination}”, where their full history will be searchable. Project memory will be deleted. Files, directories and notes will remain.`,
        `永久删除「${project.name}」？全部 ${count} 个顶层会话将移入「${destination}」，完整历史可在该项目中检索。原项目记忆将被清理，外部文件、目录和笔记保留。`)
        : t(`Archive “${project.name}”? Running work will continue. You can restore it from Archived.`, `归档「${project.name}」？正在执行的工作会继续，稍后可从已归档列表恢复。`)}
      onConfirm={() => { if (confirm) void action.run(confirm, { projectId: project.id }); setConfirm(undefined) }} />
  </ModalDialog>
}
