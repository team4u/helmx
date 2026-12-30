/**
 * Single gateway status / quota surface for `builtin:magpie`: mounted once in the Models center via
 * `MODEL_PROVIDER_DETAIL_SECTION_SLOT` (`MagpieProviderDetailSection`), never duplicated as a plugin-drawer settings panel.
 */
import './styles.css'
import { useState, type ReactNode } from 'react'
import type { ModelProviderDetailSlotProps } from '@helmx/protocol/browser'
import { Badge, Button, Callout, EmptyState, formatTime, HelmxIcon, KvGrid, List, ListRow, LoadingState, ScreenSection, Stack } from '@helmx/ui'
import { usePluginAction, usePluginConfig, usePluginDoc, usePluginLocale, usePluginQuery, usePluginTranslator } from '@helmx/plugin-client'
import { boolLabel, parseStatus, quotaRowRemainingText, quotaRowTone, type MagpieStatusView } from './models.ts'
import { resolveRefreshIntervalSec, resolveShowQuotaStatus } from './quota-model.ts'
import { noteMagpieManualRefresh } from './auto-refresh.ts'
import { MAGPIE_COPY as C, magpieRefreshIntervalLabel } from './copy.ts'

function StatusSummary({ status, refreshIntervalSec }: { status: MagpieStatusView; refreshIntervalSec: number }): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  return (
    <KvGrid
      items={[
        { key: t(C.kvGatewayUrl), value: <span className="mono">{status.gatewayUrl || '—'}</span> },
        { key: t(C.kvLocalLoopback), value: boolLabel(status.local, locale) },
        { key: t(C.kvReachable), value: <Badge tone={status.reachable ? 'ok' : 'warn'}>{boolLabel(status.reachable, locale)}</Badge> },
        { key: status.reachable ? t(C.kvModels) : t(C.kvModelsCached), value: <span className="tabular-nums">{status.modelCount}</span> },
        { key: t(C.kvAutoRefresh), value: <span className="mono tabular-nums">{magpieRefreshIntervalLabel(refreshIntervalSec, locale)}</span> },
        { key: t(C.kvLastRefreshed), value: <span className="tabular-nums">{formatTime(status.lastRefreshedAt) || '—'}</span> },
        ...(status.lastError !== undefined ? [{ key: t(C.kvLastError), value: status.lastError }] : []),
      ]}
    />
  )
}

function DiagnosticsList({ diagnostics }: { diagnostics: string[] }): ReactNode {
  const t = usePluginTranslator()
  if (diagnostics.length === 0) return <EmptyState compact icon="activity" title={t(C.diagnosticsEmpty)} />
  return (
    <List density="compact" label={t(C.diagnosticsSection)}>
      {diagnostics.map((message, i) => (
        <ListRow key={i} interactive={false} tone="warn" className="magpie-diag-row" leading={<HelmxIcon name="alert-triangle" size={12} />} title={message} />
      ))}
    </List>
  )
}

function QuotaList({ quotas }: { quotas: MagpieStatusView['quotas'] }): ReactNode {
  const t = usePluginTranslator()
  if (quotas.length === 0) return <EmptyState compact icon="gauge" title={t(C.quotaEmpty)} />
  return (
    <List density="compact" label={t(C.quotaSection)}>
      {quotas.map((q, i) => {
        const rowTone = quotaRowTone(q)
        const metaParts = [q.account, q.windowLabel].filter((v): v is string => Boolean(v && v.trim() !== ''))
        return (
          <ListRow
            key={`${q.provider}:${i}`}
            interactive={false}
            tone={rowTone === 'err' ? 'danger' : rowTone === 'warn' ? 'warn' : 'default'}
            title={<span className="mono">{q.provider}</span>}
            meta={metaParts.length > 0 ? <span>{metaParts.join(' · ')}</span> : undefined}
            trailing={
              <Stack direction="horizontal" align="center" gap="sm">
                <Badge tone={rowTone} mono className="tabular-nums">{quotaRowRemainingText(q)}</Badge>
                {q.resetText ? <span className="text-muted mono tabular-nums">{q.resetText}</span> : null}
              </Stack>
            }
          />
        )
      })}
    </List>
  )
}

export function MagpieSettingsPanel(): ReactNode {
  const [refreshed, setRefreshed] = useState(false)
  const t = usePluginTranslator()
  const { data: doc, error } = usePluginQuery<MagpieStatusView>('status', {}, { revision: usePluginDoc<{ rev: number }>('meta')?.rev })
  const config = usePluginConfig()
  const status = parseStatus(doc)
  const showQuotaStatus = resolveShowQuotaStatus(config)
  const refreshIntervalSec = showQuotaStatus ? resolveRefreshIntervalSec(config) : 0
  const refreshAction = usePluginAction({
    onSuccess: () => {
      noteMagpieManualRefresh()
      setRefreshed(true)
    },
  })

  return (
    <Stack gap="md">
      <ScreenSection
        title={<><HelmxIcon name="server" size={13} /><span>{t(C.title)}</span></>}
        titleExtra={status.summaryText || undefined}
      >
        {refreshAction.error !== undefined && <Callout tone="err"><span role="alert">{refreshAction.error}</span></Callout>}
        {refreshed && <Callout tone="ok"><span role="status">{t(C.refreshedNotice)}</span></Callout>}
        {error ? <Callout tone="err"><span role="alert">{error}</span></Callout> : doc === undefined ? <LoadingState label={t(C.loading)} /> : <StatusSummary status={status} refreshIntervalSec={refreshIntervalSec} />}
        <div>
          <Button variant="secondary" size="sm" icon="refresh-cw" pending={refreshAction.pending} onClick={() => { setRefreshed(false); void refreshAction.run('refresh', {}) }}>
            {refreshAction.pending ? t(C.refreshing) : t(C.refresh)}
          </Button>
        </div>
      </ScreenSection>
      {doc !== undefined && (
        <>
          <ScreenSection title={<><HelmxIcon name="activity" size={12} /><span>{t(C.diagnosticsSection)}</span></>}>
            <DiagnosticsList diagnostics={status.diagnostics} />
          </ScreenSection>
          {showQuotaStatus && (
            <ScreenSection title={<><HelmxIcon name="gauge" size={12} /><span>{t(C.quotaSection)}</span></>}>
              <QuotaList quotas={status.quotas} />
            </ScreenSection>
          )}
        </>
      )}
    </Stack>
  )
}

export function MagpieProviderDetailSection(props: ModelProviderDetailSlotProps): ReactNode {
  return props.isNew || (props.providerId !== 'magpie' && props.pluginId !== 'builtin:magpie') ? null : <MagpieSettingsPanel />
}
