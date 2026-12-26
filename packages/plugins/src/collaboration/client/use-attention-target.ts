import type { ConversationSummary } from '@helmx/protocol/browser'
import { questionLabel, truncateText, useConversation, useConversationAttention, useConversationLink, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { useText } from './model.ts'
import { monitorsRequest, type Request } from './topic-model.ts'

/** A tree identifies where help is needed. It cannot attribute a separate approval to this dispatch. */
export function useAttentionTarget(worker: ConversationSummary | undefined, task?: Request) {
  const t = useText()
  const locale = usePluginLocale()
  const translate = usePluginTranslator()
  const jump = useConversationLink()
  const facts = useConversationAttention(worker && (!task || monitorsRequest(task, worker)) ? worker.id : null)
  const target = facts?.target
  const { summary, pendingAsks } = useConversation(target?.conversationId, { includeDetail: false, includeLive: false })
  if (!target || !summary || summary.id !== target.conversationId) return
  const ask = pendingAsks.find(a => a.id === target.askId && a.status === 'pending' && a.conversationId === summary.id)
  if (target.reason === 'question' && !ask) return
  const failed = target.reason === 'error'
  const approval = ask?.kind === 'approval'
  const label = failed ? t('Error', '出错') : !ask ? t('Waiting for input', '等待处理')
    : approval ? t('Approval pending', '待审批') : task ? t('Worker needs input', '执行会话待答') : t('Topic needs input', '话题待答')
  const text = ask ? questionLabel(ask, locale) ?? translate(ask.title) : failed ? summary.lastError : summary.doing
  const action = ask ? approval ? t('Review approval', '前往审批') : t('Answer', '前往回答') : t('View conversation', '查看会话')
  return { label, text: text && truncateText(text, 100), light: failed ? 'error' as const : 'blocked' as const,
    action: ask || summary.id !== worker?.id ? { label: action, open: () => jump(`conversation:${summary.id}`, ask && { askId: ask.id }) } : undefined }
}
