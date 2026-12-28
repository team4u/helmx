import { useCallback, useContext, useEffect, useLayoutEffect, useState } from 'react'
import type { ConversationHeaderSlotProps, ConversationMenuItem } from '@helmx/protocol/browser'
import { ConversationPreviewContext, GroupActivity, PaneShortcutContext, PluginQueryState, useDirectoryMembership, useWorkbenchNavigation, usePluginAction, usePluginContext, usePluginDocState, usePluginLocale } from '@helmx/plugin-client'
import {
  Button, HelmxIcon, ModalDialog,
  PopoverItem, SearchBox, Stack, useArrowItemNavigation,
} from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.js'
import { ProjectAssignment } from './assignment.tsx'
import { ProjectPickerDialog } from './shared.tsx'
import { ProjectOverview } from './overview.tsx'
import { projectNavigation, projectsTarget, useText } from './project-model.ts'

type Group = ProjectDirectory['groups'][number]

function AssignmentPicker({ conversation, mobile, create, close }: {
  conversation: ConversationHeaderSlotProps['conversation']; mobile: boolean; create: () => void; close: () => void
}) {
  const t = useText()
  const [query, setQuery] = useState('')
  const nav = useArrowItemNavigation({ itemSelector: '.popover-item', orientation: 'vertical' })
  const term = query.trim().toLocaleLowerCase()
  const newProject = t('New project', '新建项目')
  const { pluginId } = usePluginContext()
  const doc = usePluginDocState<ProjectDirectory>('directory')
  const membership = useDirectoryMembership(pluginId, 'directory', doc.data, [conversation.id])
  const from = membership.get(conversation.id)
  return <ProjectAssignment saved={close}>{({ directory, selected, pending, notice, choose }) => {
    const title = from ? t('Move to another project', '移动到其他项目') : t('Link to project', '关联项目')
    const available = from === undefined ? [] : directory?.groups.filter(g => !g.archived && g.id !== from) ?? []
    return <ProjectPickerDialog mobile={mobile} title={title} pending={pending} close={close}>
      <div className="project-navigation-list" onKeyDown={nav.onKeyDown}>
        <Stack gap="xs">
          {(available.length > 5 || query) && <SearchBox size="sm" ariaLabel={title} placeholder={t('Search projects', '搜索项目')} value={query} onChange={setQuery}/>}
          {notice}
          {doc.status === 'ready' && from === undefined && <PluginQueryState query={membership} />}
          {available.filter(g => g.label.toLocaleLowerCase().includes(term)).map(g => (
            <PopoverItem key={g.id} icon="folder" disabled={pending} active={selected?.target.id === g.id}
              aria-pressed={selected?.target.id === g.id} onClick={() => choose({ ...conversation, projectId: from }, g)}
              badge={g.label === newProject && t('Project', '项目')}>{g.label}</PopoverItem>
          ))}
          <PopoverItem icon="plus" disabled={pending} onClick={() => { close(); create() }}>{newProject}</PopoverItem>
        </Stack>
      </div>
    </ProjectPickerDialog>
  }}</ProjectAssignment>
}

function ProjectNavigation({ group, count, conversation, mobile, navigateToConversations, openScreen }: {
  group: Group; count: number; navigateToConversations: boolean; openScreen: (target: string) => void
} & Pick<ConversationHeaderSlotProps, 'conversation' | 'mobile'>) {
  const t = useText()
  const { active, toggle } = useWorkbenchNavigation('projects')
  const [sheet, setSheet] = useState(false)
  useEffect(() => { if (!mobile) setSheet(false) }, [mobile])
  const overview = navigateToConversations && projectNavigation(t, group.id, conversation.id, openScreen).conversations
  const destination = overview ? overview.label : t('Project overview', '项目总览')
  const label = `${group.label} · ${destination}`
  const hint = count ? t(`${label} · ${count} need attention`, `${label} · ${count} 项待处理`) : label
  const open = () => {
    if (mobile) { setSheet(true); return }
    if (overview) { overview.onSelect(); return }
    toggle()
  }
  return <>
    <span className="project-title-prefix">
      <Button size="sm" variant="ghost" className="project-title-trigger" title={hint} aria-label={hint}
        aria-expanded={navigateToConversations ? undefined : mobile ? sheet : active} aria-haspopup={mobile ? 'dialog' : undefined} onClick={open}>
        <span className="truncate">{group.label}</span>
        {count > 0 && <span className="project-attention-count tabular-nums">{count}</span>}
        <HelmxIcon name={navigateToConversations ? 'arrow-up-right' : 'chevron-down'} size={12} />
      </Button>
      <span aria-hidden="true">/</span>
    </span>
    {mobile && sheet && <ModalDialog open sheet title={<span className="project-overview-title truncate" title={group.label}>{group.label}</span>} onClose={() => setSheet(false)}>
      <ProjectOverview conversation={conversation} onNavigate={() => setSheet(false)}
        openProject={target => { setSheet(false); openScreen(target) }} />
    </ModalDialog>}
  </>
}

export function ProjectHeader({ conversation, isSplit, mobile, menuOnly, rowMenuSurface, menuOpen, registerMenuItems, retainMenu, onNavigate }: ConversationHeaderSlotProps) {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const { data, status, retry } = usePluginDocState<ProjectDirectory>('directory')
  const conversationId = conversation.id
  const membership = useDirectoryMembership(ctx.pluginId, 'directory', status === 'ready' ? data : undefined, !menuOnly || menuOpen ? [conversationId] : [])
  const projectId = membership.get(conversationId)
  const unavailable = membership.status(conversationId) === 'missing' || membership.status(conversationId) === 'child'
  const group = data?.groups.find(g => g.id === projectId)
  const pane = useContext(PaneShortcutContext)
  const { dismiss } = useContext(ConversationPreviewContext)
  const navigateToConversations = !mobile && pane !== undefined
  const navigate = isSplit ? ctx.openSplitScreen : ctx.openScreen
  const openScreen = useCallback((target: string) => { navigate(target); dismiss?.(); onNavigate?.() }, [navigate, dismiss, onNavigate])
  const [picker, setPicker] = useState<number>()
  if (picker !== undefined && picker !== conversationId) setPicker(undefined)
  const { run, pending } = usePluginAction({ notifyError: true })

  const active = menuOpen || pending || picker === conversationId
  useLayoutEffect(() => active ? retainMenu?.() : undefined, [active, retainMenu])
  useLayoutEffect(() => {
    if (!menuOpen) return
    const t = (en: string, zh: string) => locale === 'zh-CN' ? zh : en
    const items: ConversationMenuItem[] = []
    const add = (id: string, icon: string, label: string, onSelect: () => void, disabled = false) => {
      items.push({ id, icon, label, onSelect, disabled: disabled || pending })
    }
    if (status === 'error' || (status === 'ready' && !data)) add('retry', 'rotate-ccw', t('Retry loading projects', '重试加载项目'), retry)
    else if (membership.error) add('retry-membership', 'rotate-ccw', t('Retry loading membership', '重试加载会话归属'), membership.retry)
    else if (unavailable) add('unavailable', 'info', t('Conversation unavailable', '会话不可用'), retry, true)
    else if (!data || projectId === undefined) add('loading', 'loader', t('Loading projects…', '正在加载项目…'), retry, true)
    else if (!group && !data.groups.some(g => !g.archived)) {
      add('create', 'plus', t('New project', '新建项目'), () => openScreen(`${projectsTarget}?dialog=create`))
    } else {
      if (group && (menuOnly || navigateToConversations)) {
        const { conversations, details } = projectNavigation(t, group.id, conversationId, openScreen)
        if (rowMenuSurface === 'overview') items.push({ ...conversations, disabled: pending })
        items.push({ ...details, disabled: pending })
      }
      add('assign', group ? 'arrow-right' : 'folder', group ? t('Move to another project', '移动到其他项目') : t('Link to project', '关联项目'), () => setPicker(conversationId))
      if (group) add('detach', 'x', t('Remove from project', '移出项目'), () => void run('detach', { projectId, conversationId }))
    }
    return registerMenuItems(items)
  }, [menuOpen, menuOnly, rowMenuSurface, navigateToConversations, registerMenuItems, conversationId, projectId, group, data, status, retry, pending, run, openScreen, locale, membership.error, membership.retry, unavailable])

  return <>
    {!menuOnly && group && data && <GroupActivity groupId={group.id} directoryDoc="directory">{counts =>
      <ProjectNavigation key={group.id} conversation={conversation} group={group}
        count={counts?.needsAttention ?? 0} navigateToConversations={navigateToConversations} openScreen={openScreen} mobile={mobile} />}
    </GroupActivity>}
    {picker === conversationId && <AssignmentPicker conversation={conversation}
      mobile={mobile} create={() => openScreen(`${projectsTarget}?dialog=create`)} close={() => setPicker(undefined)} />}
  </>
}
ProjectHeader.supportsMenuOnly = true
