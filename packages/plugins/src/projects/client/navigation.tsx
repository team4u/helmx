import { useCallback, useContext, useEffect, useLayoutEffect, useState } from 'react'
import type { ConversationHeaderSlotProps, ConversationMenuItem } from '@helmx/protocol/browser'
import { GroupActivity, PaneShortcutContext, useConversation, useWorkbenchNavigation, usePluginAction, usePluginContext, usePluginDocState, usePluginLocale } from '@helmx/plugin-client'
import {
  Button, ConfirmDialog, Dialog, DialogTitle, HelmxIcon, MobileSheet, ModalDialog,
  PopoverItem, SearchBox, Stack, useArrowItemNavigation,
} from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.js'
import { ProjectOverview } from './overview.tsx'
import { projectConversationsTarget, projectHomeTarget, projectsTarget, useText, verifiedMain } from './project-model.ts'

type Group = ProjectDirectory['groups'][number]

function AssignmentPicker({ directory, fromProjectId, conversationId, mobile, create, close }: {
  directory: ProjectDirectory; fromProjectId?: string; conversationId: number; mobile: boolean; create: () => void; close: () => void
}) {
  const t = useText()
  const [query, setQuery] = useState('')
  const nav = useArrowItemNavigation({ itemSelector: '.popover-item', orientation: 'vertical' })
  const [moving, setMoving] = useState<Group>()
  const act = usePluginAction({ notifyError: true })
  const title = fromProjectId ? t('Move to another project', '移动到其他项目') : t('Link to project', '关联项目')
  const attach = (target: Group) => {
    void act.run('attach', { projectId: target.id, conversationId, ...(fromProjectId ? { fromProjectId } : {}) }, { onSuccess: close })
  }
  const available = directory.groups.filter(g => !g.archived && g.id !== fromProjectId)
  const term = query.trim().toLocaleLowerCase()
  const body = <div className="project-navigation-list" onKeyDown={nav.onKeyDown}>
    <Stack gap="xs">
      {(available.length > 5 || query) && <SearchBox size="sm" ariaLabel={title} placeholder={t('Search projects', '搜索项目')} value={query} onChange={setQuery}/>}
      {available.filter(g => g.label.toLocaleLowerCase().includes(term)).map(g => (
        <PopoverItem key={g.id} icon="folder" disabled={act.pending} onClick={() => fromProjectId ? setMoving(g) : attach(g)}>{g.label}</PopoverItem>
      ))}
      <PopoverItem icon="plus" disabled={act.pending} onClick={() => { close(); create() }}>{t('New project', '新建项目')}</PopoverItem>
    </Stack>
  </div>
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

function ProjectNavigation({ group, main, count, conversation, isSplit, mobile }: {
  group: Group; main: boolean; count: number
} & Pick<ConversationHeaderSlotProps, 'conversation' | 'isSplit' | 'mobile'>) {
  const t = useText()
  const ctx = usePluginContext()
  const { active, toggle } = useWorkbenchNavigation('projects')
  const pane = useContext(PaneShortcutContext)
  const [sheet, setSheet] = useState(false)
  useEffect(() => { if (!mobile) setSheet(false) }, [mobile])
  const title = main ? t(`${group.label} · Main conversation`, `${group.label} · 主会话`) : group.label
  const navigateHome = !mobile && pane !== undefined
  const destination = navigateHome ? t('Project home', '项目首页') : t('Project overview', '项目总览')
  const label = `${title} · ${destination}`
  const hint = count ? t(`${label} · ${count} need attention`, `${label} · ${count} 项待处理`) : label
  const openScreen = isSplit ? ctx.openSplitScreen : ctx.openScreen
  const open = () => {
    if (mobile) { setSheet(true); return }
    if (navigateHome) { openScreen(projectHomeTarget(group.id)); return }
    toggle()
  }
  return <>
    <span className="project-title-prefix" data-main={main || undefined}>
      <Button size="sm" variant="ghost" className="project-title-trigger" title={hint} aria-label={hint}
        aria-expanded={navigateHome ? undefined : mobile ? sheet : active} aria-haspopup={mobile ? 'dialog' : undefined} onClick={open}>
        {main && <HelmxIcon name="star" size={12} />}
        <span className="truncate">{group.label}</span>
        {count > 0 && <span className="project-attention-count tabular-nums">{count}</span>}
        <HelmxIcon name={navigateHome ? 'arrow-up-right' : 'chevron-down'} size={12} />
      </Button>
      <span aria-hidden="true">/</span>
    </span>
    {mobile && sheet && <Dialog open onOpenChange={setSheet}>
      <MobileSheet heading={<DialogTitle className="truncate">{group.label}</DialogTitle>}>
        <ProjectOverview conversation={conversation} onNavigate={() => setSheet(false)} />
      </MobileSheet>
    </Dialog>}
  </>
}

export function ProjectHeader({ conversation, isSplit, mobile, menuOnly, menuOpen, registerMenuItems, retainMenu, onNavigate }: ConversationHeaderSlotProps) {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const { data, status, retry } = usePluginDocState<ProjectDirectory>('directory')
  const conversationId = conversation.id
  const projectId = data?.byConversation[conversationId]
  const group = data?.groups.find(g => g.id === projectId)
  const main = group?.mainConversationId === conversationId
  const { summary } = useConversation(!menuOnly ? group?.mainConversationId : undefined, { includeLive: false, includeDetail: false })
  const mainId = group && data && verifiedMain(group, data, summary)
  const navigate = isSplit ? ctx.openSplitScreen : ctx.openScreen
  const openScreen = useCallback((target: string) => { navigate(target); onNavigate?.() }, [navigate, onNavigate])
  const [picker, setPicker] = useState<{ fromProjectId?: string }>()
  const { run, pending } = usePluginAction({ notifyError: true })

  const active = menuOpen || pending || !!(data && picker)
  useLayoutEffect(() => active ? retainMenu?.() : undefined, [active, retainMenu])
  useLayoutEffect(() => {
    if (!menuOpen) return
    const t = (en: string, zh: string) => locale === 'zh-CN' ? zh : en
    const items: ConversationMenuItem[] = []
    const add = (id: string, icon: string, label: string, onSelect: () => void, disabled = false) => {
      items.push({ id, icon, label, onSelect, disabled: disabled || pending })
    }
    if (status === 'error' || (status === 'ready' && !data)) add('retry', 'rotate-ccw', t('Retry loading projects', '重试加载项目'), retry)
    else if (!data) add('loading', 'loader', t('Loading projects…', '正在加载项目…'), retry, true)
    else if (!group && !data.groups.some(g => !g.archived)) {
      add('create', 'plus', t('New project', '新建项目'), () => openScreen(`${projectsTarget}?dialog=create`))
    } else {
      if (group) {
        if (mainId && mainId !== conversationId) add('open-main', 'star', t('Open main conversation', '打开主会话'), () => openScreen(`conversation:${mainId}`))
        add('home', 'home', t('Project home', '项目首页'), () => openScreen(projectHomeTarget(group.id)))
        add('conversations', 'list', t('View all conversations', '查看全部会话'), () => openScreen(projectConversationsTarget(group.id)))
        add('details', 'info', t('Project conversation details', '项目会话详情'), () => openScreen(projectHomeTarget(group.id, `conversation-${conversationId}`)))
      }
      add('assign', group ? 'arrow-right' : 'folder', group ? t('Move to another project', '移动到其他项目') : t('Link to project', '关联项目'), () => setPicker({ fromProjectId: projectId }))
      if (group && !group.archived) {
        add('main', 'star', main ? t('Unset main conversation', '取消主会话') : t('Set as main conversation', '设为主会话'),
          () => void run('set_main', { projectId, conversationId: main ? null : conversationId, expectedMainConversationId: group.mainConversationId ?? null }))
      }
      if (group) add('detach', 'x', t('Remove from project', '移出项目'), () => void run('detach', { projectId, conversationId }))
    }
    return registerMenuItems(items)
  }, [menuOpen, registerMenuItems, conversationId, projectId, group, main, mainId, data, status, retry, pending, run, openScreen, locale])

  return <>
    {!menuOnly && group && data && <GroupActivity groupId={group.id} directoryDoc="directory">{counts =>
      <ProjectNavigation key={group.id} conversation={conversation} group={group}
        main={mainId === conversationId} count={counts?.needsAttention ?? 0} isSplit={isSplit} mobile={mobile} />}
    </GroupActivity>}
    {data && picker && <AssignmentPicker directory={data} conversationId={conversationId} fromProjectId={picker.fromProjectId}
      mobile={mobile} create={() => openScreen(`${projectsTarget}?dialog=create`)} close={() => setPicker(undefined)} />}
  </>
}
ProjectHeader.supportsMenuOnly = true
