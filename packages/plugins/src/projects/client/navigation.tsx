import { useLayoutEffect, useState, type ReactElement, type ReactNode } from 'react'
import type { ConversationHeaderSlotProps, ConversationMenuItem } from '@helmx/protocol/browser'
import { formatErrorMessage, useConversations, usePluginAction, usePluginContext, usePluginDocState, usePluginLocale, usePluginSessionDocState } from '@helmx/plugin-client'
import {
  Button, ConfirmDialog, Dialog, DialogTitle, DialogTrigger, HelmxIcon, MobileSheet, ModalDialog,
  Popover, PopoverContent, PopoverHeader, PopoverItem, PopoverTrigger, SearchBox, Stack, useArrowItemNavigation,
} from '@helmx/ui'
import type { ProjectDirectory, ProjectMembership } from '../contracts.js'
import { projectsTarget, projectTarget, useProjectEnvironmentCheck, useText } from './project-model.ts'

type Group = ProjectDirectory['groups'][number]

function ProjectList({ children }: { children: ReactNode }) {
  const nav = useArrowItemNavigation({ itemSelector: '.popover-item', orientation: 'vertical' })
  return <div className="project-navigation-list" onKeyDown={nav.onKeyDown}><Stack gap="xs">{children}</Stack></div>
}

export function ProjectPopup({ open, change, mobile, trigger, title, side, children }: {
  open: boolean; change: (next: boolean) => void; mobile: boolean; trigger: ReactElement; title: string; side: 'top' | 'bottom'; children: ReactNode
}) {
  const body = <ProjectList>{children}</ProjectList>
  // Standby navigation can focus the new editor before the overlay has finished closing.
  const returnFocus = (event: Event) => {
    const active = document.activeElement
    if (active && active !== document.body && active !== document.documentElement) event.preventDefault()
  }
  return mobile ? <Dialog open={open} onOpenChange={change}>
    <DialogTrigger asChild>{trigger}</DialogTrigger>
    <MobileSheet onCloseAutoFocus={returnFocus} heading={<DialogTitle className="helmx-modal-title truncate" title={title}>{title}</DialogTitle>}>{body}</MobileSheet>
  </Dialog> : <Popover open={open} onOpenChange={change}>
    <PopoverTrigger asChild>{trigger}</PopoverTrigger>
    <PopoverContent className="project-composer-picker" side={side} align="start" aria-label={title} portalled
      onCloseAutoFocus={returnFocus}>
      <PopoverHeader title={title} divider/>{body}
    </PopoverContent>
  </Popover>
}

export function ProjectChoices({ directory, exclude, title, choose, create, disabled }: {
  directory: ProjectDirectory; exclude?: string; title: string; choose: (item: Group) => void; create: () => void; disabled?: boolean
}) {
  const t = useText()
  const [query, setQuery] = useState('')
  const available = directory.groups.filter(g => !g.archived && g.id !== exclude)
  const term = query.trim().toLocaleLowerCase()
  return <>
    {(available.length > 5 || query) && <SearchBox size="sm" ariaLabel={title} placeholder={t('Search projects', '搜索项目')} value={query} onChange={setQuery}/>}
    {available.filter(g => g.label.toLocaleLowerCase().includes(term)).map(g => (
      <PopoverItem key={g.id} icon="folder" disabled={disabled} onClick={() => choose(g)}>{g.label}</PopoverItem>
    ))}
    <PopoverItem icon="plus" disabled={disabled} onClick={create}>{t('New project', '新建项目')}</PopoverItem>
  </>
}

export function ProjectLinks({ group, currentId, go }: { group: Group; currentId?: number; go: (target: string) => void }) {
  const t = useText()
  const target = projectTarget(group.id)
  const mainId = group.mainConversationId
  return <>
    {mainId && currentId !== mainId && <PopoverItem icon="message-square" onClick={() => go(`conversation:${mainId}`)}>{t('Open main conversation', '打开主会话')}</PopoverItem>}
    <PopoverItem icon="folder" onClick={() => go(target)}>{t('View project', '查看项目')}</PopoverItem>
    <PopoverItem icon="file-text" onClick={() => go(`${target}&tab=resources`)}>{t('Resources and memory', '资料与记忆')}</PopoverItem>
  </>
}

function RecentConversations({ directory, group, currentId, go }: {
  directory: ProjectDirectory; group: Group; currentId: number; go: (target: string) => void
}) {
  const t = useText()
  const recent = useConversations().filter(c => directory.byConversation[c.id] === group.id && c.id !== currentId && c.id !== group.mainConversationId)
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 4)
  return recent.length > 0 ? <><PopoverHeader title={t('Recent conversations', '最近会话')} divider />
    {recent.map(c => <PopoverItem key={c.id} icon="message-square" onClick={() => go(`conversation:${c.id}`)}>{c.title || `#${c.id}`}</PopoverItem>)}
  </> : null
}

function ProjectTitle({ directory, group, currentId, mobile, isSplit }: {
  directory: ProjectDirectory; group: Group; currentId: number; mobile: boolean; isSplit: boolean
}) {
  const ctx = usePluginContext(), t = useText()
  const [open, setOpen] = useState(false)
  const check = useProjectEnvironmentCheck()
  const issue = check(group.profileId, group.nodeId)
  const main = group.mainConversationId === currentId
  const title = main ? `${group.label} · ${t('Main conversation', '主会话')}` : group.label
  const go = (target: string) => { setOpen(false); (isSplit ? ctx.openSplitScreen : ctx.openScreen)(target) }
  const start = () => {
    try {
      ctx.openAgentStandby(group.profileId, { nodeId: group.nodeId, cwd: group.cwd, draftScope: { pluginId: ctx.pluginId, id: group.id }, split: isSplit })
      setOpen(false)
    } catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
  }
  const trigger = <Button size="sm" variant="ghost" className="project-title-trigger" title={title} aria-label={title}>
    {main && <HelmxIcon name="star" size={12} />}<span className="truncate">{group.label}</span>
  </Button>
  return <span className="project-title-prefix">
    <ProjectPopup trigger={trigger} title={title} side="bottom" mobile={mobile} open={open} change={setOpen}>
      {!group.archived && <PopoverItem icon="plus" disabled={!!issue} meta={issue} onClick={start}>{t('New project conversation', '新建项目会话')}</PopoverItem>}
      <ProjectLinks group={group} currentId={currentId} go={go} />
      {!mobile && <PopoverItem icon="panel-right" onClick={() => { setOpen(false); ctx.openWorkbench('projects') }}>{t('Open in workbench', '在工作台打开')}</PopoverItem>}
      <RecentConversations directory={directory} group={group} currentId={currentId} go={go}/>
    </ProjectPopup>
    <span aria-hidden="true">/</span>
  </span>
}

function AssignmentPicker({ directory, fromProjectId, conversationId, mobile, create, close }: {
  directory: ProjectDirectory; fromProjectId?: string; conversationId: number; mobile: boolean; create: () => void; close: () => void
}) {
  const t = useText()
  const [moving, setMoving] = useState<Group>()
  const act = usePluginAction({ notifyError: true })
  const title = fromProjectId ? t('Move to another project', '移动到其他项目') : t('Link to project', '关联项目')
  const attach = (target: Group) => {
    void act.run('attach', { projectId: target.id, conversationId, ...(fromProjectId ? { fromProjectId } : {}) }, { onSuccess: close })
  }
  const body = <ProjectList>
    <ProjectChoices directory={directory} title={title} exclude={fromProjectId} disabled={act.pending}
      choose={fromProjectId ? setMoving : attach} create={() => { close(); create() }} />
  </ProjectList>
  return <>
    {mobile ? <Dialog open onOpenChange={next => { if (!next && !act.pending) close() }}>
      <MobileSheet heading={<DialogTitle>{title}</DialogTitle>}>{body}</MobileSheet>
    </Dialog> : <ModalDialog open size="sm" title={title} initialFocus="first-field" closeDisabled={act.pending} onClose={close}>{body}</ModalDialog>}
    {moving && <ConfirmDialog open onOpenChange={next => { if (!next) setMoving(undefined) }} pending={act.pending}
      title={t(`Move to ${moving.label}?`, `移动到「${moving.label}」？`)}
      description={t('The new project can search this entire history. Profile, node and directory stay unchanged. Future turns use the new project instructions and memory.', '新项目可检索本会话的全部历史。角色、节点和工作目录保持原样，后续使用新项目的指令和记忆。')}
      confirmText={t('Move', '移动')} onConfirm={() => attach(moving)}/>}
  </>
}

export function ProjectHeader({ conversation, isSplit, mobile, menuOpen, registerMenuItems }: ConversationHeaderSlotProps) {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const { data, status, retry } = usePluginDocState<ProjectDirectory>('directory')
  const conversationId = conversation.id
  const projectId = data?.byConversation[conversationId]
  const group = data?.groups.find(g => g.id === projectId)
  const openScreen = isSplit ? ctx.openSplitScreen : ctx.openScreen
  const [picker, setPicker] = useState<{ fromProjectId?: string }>()
  const { run, pending } = usePluginAction({ notifyError: true })
  const membership = usePluginSessionDocState<ProjectMembership | null>(menuOpen && group && !group.archived ? 'membership' : '', conversationId)

  useLayoutEffect(() => {
    if (!menuOpen) return
    const t = (en: string, zh: string) => locale === 'zh-CN' ? zh : en
    const items: ConversationMenuItem[] = []
    const add = (id: string, icon: string, label: string, onSelect: () => void, disabled = false) => {
      items.push({ id, icon, label, onSelect, disabled: disabled || pending })
    }
    if (status === 'error') add('retry', 'rotate-ccw', t('Retry loading projects', '重试加载项目'), retry)
    else if (!data) add('loading', 'loader', t('Loading projects…', '正在加载项目…'), retry, true)
    else if (!group && !data.groups.some(g => !g.archived)) {
      add('create', 'plus', t('New project', '新建项目'), () => openScreen(`${projectsTarget}?dialog=create`))
    } else {
      add('assign', group ? 'arrow-right' : 'folder', group ? t('Move to another project', '移动到其他项目') : t('Link to project', '关联项目'), () => setPicker({ fromProjectId: projectId }))
      if (group && !group.archived) {
        const main = group.mainConversationId === conversationId
        add('main', 'star', main ? t('Unset main conversation', '取消主会话') : t('Set as main conversation', '设为主会话'),
          () => void run('set_main', { projectId, conversationId: main ? null : conversationId }))
        if (membership.status === 'error') add('track', 'rotate-ccw', t('Retry loading follow-up', '重试加载跟进状态'), membership.retry)
        else if (membership.data?.projectId === group.id) {
          const tracking = membership.data.tracking
          add('track', 'check-square', tracking === 'open' ? t('Mark resolved', '标记已解决') : tracking === 'resolved' ? t('Reopen', '重新打开') : t('Follow up', '加入跟进'),
            () => void run('track', { projectId, conversationId, tracking: tracking === 'open' ? 'resolved' : 'open' }))
        } else add('track', 'loader', t('Loading follow-up…', '正在加载跟进状态…'), membership.retry, true)
      }
      if (group) add('detach', 'x', t('Remove from project', '移出项目'), () => void run('detach', { projectId, conversationId }))
    }
    return registerMenuItems(items)
  }, [menuOpen, registerMenuItems, conversationId, projectId, group, data, status, retry, membership, pending, run, openScreen, locale])

  return <>
    {data && group && <ProjectTitle key={group.id} group={group} directory={data} currentId={conversationId} mobile={mobile} isSplit={isSplit} />}
    {data && picker && <AssignmentPicker directory={data} conversationId={conversationId} fromProjectId={picker.fromProjectId}
      mobile={mobile} create={() => openScreen(`${projectsTarget}?dialog=create`)} close={() => setPicker(undefined)} />}
  </>
}
