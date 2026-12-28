import type { ConversationSummary, DraftScope } from '@helmx/protocol/browser'
import { useState } from 'react'
import { isConversationArchived, PluginQueryState, useConversationSummaries, usePluginClientHost, usePluginContext, usePluginDocState, usePluginQuery } from '@helmx/plugin-client'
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

export function WorkHandoff(props: Props) {
  const binding = usePluginDocState<ScopeDirectory | null>('scope-directory')
  if (binding.status !== 'ready') return <PluginQueryState query={binding} />
  return binding.data ? <ScopedPicker {...props} binding={binding.data} /> : <Picker {...props} />
}

function ScopedPicker({ binding, ...props }: Props & { binding: ScopeDirectory }) {
  const directory = usePluginDocState<Directory>(binding.doc, binding.pluginId)
  if (directory.status !== 'ready' || !directory.data) return <PluginQueryState query={directory} />
  return <Picker {...props} directory={directory.data} binding={binding} />
}

function Picker({ task, work, directory, binding, ownerIssue, pending, error, clearError, submit, close }: Props & { directory?: Directory; binding?: ScopeDirectory }) {
  const t = useText()
  const [selection, select] = useState<OwnerOption | null>()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState<{ revision: string; after: NonNullable<WorkOwnerCandidatePage['next']>; previous: Candidate[] }>()
  const host = usePluginClientHost()
  const { pluginId } = usePluginContext()
  const revision = JSON.stringify([binding?.pluginId, binding?.doc, directory?.revision, task.ownerConversationId])
  const currentPage = page?.revision === revision ? page : undefined
  const q = search.trim()
  const query = usePluginQuery<WorkOwnerCandidatePage>('work_owner_candidates', {
    currentOwnerId: task.ownerConversationId, q: q || undefined, after: currentPage?.after,
  }, { enabled: open, revision, delay: q && !currentPage ? 180 : 0 })
  const data = query.ready ? query.data : undefined
  const rows = new Map<number, Candidate>()
  for (const row of currentPage?.previous ?? []) rows.set(row.id, row)
  for (const row of data?.items ?? []) rows.set(row.id, row)
  const summaries = useConversationSummaries(selection ? [selection.id] : [])
  const selectedState = selection ? summaries.byId.get(selection.id) : undefined
  const awaitingSelection = !!selection && !selectedState?.summary && !selectedState?.missing
  const ownerTitle = useRootSummary(task.ownerConversationId, c => c.title)
  const workerTitle = useRootSummary(task.targetConversationId, c => c.title)
  const describe = (id: number, title?: string) => [`#${id}`, title].filter(Boolean).join(' · ')
  const option = ({ id, title, profileId, scope }: Candidate, projectLabel?: string): OwnerOption => {
    const label = [`#${id}`, title, profileId, projectLabel ?? t('Independent', '独立会话')].filter(Boolean).join(' · ')
    return { id, scope, value: JSON.stringify([id, scope, label]), label }
  }
  const groups = new Map(directory?.groups.map(group => [group.id, group]))
  const ownerOption = (c: ConversationSummary, doc?: Directory, groupList = groups) => {
    if (c.id === task.ownerConversationId || c.parentConversationId !== undefined || c.ownedBy !== 'human' || isConversationArchived(c)) return
    const project = doc?.byConversation[c.id]
    const group = project ? groupList.get(project) : undefined
    if ((project || c.hasGroupMembership) && (!group || group.archived)) return
    const scope = project && binding ? { pluginId: binding.pluginId, id: project } : null
    return option({ ...c, scope }, group?.label)
  }
  const selectedSummary = selectedState?.summary
  const candidate = selectedSummary && ownerOption(selectedSummary, directory)
  const options: OwnerOption[] = []
  for (const row of rows.values()) {
    if (row.id === selection?.id && (selectedSummary || selectedState?.missing)) {
      if (candidate) options.push(candidate)
      continue
    }
    if (directory?.byConversation[row.id] !== row.scope?.id) continue
    const group = row.scope && groups.get(row.scope.id)
    if (row.scope && (row.scope.pluginId !== binding?.pluginId || !group || group.archived)) continue
    options.push(option(row, group ? group.label : undefined))
  }
  // A renamed, moved or archived destination must be selected again, even if its ID survives.
  const target = candidate?.value === selection?.value ? candidate : undefined
  if (selection && !target && !awaitingSelection) select(null)
  const confirm = () => {
    if (!target || pending) return
    // An SSE update can precede the click in the same render batch.
    const key = `${pluginId}/scope-directory`
    const latest = host.getPluginDocValue(key) as ScopeDirectory | null | undefined
    const docKey = binding && `${binding.pluginId}/${binding.doc}`
    const current = docKey ? host.getPluginDocValue(docKey) as Directory | undefined : undefined
    const state = host.getConversationSummaryState(target.id)
    if (!state?.summary && !state?.missing) return
    const conversation = state.summary
    if (host.getLoadError(`doc:${key}`) || latest === undefined || latest?.pluginId !== binding?.pluginId || latest?.doc !== binding?.doc ||
      (docKey && (!current || host.getLoadError(`doc:${docKey}`))) || !conversation ||
      ownerOption(conversation, current, new Map(current?.groups.map(group => [group.id, group])))?.value !== selection?.value) {
      select(null)
      return
    }
    submit(target.id, target.scope)
  }
  const title = t('New owner', '新负责会话')
  const next = data?.next
  const loadingMore = !!currentPage && !data && !query.error
  return <Stack className="w-full" gap="sm">
    <Field label={title}>
      <Select className="w-full" aria-label={title} value={target?.value ?? ''} selectedOption={target} options={options} disabled={pending}
        open={open} onOpenChange={next => { setOpen(next); if (!next) { setSearch(''); setPage(undefined) } }}
        remoteSearch={{
          value: search,
          onChange: value => { setSearch(value.slice(0, 256)); setPage(undefined) },
          empty: data && !data.next ? <EmptyState compact title={q ? t('No matching conversations', '没有匹配的会话')
            : t('No other active conversations available', '没有其他可用的会话')} />
            : data ? false : <PluginQueryState query={query} />,
          footer: options.length > 0 && query.error ? <PluginQueryState query={query} /> : (next || (options.length > 0 && loadingMore)) &&
            <Button size="sm" variant="inline" pending={loadingMore}
              onClick={() => { if (next) setPage({ revision, after: next, previous: [...rows.values()] }) }}>
              {t('Load more conversations', '加载更多会话')}
            </Button>,
        }}
        placeholder={t('Choose an existing conversation', '选择已有会话')} onChange={e => { clearError(); select(options.find(option => option.value === e.target.value)) }} />
    </Field>
    {awaitingSelection && <PluginQueryState query={{ error: selectedState?.loadError, retry: summaries.reload }} />}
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
    {error && <Callout tone="err">{error}</Callout>}
    <Stack direction="horizontal" justify="end" wrap gap="sm">
      <Button size="sm" variant="ghost" disabled={pending} onClick={close}>{t('Cancel', '取消')}</Button>
      <Button size="sm" variant="primary" disabled={!target} pending={pending} onClick={confirm}>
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
