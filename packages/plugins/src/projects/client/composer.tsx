import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import type { ComposerScopePickerSlotProps } from '@helmx/protocol/browser'
import { PluginQueryState, formatErrorMessage, usePanelShortcut, usePluginClientHost, usePluginContext, usePluginDocState, type PluginDocState } from '@helmx/plugin-client'
import {
  Button, Callout, CompletionPopoverShell, ConfirmDialog, Dialog, DialogTitle, EmptyState, HelmxIcon, KvGrid, MobileSheet, PopoverHeader,
  PopoverItem, SearchBox, formatShortcutDisplay, isElementVisibleInDocument, useListKeyboardNav, useScreenTabHost,
} from '@helmx/ui'
import { projectsTarget, useText } from './project-model.ts'
import type { Project, ProjectDirectory } from '../contracts.js'
import './composer.css'

export { ProjectHeader } from './navigation.tsx'

type Group = ProjectDirectory['groups'][number]
type DraftActions = Pick<ComposerScopePickerSlotProps, 'carryDraft'> & { setDraftScope: NonNullable<ComposerScopePickerSlotProps['setDraftScope']> }

export function ProjectComposer({ profileId, setDraftScope, ...props }: ComposerScopePickerSlotProps) {
  if (!setDraftScope) return null
  return <DraftProjectPicker key={profileId} {...props} setDraftScope={setDraftScope} />
}

function DraftProjectPicker({ draftScope, setDraftScope, carryDraft, disabled, editorFocused, onReturnFocus }: ComposerScopePickerSlotProps & DraftActions) {
  const ctx = usePluginContext(), t = useText()
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [mobile, setMobile] = useState(false)
  const scopeId = draftScope?.pluginId === ctx.pluginId ? draftScope.id : directory.data?.defaultGroupId
  const group = directory.data?.groups.find(g => g.id === scopeId)
  useEffect(() => {
    const mq = window.matchMedia?.('(max-width: 860px)')
    if (!mq) return
    const update = () => setMobile(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])
  const visible = directory.status === 'error' || (directory.status === 'ready' && (!group || group.archived ||
    directory.data?.groups.some(g => !g.archived && g.id !== scopeId)))
  useEffect(() => { if (!visible || disabled) setOpen(false) }, [visible, disabled])
  const { active } = useScreenTabHost()
  usePanelShortcut(triggerRef, 'toggle-scope-picker', () => {
    if (!active || !visible || disabled || !isElementVisibleInDocument(triggerRef.current, { checkInert: true, checkAriaHidden: !open, checkVisibilityStyle: true })) return
    if (!open && editorFocused && !editorFocused()) return
    setOpen(value => !value)
    return true
  })
  if (!visible) return null
  const title = t('Switch project', '切换项目')
  const missing = directory.status === 'loading' ? t('Loading project…', '正在加载项目…') : t('Project unavailable', '项目不可用')
  const label = group?.archived ? `${t('Archived', '已归档')} · ${group.label}` : group?.label ?? (scopeId ? missing : title)
  return <>
    <Button ref={triggerRef} variant="ghost" size="sm" icon="folder" className="project-composer-trigger" aria-label={label}
      title={`${label} · ${title} (${formatShortcutDisplay('Mod+Shift+O')})`} disabled={disabled}
      aria-haspopup="dialog" aria-expanded={open} data-state={open ? 'open' : 'closed'} onClick={() => setOpen(!open)}>
      <span className="truncate">{label}</span><HelmxIcon name="chevron-down" size={13}/>
    </Button>
    {open && !disabled && <DraftOptions key={scopeId} triggerRef={triggerRef} title={title} mobile={mobile} directory={directory}
      scopeId={scopeId} group={group?.archived ? undefined : group} source={group ? label : scopeId ?? missing}
      close={() => setOpen(false)} onReturnFocus={onReturnFocus} setDraftScope={setDraftScope} carryDraft={draftScope && !scopeId ? undefined : carryDraft}/>}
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

type DraftReview = { source: string; target: Group; references: number; files: number }

function DraftMoveDialog({ review, cancel, confirm }: {
  review: DraftReview; cancel: () => void; confirm: () => void
}) {
  const t = useText()
  const { source, target, references, files } = review
  return <ConfirmDialog open onOpenChange={open => { if (!open) cancel() }} onConfirm={confirm}
    title={t('Move draft to another project', '带到其他项目')}
    description={t('Only the unsent draft moves. Project resources and access permissions stay with their projects. After sending, the conversation uses the destination project’s instructions and memory.',
      '仅移动未发送的草稿。项目资料和访问权限不会随草稿转移。发送后，会话使用目标项目的指令和记忆。')}
    confirmText={t('Move draft', '确认移动')} cancelText={t('Cancel', '取消')}>
    <KvGrid items={[
      { key: t('From', '来源'), value: <bdi>{source}</bdi> },
      { key: t('To project', '目标项目'), value: <bdi>{target.label}</bdi> },
      { key: t('Working directory', '工作目录'), value: target.cwd
        ? <bdi className="mono">{target.nodeId} · {target.cwd}</bdi> : t('System default', '系统默认环境') },
      { key: t('References', '引用'), value: references },
      { key: t('Attachments', '附件'), value: files },
    ]}/>
  </ConfirmDialog>
}

function DraftOptions({ triggerRef, title, mobile, directory, scopeId, group, source, close, onReturnFocus, setDraftScope, carryDraft }: DraftActions & {
  onReturnFocus?: () => boolean
  triggerRef: RefObject<HTMLButtonElement | null>; title: string; mobile: boolean; directory: PluginDocState<ProjectDirectory>
  scopeId?: string; group?: Group; source: string; close: () => void
}) {
  const ctx = usePluginContext(), t = useText()
  const host = usePluginClientHost()
  const listId = useId()
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<'switch' | 'move' | 'stale' | DraftReview>('switch')
  const selecting = mode !== 'switch' && !!carryDraft
  const review = typeof mode === 'object' ? mode : undefined
  const canMove = carryDraft && !carryDraft.blocked && directory.status === 'ready' && !!directory.data
  const destinations = directory.data?.groups.filter(g => !g.archived && g.id !== scopeId) ?? []
  const project = useDraftProject(group?.id, directory.data?.revision)
  const heading = selecting ? t('Choose destination project', '选择目标项目') : title
  const action = carryDraft && (selecting || destinations.length > 0) && <Button size={mobile ? 'sm' : 'xs'} variant="ghost"
    disabled={!selecting && !canMove} onClick={() => { setMode(selecting ? 'switch' : 'move'); setQuery('') }}>
    {selecting ? t('Back', '返回') : t('Move draft to another project', '带到其他项目')}
  </Button>
  if (!carryDraft && mode !== 'switch') setMode('switch')
  else if (review) {
    const current = destinations.find(item => item.id === review.target.id)
    if (!canMove || !current || current.label !== review.target.label || current.nodeId !== review.target.nodeId || current.cwd !== review.target.cwd
      || source !== review.source || carryDraft.references !== review.references || carryDraft.files !== review.files) setMode('stale')
  }
  const confirm = () => {
    if (!review || !canMove) return
    // The directory can change in the same batch as the click, before the next render.
    const key = `${ctx.pluginId}/directory`
    if (host.getPluginDocValue(key) !== directory.data || host.getLoadError(`doc:${key}`)) { setMode('stale'); return }
    const { id, nodeId, cwd } = review.target
    close()
    carryDraft.move({ pluginId: ctx.pluginId, id }, { nodeId, cwd })
  }
  const choose = (id: string, workspace?: { id: string; nodeId: string; cwd: string }) => {
    close()
    setDraftScope({ pluginId: ctx.pluginId, id }, workspace && { workspaceId: workspace.id, nodeId: workspace.nodeId, cwd: workspace.cwd })
  }
  const choices: Choice[] = []
  for (const item of destinations) {
    if (selecting && !canMove) continue
    choices.push({ key: `project:${item.id}`, label: item.label, icon: 'folder', select: () => {
      if (selecting) setMode({ source, target: item, references: carryDraft.references, files: carryDraft.files })
      else choose(item.id)
    } })
  }
  if (!selecting && directory.data) choices.push({ key: 'create', label: t('New project', '新建项目'), icon: 'plus', select: () => {
    close()
    ctx.openScreen(`${projectsTarget}?dialog=create`)
  } })
  const directories: Choice[] = []
  if (!selecting && group && project.data && project.data.archivedAt === undefined) {
    for (const dir of project.data.resources) {
      if (dir.kind !== 'workspace') continue
      directories.push({ key: `dir:${dir.id}`, label: dir.name, icon: 'folder', title: dir.cwd, meta: dir.nodeId,
        select: () => choose(group.id, dir) })
    }
    directories.push({ key: 'default', label: t('Use project defaults', '使用项目默认环境'), icon: 'folder', select: () => choose(group.id) })
  }
  const term = query.trim().toLocaleLowerCase()
  const matches = (item: Choice) => [item.label, item.title, item.meta].some(value => value?.toLocaleLowerCase().includes(term))
  const projects = choices.filter(matches)
  const workspaces = directories.filter(matches)
  const rows = [...projects, ...workspaces]
  const nav = useListKeyboardNav({ count: rows.length, initialIndex: 0, resetKey: `${selecting}:${query}:${rows.length > 0}`, onSelect: index => rows[index]?.select() })
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) nav.onKeyDown(event)
  }
  const search = {
    value: query, onChange: setQuery, onKeyDown: nav.onKeyDown,
    placeholder: !selecting && group ? t('Search projects or directories', '搜索项目或目录') : t('Search projects', '搜索项目'),
    inputRole: 'combobox', ariaAutocomplete: 'list', ariaControls: listId, ariaExpanded: true,
    ariaActiveDescendant: rows.length ? `${listId}-${nav.activeIndex}` : undefined,
  } as const
  const option = (row: Choice, index: number) => <PopoverItem key={row.key} ref={nav.getItemRef(index)} id={`${listId}-${index}`}
    role="option" tabIndex={-1} aria-selected={index === nav.activeIndex} active={index === nav.activeIndex} icon={row.icon}
    title={row.title ?? row.label} meta={row.meta} onMouseEnter={event => nav.hoverIndex(index, event)} onMouseDown={event => event.preventDefault()}
    onClick={row.select}><span className="w-full truncate">{row.label}</span></PopoverItem>
  const unavailable = directory.status === 'ready' && !directory.data
  const list = <div className={mobile ? 'project-navigation-list' : 'helmx-completion-list'}>
    <PluginQueryState query={unavailable ? { error: t('Projects unavailable', '项目列表不可用'), retry: directory.retry } : directory}/>
    {carryDraft?.blocked && <Callout tone="warn">{t(
      'This draft can’t move with references tied to a project or environment, plugin metadata, or uploaded attachments. Switching projects leaves the draft here.',
      '绑定项目或环境的引用、插件元数据和已上传的附件无法跨项目携带。直接切换项目会将草稿保留在原处。',
    )}</Callout>}
    {canMove && mode === 'stale' && <Callout tone="warn">{t('The draft or project changed. Select again to review.', '草稿或项目信息已变更，请重新选择并核对。')}</Callout>}
    <div id={listId} role="listbox" aria-label={heading}>
      {projects.map(option)}
      {group && workspaces.length > 0 && <div role="group" aria-label={group.label}>
        <div className="helmx-completion-group-header truncate">{t('Working directory', '本次工作目录')} · {group.label}</div>
        {workspaces.map((row, index) => option(row, projects.length + index))}
      </div>}
    </div>
    {!selecting && group && <PluginQueryState query={project}/>}
    {!rows.length && (selecting ? canMove : term && directory.data && (!group || project.data)) && <EmptyState compact title={t('No matches', '无匹配结果')}/>}
    {review && canMove && <DraftMoveDialog review={review} confirm={confirm}
      cancel={() => setMode(value => value === 'stale' ? value : 'move')}/>}
  </div>
  // The destination editor can receive focus before the overlay finishes closing.
  const hasNewFocus = () => {
    const active = document.activeElement
    return active !== null && active !== document.body && active !== document.documentElement
  }
  return mobile ? <Dialog open onOpenChange={next => { if (!next) close() }}>
    <MobileSheet className="composer-scope-popover" heading={<DialogTitle>{heading}</DialogTitle>} headerActions={action}
      onCloseAutoFocus={event => { if (hasNewFocus()) event.preventDefault() }}
      onEscapeKeyDown={event => { if (query) { event.preventDefault(); setQuery('') } }}
      onKeyDown={onKeyDown}
      beforeBody={<div className="helmx-completion-search"><SearchBox {...search} ariaLabel={search.placeholder} size="sm" surface="subtle"/></div>}>
      {list}
    </MobileSheet>
  </Dialog> : <CompletionPopoverShell open portalled className="composer-scope-popover" anchor={triggerRef.current}
    triggerRef={triggerRef} side="top" align="start" ariaLabel={heading} header={<PopoverHeader title={heading} trailing={action}/>}
    search={search} contentProps={{ onKeyDown }}
    onReturnFocus={() => hasNewFocus() || !!onReturnFocus?.()} onClose={close}>
    {list}
  </CompletionPopoverShell>
}
