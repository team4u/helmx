import type { ReactNode } from 'react'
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
  showLoading?: boolean
  errorContent?: ReactNode
}

export function PluginUiView(props: PluginUiViewProps): ReactNode {
  const { pluginId, spec } = props
  const { t } = useWebLocale()
  const expectedHash = usePluginClientHash(pluginId, spec.client?.module)
  if (spec.client === undefined) {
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
      loading={() => props.showLoading === false ? null : <div className="callout"><LoadingState label={t('ui.pluginUi.loading', { pluginId })} iconSize={13} /></div>}
      error={(message, retry) => (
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
