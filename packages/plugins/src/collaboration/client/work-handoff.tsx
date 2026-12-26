import type { DraftScope } from '@helmx/protocol/browser'
import { useState } from 'react'
import { isConversationArchived, PluginQueryState, useConversations, usePluginDocState } from '@helmx/plugin-client'
import { Button, Callout, ConfirmDialog, EmptyState, Field, Select, Stack, ToolDetailText } from '@helmx/ui'
import type { ScopeDirectory } from '../discussion.ts'
import { requestStatus, type Directory, type Request } from './topic-model.ts'
import { deliveryLabel, reportSummary, useText } from './model.ts'
import { currentReport, phaseStatus, workMeta, workParticipants, type WorkView } from './work-model.ts'

type Props = {
  task: Request; work?: WorkView; ownerIssue?: string; pending: boolean; error?: string
  submit: (id: number, scope: DraftScope | null) => void; close: () => void
}

export function WorkHandoff(props: Props) {
  const binding = usePluginDocState<ScopeDirectory | null>('scope-directory')
  if (binding.status !== 'ready') return <PluginQueryState query={binding} />
  return binding.data ? <ScopedPicker {...props} binding={binding.data} /> : <Picker {...props} />
}

function ScopedPicker({ binding, ...props }: Props & { binding: ScopeDirectory }) {
  const directory = usePluginDocState<Directory>(binding.doc, binding.pluginId)
  if (directory.status !== 'ready' || !directory.data) return <PluginQueryState query={directory} />
  return <Picker {...props} directory={directory.data} pluginId={binding.pluginId} />
}

function Picker({ task, work, directory, pluginId, ownerIssue, pending, error, submit, close }: Props & { directory?: Directory; pluginId?: string }) {
  const t = useText()
  const [selection, select] = useState('')
  const [reviewing, review] = useState(false)
  const groups = new Map(directory?.groups.map(group => [group.id, group]))
  const conversations = useConversations()
  const owner = conversations.find(c => c.id === task.ownerConversationId)
  const options = conversations.flatMap(c => {
    if (c.id === task.ownerConversationId || c.parentConversationId !== undefined || c.ownedBy !== 'human' || isConversationArchived(c)) return []
    const project = directory?.byConversation[c.id]
    const group = project && groups.get(project)
    if ((project || c.hasGroupMembership) && (!group || group.archived)) return []
    const label = [`#${c.id}`, c.title, c.profileId, group ? group.label : t('Independent', '独立会话')].filter(Boolean).join(' · ')
    const scope = project && pluginId ? { pluginId, id: project } : null
    return [{ id: c.id, scope, value: JSON.stringify([c.id, scope, label]), label }]
  })
  // A renamed, moved or archived destination must be selected again, even if its ID survives.
  const target = options.find(o => o.value === selection)
  if (selection && !target) { select(''); review(false) }
  const title = t('New owner', '新负责会话')
  return <Stack className="w-full" gap="sm">
    {options.length ? <Field label={title}>
      <Select searchable className="w-full" aria-label={title} value={target?.value ?? ''} options={options} disabled={pending}
        placeholder={t('Choose an existing conversation', '选择已有会话')} onChange={e => select(e.target.value)} />
    </Field> : <EmptyState compact title={t('No other active conversations available', '没有其他可用的会话')} />}
    {error && <Callout tone="err">{error}</Callout>}
    <Stack direction="horizontal" justify="end" gap="sm">
      <Button size="sm" variant="ghost" disabled={pending} onClick={close}>{t('Cancel', '取消')}</Button>
      <Button size="sm" disabled={!target} pending={pending} onClick={() => review(true)}>{t('Review handoff', '核对交接')}</Button>
    </Stack>
    {reviewing && target && <ConfirmDialog open title={t('Confirm handoff', '确认交接')} confirmText={t('Confirm handoff', '确认交接')}
      description={t('The new owner will receive future reports and can accept or cancel this work. The worker stays the same.',
        '后续回报将发给新负责会话，由它验收或取消工作。执行会话不变。')}
      onOpenChange={review} pending={pending} onConfirm={() => submit(target.id, target.scope)}>
      <Stack gap="sm">
        <strong>{title}</strong><ToolDetailText text={target.label} />
        <ToolDetailText text={[workMeta(work ?? task, t, owner?.title), ownerIssue].filter(Boolean).join(' · ')} />
        <div>{workParticipants(task, t)}</div>
        <HandoffContext task={task} work={work} />
      </Stack>
    </ConfirmDialog>}
  </Stack>
}

function HandoffContext({ task, work }: Pick<Props, 'task' | 'work'>) {
  const t = useText()
  const status = work ? phaseStatus(work.phase, t) : requestStatus(task, undefined, t)
  const current = currentReport(task, work)
  const report = current ?? task.reports.at(-1)
  return <>
    <strong>{status.label}</strong>
    {work?.title && work.title !== task.text && <ToolDetailText text={work.title} />}
    {work?.summary && work.summary !== task.text && work.summary !== report?.summary && work.summary !== task.error && <ToolDetailText text={work.summary} />}
    {task.error && <Callout tone="warn">{task.error}</Callout>}
    {work?.runIds?.map(id => <ToolDetailText key={id} text={t(`Run · ${id}`, `运行 · ${id}`)} />)}
    <strong>{t('Original request', '原要求')}</strong>
    <ToolDetailText text={task.text} />
    {task.changes?.filter(c => c.operation === 'amend').map((c, i) => <ToolDetailText key={i} text={t(`Rev ${c.revision} · ${c.text}`, `第 ${c.revision} 版 · ${c.text}`)} />)}
    {report && <>
      <strong>{current ? t('Report', '回报') : t('Earlier report', '历史回报')} · {t(`Rev ${report.revision}`, `第 ${report.revision} 版`)} · {deliveryLabel(report, t)}</strong>
      <ToolDetailText text={reportSummary(report, t)} />
      {report.error && <Callout tone="warn">{report.error}</Callout>}
      {report.entryId && <div>{t(`Source #${task.targetConversationId} · Entry ${report.entryId}`, `原文 #${task.targetConversationId} · 消息 ${report.entryId}`)}</div>}
      {report.evidence?.map((e, i) => <ToolDetailText key={i} text={[
        t(`Evidence #${e.conversationId}`, `证据 #${e.conversationId}`), e.entryId && t(`Entry ${e.entryId}`, `消息 ${e.entryId}`), e.artifactId, e.runId,
      ].filter(Boolean).join(' · ')} />)}
    </>}
  </>
}
