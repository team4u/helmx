import { useRef, useState, type ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { PluginQueryState, useConversationSummaries, usePluginAction, usePluginClientHost, usePluginContext, usePluginDocState, useDirectoryMembership } from '@helmx/plugin-client'
import { Button, Callout, ConfirmDialog, KvGrid } from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.ts'
import { isConsultation } from '../visibility.js'
import { useText } from './project-model.ts'

type Group = ProjectDirectory['groups'][number]
type Selection = { sourceId: string | null; conversation: Pick<ConversationSummary, 'id' | 'title'>; source?: Group; target: Group }
type Picker = {
  directory?: ProjectDirectory
  selected?: Selection
  pending: boolean
  stale: boolean
  notice: ReactNode
  choose: (conversation: Selection['conversation'] & { projectId?: string | null }, target: Group) => void
}

function matchesSelection({ conversation, source, sourceId, target }: Selection, directory: ProjectDirectory, projectId: string | null, summary?: ConversationSummary) {
  if (projectId !== sourceId || sourceId === target.id) return false
  if (summary && (summary.id !== conversation.id || summary.title !== conversation.title || summary.parentConversationId !== undefined || isConsultation(summary))) return false
  const group = (id: string) => directory.groups.find(g => g.id === id)
  if (source && group(source.id)?.label !== source.label) return false
  const destination = group(target.id)
  return destination?.label === target.label && !destination.archived
}

export function ProjectAssignment({ saved, children }: { saved: () => void; children: (picker: Picker) => ReactNode }) {
  const t = useText()
  const host = usePluginClientHost()
  const { pluginId } = usePluginContext()
  const doc = usePluginDocState<ProjectDirectory>('directory')
  const directory = doc.status === 'ready' ? doc.data : undefined
  const [selected, select] = useState<Selection>()
  const [review, setReview] = useState<'open' | 'closed' | 'stale'>('closed')
  const selectedId = review === 'open' ? selected?.conversation.id : undefined
  const { byId, reload } = useConversationSummaries(selectedId === undefined ? [] : [selectedId])
  const membership = useDirectoryMembership(pluginId, 'directory', directory, selectedId === undefined ? [] : [selectedId])
  const projectId = selectedId === undefined ? undefined : membership.get(selectedId)
  const state = selectedId === undefined ? undefined : byId.get(selectedId)
  const { pending, run, error, clearError } = usePluginAction()
  const submitting = useRef(false)
  const choose: Picker['choose'] = (conversation, target) => {
    if (!directory || pending) return
    clearError()
    const { id, title } = conversation
    if (conversation.projectId === undefined) return
    select({ conversation: { id, title }, sourceId: conversation.projectId, source: directory.groups.find(g => g.id === conversation.projectId), target })
    setReview('open')
  }

  // Keep the identities the user reviewed. An unrelated directory update can leave the dialog open.
  if (review === 'open' && !pending && selected && (state?.missing || (directory && projectId !== undefined && !matchesSelection(selected, directory, projectId, state?.summary)))) setReview('stale')

  const confirm = async () => {
    if (!selected || pending || submitting.current) return
    // A host event can arrive in the same batch as the click, before React has committed the new snapshot.
    const key = `${pluginId}/directory`
    const latest = host.getPluginDocValue(key) as ProjectDirectory | undefined
    const current = host.getConversationSummaryState(selected.conversation.id)
    if (current?.missing || (latest && (latest !== directory || (projectId !== undefined && !matchesSelection(selected, latest, projectId, current?.summary))))) {
      setReview('stale')
      return
    }
    if (!latest || projectId === undefined || host.getLoadError(`doc:${key}`) || !current?.summary || current.loadError) return
    // Radix requests close in the same click, before the pending render. Keep failures here for retry.
    submitting.current = true
    try {
      await run('attach', {
        conversationId: selected.conversation.id, projectId: selected.target.id,
        ...(selected.sourceId && { fromProjectId: selected.sourceId }),
      }, { onSuccess: () => {
        setReview('closed')
        select(undefined)
        doc.retry()
        saved()
      } })
    } finally {
      submitting.current = false
    }
  }
  let notice: ReactNode
  if (doc.status !== 'ready') notice = <PluginQueryState query={doc} />
  else if (!directory) notice = <Callout tone="warn">
    {t('Projects unavailable', '项目不可用')} <Button size="xs" onClick={doc.retry}>{t('Retry', '重试')}</Button>
  </Callout>
  else if (review === 'stale') notice = <Callout tone="warn">
    {t('The conversation or project changed. Select again to review.', '会话或项目信息已变更，请重新选择并核对。')}
  </Callout>
  return <>
    {children({ directory, selected, pending, stale: review === 'stale', notice, choose })}
    {review === 'open' && selected && projectId === undefined && <PluginQueryState query={membership} />}
    {review === 'open' && selected && (!directory || !state?.summary || state.loadError) &&
      <PluginQueryState query={{ error: state?.loadError, retry: reload }} />}
    {review === 'open' && selected && directory && projectId !== undefined && state?.summary && !state.loadError && <ConfirmDialog open pending={pending}
      onOpenChange={open => { if (!open && !submitting.current) setReview(state => state === 'open' ? 'closed' : state) }} onConfirm={confirm}
      title={selected.source ? t('Move conversation', '移动会话') : t('Link independent conversation', '关联独立会话')}
      confirmText={selected.source ? t('Move', '确认移动') : t('Link', '确认关联')} cancelText={t('Cancel', '取消')}
      description={t('The destination project can search this conversation’s entire history. Future turns use its instructions and memory. The profile, model, node and working directory stay unchanged.',
        '目标项目可检索本会话的全部历史。后续对话将使用目标项目的指令和记忆。原角色、模型、节点和工作目录保持不变。')}>
      <KvGrid items={[
        { key: t('Conversation', '会话'), value: <>#{selected.conversation.id} <bdi>{selected.conversation.title}</bdi></> },
        ...(selected.source ? [{ key: t('From project', '原项目'), value: <bdi>{selected.source.label}</bdi> }] : []),
        { key: t('To project', '目标项目'), value: <bdi>{selected.target.label}</bdi> },
      ]} />
      {error && <Callout tone="err"><span role="alert">{error}</span></Callout>}
    </ConfirmDialog>}
  </>
}
