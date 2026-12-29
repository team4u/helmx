import type { DraftScope } from '@helmx/protocol/browser'
import { useState } from 'react'
import { PluginQueryState, useDirectoryMembership, useConversationSummaries, usePluginAction, usePluginDoc, usePluginQuery } from '@helmx/plugin-client'
import { Button, Callout, Card, EmptyState, Field, KvGrid, Select, Stack, ToolDetailText } from '@helmx/ui'
import type { ScopeDirectory } from '../discussion.ts'
import type { HandoffCandidatePage } from '../handoff-candidates.ts'
import type { Message } from '../message-contracts.ts'
import type { Directory } from './topic-model.ts'
import { useRootSummary, useText } from './model.ts'

type Props = {
  task: Message; ownerIssue?: string; pending: boolean; error?: string; clearError: () => void
  submit: (id: number, scope: DraftScope | null) => void; close: () => void
}

type OwnerOption = { id: number; scope: DraftScope | null; value: string; label: string }
type Candidate = HandoffCandidatePage['items'][number]

export function MessageHandoff({ task, ownerIssue, pending, error, clearError, submit, close }: Props) {
  const t = useText()
  const [selection, select] = useState<OwnerOption | null>()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState<{ after: NonNullable<HandoffCandidatePage['next']>; previous: Candidate[] }>()
  const currentOwnerId = task.replyConversationId
  const q = search.trim()
  const query = usePluginQuery<HandoffCandidatePage>('handoff_candidates', {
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
  const verification = usePluginQuery<HandoffCandidatePage>('handoff_candidates', selectionInput, { enabled: !!selection && (!binding || groupId !== undefined), revision })
  const recheck = usePluginAction<HandoffCandidatePage>()
  const busy = pending || recheck.pending
  const ownerTitle = useRootSummary(task.replyConversationId, c => c.title)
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
    void recheck.run('handoff_candidates', selectionInput, { onSuccess: result => {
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
        { key: t('Current owner', '原负责人'), value: task.replyConversationId
          ? [describe(task.replyConversationId, ownerTitle), ownerIssue].filter(Boolean).join(' · ') : t('No owner', '暂无负责人') },
        { key: t('New owner', '新负责人'), value: target.label },
        { key: t('Worker', '执行会话'), value: describe(task.targetConversationId, workerTitle) },
      ]} />
      <div>{t('Future replies will go to the selected conversation.',
        '后续回复将发给选定的会话。')}</div>
      <ToolDetailText text={task.text} />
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
