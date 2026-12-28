import { useCallback, useEffect, useMemo, useState } from 'react'
import { isPosInt, usePluginClientHost, usePluginContext, usePluginSessionDocDiagnostics } from '@helmx/plugin-client'
import { WORKFLOW_TASK_SCOPE_DOC, workflowChildLinkKey, type WorkflowChildLink, type WorkflowChildLinkQuery, type WorkflowTaskScope } from '../task-scope.js'
import { COPY } from './copy.js'
import { useT } from './hooks.js'
import { asPlainRecord } from './parsers.js'

export function parseTaskScope(raw: unknown): WorkflowTaskScope | undefined {
  const state = asPlainRecord(raw)
  const epoch = state?.epoch, tasks = state?.tasks, links = state?.links
  if (typeof epoch !== 'string' || !epoch || typeof tasks !== 'number' || !Number.isSafeInteger(tasks) || tasks < 0 ||
      typeof links !== 'number' || !Number.isSafeInteger(links) || links < 0) return undefined
  return { epoch, tasks, links }
}

export function useWorkflowTaskScope(conversationId: number | undefined) {
  const { pluginId } = usePluginContext(), port = usePluginClientHost(), { t } = useT()
  const key = useMemo(() => conversationId === undefined ? undefined : { pluginId, docName: WORKFLOW_TASK_SCOPE_DOC, conversationId }, [conversationId, pluginId])
  const state = usePluginSessionDocDiagnostics(WORKFLOW_TASK_SCOPE_DOC, key)
  const scope = state.hasValue && !state.deleted ? parseTaskScope(state.value) : undefined
  const ready = state.connected && state.error === undefined && scope !== undefined
  const error = state.error ?? (state.deleted ? t(COPY.taskScopeDeleted) : state.connected && state.hasValue && !scope ? t(COPY.workbenchLoadError) : undefined)
  const readCurrent = useCallback(() => {
    const current = key && port.getSessionDocState(key)
    return current?.connected && current.hasValue && !current.deleted && current.error === undefined ? parseTaskScope(current.value) : undefined
  }, [key, port])
  const retry = useCallback(() => { if (key) port.retrySessionDoc?.(key) }, [key, port])
  return { scope, ready, error, readCurrent, retry }
}

function parseChildLink(raw: unknown): WorkflowChildLink | undefined {
  const value = asPlainRecord(raw)
  if (value?.match === 'unique' && isPosInt(value.conversationId)) return { match: 'unique', conversationId: value.conversationId }
  if (value?.match === 'none' || value?.match === 'multiple') return { match: value.match }
  return undefined
}

export function useWorkflowChildLinks(conversationId: number | undefined, pairs: readonly WorkflowChildLinkQuery[]) {
  const ctx = usePluginContext(), { t } = useT()
  const { scope, ready, error: scopeError, readCurrent, retry: retryScope } = useWorkflowTaskScope(pairs.length ? conversationId : undefined)
  // Only the requested coordinates participate in the query identity.
  const pairsKey = JSON.stringify([...new Map(pairs.map(pair => [workflowChildLinkKey(pair.parentConversationId, pair.parentToolCallId), pair]))]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, pair]) => pair))
  const requested = useMemo(() => JSON.parse(pairsKey) as WorkflowChildLinkQuery[], [pairsKey])
  const [attempt, setAttempt] = useState(0)
  const requestKey = JSON.stringify([conversationId, pairsKey, scope?.epoch, scope?.links, attempt])
  const [result, setResult] = useState<{ key: string; byPair?: Map<string, WorkflowChildLink>; error?: string }>()
  const loadError = t(COPY.childLinksLoadError)

  useEffect(() => {
    if (!ready || conversationId === undefined || requested.length === 0) return
    const initial = readCurrent()
    if (!initial) return
    const controller = new AbortController()
    const fetchLinks = async () => {
      const value = asPlainRecord(await ctx.callAction('child_links', { conversationId, pairs: requested }, {
        conversationId, intent: 'query', signal: controller.signal,
      }))
      const response = parseTaskScope(value?.scope)
      if (!response || response.epoch !== initial.epoch || response.links < initial.links || !Array.isArray(value?.links) || value.links.length !== requested.length) {
        throw new Error(loadError)
      }
      const byPair = new Map<string, WorkflowChildLink>()
      for (const [index, pair] of requested.entries()) {
        const link = parseChildLink(value.links[index])
        if (!link) throw new Error(loadError)
        byPair.set(workflowChildLinkKey(pair.parentConversationId, pair.parentToolCallId), link)
      }
      const current = readCurrent()
      if (controller.signal.aborted || current?.epoch !== response.epoch || current.links > response.links) return
      setResult({ key: requestKey, byPair })
    }
    void fetchLinks().catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ key: requestKey, error: error instanceof Error ? error.message : loadError })
    })
    return () => controller.abort()
  }, [ctx, conversationId, ready, requested, requestKey, readCurrent, loadError])

  const current = ready && result?.key === requestKey ? result : undefined
  const retry = () => scopeError !== undefined ? retryScope() : setAttempt(value => value + 1)
  return { byPair: current?.byPair, loading: requested.length > 0 && !current && scopeError === undefined, error: scopeError ?? current?.error, retry }
}
