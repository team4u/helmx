/**
 * builtin:triggers settings panel surface (lightweight dedicated entrypoint, Fast Refresh compliant).
 */
import './styles.css'
import type { ReactNode } from 'react'
import { Button, HelmxIcon, KvGrid, LoadingState, ScreenSection } from '@helmx/ui'
import { usePluginContext, usePluginDoc, usePluginTranslator } from '@helmx/plugin-client'
import { parseCronJobs, parseWebhooks } from './models.ts'
import { TRIGGERS_COPY } from './copy.ts'

/** Trigger settings panel: count overview + manager view / CLI guidance. */
export function TriggersSettingsPanel(): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const crons = usePluginDoc<{ jobs?: unknown }>('crons')
  const webhooks = usePluginDoc<{ webhooks?: unknown }>('webhooks')

  return (
    <ScreenSection
      className="tg-settings flex-col"
      title={<><HelmxIcon name="clock" size={13} /><span>{t(TRIGGERS_COPY.settingsSection)}</span></>}
    >
      {crons === undefined || webhooks === undefined ? (
        <LoadingState label={t(TRIGGERS_COPY.settingsLoading)} />
      ) : (
        <KvGrid
          items={[
            { key: t(TRIGGERS_COPY.kvCronCount), value: parseCronJobs(crons).length },
            { key: t(TRIGGERS_COPY.kvWebhookCount), value: parseWebhooks(webhooks).length },
          ]}
        />
      )}
      <div className="tg-note">{t(TRIGGERS_COPY.settingsNote)}</div>
      <div>
        <Button variant="secondary" size="sm" icon="external-link" onClick={() => ctx.openScreen('screen:builtin:triggers/manager')}>
          {t(TRIGGERS_COPY.openManager)}
        </Button>
      </div>
    </ScreenSection>
  )
}
