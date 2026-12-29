import React from 'react'
import { resolveLocalizedText, type PluginSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuTrigger,
  HelmxIcon, IconButton, SelectCard, Stack, StatusLight, Switch, isSplitOpenClick,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatVersionTag } from '../centers/center-utils.js'
import { isPluginSummaryActive } from '../lib/live-state.js'
import { useOptionalGroupedUi, useOptionalStoreActions } from '../lib/store-context.js'
import { getPluginDescription, listPluginScreens, type PluginScreenRef } from './plugin-card-model.js'
import { isPluginFailed } from './plugin-center-model.js'

export function PluginScreenActions({ screen, title, cardName, requestExit }: {
  screen: PluginScreenRef
  title: string
  cardName?: string
  requestExit?: (leave: () => void) => void
}) {
  const { t } = useWebLocale()
  const actions = useOptionalStoreActions()
  if (!actions) return null
  const target = { kind: 'screen' as const, pluginId: screen.pluginId, screenId: screen.screenId }
  const card = cardName !== undefined
  const size = card ? 'xs' : 'sm'
  return (
    <>
      <Button
        size={size} icon="play" className={card ? 'plugin-card-open-btn' : undefined} title={title}
        aria-label={card ? t('plugins.card.openViewAria', { name: cardName }) : undefined}
        onClick={(event) => {
          event.stopPropagation()
          if (isSplitOpenClick(event)) actions.openTarget(target, { split: true })
          else if (requestExit) requestExit(() => actions.openTarget(target))
          else actions.openTarget(target)
        }}
      >
        {t('common.openView')}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton
            variant="ghost" size={size} icon="more" className="plugin-screen-more-btn"
            label={card ? t('plugins.card.more', { name: cardName }) : t('plugins.drawer.more')} onClick={(event) => event.stopPropagation()}
          />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
            <DropdownMenuItem icon="panel-right" onSelect={() => actions.openTarget(target, { split: true })}>
              {t('common.openInWorkbench')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
    </>
  )
}

export interface PluginCardProps {
  plugin: PluginSummary; selected: boolean; onSelect: () => void
  onToggle: (enabled: boolean) => Promise<void> | void; toggling?: boolean
  onUpdate?: () => Promise<void> | void; updating?: boolean; updateDisabled?: boolean
}

export function PluginCard({
  plugin, selected, onSelect, onToggle, toggling = false, onUpdate, updating = false, updateDisabled = false,
}: PluginCardProps): React.JSX.Element {
  const { locale, t } = useWebLocale()
  const groupedUi = useOptionalGroupedUi()
  const name = resolveLocalizedText(plugin.name, locale) || plugin.id
  const description = getPluginDescription(plugin, locale, t)
  const active = isPluginSummaryActive(plugin)
  const failed = isPluginFailed(plugin)
  const primaryScreen = groupedUi !== undefined && active ? listPluginScreens(groupedUi, plugin.id)[0] ?? null : null
  const isLoadBroken = plugin.error?.stage === 'scan' || plugin.error?.stage === 'load'
  const versionLabel = formatVersionTag(plugin.version)
  const toolCount = plugin.tools?.length ?? 0
  const actionCount = plugin.actions?.length ?? 0
  const hookCount = plugin.hooks?.length ?? 0
  const humanChannelLabel = plugin.humanChannel !== undefined ? resolveLocalizedText(plugin.humanChannel.label, locale) || t('plugins.card.humanChannelBadge') : null
  const hasCapabilityBadges = plugin.humanChannel !== undefined || toolCount > 0 || actionCount > 0 || hookCount > 0
  const errorSummary = failed && plugin.error?.message ? plugin.error.message : null

  return (
    <SelectCard
      className={['plugin-card', active ? 'is-enabled' : 'is-disabled', failed && 'is-failed'].filter(Boolean).join(' ')}
      selected={selected} tone={failed ? 'danger' : 'default'} onSelect={onSelect} data-plugin-id={plugin.id}
      title={<span title={name}>{name}</span>}
      badges={versionLabel ? <span className="plugin-card-version" title={t('common.version', { version: versionLabel })}>{versionLabel}</span> : undefined}
      status={failed ? <StatusLight tone="failed" label={t('plugins.status.error')} /> : undefined}
      subtitle={<span className="mono break-word" title={plugin.id}>{plugin.id}</span>}
      description={<span title={errorSummary ? `${description}\n${errorSummary}` : description}>{description}</span>}
      footer={
        <Stack direction="horizontal" gap="xs" align="center" className="plugin-card-actions shrink-0">
          {plugin.managed !== undefined && onUpdate !== undefined && (
            <IconButton
              variant="secondary" size="xs" className="plugin-card-update-btn"
              icon={<HelmxIcon name="refresh-cw" size={10} className={updating ? 'spin' : undefined} />}
              disabled={updating || updateDisabled} title={t(updating ? 'plugins.package.updating' : 'plugins.card.updateTitle')}
              aria-label={t('plugins.card.updateAria', { name })} onClick={(e) => { e.stopPropagation(); void onUpdate() }}
            />
          )}
          {primaryScreen && <PluginScreenActions screen={primaryScreen} title={t('plugins.card.openViewTitle')} cardName={name} />}
          {plugin.required ? <Badge tone="neutral">{t('plugins.status.required')}</Badge> : (
            <div className="plugin-card-switch-wrap shrink-0" onClick={(e) => e.stopPropagation()}>
              <Switch
                checked={plugin.enabled} disabled={toggling || isLoadBroken} onChange={(c) => void onToggle(c)}
                aria-label={t('plugins.card.switchAria', { name })}
                title={t(isLoadBroken ? 'plugins.card.switchLoadBrokenTitle' : plugin.enabled ? 'plugins.card.switchDisableTitle' : 'plugins.card.switchEnableTitle')}
              />
            </div>
          )}
        </Stack>
      }
    >
      {(hasCapabilityBadges || errorSummary !== null) && (
        <>
          {hasCapabilityBadges && (
            <Stack direction="horizontal" gap="xs" align="center" wrap>
              {plugin.humanChannel !== undefined && humanChannelLabel !== null && (
                <Badge tone="accent" icon={plugin.humanChannel.icon ?? plugin.icon ?? 'message-circle'} title={t('plugins.card.humanChannelTitle', { label: humanChannelLabel })}>{humanChannelLabel}</Badge>
              )}
              {toolCount > 0 && <Badge tone="neutral" mono icon="wrench" title={t('plugins.card.toolsTitle', { count: toolCount })}>{`${toolCount} Tools`}</Badge>}
              {actionCount > 0 && <Badge tone="neutral" mono icon="zap" title={t('plugins.card.actionsTitle', { count: actionCount })}>{`${actionCount} Actions`}</Badge>}
              {hookCount > 0 && <Badge tone="neutral" mono icon="layers" title={t('plugins.card.hooksTitle', { count: hookCount })}>{`${hookCount} Hooks`}</Badge>}
            </Stack>
          )}
          {errorSummary !== null && <div className="plugin-card-error-summary text-xs text-err truncate" title={errorSummary}>{errorSummary}</div>}
        </>
      )}
    </SelectCard>
  )
}
