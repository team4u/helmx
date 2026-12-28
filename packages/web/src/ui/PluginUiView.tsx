import { useEffect, type ReactNode } from 'react'
import type { ClientComponentRef, ComposerController } from '@helmx/protocol/browser'
import { Button, HelmxIcon, LoadingState } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { usePluginClientHash } from '../lib/store-context.js'
import { PluginClientLoader } from './PluginClientLoader.js'

export interface PluginUiViewProps {
  pluginId: string
  spec: { client?: ClientComponentRef }
  slotProps?: Record<string, unknown>
  conversationId?: number
  composer?: ComposerController
  label?: string
  quiet?: boolean
  errorContent?: ReactNode
}

function PluginLoadDiagnostic({ label, message }: { label: string; message: string }) {
  useEffect(() => { console.warn(`[helmx] ${label}: ${message}`) }, [label, message])
  return null
}

export function PluginUiView(props: PluginUiViewProps): ReactNode {
  const { pluginId, spec } = props
  const { t } = useWebLocale()
  const expectedHash = usePluginClientHash(pluginId, spec.client?.module)
  if (spec.client === undefined) {
    if (props.quiet) return <PluginLoadDiagnostic label={pluginId} message="Plugin client reference is missing" />
    return (
      <>
        {props.errorContent}
        <div className="callout callout-warn" role="alert">
          <HelmxIcon name="alert-triangle" size={13} />
          <span>{t('ui.pluginUi.missingClient', { pluginId })}</span>
        </div>
      </>
    )
  }
  return (
    <PluginClientLoader<Record<string, unknown>>
      pluginId={pluginId} clientRef={spec.client} expectedHash={expectedHash}
      conversationId={props.conversationId} composer={props.composer}
      label={props.label ?? t('ui.pluginUi.boundaryLabel')}
      errorContent={props.errorContent}
      quiet={props.quiet}
      loading={() => props.quiet ? null : <div className="callout"><LoadingState label={t('ui.pluginUi.loading', { pluginId })} iconSize={13} /></div>}
      error={(message, retry) => props.quiet ? <PluginLoadDiagnostic label={props.label ?? pluginId} message={message} /> : (
        <div className="callout callout-error" role="alert">
          <HelmxIcon name="alert-triangle" size={13} />
          <div>
            <strong>{t('ui.pluginUi.loadFailedTitle', { pluginId })}</strong>
            <p className="selectable">{message}</p>
            <Button size="sm" onClick={retry}>{t('common.retryLoading')}</Button>
          </div>
        </div>
      )}
      ready={(Component) => <Component {...(props.slotProps ?? {})} />}
    />
  )
}
