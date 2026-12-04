/**
 * PluginClientLoader: the single loading lifecycle shell for dynamically loaded
 * plugin client components (shared by PluginUiView and the markdown code block
 * dispatcher).
 * - `loading` / `error` / `ready` dispatch and the manual retry live here once;
 *   callers only supply the per-phase UI (plugin views: host callouts; code
 *   blocks: header + copyable source fallback);
 * - `ready` always renders inside ViewBoundary + PluginClientContext + PluginScope,
 *   keyed by the hook's load lifecycle identity so freshly loaded code starts from
 *   a clean boundary (the only `key` in the chain: cache invalidation itself is
 *   observed solely by the hook's revision subscription, no outer remount);
 * - a missing client ref is a contract violation and is rejected before this shell.
 */
import type { ReactNode } from 'react'
import type { ComponentType } from 'react'
import type { ClientComponentRef, ComposerController } from '@helmx/protocol/browser'
import { PluginClientContext, PluginScope } from '@helmx/plugin-client'
import { UiStateScope, ViewBoundary } from '@helmx/ui'
import { usePluginClientComponent } from './use-plugin-client-component.js'

export interface PluginClientLoaderProps<P extends object> {
  pluginId: string
  clientRef: ClientComponentRef
  expectedHash?: string
  conversationId?: number
  composer?: ComposerController
  /** ViewBoundary error title (falls back to the shared UI "view" copy). */
  label?: string
  loading: () => ReactNode
  error: (message: string, retry: () => void) => ReactNode
  ready: (Component: ComponentType<P>) => ReactNode
}

export function PluginClientLoader<P extends object>(props: PluginClientLoaderProps<P>): ReactNode {
  const { ctx, client, loadKey, retryModule } = usePluginClientComponent<P>({
    pluginId: props.pluginId,
    clientRef: props.clientRef,
    expectedHash: props.expectedHash,
    conversationId: props.conversationId,
    composer: props.composer,
  })
  if (client.phase === 'loading') return props.loading()
  if (client.phase === 'error') return props.error(client.message, retryModule)
  const { Component } = client
  return (
    <ViewBoundary key={loadKey} label={props.label}>
      <UiStateScope owner={`plugin:${props.pluginId}`} lockOwner>
        <PluginClientContext.Provider value={ctx}>
          <PluginScope>{props.ready(Component)}</PluginScope>
        </PluginClientContext.Provider>
      </UiStateScope>
    </ViewBoundary>
  )
}
