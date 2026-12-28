import type { ComponentType, ReactNode } from 'react'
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
  label?: string
  errorContent?: ReactNode
  quiet?: boolean
  loading: () => ReactNode
  error: (message: string, retry: () => void) => ReactNode
  ready: (Component: ComponentType<P>) => ReactNode
}

export function PluginClientLoader<P extends object>(props: PluginClientLoaderProps<P>): ReactNode {
  const { ctx, client, loadKey, retryModule } = usePluginClientComponent<P>({
    pluginId: props.pluginId, clientRef: props.clientRef, expectedHash: props.expectedHash,
    conversationId: props.conversationId, composer: props.composer,
  })
  if (client.phase === 'loading') return props.loading()
  if (client.phase === 'error') return <>{props.errorContent}{props.error(client.message, retryModule)}</>
  return (
    <ViewBoundary key={loadKey} label={props.label} errorContent={props.errorContent} renderError={props.quiet ? () => null : undefined}>
      <UiStateScope owner={`plugin:${props.pluginId}`} lockOwner>
        <PluginClientContext.Provider value={ctx}>
          <PluginScope>{props.ready(client.Component)}</PluginScope>
        </PluginClientContext.Provider>
      </UiStateScope>
    </ViewBoundary>
  )
}
