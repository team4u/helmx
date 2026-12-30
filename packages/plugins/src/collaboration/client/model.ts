import type { ConversationSummary, DraftScope } from '@helmx/protocol/browser'
import { useConversationSummaries, usePluginLocale } from '@helmx/plugin-client'
export { useConversationLink, useConversationComparison as useComparison, useEnvironmentCheck } from '@helmx/plugin-client'

export function usePeerSummary(id: number | undefined) {
  const { byId } = useConversationSummaries(id === undefined ? [] : [id])
  return id === undefined ? undefined : byId.get(id)?.summary
}

// Timeline and work details must not retain conversation history or pending questions.
export function useRootSummary<T>(id: number | undefined, select: (summary: ConversationSummary) => T) {
  const summary = usePeerSummary(id)
  return summary && summary.id === id && summary.parentConversationId === undefined ? select(summary) : undefined
}

export function decodeActionResult(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return undefined }
}

export function useText() {
  const locale = usePluginLocale()
  return (en: string, zh: string) => locale === 'zh-CN' ? zh : en
}

export function sameScope(a?: DraftScope, b?: DraftScope) {
  return a?.pluginId === b?.pluginId && a?.id === b?.id
}
