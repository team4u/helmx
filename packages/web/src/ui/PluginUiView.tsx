/**
 * PluginUiView: the unified wrapper for every view-like UI extension point
 * (pure data registrations never pass through this component).
 * - Module loading / export validation / render crash handling is delegated to
 *   PluginClientLoader (one loading / error / retry lifecycle); loading failures
 *   render explicitly (never a silent blank);
 * - injects a memoized PluginClientContext (usePluginContext) plus protocol-standard
 *   props, and subscribes selectively only to its own pluginId summary so unrelated
 *   plugin changes never cascade-re-render mounted plugin views;
 * - a missing client declaration fails explicitly (registration boundary already
 *   rejects it; this is render-time defense).
 */
import type { ReactNode } from 'react'
import type { ClientComponentRef, ComposerController } from '@helmx/protocol/browser'
import { Button, HelmxIcon, LoadingState } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { usePluginClientHash } from '../lib/store-context.js'
import { PluginClientLoader } from './PluginClientLoader.js'

export interface PluginUiViewProps {
  pluginId: string
  /** client.tsx component reference (dangling refs are rejected at the registration boundary; a missing one is a contract violation and fails explicitly). */
  spec: { client?: ClientComponentRef }
  /** Protocol-standard props (screenId / entry / toolView / conversation, etc.). */
  slotProps?: Record<string, unknown>
  /** Conversation context id (omitted for conversation-less slots). */
  conversationId?: number
  /** Composer controller (provided by the host for composer slots only). */
  composer?: ComposerController
  /** ViewBoundary error title. */
  label?: string
}

export function PluginUiView(props: PluginUiViewProps): ReactNode {
  const { pluginId, spec } = props
  const clientRef = spec.client
  const { t } = useWebLocale()
  const expectedHash = usePluginClientHash(pluginId, clientRef?.module)
  if (clientRef === undefined) {
    return <MissingTrackError pluginId={pluginId} />
  }
  return (
    <PluginClientLoader<Record<string, unknown>>
      pluginId={pluginId}
      clientRef={clientRef}
      expectedHash={expectedHash}
      conversationId={props.conversationId}
      composer={props.composer}
      label={props.label ?? t('ui.pluginUi.boundaryLabel')}
      loading={() => (
        <div className="callout">
          <LoadingState label={t('ui.pluginUi.loading', { pluginId })} iconSize={13} />
        </div>
      )}
      error={(message, retry) => (
        <div className="callout callout-error" role="alert">
          <HelmxIcon name="alert-triangle" size={13} />
          <div>
            <strong>{t('ui.pluginUi.loadFailedTitle', { pluginId })}</strong>
            <p className="selectable">{message}</p>
            <Button size="sm" onClick={retry}>
              {t('ui.pluginUi.retry')}
            </Button>
          </div>
        </div>
      )}
      ready={(Component) => <Component {...(props.slotProps ?? {})} />}
    />
  )
}

/** Missing client declaration: explicit contract error (registration boundary already rejects it; this is render-time defense). */
function MissingTrackError({ pluginId }: { pluginId: string }): ReactNode {
  const { t } = useWebLocale()
  return (
    <div className="callout callout-warn" role="alert">
      <HelmxIcon name="alert-triangle" size={13} />
      <span>{t('ui.pluginUi.missingClient', { pluginId })}</span>
    </div>
  )
}
