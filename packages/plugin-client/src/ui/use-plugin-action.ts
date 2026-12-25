/**
 * Shared plugin action invocation hook (`usePluginAction`): ref-backed mutex,
 * error capture, unmount safety, and optional error toast notifications.
 */
import { useCallback, useRef, useState } from 'react'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { formatErrorMessage } from '../client-utils.js'
import { useLatest } from '../internal/hooks.js'
import { usePluginContext } from '../plugin-context.js'

export interface UsePluginActionOptions<TResult = unknown> {
  formatError?: (error: unknown, actionId: string) => string
  onSuccess?: (result: TResult, actionId: string) => void
  onError?: (message: string, error: unknown, actionId: string) => void
  notifyError?: boolean
}

export interface RunPluginActionOptions<TResult = unknown> {
  key?: string
  pluginId?: string
  conversationId?: number
  onSuccess?: (result: TResult) => void
  onError?: (message: string, error: unknown) => void
}

export interface UsePluginActionResult<TResult = unknown> {
  pending: boolean
  pendingKey: string | undefined
  error: string | undefined
  run: <T = TResult>(actionId: string, input?: unknown, options?: RunPluginActionOptions<T>) => Promise<T | undefined>
  clearError: () => void
}

export function usePluginAction<TResult = unknown>(hookOptions?: UsePluginActionOptions<TResult>): UsePluginActionResult<TResult> {
  const ctx = usePluginContext()
  const [pendingKey, setPendingKey] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const inFlightKeyRef = useRef<string | undefined>(undefined)
  const activeRef = useRef(false)
  const ctxRef = useLatest(ctx)
  const optionsRef = useLatest(hookOptions)

  useIsomorphicLayoutEffect(() => {
    activeRef.current = true
    // Activity preserves state while hidden, but the request may have settled with effects disconnected.
    setPendingKey(inFlightKeyRef.current)
    return () => { activeRef.current = false }
  }, [])

  const clearError = useCallback(() => setError(undefined), [])

  const run = useCallback(
    async <T = TResult>(actionId: string, input?: unknown, callOptions?: RunPluginActionOptions<T>): Promise<T | undefined> => {
      if (inFlightKeyRef.current !== undefined) return undefined
      inFlightKeyRef.current = callOptions?.key ?? actionId
      if (activeRef.current) { setPendingKey(inFlightKeyRef.current); setError(undefined) }
      let result: T
      try {
        const callOpts =
          callOptions?.pluginId !== undefined || callOptions?.conversationId !== undefined
            ? {
                ...(callOptions.pluginId !== undefined ? { pluginId: callOptions.pluginId } : {}),
                ...(callOptions.conversationId !== undefined ? { conversationId: callOptions.conversationId } : {}),
              }
            : undefined
        result = (await ctxRef.current.callAction(actionId, input, callOpts)) as T
      } catch (err) {
        if (activeRef.current) {
          const message = optionsRef.current?.formatError?.(err, actionId) ?? formatErrorMessage(err)
          setError(message)
          if (optionsRef.current?.notifyError === true) ctxRef.current.notify(message, 'error')
          callOptions?.onError?.(message, err)
          optionsRef.current?.onError?.(message, err, actionId)
        }
        return undefined
      } finally {
        inFlightKeyRef.current = undefined
        if (activeRef.current) setPendingKey(undefined)
      }
      if (activeRef.current) {
        callOptions?.onSuccess?.(result)
        optionsRef.current?.onSuccess?.(result as unknown as TResult, actionId)
      }
      return result
    },
    [ctxRef, optionsRef],
  )

  return { pending: pendingKey !== undefined, pendingKey, error, run, clearError }
}
