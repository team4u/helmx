import { useRef, useState, type ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { PluginQueryState, useConversation, usePluginAction, usePluginClientHost, usePluginContext, usePluginDocState } from '@helmx/plugin-client'
import { Button, Callout, ConfirmDialog, KvGrid } from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.ts'
import { useText } from './project-model.ts'

type Group = ProjectDirectory['groups'][number]
type Selection = { conversation: Pick<ConversationSummary, 'id' | 'title'>; source?: Group; target: Group }
type Picker = {
  directory?: ProjectDirectory
  selected?: Selection
  pending: boolean
  notice: ReactNode
  choose: (conversation: ConversationSummary, target: Group) => void
}

function matchesSelection({ conversation, source, target }: Selection, directory?: ProjectDirectory, summary?: ConversationSummary) {
  if (!directory || summary?.id !== conversation.id || summary.title !== conversation.title || summary.parentConversationId !== undefined) return false
  if (directory.byConversation[summary.id] !== source?.id || source?.id === target.id) return false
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
  const { summary } = useConversation(review === 'open' ? selected?.conversation.id : undefined, { includeDetail: false, includeLive: false })
  const { pending, run, error, clearError } = usePluginAction()
  const submitting = useRef(false)
  const choose = (conversation: ConversationSummary, target: Group) => {
    if (!directory || pending) return
    clearError()
    const { id, title } = conversation
    select({ conversation: { id, title }, source: directory.groups.find(g => g.id === directory.byConversation[id]), target })
    setReview('open')
  }

  // Keep the identities the user reviewed. An unrelated directory update can leave the dialog open.
  if (review === 'open' && !pending && selected && !matchesSelection(selected, directory, summary)) setReview('stale')

  const confirm = async () => {
    if (!selected || pending || submitting.current) return
    // A host event can arrive in the same batch as the click, before React has committed the new snapshot.
    const key = `${pluginId}/directory`
    const latest = host.getPluginDocValue(key) as ProjectDirectory | undefined
    if (host.getLoadError(`doc:${key}`) || !matchesSelection(selected, latest, host.getConversationSummary(selected.conversation.id))) {
      setReview('stale')
      return
    }
    // Radix requests close in the same click, before the pending render. Keep failures here for retry.
    submitting.current = true
    try {
      await run('attach', {
        conversationId: selected.conversation.id, projectId: selected.target.id,
        ...(selected.source && { fromProjectId: selected.source.id }),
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
    {children({ directory, selected, pending, notice, choose })}
    {review === 'open' && selected && <ConfirmDialog open pending={pending}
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
