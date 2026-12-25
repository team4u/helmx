import { useCallback, useEffect, useMemo, useState } from 'react'
import { formatErrorMessage } from '../client-utils.js'
import { usePluginContext } from '../plugin-context.js'

export interface PluginQuery<T> {
  data?: T
  error?: string
  retry: () => void
}

// A new identity (including search text and page) must never render the previous result.
// Refreshing the same identity keeps the list and any in-progress edits mounted.
export function usePluginQuery<T>(action: string, input: object, options: {
  revision?: string | number; delay?: number; enabled?: boolean
  /** Keep a snapshot while disabled or after a failed refresh. Check ready before acting on data. */
  retainData?: boolean
} = {}): PluginQuery<T> & { ready: boolean } {
  const { pluginId, callAction } = usePluginContext()
  const { revision, delay = 0, enabled = true, retainData = false } = options
  const body = JSON.stringify(input)
  const key = `${pluginId}/${action}/${body}`
  const [attempt, setAttempt] = useState(0)
  const request = useMemo(() => ({ key, revision, attempt }), [key, revision, attempt])
  const [result, setResult] = useState<{ request: typeof request; data?: T; error?: string }>()
  const current = result?.request === request
  const retained = retainData && current
  const retry = useCallback(() => setAttempt(n => n + 1), [])
  useEffect(() => {
    if (!enabled || retained) return
    let active = true
    const load = async () => {
      try {
        const data = await callAction(action, JSON.parse(body)) as T
        if (active) setResult({ request, data })
      } catch (error) {
        if (active) setResult(prev => ({
          request, error: formatErrorMessage(error), data: retainData && prev?.request.key === key ? prev.data : undefined,
        }))
      }
    }
    const timeout = delay ? setTimeout(load, delay) : undefined
    if (!delay) void load()
    return () => { active = false; clearTimeout(timeout) }
  }, [action, body, key, callAction, request, delay, enabled, retainData, retained])
  return {
    data: (enabled || retainData) && result?.request.key === key ? result.data : undefined,
    ready: enabled && current && !result.error,
    error: enabled && current ? result.error : undefined,
    retry,
  }
}
