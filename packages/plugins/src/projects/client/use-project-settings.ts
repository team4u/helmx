import { useState } from 'react'
import { usePluginAction, usePluginContext } from '@helmx/plugin-client'
import type { Project } from '../contracts.ts'
import { useProjectDetails, useText } from './project-model.ts'

function fields(project: Project) {
  return {
    name: project.name, description: project.description ?? '', instructions: project.instructions ?? '',
    profile: project.defaultProfileId ?? '', workspace: project.defaultWorkspaceId ?? '',
  }
}

type Values = ReturnType<typeof fields>
interface Draft { base: Project; values: Values }

function changed(base: Project, values: Values): Draft | undefined {
  const original = fields(base)
  if ((Object.keys(original) as (keyof Values)[]).some(key => original[key] !== values[key])) return { base, values }
}

export function useProjectSettings(projectId: string, revision?: number) {
  const t = useText()
  const { notify } = usePluginContext()
  const query = useProjectDetails(projectId, revision)
  const action = usePluginAction<Project>({ notifyError: true })
  const resourceAction = usePluginAction<Project>()
  const pending = action.pending || resourceAction.pending
  const [draft, setDraft] = useState<Draft>()
  // A refresh can fail or finish after a newer write. Keep the last confirmed snapshot mounted.
  const [project, setProject] = useState<Project>()
  if (query.data && (!project || query.data.updatedAt > project.updatedAt)) setProject(query.data)
  const accept = (next: Project) => setProject(current => current && current.updatedAt > next.updatedAt ? current : next)
  const archived = project?.archivedAt !== undefined
  const disabled = archived || pending || !!query.error
  const canSave = !disabled && !!draft?.values.name.trim()
  const save = async () => {
    if (!draft || !canSave) return
    const { name, description, instructions, profile, workspace } = draft.values
    const saved = await action.run('update', {
      projectId, expectedUpdatedAt: draft.base.updatedAt, name: name.trim(), description: description.trim() || null,
      instructions: instructions.trim() ? instructions : null, defaultProfileId: profile || null, defaultWorkspaceId: workspace || null,
    })
    if (!saved) return
    accept(saved)
    setDraft(undefined)
    notify(t('Project settings saved.', '项目设置已保存。'), 'success')
  }
  const resourcesSaved = (base: Project, saved: Project) => {
    accept(saved)
    setDraft(current => {
      // Only our own successful CAS can advance the version of an outstanding settings draft.
      if (!current || current.base.updatedAt !== base.updatedAt) return current
      const { workspace } = current.values
      const kept = !workspace || saved.resources.some(r => r.kind === 'workspace' && r.id === workspace)
      return changed(saved, kept ? current.values : { ...current.values, workspace: saved.defaultWorkspaceId ?? '' })
    })
  }
  const form = project && {
    values: draft?.values ?? fields(project), disabled,
    change: (patch: Partial<Values>) => setDraft(current => changed(current?.base ?? project, { ...(current?.values ?? fields(project)), ...patch })),
  }
  return {
    project, query, form, archived, action, resourceAction, pending, canSave, save, resourcesSaved, accept,
    dirty: !!draft, stale: !!draft && draft.base.updatedAt !== project?.updatedAt,
    reset: () => { setDraft(undefined); action.clearError(); query.retry() },
  }
}

export type ProjectSettingsState = ReturnType<typeof useProjectSettings>
