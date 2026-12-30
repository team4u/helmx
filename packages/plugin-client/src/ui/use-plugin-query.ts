import { useEffect, useMemo, useReducer, useState } from 'react'
import { formatErrorMessage } from '../client-utils.js'
import { useRequiredPluginContextBase } from '../plugin-context.js'

export interface PluginQuery<T> {
  data?: T
  error?: string
  retry: () => void
}

// A new identity (including search text and page) must never render the previous result.
// Refreshing the same identity keeps the list and any in-progress edits mounted.
export function usePluginQuery<T>(action: string, input: object, options: {
  revision?: string | number; delay?: number; enabled?: boolean; pluginId?: string
  /** Keep a snapshot while disabled or after a failed refresh. Check ready before acting on data. */
  retainData?: boolean
} = {}): PluginQuery<T> & { ready: boolean } {
  const { pluginId: owner, conversationId, callAction } = useRequiredPluginContextBase()
  const pluginId = options.pluginId
  const { revision, delay = 0, enabled = true, retainData = false } = options
  const body = JSON.stringify(input)
  // The action port and its implicit conversation are part of the query even for identical JSON.
  const key = useMemo(() => ({ owner, pluginId, conversationId, callAction, action, body }), [owner, pluginId, conversationId, callAction, action, body])
  const [attempt, retry] = useReducer(n => n + 1, 0)
  const request = useMemo<{ key: typeof key; pending?: Promise<unknown> }>(() => ({ key }), [key, revision, attempt])
  const [result, setResult] = useState<{ request: typeof request; data?: T; error?: string }>()
  if (result && (result.request.key !== key || (!retainData && !enabled))) setResult(undefined)
  const current = result?.request === request
  const retained = retainData && current
  useEffect(() => {
    const { callAction, action, body } = request.key
    // React Activity disconnects effects while hidden. Retained queries can rejoin the same read on reveal.
    if (!enabled || !retainData || retained) request.pending = undefined
    if (!enabled || retained) return
    let active = true
    const load = async () => {
      try {
        const target = request.key.pluginId
        const promise = request.pending ?? callAction(action, JSON.parse(body), target === undefined ? undefined : { pluginId: target })
        if (retainData) request.pending = promise
        const data = await promise as T
        if (active) setResult({ request, data })
      } catch (error) {
        if (active) setResult(prev => ({
          request, error: formatErrorMessage(error), data: retainData && prev?.request.key === request.key ? prev.data : undefined,
        }))
      }
    }
    const timeout = delay ? setTimeout(load, delay) : undefined
    if (!delay) void load()
    return () => { active = false; clearTimeout(timeout) }
  }, [request, delay, enabled, retainData, retained])
  return {
    data: (enabled || retainData) && result?.request.key === key ? result.data : undefined,
    ready: enabled && current && !result.error,
    error: enabled && current ? result.error : undefined,
    retry,
  }
}
