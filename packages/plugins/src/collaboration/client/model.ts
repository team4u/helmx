import { useCallback, useSyncExternalStore } from 'react'
import type { ConversationSummary, DraftScope } from '@helmx/protocol/browser'
import { useConversation, usePluginClientHost, usePluginLocale } from '@helmx/plugin-client'
import type { DispatchList, ReportOutput } from '../dispatch-actions.ts'
export { questionLabel, useConversationLink, useConversationComparison as useComparison, useEnvironmentCheck } from '@helmx/plugin-client'

export function usePeerSummary(id: number | undefined) {
  return useConversation(id, { includeLive: false, includeDetail: false }).summary
}

// Timeline and work details must not retain conversation history or pending questions.
export function useRootSummary<T>(id: number | undefined, select: (summary: ConversationSummary) => T) {
  const host = usePluginClientHost()
  const subscribe = useCallback((notify: () => void) => id ? host.subscribeConversationSummary(id, notify) : () => {}, [host, id])
  const read = () => {
    const summary = id ? host.getConversationSummary(id) : undefined
    return summary && summary.id === id && summary.parentConversationId === undefined ? select(summary) : undefined
  }
  return useSyncExternalStore(subscribe, read, read)
}

export function decodeActionResult(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return undefined }
}

export function useText() {
  const locale = usePluginLocale()
  return (en: string, zh: string) => locale === 'zh-CN' ? zh : en
}

export function reportSummary(report: DispatchList['dispatches'][number]['reports'][number], t: ReturnType<typeof useText>) {
  if (!report.automaticAsk) return report.summary
  const id = report.targetConversationId
  return t(`Conversation #${id} requested a response.`, `会话 #${id} 发起了答复请求。`)
}

export function deliveryLabel(report: Pick<ReportOutput, 'delivery' | 'recipientConversationId'>, t: ReturnType<typeof useText>) {
  if (report.delivery === 'pending') return t('Report delivery pending', '回报待投递')
  if (report.delivery === 'stored') return t('Report saved', '回报已保存')
  const id = report.recipientConversationId
  return id ? t(`Delivered to #${id}`, `已送达 #${id}`) : t('Delivered', '已送达')
}

export function sameScope(a?: DraftScope | null, b?: DraftScope | null) {
  return a?.pluginId === b?.pluginId && a?.id === b?.id
}
