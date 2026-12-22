import { PreviewModeContext } from '../lib/preview-model.js'
import { useContext, useEffect, useMemo, useReducer, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { ClientComponentRef, ComposerController, PluginClientContext } from '@helmx/protocol/browser'
import { createPluginClientContext, usePluginClientHost } from '@helmx/plugin-client'
import { errorText } from '../lib/error-text.js'
import {
  getCachedClientComponent, getPluginClientCacheRevision, loadPluginClientModule,
  PluginClientError, requireClientExport, subscribePluginClientCacheInvalidation,
} from '../lib/plugin-client.js'

export type PluginClientLoadState<P extends object> =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; Component: ComponentType<P> }

export interface UsePluginClientComponentResult<P extends object> {
  ctx: PluginClientContext
  client: PluginClientLoadState<P>
  loadKey: string
  retryModule: () => void
}

interface SettledLoad<P extends object> {
  id: string
  state: Exclude<PluginClientLoadState<P>, { phase: 'loading' }>
}

export function usePluginClientComponent<P extends object>({
  pluginId, clientRef, expectedHash, conversationId, composer,
}: {
  pluginId: string
  clientRef: ClientComponentRef
  expectedHash?: string
  conversationId?: number
  composer?: ComposerController
}): UsePluginClientComponentResult<P> {
  const port = usePluginClientHost()
  const previewMode = useContext(PreviewModeContext)
  const ctx = useMemo(
    () => createPluginClientContext(port, pluginId, conversationId, composer, previewMode),
    [port, pluginId, conversationId, composer, previewMode],
  )
  const revision = useSyncExternalStore(
    subscribePluginClientCacheInvalidation,
    () => getPluginClientCacheRevision(pluginId),
    () => getPluginClientCacheRevision(pluginId),
  )
  const [attempt, retryModule] = useReducer((v: number) => v + 1, 0)
  const loadKey = JSON.stringify([pluginId, clientRef.module, clientRef.export, expectedHash ?? null, revision, attempt])
  const [settled, setSettled] = useState<SettledLoad<P> | null>(null)

  useEffect(() => {
    let cancelled = false
    const shownAtStart = getCachedClientComponent(pluginId, clientRef.module, clientRef.export, expectedHash)
    void (async () => {
      try {
        const loaded = await loadPluginClientModule(pluginId, clientRef.module, expectedHash)
        const exported = requireClientExport(pluginId, clientRef.module, clientRef.export, loaded.module)
        if (typeof exported !== 'function') {
          throw new PluginClientError(
            'client_export_not_component',
            `Plugin ${pluginId} module ${clientRef.module} export ${clientRef.export} is not a component function`,
            0,
          )
        }
        const Component = exported as unknown as ComponentType<P>
        if (!cancelled && shownAtStart !== Component) setSettled({ id: loadKey, state: { phase: 'ready', Component } })
      } catch (err) {
        if (!cancelled) setSettled({ id: loadKey, state: { phase: 'error', message: errorText(err) } })
      }
    })()
    return () => { cancelled = true }
  }, [loadKey, pluginId, clientRef.module, clientRef.export, expectedHash])

  const cached = getCachedClientComponent(pluginId, clientRef.module, clientRef.export, expectedHash)
  const client: PluginClientLoadState<P> =
    settled !== null && settled.id === loadKey
      ? settled.state
      : cached !== undefined
        ? { phase: 'ready', Component: cached as ComponentType<P> }
        : { phase: 'loading' }
  return { ctx, client, loadKey, retryModule }
}
