import { useState } from 'react'
import type { DraftScope } from '@helmx/protocol/browser'
import { formatErrorMessage, isConversationArchived, PluginQueryState, useConversations, usePluginAction, usePluginContext, usePluginDocState } from '@helmx/plugin-client'
import { Button, Callout, CopyButton, Field, ModalDialog, Select, Stack, Textarea } from '@helmx/ui'
import type { DiscussionSource, ScopeDirectory } from '../discussion.ts'
import { sameScope, useComparison, useConversationLink, useEnvironmentCheck, useText } from './model.ts'
import type { Directory } from './topic-model.ts'

type Props = {
  binding: ScopeDirectory
  conversationId: number
  expectedScope?: DraftScope | null
  sourceIssue?: string
  entryId?: number
  callId?: string
  text?: string
  targetScope?: DraftScope
  targetConversationId?: number
  mainConversationId?: number
  close: (navigate?: boolean) => void
}

export function ProjectDiscussion(props: Props) {
  const t = useText()
  const { binding } = props
  const query = usePluginDocState<Directory>(binding.doc, binding.pluginId)
  const title = t('Continue in a project', '到项目中继续讨论')
  if (!query.data) return <ModalDialog open title={title} onClose={() => props.close()}><PluginQueryState query={query} /></ModalDialog>
  return <Editor {...props} title={title} directory={query.data} sourceIssue={props.sourceIssue || query.error} />
}

function Editor({ title, binding, directory, conversationId, expectedScope, sourceIssue, entryId, callId, text = '',
  targetScope, targetConversationId, mainConversationId, close }: Props & { title: string; directory: Directory }) {
  const t = useText()
  const ctx = usePluginContext()
  const split = useComparison()
  const jump = useConversationLink()
  const check = useEnvironmentCheck()
  const conversations = useConversations()
  const { pluginId } = binding
  const { groups, byConversation } = directory
  const source = conversations.find(c => c.id === conversationId)
  const sourceId = byConversation[conversationId]
  const [scope] = useState(() => expectedScope === undefined ? (sourceId ? { pluginId, id: sourceId } : null) : expectedScope)
  const projects = groups.filter(g => !g.archived)
  const [draft, edit] = useState(() => text.trimStart().startsWith('/') ? `> ${text}` : text)
  const [error, setError] = useState<string>()
  // Store a concrete conversation ID even when the user chose the project's main conversation.
  const selectProject = (id?: string) => {
    const main = projects.find(g => g.id === id)?.mainConversationId
    return { id, recipient: main && main !== conversationId ? main : undefined, main: !!main && main !== conversationId }
  }
  const [choice, choose] = useState(() => targetScope
    ? { id: targetScope.id, recipient: targetConversationId ?? mainConversationId, main: !!mainConversationId }
    : selectProject(projects.length === 1 ? projects[0]?.id : undefined))
  const project = projects.find(g => g.id === choice.id)
  const peers = project ? conversations.filter(c => c.id !== conversationId && c.parentConversationId === undefined
    && !isConversationArchived(c) && byConversation[c.id] === project.id) : []
  const { recipient, main } = choice
  const pinned = targetConversationId ?? (mainConversationId === project?.mainConversationId ? mainConversationId : undefined)
  const options = peers.filter(c => !targetScope || c.id === pinned).map(c => {
    const isMain = targetScope ? c.id === mainConversationId : c.id === project?.mainConversationId
    return { value: `${isMain ? 'main' : 'peer'}/${c.id}`, label: `${isMain ? t('Main · ', '主会话 · ') : ''}${c.title} #${c.id}` }
  })
  const destination = recipient ? `${main ? 'main' : 'peer'}/${recipient}` : 'new'
  const stale = recipient && !options.some(o => o.value === destination)
  const invalidSource = !source || source.parentConversationId !== undefined || isConversationArchived(source) || scope?.id !== sourceId
    || (scope && (scope.pluginId !== pluginId || !projects.some(p => p.id === scope.id)))
  const issue = sourceIssue || (invalidSource ? t('Source unavailable or moved.', '来源会话不可用或归属已变更。')
    : !projects.length ? t('No available projects.', '暂无可用项目。')
    : (choice.id && !project) || (targetScope && targetScope.pluginId !== pluginId) ? t('Project unavailable.', '目标项目不可用。')
    : stale ? t('Destination changed. Choose again.', '目标会话已变更，请重新选择。')
    : draft.trimStart().startsWith('/') ? t('Enter plain text, without a slash command.', '请填写背景，不要以斜杠命令开头。') : undefined)
  const action = usePluginAction<DiscussionSource>({ onSuccess: result => {
    if (issue || !project || result.conversationId !== conversationId || result.scope === undefined || !sameScope(scope, result.scope)
      || result.targetScope?.pluginId !== pluginId || result.targetScope.id !== project.id || result.targetConversationId !== recipient) {
      setError(t('Destination changed. Review your draft.', '讨论归属已变更，请核对草稿。'))
      return
    }
    const { reference, profileId, nodeId, cwd } = result
    const target = `conversation:${conversationId}`
    if (reference?.provider !== ctx.pluginId || reference.label !== `#${conversationId}` || reference.hint !== undefined
      || (entryId ? reference.target !== `${target}?entry=${entryId}` : !new RegExp(`^${target}(?:\\?entry=[1-9][0-9]*)?$`).test(reference.target ?? ''))
      || (!recipient && (profileId !== project.profileId || nodeId !== project.nodeId || cwd !== project.cwd))) {
      setError(t('Reference or project defaults changed.', '引用或项目默认设置已变更，请重新核对。'))
      return
    }
    if (recipient) {
      try {
        jump(`conversation:${recipient}`, { draft: { text: draft, references: [reference] } })
        close(true)
      } catch (e) { setError(formatErrorMessage(e)) }
      return
    }
    const problem = check(profileId, nodeId)
    if (problem) { setError(problem); return }
    try {
      const opened = ctx.openAgentStandby(profileId, { draftScope: result.targetScope, ...(split && { split }), ...(nodeId && { nodeId, cwd }),
        onlyIfEmpty: true, appendText: draft, references: [reference] })
      if (opened) close(true)
      else setError(t('Draft preserved. Copy the background to use it manually.', '已保留原草稿。你可以复制背景后手动粘贴。'))
    } catch (e) { setError(formatErrorMessage(e)) }
  } })
  const canOpen = !!project && !!draft.trim() && !issue && !action.pending
  const submit = () => {
    if (!canOpen) return
    setError(undefined)
    void action.run('discussion_source', { conversationId, expectedScope: scope, targetScope: { pluginId, id: project.id },
      ...(entryId && { sourceEntryId: entryId }), ...(callId && { sourceCallId: callId }),
      ...(recipient && { targetConversationId: recipient }), ...(main && { targetMain: true }) })
  }
  function change(next: typeof choice) {
    choose(next)
    setError(undefined)
    action.clearError()
  }
  const newTopic = t('New topic', '新话题')
  return <ModalDialog open title={title} initialFocus="first-field" onClose={() => close()} onSubmit={submit} footer={<>
    {draft.trim() && (error || action.error) && <CopyButton text={draft} label={t('Copy background', '复制背景')} />}
    <div className="flex-1" />
    <Button size="sm" variant="ghost" onClick={() => close()}>{t('Cancel', '取消')}</Button>
    <Button size="sm" variant="primary" disabled={!canOpen} pending={action.pending} onClick={submit}>
      {recipient ? t('Open conversation', '打开会话') : t('Open draft', '打开草稿')}
    </Button>
  </>}>
    <Stack gap="md">
      <Field label={t('Project', '项目')}>
        <Select searchable value={project?.id ?? ''} placeholder={t('Choose a project', '选择项目')} disabled={!!targetScope || action.pending}
          options={projects.map(g => ({ value: g.id, label: g.label }))} onChange={e => change(selectProject(e.target.value))} />
      </Field>
      {project && <Field label={t('Destination', '讨论位置')}>
        <Select searchable value={stale ? '' : destination} placeholder={t('Choose again', '重新选择')} disabled={action.pending}
          options={[...options, { value: 'new', label: newTopic }]} onChange={e => {
            const [kind, id] = e.target.value.split('/')
            change({ id: project.id, recipient: id ? Number(id) : undefined, main: kind === 'main' })
          }} />
      </Field>}
      <Field label={t('Background', '讨论背景')}>
        <Textarea rows={6} value={draft} disabled={action.pending} onChange={e => edit(e.target.value)} />
      </Field>
      <span className="text-muted">{t('The background opens as a draft. Existing drafts are preserved. Keep the reference to bring back a conclusion.', '只预填背景，保留已有草稿。发送时保留来源引用，之后可带回结论。')}</span>
      {(issue || error || action.error) && <Callout tone="warn">{issue || error || action.error}</Callout>}
    </Stack>
  </ModalDialog>
}
