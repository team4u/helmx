import { useCallback, useSyncExternalStore } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { questionLabel, truncateText, type ConversationAttention, type PluginClientHostPort, usePluginClientHost, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { useConversationPaths, useText } from './model.ts'
import { previewConversation } from './topic-model.ts'

export function pendingAsk(host: PluginClientHostPort, id: number, askId: string) {
  return host.getConversationPendingAsks(id).find(a => a.id === askId && a.status === 'pending' && a.conversationId === id)
}

/** Subscribe only to the selected request and summary. Reading a card must not retain the peer's history. */
export function useAttentionTarget(worker: ConversationSummary, target: ConversationAttention['targets'][number] | undefined) {
  const t = useText()
  const locale = usePluginLocale()
  const translate = usePluginTranslator()
  const host = usePluginClientHost()
  const id = target?.conversationId
  const askId = target?.askId
  const { byId } = useConversationPaths(id === undefined ? [] : [{ id, root: worker.id }])
  const subscribeAsk = useCallback((notify: () => void) => id && askId ? host.subscribeConversationPendingAsks(id, notify) : () => {}, [host, id, askId])
  const readAsk = () => id && askId ? pendingAsk(host, id, askId) : undefined
  const ask = useSyncExternalStore(subscribeAsk, readAsk, readAsk)
  const summary = target && previewConversation(target.conversationId, worker, id => byId.get(id)?.summary)
  if (!target || !summary || summary.id !== id) return
  const reason = target.reason
  if (reason === 'question' && !ask) return
  const failed = reason === 'error'
  const approval = ask?.kind === 'approval'
  const label = failed ? t('Error', '出错') : !ask ? t('Waiting for input', '等待处理')
    : approval ? t('Approval pending', '待审批') : t('Topic needs input', '话题待答')
  const text = ask ? questionLabel(ask, locale) ?? translate(ask.title) : failed ? summary.lastError : summary.quiet ? undefined : summary.doing
  const action = ask ? approval ? t('Review approval', '前往审批') : t('Answer', '前往回答') : t('View conversation', '查看会话')
  return { label, text: text && truncateText(text, 100), failed,
    action: ask || id !== worker.id ? { label: action, conversationId: summary.id, route: `conversation:${id}`, askId: ask?.id } : undefined }
}
