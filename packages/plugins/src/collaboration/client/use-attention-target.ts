import { useCallback, useSyncExternalStore } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { questionLabel, truncateText, useConversationAttention, usePluginClientHost, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import type { WorkView } from '../work-view.ts'
import { useText } from './model.ts'
import { attentionTarget, monitorsRequest, previewConversation, type Request } from './topic-model.ts'

/** Subscribe only to the selected request and summary. Reading a card must not retain the peer's history. */
export function useAttentionTarget(worker: ConversationSummary | undefined, task?: Request, exact?: WorkView['ask']) {
  const t = useText()
  const locale = usePluginLocale()
  const translate = usePluginTranslator()
  const host = usePluginClientHost()
  const facts = useConversationAttention(worker && (!task || monitorsRequest(task, worker)) ? worker.id : null)
  const target = exact ? { ...exact, reason: 'question' } : facts && worker ? attentionTarget(facts, worker, task) : undefined
  const id = target?.conversationId
  const askId = target?.askId
  const subscribe = useCallback((notify: () => void) => id ? host.subscribeConversationSummary(id, notify) : () => {}, [host, id])
  const subscribeAsk = useCallback((notify: () => void) => id && askId ? host.subscribeConversationPendingAsks(id, notify) : () => {}, [host, id, askId])
  const readSummary = () => id ? host.getConversationSummary(id) : undefined
  const readAsk = () => id && askId ? host.getConversationPendingAsks(id).find(a => a.id === askId && a.status === 'pending' && a.conversationId === id) : undefined
  const summary = useSyncExternalStore(subscribe, readSummary, readSummary)
  const ask = useSyncExternalStore(subscribeAsk, readAsk, readAsk)
  if (!exact && facts === null) return null
  if (!worker || !target || !summary || summary.id !== id || (target.reason === 'question' && !ask)) return
  if (exact && !previewConversation(exact.conversationId, worker, host.getConversationSummary)) return
  const failed = target.reason === 'error'
  const approval = ask?.kind === 'approval'
  const label = failed ? t('Error', '出错') : !ask ? t('Waiting for input', '等待处理')
    : approval ? t('Approval pending', '待审批') : task || exact ? t('Worker needs input', '执行会话待答') : t('Topic needs input', '话题待答')
  const text = ask ? questionLabel(ask, locale) ?? translate(ask.title) : failed ? summary.lastError : summary.quiet ? undefined : summary.doing
  const action = ask ? approval ? t('Review approval', '前往审批') : t('Answer', '前往回答') : t('View conversation', '查看会话')
  return { label, text: text && truncateText(text, 100), failed,
    action: ask || id !== worker.id ? { label: action, conversationId: summary.id, route: `conversation:${id}`, askId: ask?.id } : undefined }
}
