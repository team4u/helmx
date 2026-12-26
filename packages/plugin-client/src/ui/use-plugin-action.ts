/**
 * Shared plugin action invocation hook (`usePluginAction`): synchronous mutex,
 * error capture, unmount safety, and optional error toast notifications.
 */
import { useCallback, useState } from 'react'
import { formatErrorMessage } from '../client-utils.js'
import { useLatest, useRequestSlot } from '../internal/hooks.js'
import { useRequiredPluginContextBase } from '../plugin-context.js'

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
  const ctxRef = useLatest(useRequiredPluginContextBase())
  const optionsRef = useLatest(hookOptions)
  const [slot, pendingKey] = useRequestSlot<string>()
  const [error, setError] = useState<string>()
  const clearError = useCallback(() => setError(undefined), [])

  const run = useCallback(
    async <T = TResult>(actionId: string, input?: unknown, callOptions?: RunPluginActionOptions<T>): Promise<T | undefined> => {
      if (slot.current !== undefined) return undefined
      slot.set(callOptions?.key ?? actionId)
      if (slot.active) clearError()
      const { pluginId, conversationId } = callOptions ?? {}
      const target = pluginId === undefined && conversationId === undefined ? undefined : {
        ...(pluginId !== undefined && { pluginId }),
        ...(conversationId !== undefined && { conversationId }),
      }
      let result: T
      try {
        result = await ctxRef.current.callAction(actionId, input, target) as T
      } catch (err) {
        if (slot.active) {
          const message = optionsRef.current?.formatError?.(err, actionId) ?? formatErrorMessage(err)
          setError(message)
          if (optionsRef.current?.notifyError === true) ctxRef.current.notify(message, 'error')
          callOptions?.onError?.(message, err)
          optionsRef.current?.onError?.(message, err, actionId)
        }
        return undefined
      } finally {
        slot.set()
      }
      if (slot.active) {
        callOptions?.onSuccess?.(result)
        optionsRef.current?.onSuccess?.(result as unknown as TResult, actionId)
      }
      return result
    },
    [ctxRef, optionsRef, slot, clearError],
  )

  return { pending: pendingKey !== undefined, pendingKey, error, run, clearError }
}
