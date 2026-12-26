/**
 * Reactive subscription hooks for plugin public docs and conversation-scoped session docs.
 * No component exports (Fast Refresh friendly).
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { PluginDocLoadStatus, PluginDocState } from '@helmx/protocol/browser'
import { useKeepAliveBoundary, useKeepAliveCleanup } from '@helmx/ui'
import {
  usePluginClientHost, type PluginClientAuthPort, type PluginClientDocsPort,
  type PluginSessionDocKey, type PluginSessionDocState,
} from './host-port.js'
import { useHostSubscription, useKeyedHostSubscription } from './internal/hooks.js'
import { useRequiredPluginContextBase } from './plugin-context.js'

export type { PluginDocLoadStatus, PluginDocState }
export type PluginSessionDocOptions = number | { conversationId?: number; pluginId?: string }

// A loaded document can explicitly contain undefined. Its presence and value share one notification.
const MISSING_DOC = Symbol('missing document')
function readPluginDoc(this: PluginClientDocsPort, key: string) {
  const value = this.getPluginDocValue(key)
  return (this.hasPluginDoc ? this.hasPluginDoc(key) : value !== undefined) ? value : MISSING_DOC
}

function useDocState<T>(loaded: boolean, value: unknown, error: string | undefined, retry: () => void): PluginDocState<T> {
  return useMemo(() => ({
    data: loaded ? value as T : undefined,
    status: error !== undefined ? 'error' : loaded ? 'ready' : 'loading',
    ...(error !== undefined && { error }),
    retry,
  }), [loaded, value, error, retry])
}

export function usePluginDocValueState<T = unknown>(pluginId: string, docName: string): PluginDocState<T> {
  const port: PluginClientDocsPort & PluginClientAuthPort = usePluginClientHost()
  const docKey = `${pluginId}/${docName}`
  const value = useKeyedHostSubscription(port, docKey, port.subscribePluginDoc, readPluginDoc, MISSING_DOC)
  const hasDoc = value !== MISSING_DOC
  const error = useKeyedHostSubscription(port, `doc:${docKey}`, port.subscribeLoadError, port.getLoadError, undefined)
  const authenticated = useHostSubscription(port, port.subscribeAuthenticated, port.getAuthenticated, false)

  const { ensurePluginDoc } = port
  useEffect(() => {
    if (!hasDoc && error === undefined && authenticated) void ensurePluginDoc(pluginId, docName)
  }, [pluginId, docName, hasDoc, error, authenticated, ensurePluginDoc])

  const retry = useCallback((): void => {
    void (port.retryPluginDoc ?? port.ensurePluginDoc).call(port, pluginId, docName)
  }, [port, pluginId, docName])

  return useDocState<T>(hasDoc, value, error, retry)
}

export const usePluginDocValue = <T = unknown>(pluginId: string, docName: string): T | undefined =>
  usePluginDocValueState<T>(pluginId, docName).data

export function usePluginDocState<T = unknown>(docName: string, pluginId?: string): PluginDocState<T> {
  const ctx = useRequiredPluginContextBase()
  return usePluginDocValueState<T>(pluginId ?? ctx.pluginId, docName)
}

export const usePluginDoc = <T = unknown>(docName: string, pluginId?: string): T | undefined =>
  usePluginDocState<T>(docName, pluginId).data

const EMPTY_SESSION_DOC: PluginSessionDocState = { hasValue: false, deleted: false, connected: false }
const EMPTY_SESSION_DOC_SNAPSHOT = (): PluginSessionDocState => EMPTY_SESSION_DOC

export function usePluginSessionDocDiagnostics(
  docName: string,
  options?: { conversationId?: number; pluginId?: string },
): PluginSessionDocState {
  const boundary = useKeepAliveBoundary()
  const port: PluginClientDocsPort = usePluginClientHost()
  const { retainSessionDoc } = port
  const pluginId = options?.pluginId
  const conversationId = options?.conversationId
  const key = useMemo<PluginSessionDocKey | undefined>(
    () => (pluginId !== undefined && conversationId !== undefined && docName !== '' ? { pluginId, docName, conversationId } : undefined),
    [pluginId, docName, conversationId],
  )
  const retained = useRef<{ key: typeof key; boundary: typeof boundary; retain: typeof retainSessionDoc; release: () => void } | null>(null)
  const release = useCallback(() => {
    retained.current?.release()
    retained.current = null
  }, [])
  useKeepAliveCleanup(release)
  useEffect(() => {
    const current = retained.current
    if (current && current.boundary === boundary && current.key === key && current.retain === retainSessionDoc) return
    release()
    if (boundary && key && retainSessionDoc) {
      retained.current = { key, boundary, retain: retainSessionDoc, release: retainSessionDoc(key) }
    }
  }, [boundary, retainSessionDoc, key, release])

  return useKeyedHostSubscription(
    port, key, port.subscribeSessionDoc, port.getSessionDocState, EMPTY_SESSION_DOC, EMPTY_SESSION_DOC_SNAPSHOT,
  )
}

export function usePluginSessionDocValue<T = unknown>(
  docName: string,
  options?: { conversationId?: number; pluginId?: string },
): T | undefined {
  const state = usePluginSessionDocDiagnostics(docName, options)
  return !state.hasValue || state.error !== undefined ? undefined : (state.value as T | undefined)
}

export function usePluginSessionDocState<T = unknown>(
  docName: string,
  conversationIdOrOptions?: PluginSessionDocOptions,
): PluginDocState<T> {
  const ctx = useRequiredPluginContextBase()
  const port: PluginClientDocsPort = usePluginClientHost()
  const options = typeof conversationIdOrOptions === 'number' ? { conversationId: conversationIdOrOptions } : conversationIdOrOptions
  const pluginId = options?.pluginId ?? ctx.pluginId
  const conversationId = options?.conversationId ?? ctx.conversationId
  const hasTarget = conversationId !== undefined && docName !== ''
  const raw = usePluginSessionDocDiagnostics(docName, { pluginId, conversationId })
  const retry = useCallback((): void => {
    if (hasTarget) port.retrySessionDoc?.({ pluginId, docName, conversationId })
  }, [hasTarget, port, pluginId, docName, conversationId])

  return useDocState<T>(!hasTarget || raw.hasValue, raw.error === undefined ? raw.value : undefined, raw.error, retry)
}

export const usePluginSessionDoc = <T = unknown>(
  docName: string,
  options?: { conversationId?: number; pluginId?: string },
): T | undefined => usePluginSessionDocState<T>(docName, options).data
