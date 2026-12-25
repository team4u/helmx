import { useEffect, useState } from 'react'
import type { ComposerMenuSlotProps, ComposerToolbarSlotProps } from '@helmx/protocol/browser'
import { formatErrorMessage, usePluginContext, usePluginDocState } from '@helmx/plugin-client'
import { DropdownMenuItem, HelmxIcon, PopoverHeader, PopoverItem } from '@helmx/ui'
import { projectsTarget, useText } from './project-model.ts'
import { ProjectChoices, ProjectLinks, ProjectPopup } from './navigation.tsx'
import { QueryState } from './shared.tsx'
import type { Project, ProjectDirectory } from '../contracts.js'
import './composer.css'

export { ProjectHeader } from './navigation.tsx'

export function ProjectMenuItem(props: ComposerMenuSlotProps) {
  if (props.conversation || props.draftScope) return null
  return <NewProjectItem {...props} />
}

function NewProjectItem({ onCloseMenu, disabled }: ComposerMenuSlotProps) {
  const ctx = usePluginContext()
  const t = useText()
  const { data } = usePluginDocState<ProjectDirectory>('directory')
  if (!data || data.groups.some(g => !g.archived)) return null
  return <DropdownMenuItem icon="folder" disabled={disabled} onSelect={() => {
    onCloseMenu?.()
    ctx.openScreen(`${projectsTarget}?dialog=create`)
  }}>{t('New project', '新建项目')}</DropdownMenuItem>
}

function DraftDirectories({ id, choose }: { id: string; choose: (nodeId?: string, cwd?: string) => void }) {
  const ctx = usePluginContext(), t = useText()
  const [project, setProject] = useState<Project>()
  const [error, setError] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    void ctx.callAction('get', { projectId: id }, { intent: 'query' }).then((r) => { if (active) setProject(r as Project) },
      (err) => { if (active) setError(formatErrorMessage(err)) })
    return () => { active = false }
  }, [ctx, id, attempt])
  if (!project) return <QueryState query={{ error, retry: () => { setError(undefined); setAttempt(n => n + 1) } }} />
  const dirs = project.resources.filter(r => r.kind === 'workspace')
  if (!dirs.length) return null
  return <><PopoverHeader title={t('Working directory', '本次工作目录')} divider />
    {dirs.map(dir => <PopoverItem key={dir.id} icon="folder" title={dir.cwd} meta={dir.nodeId} onClick={() => choose(dir.nodeId, dir.cwd)}>{dir.name}</PopoverItem>)}
    <PopoverItem icon="user" onClick={() => choose()}>{t('Use profile defaults', '使用角色默认环境')}</PopoverItem>
  </>
}

export function ProjectComposer({ conversation, draftScope, setDraftScope, disabled }: ComposerToolbarSlotProps) {
  if (conversation || !setDraftScope) return null
  return <DraftProjectPicker draftScope={draftScope} setDraftScope={setDraftScope} disabled={disabled} />
}

function DraftProjectPicker({ draftScope, setDraftScope, disabled }: ComposerToolbarSlotProps & { setDraftScope: NonNullable<ComposerToolbarSlotProps['setDraftScope']> }) {
  const ctx = usePluginContext(), t = useText()
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const [open, setOpen] = useState(false)
  const [picker, setPicker] = useState(false)
  const [mobile, setMobile] = useState(false)
  const scopeId = draftScope?.pluginId === ctx.pluginId ? draftScope.id : undefined
  const group = directory.data?.groups.find(g => g.id === scopeId)
  useEffect(() => {
    const mq = window.matchMedia?.('(max-width: 860px)')
    if (!mq) return
    const update = () => setMobile(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])
  if (!scopeId && !directory.error && !directory.data?.groups.some(g => !g.archived)) return null
  const choose = (id?: string, nodeId?: string, cwd?: string) => {
    setOpen(false)
    setDraftScope(id ? { pluginId: ctx.pluginId, id } : undefined, { nodeId, cwd })
  }
  const go = (target: string) => { setOpen(false); ctx.openScreen(target) }
  const pickTitle = t('Choose project', '选择项目')
  const label = group?.label ?? (scopeId ? directory.status === 'loading' ? t('Loading project…', '正在加载项目…') : t('Project unavailable', '项目不可用') : pickTitle)
  const trigger = <button className="helmx-toolbar-pill project-composer-trigger" type="button" aria-label={label} title={label} disabled={disabled}>
    <HelmxIcon name="folder" size={12}/>{scopeId ? <span className="truncate">{label}</span> : null}
  </button>
  return <ProjectPopup mobile={mobile} trigger={trigger} title={picker ? pickTitle : label} side="top" open={open}
    change={next => { setOpen(next); if (next) setPicker(!group) }}>
    <QueryState query={directory}/>
    {directory.data && (picker || !group ? <ProjectChoices directory={directory.data} exclude={scopeId} title={pickTitle}
      choose={item => choose(item.id, item.nodeId, item.cwd)} create={() => go(`${projectsTarget}?dialog=create`)} /> : <>
      <ProjectLinks group={group} go={go} />
      {!group.archived && <DraftDirectories key={group.id} id={group.id} choose={(nodeId, cwd) => choose(group.id, nodeId, cwd)} />}
      <PopoverItem icon="arrow-right" onClick={() => setPicker(true)}>{t('Switch project', '切换项目')}</PopoverItem>
    </>)}
    {scopeId && <PopoverItem icon="x" onClick={() => choose()}>{t('No project', '不关联项目')}</PopoverItem>}
  </ProjectPopup>
}
