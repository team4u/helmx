/**
 * Dedicated composer status-row quota indicator surface for `builtin:magpie` (`COMPOSER_STATUS_SLOT`): the window
 * readings always show as text; near-limit, exhausted or errored quotas add their tone, and a gateway / poll error over
 * cached readings stays flagged as stale (warn tone + issue dot + error in the accessible name) instead of passing for live data.
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import './styles.css'
import type { ComposerStatusSlotProps } from '@helmx/protocol/browser'
import { Badge, HelmxIcon, IconButton, Popover, PopoverClose, PopoverContent, PopoverHeader, PopoverTrigger, StatusLight, useModelDisplay } from '@helmx/ui'
import {
  useHostModels, usePluginAction, usePluginConfig, usePluginContext, usePluginDoc,
  usePluginLocale, usePluginQuery, usePluginTranslator, useSharedNowMs,
} from '@helmx/plugin-client'
import { parseStatus, type MagpieStatusView } from './models.ts'
import {
  inlineSummaryWindows, quotaSummaryText, resolveEffectiveMagpieModel, resolveRefreshIntervalSec,
  resolveShowQuotaStatus, selectModelQuotas, shouldShowInlineWindowLabel, type FormattedQuotaWindow, type ModelQuotaAccount,
} from './quota-model.ts'
import { noteMagpieManualRefresh, subscribeMagpieAutoRefresh } from './auto-refresh.ts'
import { MAGPIE_COPY as C, magpieMoreAccountsTitle, magpieQuotaStaleTitle, magpieRelativeAgeLabel } from './copy.ts'

function InlineWindowItems({ account }: { account: ModelQuotaAccount }): ReactNode {
  const t = usePluginTranslator()
  if (account.windows.length === 0) {
    return <span className="magpie-quota-trigger-item shrink-0">{t(C.composerQuotaNaShort)}</span>
  }
  const { visible, hiddenCount } = inlineSummaryWindows(account)
  return (
    <span className="magpie-quota-trigger-items min-w-0 mono tabular-nums">
      {visible.map((win, index) => (
        <Fragment key={`${win.label}:${index}`}>
          {index > 0 ? <span className="magpie-quota-trigger-sep" aria-hidden="true">·</span> : null}
          <span className="magpie-quota-trigger-item shrink-0">
            {shouldShowInlineWindowLabel(win.label) ? <span>{win.label}</span> : null}
            <span>{win.valueText}</span>
            {win.resetText ? <span className="magpie-quota-trigger-reset">({win.resetText})</span> : null}
          </span>
        </Fragment>
      ))}
      {hiddenCount > 0 ? (
        <>
          <span className="magpie-quota-trigger-sep" aria-hidden="true">·</span>
          <span className="magpie-quota-trigger-item shrink-0">+{hiddenCount}</span>
        </>
      ) : null}
    </span>
  )
}

function PopoverWindowRow({ win }: { win: FormattedQuotaWindow }): ReactNode {
  const toneClass = win.tone === 'neutral' ? '' : ` magpie-quota-window-value--${win.tone}`
  return (
    <div className="magpie-quota-window-row flex-between text-sm">
      <span className="magpie-quota-window-label truncate">{win.label}</span>
      <span className="flex-row-md shrink-0 mono tabular-nums">
        {win.detailText ? <span className="magpie-quota-window-detail text-xs">{win.detailText}</span> : null}
        <span className={`magpie-quota-window-value font-medium${toneClass}`}>{win.valueText}</span>
        {win.resetText ? <span className="magpie-quota-window-reset text-xs">{win.resetText}</span> : null}
      </span>
    </div>
  )
}

function PopoverAccountSection({ account, showProvider, showActiveBadge }: {
  account: ModelQuotaAccount; showProvider: boolean; showActiveBadge: boolean
}): ReactNode {
  const t = usePluginTranslator()
  const name = account.account ?? t(C.composerDefaultAccount)
  const displayName = showProvider ? `${account.provider} · ${name}` : name
  return (
    <div className="magpie-quota-account flex-col gap-1">
      <div className="flex-between">
        <span className="magpie-quota-account-name text-sm font-medium truncate" title={displayName}>{displayName}</span>
        {showActiveBadge ? <Badge tone="neutral">{t(C.composerActiveAccount)}</Badge> : null}
      </div>
      {account.windows.length > 0 ? (
        account.windows.map((win, idx) => <PopoverWindowRow key={`${win.label}:${idx}`} win={win} />)
      ) : (
        <div className="magpie-quota-window-detail text-xs">{account.error ?? t(C.composerNoWindowData)}</div>
      )}
    </div>
  )
}

export function MagpieComposerQuotaStatus(props: ComposerStatusSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const displayModel = useModelDisplay()
  const hostModels = useHostModels()
  const config = usePluginConfig()
  const [open, setOpen] = useState(false)
  const [lastCheckedAt, setLastCheckedAt] = useState<number | undefined>(undefined)
  const [pollError, setPollError] = useState<string | undefined>(undefined)
  const refreshAction = usePluginAction({
    onSuccess: () => {
      const now = Date.now()
      noteMagpieManualRefresh(now)
      setLastCheckedAt(now)
      setPollError(undefined)
    },
  })

  const showQuotaStatus = resolveShowQuotaStatus(config)
  const rawModel = props.conversation?.model || props.effectiveModel
  const activeModel = useMemo(
    () => (showQuotaStatus ? resolveEffectiveMagpieModel(rawModel, hostModels?.modelTiers) : null),
    [showQuotaStatus, rawModel, hostModels?.modelTiers],
  )
  const isMagpieActive = activeModel !== null
  const { data: doc, error } = usePluginQuery<MagpieStatusView>('status', {}, {
    revision: usePluginDoc<{ rev: number }>('meta')?.rev, enabled: isMagpieActive,
  })
  const refreshIntervalSec = resolveRefreshIntervalSec(config)
  const nowMs = useSharedNowMs(isMagpieActive, 15_000)

  const popoverRef = useRef<HTMLDivElement | null>(null)
  const callActionRef = useRef(ctx.callAction)
  callActionRef.current = ctx.callAction

  useEffect(() => { if (!isMagpieActive) setOpen(false) }, [isMagpieActive])
  useEffect(() => {
    if (!isMagpieActive || refreshIntervalSec <= 0) return
    return subscribeMagpieAutoRefresh({
      intervalMs: refreshIntervalSec * 1000,
      run: async () => { await callActionRef.current('refresh', { onlyIfChanged: true }) },
      onResult: (checkedAt, err) => { setLastCheckedAt(checkedAt); setPollError(err) },
    })
  }, [isMagpieActive, refreshIntervalSec])

  const handleManualRefresh = useCallback(() => void refreshAction.run('refresh', {}), [refreshAction])
  if (!activeModel) return null
  const model = displayModel(`magpie/${activeModel.bareModelId}`)

  const status = parseStatus(doc)
  const summary = selectModelQuotas(activeModel, status, nowMs)
  const activeError = error ?? refreshAction.error ?? status.quotasError ?? pollError ?? (status.reachable ? undefined : status.lastError)
  const gatewayQuota = summary.gateway !== undefined
  if (summary.accounts.length === 0 && activeError === undefined) return null

  const freshnessAt = lastCheckedAt !== undefined && (summary.updatedAt === undefined || lastCheckedAt > summary.updatedAt) ? lastCheckedAt : summary.updatedAt
  const ageLabel = magpieRelativeAgeLabel(freshnessAt, nowMs, locale)
  // A gateway / poll / refresh error must stay visible even when the gateway kept cached readings for the same URL:
  // the stale trigger carries a warning tone, an issue dot and the error in its accessible name instead of passing for a live quota.
  const stale = activeError !== undefined
  const triggerTone = summary.triggerTone === 'err' ? 'err' : summary.triggerTone === 'warn' || stale ? 'warn' : 'neutral'
  const triggerToneClass = triggerTone === 'err'
    ? ' helmx-toolbar-pill--err magpie-quota-trigger--err'
    : triggerTone === 'warn' ? ' helmx-toolbar-pill--warn magpie-quota-trigger--warn' : ''
  const hasMultipleAccounts = summary.extraAccountCount > 0
  const gatewayLabel = t(C.composerGatewayQuotas)
  const triggerTitle = stale
    ? magpieQuotaStaleTitle(gatewayQuota ? gatewayLabel : quotaSummaryText(summary), activeError, locale)
    : gatewayQuota ? gatewayLabel
      : hasMultipleAccounts ? magpieMoreAccountsTitle(summary.accounts.length, locale) : t(C.composerQuotaAria)
  const subtitle = gatewayQuota
    ? `${gatewayLabel} · ${summary.gateway} · ${t(C.composerGatewayQuotaScope)}`
    : activeModel.isRoutingGroup && summary.providers.length > 0
      ? `${t(C.composerQuotaProviders)} · ${summary.providers.join(', ')}`
      : undefined

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`helmx-toolbar-pill magpie-quota-trigger${triggerToneClass}`}
          aria-label={triggerTitle}
          title={triggerTitle}
          data-magpie-model={activeModel.bareModelId}
          data-magpie-quota-stale={stale ? 'true' : undefined}
        >
          {summary.primary ? (
            <InlineWindowItems account={summary.primary} />
          ) : (
            <span className="magpie-quota-trigger-item shrink-0">{gatewayQuota ? gatewayLabel : t(C.composerQuotaNaShort)}</span>
          )}
          {hasMultipleAccounts ? (
            <span className="magpie-quota-trigger-more shrink-0 mono tabular-nums">
              <span>+{summary.extraAccountCount}</span>
              <HelmxIcon name="chevron-up" size={11} className="magpie-quota-trigger-chevron shrink-0" />
            </span>
          ) : null}
          {stale ? <span data-magpie-quota-stale-dot="true"><StatusLight tone="blocked" size="sm" decorative /></span> : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={popoverRef} tabIndex={-1} portalled side="top" align="start" sideOffset={8} collisionPadding={12}
        className="magpie-quota-popover flex-col gap-2"
        onOpenAutoFocus={(event) => { event.preventDefault(); popoverRef.current?.focus({ preventScroll: true }) }}
      >
        <PopoverHeader
          divider
          className="magpie-quota-popover-header"
          title={<span className="magpie-quota-popover-title truncate" title={model.title}>{model.label ?? activeModel.displayModelName}</span>}
          subtitle={
            subtitle ? <span className="magpie-quota-popover-subtitle text-xs truncate" title={subtitle}>{subtitle}</span> : undefined
          }
          trailing={
            <div className="flex-row-sm shrink-0">
              {ageLabel ? <span className="text-xs text-muted nowrap">{ageLabel}</span> : null}
              <IconButton variant="ghost" size="xs" icon="refresh-cw" pending={refreshAction.pending} onClick={handleManualRefresh} label={t(C.composerRefreshNow)} />
              <PopoverClose asChild><IconButton variant="ghost" size="xs" icon="x" label={t(C.composerClose)} /></PopoverClose>
            </div>
          }
        />
        {activeError !== undefined ? <div className="magpie-quota-popover-error break-word" role="alert">{activeError}</div> : null}
        {summary.accounts.length > 0 ? (
          <div className="flex-col gap-2">
            {summary.accounts.map((account) => (
              <PopoverAccountSection
                key={account.key} account={account}
                showProvider={gatewayQuota || summary.providers.length > 1}
                showActiveBadge={hasMultipleAccounts && summary.providers.length === 1 && account === summary.primary}
              />
            ))}
          </div>
        ) : (
          <div className="magpie-quota-empty text-sm break-word">{t(C.composerNoWindowData)}</div>
        )}
      </PopoverContent>
    </Popover>
  )
}
