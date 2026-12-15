/**
 * Reactive subscription hooks for plugin public docs and conversation-scoped session docs.
 * No component exports (Fast Refresh friendly).
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { PluginDocLoadStatus, PluginDocState } from '@helmx/protocol/browser'
import { useKeepAliveBoundary, type KeepAliveBoundaryHandle } from '@helmx/ui'
import {
  usePluginClientHost, type PluginClientAuthPort, type PluginClientDocsPort,
  type PluginSessionDocKey, type PluginSessionDocState,
} from './host-port.js'
import { useHostSubscription, useKeyedHostSubscription } from './internal/hooks.js'
import { useRequiredPluginContextBase } from './plugin-context.js'

export type { PluginDocLoadStatus, PluginDocState }
export type PluginSessionDocOptions = number | { conversationId?: number; pluginId?: string }

function readHasPluginDoc(this: PluginClientDocsPort, docKey: string): boolean {
  return this.hasPluginDoc !== undefined ? this.hasPluginDoc(docKey) : this.getPluginDocValue(docKey) !== undefined
}

export function usePluginDocValueState<T = unknown>(pluginId: string, docName: string): PluginDocState<T> {
  const port: PluginClientDocsPort & PluginClientAuthPort = usePluginClientHost()
  const docKey = `${pluginId}/${docName}`
  const value = useKeyedHostSubscription(port, docKey, port.subscribePluginDoc, port.getPluginDocValue, undefined) as T | undefined
  const hasDoc = useKeyedHostSubscription(port, docKey, port.subscribePluginDoc, readHasPluginDoc, false)
  const error = useKeyedHostSubscription(port, `doc:${docKey}`, port.subscribeLoadError, port.getLoadError, undefined)
  const authenticated = useHostSubscription(port, port.subscribeAuthenticated, port.getAuthenticated, false)

  const { ensurePluginDoc } = port
  useEffect(() => {
    if (!hasDoc && error === undefined && authenticated) void ensurePluginDoc(pluginId, docName)
  }, [pluginId, docName, hasDoc, error, authenticated, ensurePluginDoc])

  const retry = useCallback((): void => {
    void (port.retryPluginDoc ?? port.ensurePluginDoc).call(port, pluginId, docName)
  }, [port, pluginId, docName])

  return useMemo<PluginDocState<T>>(
    () => ({
      data: hasDoc ? value : undefined,
      status: error !== undefined ? 'error' : hasDoc ? 'ready' : 'loading',
      ...(error !== undefined ? { error } : {}),
      retry,
    }),
    [hasDoc, value, error, retry],
  )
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
  const retainRef = useRef<{
    boundary: KeepAliveBoundaryHandle
    retainFn: (k: PluginSessionDocKey) => () => void
    keyId: string
    release: () => void
    reg: { unregister: () => void; touch: () => void }
  } | null>(null)

  useEffect(() => {
    const releaseCurrent = (): void => {
      const current = retainRef.current
      if (current === null) return
      retainRef.current = null
      current.reg.unregister()
      current.release()
    }
    if (boundary === null || retainSessionDoc === undefined || key === undefined) { releaseCurrent(); return }
    const keyId = `${key.pluginId}\u0000${key.docName}\u0000${key.conversationId}`
    const existing = retainRef.current
    if (existing !== null && existing.boundary === boundary && existing.retainFn === retainSessionDoc && existing.keyId === keyId) {
      existing.reg.touch()
    } else {
      releaseCurrent()
      const release = retainSessionDoc(key)
      const reg = boundary.registerCleanup(() => {
        if (retainRef.current?.release === release) retainRef.current = null
        release()
      })
      retainRef.current = { boundary, retainFn: retainSessionDoc, keyId, release, reg }
    }
    return () => { if (!boundary.isHidden()) releaseCurrent() }
  }, [boundary, retainSessionDoc, key])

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
  const optsObj = typeof conversationIdOrOptions === 'object' && conversationIdOrOptions !== null ? conversationIdOrOptions : undefined
  const pluginId = optsObj?.pluginId ?? ctx.pluginId
  const conversationId = typeof conversationIdOrOptions === 'number' ? conversationIdOrOptions : (optsObj?.conversationId ?? ctx.conversationId)
  const hasTarget = conversationId !== undefined && docName !== ''
  const raw = usePluginSessionDocDiagnostics(docName, { pluginId, ...(conversationId !== undefined ? { conversationId } : {}) })
  const retry = useCallback((): void => {
    if (hasTarget) port.retrySessionDoc?.({ pluginId, docName, conversationId })
  }, [hasTarget, port, pluginId, docName, conversationId])

  return useMemo<PluginDocState<T>>(() => {
    if (!hasTarget) return { data: undefined, status: 'ready', retry }
    if (raw.error !== undefined) return { data: undefined, status: 'error', error: raw.error, retry }
    return raw.hasValue ? { data: raw.value as T | undefined, status: 'ready', retry } : { data: undefined, status: 'loading', retry }
  }, [hasTarget, raw.error, raw.hasValue, raw.value, retry])
}

export const usePluginSessionDoc = <T = unknown>(
  docName: string,
  options?: { conversationId?: number; pluginId?: string },
): T | undefined => usePluginSessionDocState<T>(docName, options).data
