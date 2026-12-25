import { useEffect, useState } from 'react'
import type { ComposerMenuSlotProps, ComposerToolbarSlotProps } from '@helmx/protocol/browser'
import { formatErrorMessage, useConversations, usePluginAction, usePluginContext, usePluginDocState, usePluginLocale, usePluginSessionDoc } from '@helmx/plugin-client'
import { ConfirmDialog, Dialog, DialogTitle, DialogTrigger, DropdownMenuItem, ErrorText, HelmxIcon, MobileSheet, Popover, PopoverContent, PopoverHeader, PopoverItem, PopoverTrigger, SearchBox, Stack } from '@helmx/ui'
import { projectsTarget, projectTarget as projectUrl, useText } from './project-model.ts'
import type { Project, ProjectDirectory, ProjectMembership } from '../contracts.js'
import './composer.css'

type Group = ProjectDirectory['groups'][number]
export function ProjectMenuItem({ conversation, draftScope, onCloseMenu, disabled }: ComposerMenuSlotProps) {
  const ctx = usePluginContext()
  const t = useText()
  const { data } = usePluginDocState<ProjectDirectory>('directory')
  if (!data || conversation?.parentConversationId !== undefined || draftScope || data.groups.some(g => !g.archived)) return null
  return <DropdownMenuItem icon="folder" disabled={disabled} onSelect={() => {
    onCloseMenu?.()
    ctx.openScreen(`${projectsTarget}?dialog=create`)
  }}>{t('New project', '新建项目')}</DropdownMenuItem>
}

function RecentProjectConversations({ directory, group, open }: { directory: ProjectDirectory; group: Group; open: (id: number) => void }) {
  const zh = usePluginLocale() === 'zh-CN'
  const recent = useConversations().filter((c) => directory.byConversation[c.id] === group.id && c.id !== group.mainConversationId)
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 4)
  return recent.length > 0 ? <><PopoverHeader title={zh ? '最近会话' : 'Recent conversations'} divider />
    {recent.map((c) => <PopoverItem key={c.id} icon="message-square" onClick={() => open(c.id)}>{c.title || `#${c.id}`}</PopoverItem>)}
  </> : null
}

function DraftDirectories({ group, choose }: { group: Group; choose: (nodeId?: string, cwd?: string) => void }) {
  const ctx = usePluginContext(), zh = usePluginLocale() === 'zh-CN'
  const [project, setProject] = useState<Project>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    let active = true
    void ctx.callAction('get', { projectId: group.id }, { intent: 'query' }).then((r) => { if (active) setProject(r as Project) },
      (err) => { if (active) setError(formatErrorMessage(err)) })
    return () => { active = false }
  }, [ctx, group.id])
  if (error) return <ErrorText>{error}</ErrorText>
  const dirs = project?.resources.filter((r) => r.kind === 'workspace')
  if (!dirs?.length) return null
  return <><PopoverHeader title={zh ? '本次工作目录' : 'Working directory'} divider />
    {dirs.map((dir) => <PopoverItem key={dir.id} icon="folder" title={dir.cwd} meta={dir.nodeId} onClick={() => choose(dir.nodeId, dir.cwd)}>{dir.name}</PopoverItem>)}
    <PopoverItem icon="user" onClick={() => choose()}>{zh ? '使用角色默认环境' : 'Use profile defaults'}</PopoverItem>
  </>
}

export function ProjectComposer(props: ComposerToolbarSlotProps) {
  const { conversation, draftScope, setDraftScope, disabled } = props
  const ctx = usePluginContext(), zh = usePluginLocale() === 'zh-CN'
  const { data, error } = usePluginDocState<ProjectDirectory>('directory')
  const [open, setOpen] = useState(false)
  const [picker, setPicker] = useState(false)
  const [query, setQuery] = useState('')
  const [moving, setMoving] = useState<{ target: Group; fromProjectId: string; conversationId: number }>()
  const [mobile, setMobile] = useState(false)
  const act = usePluginAction({ notifyError: true })
  const scopeId = conversation ? data?.byConversation[conversation.id] : draftScope?.pluginId === ctx.pluginId ? draftScope.id : undefined
  const group = data?.groups.find((g) => g.id === scopeId)
  const membership = usePluginSessionDoc<ProjectMembership | null>(group && open && conversation ? 'membership' : '', { conversationId: conversation?.id })
  useEffect(() => {
    const mq = window.matchMedia?.('(max-width: 860px)')
    if (!mq) return
    const update = () => setMobile(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])
  if (conversation?.parentConversationId !== undefined || (!conversation && !setDraftScope)) return null
  if (!scopeId && !data?.groups.some((g) => !g.archived)) return null
  const change = (next: boolean) => {
    setOpen(next)
    if (next) { setQuery(''); setPicker(!group); act.clearError() }
  }
  const go = (target: string) => { change(false); ctx.openScreen(target) }
  const openConversation = (id: number) => go(`conversation:${id}`)
  const projectTarget = projectUrl(scopeId ?? '')
  const action = (id: string, args: Record<string, unknown>) => {
    void act.run(id, args, { onSuccess: () => { change(false); setMoving(undefined) } })
  }
  const choose = (target?: Group) => {
    if (conversation) {
      if (target && group) { setMoving({ target, fromProjectId: group.id, conversationId: conversation.id }); change(false); return }
      if (target) action('attach', { projectId: target.id, conversationId: conversation.id })
      else if (group) action('detach', { projectId: group.id, conversationId: conversation.id })
    } else {
      change(false)
      setDraftScope?.(target ? { pluginId: ctx.pluginId, id: target.id } : undefined, { nodeId: target?.nodeId, cwd: target?.cwd })
    }
  }
  const main = conversation && group?.mainConversationId === conversation.id
  const label = group?.label ?? (scopeId ? (zh ? '项目不可用' : 'Project unavailable') : zh ? '选择项目' : 'Choose project')
  const trigger = <button className="helmx-toolbar-pill project-composer-trigger" type="button" aria-label={label} title={label} disabled={disabled || act.pending}>
    <HelmxIcon name="folder" size={12}/>{scopeId ? <span className="truncate">{label}</span> : null}
  </button>
  const pick = (item: Group) => !item.archived && item.id !== scopeId && item.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
  const title = picker ? (conversation && group ? zh ? '移动到其他项目' : 'Move to another project' : zh ? '选择项目' : 'Choose project') : label
  const body = <Stack gap="xs">
    {error ? <ErrorText>{error}</ErrorText> : null}
    {picker || !group ? <>
      {data && data.groups.length > 5 ? <SearchBox size="sm" ariaLabel={title} placeholder={zh ? '搜索项目' : 'Search projects'} value={query} onChange={setQuery}/> : null}
      {data?.groups.filter(pick).map((item) => <PopoverItem key={item.id} icon="folder" onClick={() => choose(item)} disabled={act.pending}>{item.label}</PopoverItem>)}
      {scopeId && !conversation ? <PopoverItem icon="x" onClick={() => choose()}>{zh ? '不关联项目' : 'No project'}</PopoverItem> : null}
      <PopoverItem icon="plus" onClick={() => go(`${projectsTarget}?dialog=create`)}>{zh ? '新建项目' : 'New project'}</PopoverItem>
    </> : <>
      {conversation && !group.archived ? <PopoverItem icon="plus" onClick={() => {
        change(false)
        const opts = { nodeId: group.nodeId, cwd: group.cwd, draftScope: { pluginId: ctx.pluginId, id: group.id } }
        ctx.openAgentStandby(group.profileId, opts)
      }}>{zh ? '新建项目会话' : 'New project conversation'}</PopoverItem> : null}
      {group.mainConversationId && !main ? <PopoverItem icon="message-square" onClick={() => openConversation(group.mainConversationId!)}>{zh ? '打开主会话' : 'Open main conversation'}</PopoverItem> : null}
      <PopoverItem icon="folder" onClick={() => go(projectTarget)}>{zh ? '查看项目进展' : 'View project'}</PopoverItem>
      <PopoverItem icon="file-text" onClick={() => go(`${projectTarget}&tab=resources`)}>{zh ? '资料与记忆' : 'Resources and memory'}</PopoverItem>
      {conversation && !mobile ? <PopoverItem icon="panel-right" onClick={() => { change(false); ctx.openWorkbench('projects') }}>{zh ? '在工作台打开' : 'Open in workbench'}</PopoverItem> : null}
      {!conversation && !group.archived ? <DraftDirectories key={group.id} group={group} choose={(nodeId, cwd) => {
        change(false); setDraftScope?.({ pluginId: ctx.pluginId, id: group.id }, { nodeId, cwd })
      }}/> : null}
      {conversation && !group.archived ? <>
        <PopoverHeader title={zh ? '当前会话' : 'This conversation'} divider />
        <PopoverItem icon="star" disabled={act.pending} onClick={() => action('set_main', { projectId: group.id, conversationId: main ? null : conversation.id })}>
          {main ? zh ? '取消主会话' : 'Unset main conversation' : zh ? '设为主会话' : 'Set as main conversation'}
        </PopoverItem>
        {membership && <PopoverItem icon="check-square" disabled={act.pending} onClick={() => action('track', { projectId: group.id, conversationId: conversation.id, tracking: membership.tracking === 'open' ? 'resolved' : 'open' })}>
          {membership.tracking === 'open' ? zh ? '标记已解决' : 'Mark resolved' : membership.tracking === 'resolved' ? zh ? '重新打开' : 'Reopen' : zh ? '加入跟进' : 'Follow up'}
        </PopoverItem>}
      </> : null}
      <PopoverItem icon="arrow-right" onClick={() => setPicker(true)}>{conversation ? zh ? '移动到其他项目' : 'Move to another project' : zh ? '切换项目' : 'Switch project'}</PopoverItem>
      <PopoverItem icon="x" disabled={act.pending} onClick={() => choose()}>{conversation ? zh ? '移出项目' : 'Remove from project' : zh ? '不关联项目' : 'No project'}</PopoverItem>
      {mobile && data && conversation ? <RecentProjectConversations directory={data} group={group} open={openConversation}/> : null}
    </>}
  </Stack>
  return <>
    {mobile ? <Dialog open={open} onOpenChange={change}><DialogTrigger asChild>{trigger}</DialogTrigger>
      <MobileSheet heading={<DialogTitle>{title}</DialogTitle>}>{body}</MobileSheet>
    </Dialog> : <Popover open={open} onOpenChange={change}><PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="project-composer-picker" side="top" align="start" portalled><PopoverHeader title={title} divider/>{body}</PopoverContent>
    </Popover>}
    <ConfirmDialog open={!!moving} onOpenChange={(next) => { if (!next) setMoving(undefined) }} pending={act.pending}
      title={zh ? `移动到「${moving?.target.label}」？` : `Move to ${moving?.target.label}?`}
      description={zh ? '新项目可检索本会话的全部历史。角色、节点和工作目录保持原样，后续使用新项目的指令和记忆。' : 'The new project can search this entire history. Profile, node and directory stay unchanged. Future turns use the new project instructions and memory.'}
      confirmText={zh ? '移动' : 'Move'} onConfirm={() => {
        if (moving) action('attach', { projectId: moving.target.id, conversationId: moving.conversationId, fromProjectId: moving.fromProjectId })
      }}/>
  </>
}
