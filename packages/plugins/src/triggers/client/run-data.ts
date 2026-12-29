import { useEffect, useMemo, useReducer, useState, useSyncExternalStore } from 'react'
import { usePluginClientHost, usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import type { ConversationListPage, ConversationListQuery } from '@helmx/protocol/browser'
import { TRIGGERS_COPY as C } from './copy.ts'

const RUN_PAGE_SIZE = 20

/** Live conversations invalidate a read. Rows and alerts always come from the server query. */
export function useTriggerRunRevision(tags: ReadonlySet<string>): string {
  const { getConversationWorkingSet, subscribeConversationWorkingSet } = usePluginClientHost()
  const getRevision = useMemo(() => {
    let previous: ReturnType<typeof getConversationWorkingSet> | undefined
    let revision = ''
    return () => {
      if (tags.size === 0) return ''
      const live = getConversationWorkingSet()
      if (live !== previous) {
        previous = live
        revision = JSON.stringify(live
          .filter(run => run.parentConversationId === undefined && run.tags.some(tag => tags.has(tag)))
          .map(run => [run.id, run.stateChangeSeq, run.updatedAt, run.status, run.pendingAskCount, run.tags]))
      }
      return revision
    }
  }, [getConversationWorkingSet, tags])
  return useSyncExternalStore(subscribeConversationWorkingSet, getRevision, getRevision)
}

export function useTriggerRunPage(tag: string, cursor: string | undefined, manualRevision: number) {
  const { callAction } = usePluginContext()
  const t = usePluginTranslator()
  const tags = useMemo(() => new Set([tag]), [tag])
  const liveRevision = useTriggerRunRevision(tags)
  const [attempt, retry] = useReducer(n => n + 1, 0)
  const key = useMemo(() => ({ tag, cursor, callAction }), [tag, cursor, callAction])
  const request = useMemo(() => ({ key }), [key, liveRevision, manualRevision, attempt])
  const [result, setResult] = useState<{ request: typeof request; data?: ConversationListPage; failed?: boolean }>()

  useEffect(() => {
    const controller = new AbortController()
    const input = { tag, level: 'top', sort: 'createdAt', limit: RUN_PAGE_SIZE, ...(cursor && { cursor }) } satisfies ConversationListQuery
    const read = async () => {
      try {
        const data = await callAction('list', input, { pluginId: 'core:conversations', intent: 'query', signal: controller.signal }) as ConversationListPage
        if (!Array.isArray(data?.conversations) || (data.nextCursor !== undefined && (typeof data.nextCursor !== 'string' || data.nextCursor === ''))) {
          throw new Error('Invalid conversation list response')
        }
        if (!controller.signal.aborted) setResult({ request, data })
      } catch {
        if (!controller.signal.aborted) setResult(prev => ({ request, failed: true, data: prev?.request.key === key ? prev.data : undefined }))
      }
    }
    void read()
    return () => controller.abort()
  }, [request, key, tag, cursor, callAction])

  return {
    data: result?.request.key === key ? result.data : undefined,
    error: result?.request === request && result.failed ? t(C.runsError) : undefined,
    retry,
    pending: result?.request !== request,
  }
}
