import { useCallback, useContext, useEffect, useLayoutEffect, useState } from 'react'
import type { ConversationHeaderSlotProps, ConversationMenuItem } from '@helmx/protocol/browser'
import { ConversationPreviewContext, GroupActivity, PaneShortcutContext, useDirectoryMembership, useWorkbenchNavigation, usePluginContext, usePluginDocState, usePluginLocale } from '@helmx/plugin-client'
import { Button, HelmxIcon, ModalDialog } from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.js'
import { AssignmentPicker } from './assignment.tsx'
import { ProjectOverview } from './overview.tsx'
import { projectNavigation, projectsTarget, useText } from './project-model.ts'

type Group = ProjectDirectory['groups'][number]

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
  const showProject = group && data?.groups.some(g => !g.archived && g.id !== group.id)

  const active = menuOpen || picker === conversationId
  useLayoutEffect(() => active ? retainMenu?.() : undefined, [active, retainMenu])
  useLayoutEffect(() => {
    if (!menuOpen) return
    const t = (en: string, zh: string) => locale === 'zh-CN' ? zh : en
    const items: ConversationMenuItem[] = []
    const add = (id: string, icon: string, label: string, onSelect: () => void, disabled = false) => {
      items.push({ id, icon, label, onSelect, disabled })
    }
    if (status === 'error' || (status === 'ready' && !data)) add('retry', 'rotate-ccw', t('Retry loading projects', '重试加载项目'), retry)
    else if (membership.error) add('retry-membership', 'rotate-ccw', t('Retry loading membership', '重试加载会话归属'), membership.retry)
    else if (unavailable) add('unavailable', 'info', t('Conversation unavailable', '会话不可用'), retry, true)
    else if (!data || projectId === undefined) add('loading', 'loader', t('Loading projects…', '正在加载项目…'), retry, true)
    else if (!group) add('retry-membership', 'rotate-ccw', t('Retry loading membership', '重试加载会话归属'), membership.retry)
    else {
      if (menuOnly || navigateToConversations || !showProject) {
        const { conversations, details } = projectNavigation(t, group.id, conversationId, openScreen)
        if (rowMenuSurface === 'overview') items.push(conversations)
        items.push(details)
      }
      if (showProject) add('move', 'arrow-right', t('Move to another project', '移动到其他项目'), () => setPicker(conversationId))
    }
    return registerMenuItems(items)
  }, [menuOpen, menuOnly, rowMenuSurface, navigateToConversations, registerMenuItems, conversationId, projectId, group, data, status, retry, showProject, openScreen, locale, membership.error, membership.retry, unavailable])

  return <>
    {!menuOnly && group && showProject && <GroupActivity groupId={group.id} directoryDoc="directory">{counts =>
      <ProjectNavigation key={group.id} conversation={conversation} group={group}
        count={counts?.needsAttention ?? 0} navigateToConversations={navigateToConversations} openScreen={openScreen} mobile={mobile} />}
    </GroupActivity>}
    {picker === conversationId && <AssignmentPicker conversation={conversation}
      mobile={mobile} create={() => openScreen(`${projectsTarget}?dialog=create`)} close={() => setPicker(undefined)} />}
  </>
}
ProjectHeader.supportsMenuOnly = true
