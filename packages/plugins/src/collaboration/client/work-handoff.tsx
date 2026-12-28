import type { DraftScope } from '@helmx/protocol/browser'
import { useState } from 'react'
import { PluginQueryState, useDirectoryMembership, useConversationSummaries, usePluginAction, usePluginDoc, usePluginQuery } from '@helmx/plugin-client'
import { Button, Callout, Card, EmptyState, Field, KvGrid, ScreenSection, Select, Stack, ToolDetailText } from '@helmx/ui'
import type { ScopeDirectory } from '../discussion.ts'
import type { WorkOwnerCandidatePage } from '../work-owner-candidates.ts'
import { requestStatus, type Directory, type Request } from './topic-model.ts'
import { deliveryLabel, reportSummary, useRootSummary, useText } from './model.ts'
import { currentReport, phaseStatus, type WorkView } from './work-model.ts'

type Props = {
  task: Request; work?: WorkView; ownerIssue?: string; pending: boolean; error?: string; clearError: () => void
  submit: (id: number, scope: DraftScope | null) => void; close: () => void
}

type OwnerOption = { id: number; scope: DraftScope | null; value: string; label: string }
type Candidate = WorkOwnerCandidatePage['items'][number]

export function WorkHandoff({ task, work, ownerIssue, pending, error, clearError, submit, close }: Props) {
  const t = useText()
  const [selection, select] = useState<OwnerOption | null>()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState<{ after: NonNullable<WorkOwnerCandidatePage['next']>; previous: Candidate[] }>()
  const currentOwnerId = task.ownerConversationId
  const q = search.trim()
  const query = usePluginQuery<WorkOwnerCandidatePage>('work_owner_candidates', {
    currentOwnerId, q: q || undefined, after: page?.after,
  }, { enabled: open, delay: q && !page ? 180 : 0 })
  const data = query.ready ? query.data : undefined
  const rows = [...(data?.restarted ? [] : page?.previous ?? []), ...(data?.items ?? [])]
  const selectionInput = { currentOwnerId, candidateId: selection?.id }
  const selected = useConversationSummaries(selection ? [selection.id] : []).byId.get(selection?.id ?? 0)
  const binding = usePluginDoc<ScopeDirectory | null>('scope-directory')
  const directory = usePluginDoc<Directory>(binding?.doc ?? 'scope-directory', binding?.pluginId)
  const membership = useDirectoryMembership(binding?.pluginId, binding?.doc, directory, selection ? [selection.id] : [])
  const groupId = selection && membership.get(selection.id)
  const group = groupId ? directory?.groups.find(group => group.id === groupId) : undefined
  const summary = selected?.summary
  const revision = JSON.stringify([selection?.value, selected?.missing, summary?.title, summary?.profileId, summary?.tags,
    summary?.parentConversationId, summary?.ownedBy, binding?.pluginId, groupId, group?.label, group?.archived])
  const verification = usePluginQuery<WorkOwnerCandidatePage>('work_owner_candidates', selectionInput, { enabled: !!selection && (!binding || groupId !== undefined), revision })
  const recheck = usePluginAction<WorkOwnerCandidatePage>()
  const busy = pending || recheck.pending
  const ownerTitle = useRootSummary(task.ownerConversationId, c => c.title)
  const workerTitle = useRootSummary(task.targetConversationId, c => c.title)
  const describe = (id: number, title?: string) => [`#${id}`, title].filter(Boolean).join(' · ')
  const option = ({ id, title, profileId, scope, projectLabel }: Candidate): OwnerOption => {
    const label = [`#${id}`, title, profileId, projectLabel ?? t('Independent', '独立会话')].filter(Boolean).join(' · ')
    return { id, scope, value: JSON.stringify([id, scope?.pluginId, scope?.id, label]), label }
  }
  const options = rows.map(option)
  const verified = verification.ready ? verification.data?.items[0] : undefined
  const target = verified && option(verified).value === selection?.value ? selection : undefined
  if (selection && verification.ready && !target) select(null)
  const confirm = () => {
    if (!target || busy) return
    void recheck.run('work_owner_candidates', selectionInput, { onSuccess: result => {
      const row = result.items[0]
      if (!row || option(row).value !== target.value) select(null)
      else submit(target.id, target.scope)
    } })
  }
  const title = t('New owner', '新负责会话')
  const next = data?.next
  const loadingMore = !!page && !data && !query.error
  return <Stack className="w-full" gap="sm">
    <Field label={title}>
      <Select className="w-full" aria-label={title} value={selection?.value ?? ''} selectedOption={selection ?? undefined} options={options} disabled={busy}
        open={open} onOpenChange={next => { setOpen(next); if (!next) { setSearch(''); setPage(undefined) } }}
        remoteSearch={{
          value: search,
          onChange: value => { setSearch(value.slice(0, 256)); setPage(undefined) },
          empty: data && !data.next ? <EmptyState compact title={q ? t('No matching conversations', '没有匹配的会话')
            : t('No other active conversations available', '没有其他可用的会话')} />
            : data ? false : <PluginQueryState query={query} />,
          footer: options.length > 0 && query.error ? <PluginQueryState query={query} /> : undefined,
          loadMore: next || (options.length > 0 && loadingMore) ? {
            label: t('Load more conversations', '加载更多会话'), pending: loadingMore,
            onLoad: () => { if (next) setPage({ after: next, previous: rows }) },
          } : undefined,
        }}
        placeholder={t('Choose an existing conversation', '选择已有会话')} onChange={e => {
          clearError(); recheck.clearError(); select(options.find(option => option.value === e.target.value))
        }} />
    </Field>
    {selection && !verification.ready && <PluginQueryState query={membership.error || membership.pending ? membership : verification} />}
    {selection === null && <Callout tone="warn">{t('Destination changed. Choose a new owner again.', '目标会话已变化，请重新选择负责人。')}</Callout>}
    {target && <Card variant="subtle" title={t('Handoff summary', '交接摘要')}>
      <KvGrid items={[
        { key: t('Current owner', '原负责人'), value: task.ownerConversationId
          ? [describe(task.ownerConversationId, ownerTitle), ownerIssue].filter(Boolean).join(' · ') : t('No owner', '暂无负责人') },
        { key: t('New owner', '新负责人'), value: target.label },
        { key: t('Worker', '执行会话'), value: describe(task.targetConversationId, workerTitle) },
      ]} />
      <div>{t('The worker stays the same. The new owner receives future reports and can accept or cancel this work.',
        '执行会话不变。后续回报将发给新负责人，由新负责人验收或取消工作。')}</div>
      <ScreenSection key={target.value} title={t('Requirements, revisions and evidence', '原始要求、修订与证据')} collapsible defaultOpen={false}>
        <Stack gap="sm"><HandoffContext task={task} work={work} /></Stack>
      </ScreenSection>
    </Card>}
    {(recheck.error || error) && <Callout tone="err">{recheck.error || error}</Callout>}
    <Stack direction="horizontal" justify="end" wrap gap="sm">
      <Button size="sm" variant="ghost" disabled={busy} onClick={close}>{t('Cancel', '取消')}</Button>
      <Button size="sm" variant="primary" disabled={!target} pending={busy} onClick={confirm}>
        {t('Confirm handoff', '确认交接')}
      </Button>
    </Stack>
  </Stack>
}

function HandoffContext({ task, work }: Pick<Props, 'task' | 'work'>) {
  const t = useText()
  const status = work ? phaseStatus(work, t) : requestStatus(task, t)
  const current = currentReport(task, work)
  const report = current ?? task.reports.at(-1)
  return <>
    <strong>{status.label} · {t(`Rev ${task.revision}`, `第 ${task.revision} 版`)} · {t(`Requested by #${task.sourceConversationId}`, `发起人 #${task.sourceConversationId}`)}</strong>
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
      {report.error && <Callout tone="info">{report.error}</Callout>}
      {report.entryId && <div>{t(`Source #${task.targetConversationId} · Entry ${report.entryId}`, `原文 #${task.targetConversationId} · 消息 ${report.entryId}`)}</div>}
      {report.evidence?.map((e, i) => <ToolDetailText key={i} text={[
        t(`Evidence #${e.conversationId}`, `证据 #${e.conversationId}`), e.entryId && t(`Entry ${e.entryId}`, `消息 ${e.entryId}`), e.artifactId, e.runId,
      ].filter(Boolean).join(' · ')} />)}
    </>}
  </>
}
