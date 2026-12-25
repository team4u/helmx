import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import type { ConversationHeaderSlotProps, ConversationMenuItem } from '@helmx/protocol/browser'
import { useConversations, useWorkbenchNavigation, usePluginAction, usePluginContext, usePluginDocState, usePluginLocale, usePluginSessionDocState } from '@helmx/plugin-client'
import {
  Button, ConfirmDialog, Dialog, DialogTitle, HelmxIcon, MobileSheet, ModalDialog,
  PopoverItem, SearchBox, Stack, useArrowItemNavigation, usePersistedState,
} from '@helmx/ui'
import type { ProjectDirectory, ProjectMembership } from '../contracts.js'
import { ProjectOverview } from './overview.tsx'
import { projectsTarget, projectTarget, useText } from './project-model.ts'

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

// Count affected top-level conversations once, including approvals waiting in their execution trees.
function useAttentionCount(projectId: string, directory: ProjectDirectory) {
  const conversations = useConversations()
  return useMemo(() => {
    const roots = new Set<number>()
    const byId = new Map(conversations.map(c => [c.id, c]))
    for (const c of conversations) {
      if (!c.pendingAskCount && c.status !== 'blocked' && c.status !== 'error') continue
      let root = c
      const seen = new Set<number>()
      while (root.parentConversationId !== undefined && !seen.has(root.id)) {
        seen.add(root.id)
        const parent = byId.get(root.parentConversationId)
        if (!parent) break
        root = parent
      }
      if (directory.byConversation[root.id] === projectId) roots.add(root.id)
    }
    return roots.size
  }, [conversations, directory, projectId])
}

function ProjectNavigation({ group, directory, conversation, isSplit, mobile }: {
  group: Group; directory: ProjectDirectory
} & Pick<ConversationHeaderSlotProps, 'conversation' | 'isSplit' | 'mobile'>) {
  const t = useText()
  const ctx = usePluginContext()
  const { active, toggle, openIfEmpty } = useWorkbenchNavigation('projects')
  const [sheet, setSheet] = useState(false)
  const count = useAttentionCount(group.id, directory)
  const mainId = !group.archived && group.mainConversationId && directory.byConversation[group.mainConversationId] === group.id
    ? group.mainConversationId : undefined
  const main = mainId === conversation.id
  const [seen, setSeen] = usePersistedState<boolean>('overview-seen', false, {
    scopeKey: `project:${group.id}`, tier: 'local', parse: raw => typeof raw === 'boolean' ? raw : undefined,
  })
  useEffect(() => {
    if (!mobile && !isSplit && main && !seen && (active || openIfEmpty())) setSeen(true)
  }, [main, mobile, isSplit, seen, active, openIfEmpty, setSeen])
  useEffect(() => { if (!mobile) setSheet(false) }, [mobile])
  const title = main ? t(`${group.label} · Main conversation`, `${group.label} · 主会话`) : group.label
  const label = t('Project overview', '项目总览')
  const overview = count ? t(`${label} · ${count} need attention`, `${label} · ${count} 项待处理`) : label
  const openScreen = isSplit ? ctx.openSplitScreen : ctx.openScreen
  const open = () => {
    if (mobile) { setSheet(true); return }
    if (!seen) setSeen(true)
    toggle()
  }
  return <>
    <span className="project-title-prefix">
      <Button size="sm" variant="ghost" className="project-title-trigger" title={title} aria-label={title}
        onClick={main ? open : () => openScreen(mainId ? `conversation:${mainId}` : projectTarget(group.id))}>
        {main && <HelmxIcon name="star" size={12} />}<span className="truncate">{group.label}</span>
      </Button>
      <span aria-hidden="true">/</span>
    </span>
    <Button size="sm" variant="ghost" className="project-overview-trigger" icon="layout-list" aria-label={overview} title={overview}
      aria-expanded={mobile ? sheet : active} aria-haspopup={mobile ? 'dialog' : undefined} onClick={open}>
      <span className="pane-action-label">{t('Overview', '总览')}</span>
      {count > 0 && <span className="project-attention-count tabular-nums">{count}</span>}
    </Button>
    {mobile && sheet && <Dialog open onOpenChange={setSheet}>
      <MobileSheet heading={<DialogTitle className="truncate">{group.label}</DialogTitle>}>
        <ProjectOverview conversation={conversation} mobile onNavigate={() => setSheet(false)} />
      </MobileSheet>
    </Dialog>}
  </>
}

export function ProjectHeader({ conversation, isSplit, mobile, menuOpen, registerMenuItems }: ConversationHeaderSlotProps) {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const { data, status, retry } = usePluginDocState<ProjectDirectory>('directory')
  const conversationId = conversation.id
  const projectId = data?.byConversation[conversationId]
  const group = data?.groups.find(g => g.id === projectId)
  const main = group?.mainConversationId === conversationId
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
    if (status === 'error' || (status === 'ready' && !data)) add('retry', 'rotate-ccw', t('Retry loading projects', '重试加载项目'), retry)
    else if (!data) add('loading', 'loader', t('Loading projects…', '正在加载项目…'), retry, true)
    else if (!group && !data.groups.some(g => !g.archived)) {
      add('create', 'plus', t('New project', '新建项目'), () => openScreen(`${projectsTarget}?dialog=create`))
    } else {
      if (group) add('manage', 'folder', t('Manage project', '管理项目'), () => openScreen(`${projectTarget(group.id)}&tab=overview`))
      add('assign', group ? 'arrow-right' : 'folder', group ? t('Move to another project', '移动到其他项目') : t('Link to project', '关联项目'), () => setPicker({ fromProjectId: projectId }))
      if (group && !group.archived) {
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
  }, [menuOpen, registerMenuItems, conversationId, projectId, group, main, data, status, retry, membership, pending, run, openScreen, locale])

  return <>
    {group && data && <ProjectNavigation key={group.id} conversation={conversation} group={group} directory={data} isSplit={isSplit} mobile={mobile} />}
    {data && picker && <AssignmentPicker directory={data} conversationId={conversationId} fromProjectId={picker.fromProjectId}
      mobile={mobile} create={() => openScreen(`${projectsTarget}?dialog=create`)} close={() => setPicker(undefined)} />}
  </>
}
