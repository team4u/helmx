import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import type { ComposerMenuSlotProps, ComposerToolbarSlotProps } from '@helmx/protocol/browser'
import { formatErrorMessage, usePluginContext, usePluginDocState, type PluginDocState } from '@helmx/plugin-client'
import {
  CompletionPopoverShell, Dialog, DialogTitle, DropdownMenuItem, EmptyState, HelmxIcon, MobileSheet, PopoverHeader,
  PopoverItem, SearchBox, useListKeyboardNav,
} from '@helmx/ui'
import { projectsTarget, useText } from './project-model.ts'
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
  const { data, status } = usePluginDocState<ProjectDirectory>('directory')
  if (status !== 'ready' || !data || data.groups.some(g => !g.archived)) return null
  return <DropdownMenuItem icon="folder" disabled={disabled} onSelect={() => {
    onCloseMenu?.()
    ctx.openScreen(`${projectsTarget}?dialog=create`)
  }}>{t('New project', '新建项目')}</DropdownMenuItem>
}

export function ProjectComposer({ conversation, draftScope, setDraftScope, disabled }: ComposerToolbarSlotProps) {
  if (conversation || !setDraftScope) return null
  return <DraftProjectPicker draftScope={draftScope} setDraftScope={setDraftScope} disabled={disabled} />
}

function DraftProjectPicker({ draftScope, setDraftScope, disabled }: ComposerToolbarSlotProps & { setDraftScope: NonNullable<ComposerToolbarSlotProps['setDraftScope']> }) {
  const ctx = usePluginContext(), t = useText()
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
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
  const visible = !!scopeId || directory.status === 'error'
    || (directory.status === 'ready' && (!directory.data || directory.data.groups.some(g => !g.archived)))
  useEffect(() => { if (!visible || disabled) setOpen(false) }, [visible, disabled])
  if (!visible) return null
  const title = scopeId ? t('Switch project', '切换项目') : t('Choose project', '选择项目')
  const missing = directory.status === 'loading' ? t('Loading project…', '正在加载项目…') : t('Project unavailable', '项目不可用')
  const label = group?.archived ? `${t('Archived', '已归档')} · ${group.label}` : group?.label ?? (scopeId ? missing : title)
  return <>
    <button ref={triggerRef} className="helmx-toolbar-pill project-composer-trigger" type="button" aria-label={label} title={label} disabled={disabled}
      aria-haspopup="dialog" aria-expanded={open} data-state={open ? 'open' : 'closed'} onClick={() => setOpen(!open)}>
      <HelmxIcon name="folder" size={12}/><span className="truncate">{label}</span><HelmxIcon name="chevron-down" size={12}/>
    </button>
    {open && !disabled && <DraftOptions triggerRef={triggerRef} title={title} mobile={mobile} directory={directory}
      scopeId={scopeId} group={group?.archived ? undefined : group} close={() => setOpen(false)} setDraftScope={setDraftScope}/>}
  </>
}

function useDraftProject(projectId: string | undefined, revision?: number) {
  const { callAction } = usePluginContext()
  const [result, setResult] = useState<{ key: string; data?: Project; error?: string }>()
  const [attempt, setAttempt] = useState(0)
  const key = `${projectId}/${revision}/${attempt}`
  useEffect(() => {
    if (!projectId) return
    let active = true
    void callAction('get', { projectId }, { intent: 'query' }).then(
      data => { if (active) setResult({ key, data: data as Project }) },
      error => { if (active) setResult({ key, error: formatErrorMessage(error) }) },
    )
    return () => { active = false }
  }, [projectId, key, callAction])
  return { ...(result?.key === key ? result : {}), retry: () => setAttempt(n => n + 1) }
}

interface Choice {
  key: string
  label: string
  icon: string
  meta?: string
  title?: string
  select: () => void
}

function DraftOptions({ triggerRef, title, mobile, directory, scopeId, group, close, setDraftScope }: {
  triggerRef: RefObject<HTMLButtonElement | null>; title: string; mobile: boolean; directory: PluginDocState<ProjectDirectory>
  scopeId?: string; group?: ProjectDirectory['groups'][number]; close: () => void; setDraftScope: NonNullable<ComposerToolbarSlotProps['setDraftScope']>
}) {
  const ctx = usePluginContext(), t = useText()
  const listId = useId()
  const [query, setQuery] = useState('')
  const project = useDraftProject(group?.id, directory.data?.revision)
  const choose = (id?: string, nodeId?: string, cwd?: string) => {
    close()
    setDraftScope(id ? { pluginId: ctx.pluginId, id } : undefined, { nodeId, cwd })
  }
  const choices: Choice[] = []
  if (scopeId) choices.push({ key: 'none', label: t('No project', '独立会话'), icon: 'message-square', select: () => choose() })
  for (const item of directory.data?.groups ?? []) {
    if (item.archived || item.id === scopeId) continue
    choices.push({ key: `project:${item.id}`, label: item.label, icon: 'folder', select: () => choose(item.id, item.nodeId, item.cwd) })
  }
  if (directory.data) choices.push({ key: 'create', label: t('New project', '新建项目'), icon: 'plus', select: () => {
    close()
    ctx.openScreen(`${projectsTarget}?dialog=create`)
  } })
  const directories: Choice[] = []
  if (group && project.data && project.data.archivedAt === undefined) {
    for (const dir of project.data.resources) {
      if (dir.kind !== 'workspace') continue
      directories.push({ key: `dir:${dir.id}`, label: dir.name, icon: 'folder', title: dir.cwd, meta: dir.nodeId,
        select: () => choose(group.id, dir.nodeId, dir.cwd) })
    }
    directories.push({ key: 'profile', label: t('Use profile defaults', '使用角色默认环境'), icon: 'user', select: () => choose(group.id) })
  }
  const term = query.trim().toLocaleLowerCase()
  const matches = (item: Choice) => [item.label, item.title, item.meta].some(value => value?.toLocaleLowerCase().includes(term))
  const projects = choices.filter(matches)
  const workspaces = directories.filter(matches)
  const rows = [...projects, ...workspaces]
  const nav = useListKeyboardNav({ count: rows.length, initialIndex: 0, resetKey: `${query}:${rows.length > 0}`, onSelect: index => rows[index]?.select() })
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) nav.onKeyDown(event)
  }
  const search = {
    value: query, onChange: setQuery, onKeyDown: nav.onKeyDown,
    placeholder: group ? t('Search projects or directories', '搜索项目或目录') : t('Search projects', '搜索项目'),
    inputRole: 'combobox', ariaAutocomplete: 'list', ariaControls: listId, ariaExpanded: true,
    ariaActiveDescendant: rows.length ? `${listId}-${nav.activeIndex}` : undefined,
  } as const
  const option = (row: Choice, index: number) => <PopoverItem key={row.key} ref={nav.getItemRef(index)} id={`${listId}-${index}`}
    role="option" tabIndex={-1} aria-selected={index === nav.activeIndex} active={index === nav.activeIndex} icon={row.icon}
    title={row.title ?? row.label} meta={row.meta} onMouseEnter={event => nav.hoverIndex(index, event)} onMouseDown={event => event.preventDefault()}
    onClick={row.select}><span className="w-full truncate">{row.label}</span></PopoverItem>
  const unavailable = directory.status === 'ready' && !directory.data
  const list = <div className={mobile ? 'project-navigation-list' : 'helmx-completion-list'}>
    <QueryState query={unavailable ? { error: t('Projects unavailable', '项目列表不可用'), retry: directory.retry } : directory}/>
    <div id={listId} role="listbox" aria-label={title}>
      {projects.map(option)}
      {group && workspaces.length > 0 && <div role="group" aria-label={group.label}>
        <div className="helmx-completion-group-header truncate">{t('Working directory', '本次工作目录')} · {group.label}</div>
        {workspaces.map((row, index) => option(row, projects.length + index))}
      </div>}
    </div>
    {group && <QueryState query={project}/>}
    {term && !rows.length && directory.data && (!group || project.data) && <EmptyState compact title={t('No matches', '无匹配结果')}/>}
  </div>
  // The destination editor can receive focus before the overlay finishes closing.
  const hasNewFocus = () => {
    const active = document.activeElement
    return active !== null && active !== document.body && active !== document.documentElement
  }
  return mobile ? <Dialog open onOpenChange={next => { if (!next) close() }}>
    <MobileSheet heading={<DialogTitle>{title}</DialogTitle>}
      onCloseAutoFocus={event => { if (hasNewFocus()) event.preventDefault() }}
      onEscapeKeyDown={event => { if (query) { event.preventDefault(); setQuery('') } }}
      onKeyDown={onKeyDown}
      beforeBody={<div className="helmx-completion-search"><SearchBox {...search} ariaLabel={search.placeholder} size="sm" surface="subtle"/></div>}>
      {list}
    </MobileSheet>
  </Dialog> : <CompletionPopoverShell open portalled anchor={triggerRef.current?.closest<HTMLElement>('.composer-box') ?? triggerRef.current}
    triggerRef={triggerRef} side="top" align="start" ariaLabel={title} header={<PopoverHeader title={title}/>}
    search={search} contentProps={{ onKeyDown }}
    onReturnFocus={hasNewFocus} onClose={close}>
    {list}
  </CompletionPopoverShell>
}
