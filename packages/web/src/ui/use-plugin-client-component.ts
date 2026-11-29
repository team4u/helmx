/**
 * Shared dynamic plugin client component loader (host mechanism): the single
 * owner of the loading lifecycle for PluginUiView and the markdown code block
 * dispatcher (both render through `PluginClientLoader`).
 *
 * - One load identity = (pluginId, module, export, expectedHash, cache revision,
 *   retry attempt). The phase is derived during render: the settled outcome of the
 *   current identity wins, else a resolved cache hit renders synchronously, else
 *   `loading`. A cache invalidation or a manual retry therefore flips to `loading` in
 *   the same render and the effect starts exactly one new load — callers must not add
 *   an outer `key` remount on top of it;
 * - A resolved cache hit avoids the loading flash when a view remounts, on timeline
 *   re-renders or under SSR with seeded modules; once the load for the current identity
 *   settles it takes over (a failed revalidation fetch is still surfaced explicitly);
 * - Fetch / import / export-validation failures settle as explicit `error` state
 *   carrying the loader message (never a silent blank); `retryModule` starts a new
 *   attempt.
 */
import { useEffect, useMemo, useReducer, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { ClientComponentRef, ComposerController, PluginClientContext } from '@helmx/protocol/browser'
import { createPluginClientContext, usePluginClientHost } from '@helmx/plugin-client'
import {
  getCachedClientComponent,
  getPluginClientCacheRevision,
  loadPluginClientModule,
  PluginClientError,
  requireClientExport,
  subscribePluginClientCacheInvalidation,
} from '../lib/plugin-client.js'

export type PluginClientLoadState<P extends object> =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; Component: ComponentType<P> }

export interface UsePluginClientComponentResult<P extends object> {
  ctx: PluginClientContext
  client: PluginClientLoadState<P>
  /** Identity of the current load lifecycle (changes exactly when a new load starts); keys per-lifecycle shell state. */
  loadKey: string
  retryModule: () => void
}

/** Outcome of a finished load attempt, tagged with the identity it belongs to (stale outcomes are ignored). */
interface SettledLoad<P extends object> {
  id: string
  state: Exclude<PluginClientLoadState<P>, { phase: 'loading' }>
}

export function usePluginClientComponent<P extends object>({
  pluginId,
  clientRef,
  expectedHash,
  conversationId,
  composer,
}: {
  pluginId: string
  clientRef: ClientComponentRef
  expectedHash?: string
  conversationId?: number
  composer?: ComposerController
}): UsePluginClientComponentResult<P> {
  const port = usePluginClientHost()
  const ctx = useMemo(
    () => createPluginClientContext(port, pluginId, conversationId, composer),
    [port, pluginId, conversationId, composer],
  )
  // The only cache-invalidation subscription: evict / reset bumps this revision, which changes the
  // load identity below and starts a fresh load in place.
  const revision = useSyncExternalStore(
    subscribePluginClientCacheInvalidation,
    () => getPluginClientCacheRevision(pluginId),
    () => getPluginClientCacheRevision(pluginId),
  )
  const [attempt, retryModule] = useReducer((value: number) => value + 1, 0)
  const loadKey = JSON.stringify([pluginId, clientRef.module, clientRef.export, expectedHash ?? null, revision, attempt])
  const [settled, setSettled] = useState<SettledLoad<P> | null>(null)

  useEffect(() => {
    let cancelled = false
    // What the render that started this load already showed (a resolved cache hit for this identity).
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
        // Unchanged from what is already on screen (seeded / hash-verified cache hit): settling
        // would only trigger a redundant render of a mounted plugin view.
        if (!cancelled && shownAtStart !== Component) {
          setSettled({ id: loadKey, state: { phase: 'ready', Component } })
        }
      } catch (err) {
        if (!cancelled) {
          setSettled({ id: loadKey, state: { phase: 'error', message: err instanceof Error ? err.message : String(err) } })
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [loadKey, pluginId, clientRef.module, clientRef.export, expectedHash])

  // Phase derivation: a settled outcome of the current identity wins (a failed revalidation
  // fetch must still surface explicitly, even over an unverified cached module); otherwise a
  // resolved cache hit renders synchronously; anything else is `loading` until the effect settles.
  const cached = getCachedClientComponent(pluginId, clientRef.module, clientRef.export, expectedHash)
  const client: PluginClientLoadState<P> =
    settled !== null && settled.id === loadKey
      ? settled.state
      : cached !== undefined
        ? { phase: 'ready', Component: cached as ComponentType<P> }
        : { phase: 'loading' }
  return { ctx, client, loadKey, retryModule }
}
