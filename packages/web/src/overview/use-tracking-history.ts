import { CONVERSATION_TRACKING_LOOKUP_LIMIT, isPlainObject, readConversationTrackingHistory, type ConversationTracking } from '@helmx/protocol/browser'
import { useEffect, useMemo, useState } from 'react'
import { useAuthenticated, useSseConnected, useStoreActions } from '../lib/store-context.js'

export type ResolvedConversationTracking = ReadonlyMap<number, ReadonlySet<string>>
const noResolved: ResolvedConversationTracking = new Map()

export function useTrackingHistory(docs: Readonly<Record<string, unknown>>, conversationIds: readonly number[]) {
  const authenticated = useAuthenticated()
  const connected = useSseConnected()
  const { invokePluginAction } = useStoreActions()
  const sourcesKey = JSON.stringify(Object.entries(docs).flatMap(([key, doc]) => {
    const history = isPlainObject(doc) && readConversationTrackingHistory(doc)
    return history ? [{ key, ...history }] : []
  }))
  const idsKey = [...new Set(conversationIds)].sort((a, b) => a - b).join(',')
  const request = useMemo(() => {
    if (!authenticated || !connected || sourcesKey === '[]' || !idsKey) return
    return {
      sources: JSON.parse(sourcesKey) as { key: string; action: string }[],
      ids: idsKey.split(',').map(Number),
    }
  }, [authenticated, connected, sourcesKey, idsKey])
  const [result, setResult] = useState<{ request: typeof request; resolved: ResolvedConversationTracking; error?: string }>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const run = async () => {
      const resolved = new Map<number, Set<string>>()
      for (const { key, action } of request.sources) {
        const pluginId = key.slice(0, key.lastIndexOf('/'))
        for (let i = 0; i < request.ids.length && !controller.signal.aborted; i += CONVERSATION_TRACKING_LOOKUP_LIMIT) {
          const ids = request.ids.slice(i, i + CONVERSATION_TRACKING_LOOKUP_LIMIT)
          const page = await invokePluginAction(pluginId, action, { conversationIds: ids }, undefined, { intent: 'query', signal: controller.signal })
          if (!isPlainObject(page) || !Array.isArray(page.items)) throw new Error('Invalid follow-up lookup response')
          const pending = new Set(ids)
          for (const row of page.items) {
            if (!isPlainObject(row) || typeof row.conversationId !== 'number' || !pending.delete(row.conversationId) ||
              (row.tracking !== null && row.tracking !== 'open' && row.tracking !== 'resolved')) throw new Error('Invalid follow-up lookup entry')
            if (row.tracking !== 'resolved') continue
            const documents = resolved.get(row.conversationId)
            if (documents) documents.add(key)
            else resolved.set(row.conversationId, new Set([key]))
          }
        }
      }
      if (!controller.signal.aborted) setResult({ request, resolved })
    }
    void run().catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ request, resolved: noResolved, error: error instanceof Error ? error.message : String(error) })
    })
    return () => controller.abort()
  }, [request, invokePluginAction, attempt])
  const current = request && result?.request === request ? result : undefined
  return {
    resolved: current?.resolved ?? noResolved,
    error: current?.error,
    retry: () => { setResult(undefined); setAttempt(attempt => attempt + 1) },
  }
}

export function trackingWithHistory(live: ConversationTracking | undefined, resolved: ResolvedConversationTracking, id: number): ConversationTracking | undefined {
  return live ?? (resolved.has(id) ? 'resolved' : undefined)
}
