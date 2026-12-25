import { useCallback, useEffect, useState } from 'react'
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
} = {}): PluginQuery<T> {
  const { pluginId, callAction } = usePluginContext()
  const { revision, delay = 0, enabled = true } = options
  const body = JSON.stringify(input)
  const key = `${pluginId}/${action}/${body}`
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>()
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt(n => n + 1), [])
  useEffect(() => {
    if (!enabled) return
    let active = true
    const load = async () => {
      try {
        const data = await callAction(action, JSON.parse(body)) as T
        if (active) setResult({ key, data })
      } catch (error) {
        if (active) setResult({ key, error: formatErrorMessage(error) })
      }
    }
    const timeout = delay ? setTimeout(load, delay) : undefined
    if (!delay) void load()
    return () => { active = false; clearTimeout(timeout) }
  }, [action, body, key, callAction, revision, attempt, delay, enabled])
  return { ...(enabled && result?.key === key ? result : {}), retry }
}
