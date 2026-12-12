import React from 'react'
import { resolveLocalizedText, type PluginSummary } from '@helmx/protocol/browser'
import { Badge, Button, HelmxIcon, IconButton, SelectCard, Stack, StatusLight, Switch } from '@helmx/ui'
import { useOptionalWebLocale } from '../centers/center-hooks.js'
import { formatVersionTag } from '../centers/center-utils.js'
import { isPluginSummaryActive } from '../lib/live-state.js'
import { useOptionalGroupedUi, useOptionalStoreActions } from '../lib/store-context.js'
import { getPluginDescription, listPluginScreens } from './plugin-card-model.js'
import { isPluginFailed } from './plugin-center-model.js'

export interface PluginCardProps {
  plugin: PluginSummary
  selected: boolean
  onSelect: () => void
  onToggle: (enabled: boolean) => Promise<void> | void
  toggling?: boolean
  onUpdate?: () => Promise<void> | void
  updating?: boolean
  updateDisabled?: boolean
}

export function PluginCard({
  plugin,
  selected,
  onSelect,
  onToggle,
  toggling = false,
  onUpdate,
  updating = false,
  updateDisabled = false,
}: PluginCardProps): React.JSX.Element {
  const { locale, t } = useOptionalWebLocale()
  const groupedUi = useOptionalGroupedUi()
  const actions = useOptionalStoreActions()
  const name = resolveLocalizedText(plugin.name, locale) || plugin.id
  const description = getPluginDescription(plugin, locale, t)
  const active = isPluginSummaryActive(plugin)
  const failed = isPluginFailed(plugin)
  // Only show quick-open when active and carrying a Screen (enabled=true + status=failed must not expose a Screen).
  const primaryScreen = groupedUi !== undefined && active ? listPluginScreens(groupedUi, plugin.id)[0] ?? null : null
  const isLoadBroken = plugin.error?.stage === 'scan' || plugin.error?.stage === 'load'
  const versionLabel = formatVersionTag(plugin.version)
  const toolCount = plugin.tools?.length ?? 0
  const actionCount = plugin.actions?.length ?? 0
  const hookCount = plugin.hooks?.length ?? 0
  const humanChannelLabel =
    plugin.humanChannel !== undefined
      ? resolveLocalizedText(plugin.humanChannel.label, locale) || t('plugins.card.humanChannelBadge')
      : null
  const hasCapabilityBadges = plugin.humanChannel !== undefined || toolCount > 0 || actionCount > 0 || hookCount > 0
  const errorSummary = failed && plugin.error?.message ? plugin.error.message : null

  return (
    <SelectCard
      className={['plugin-card', active ? 'is-enabled' : 'is-disabled', failed && 'is-failed']
        .filter(Boolean)
        .join(' ')}
      selected={selected}
      tone={failed ? 'danger' : 'default'}
      onSelect={onSelect}
      data-plugin-id={plugin.id}
      title={<span title={name}>{name}</span>}
      badges={
        versionLabel ? (
          <span className="plugin-card-version" title={t('plugins.card.versionTitle', { version: versionLabel })}>
            {versionLabel}
          </span>
        ) : undefined
      }
      status={failed ? <StatusLight tone="failed" label={t('plugins.status.error')} /> : undefined}
      subtitle={<span className="mono break-word" title={plugin.id}>{plugin.id}</span>}
      description={<span title={errorSummary ? `${description}\n${errorSummary}` : description}>{description}</span>}
      footer={
        <Stack direction="horizontal" gap="xs" align="center" className="plugin-card-actions shrink-0">
          {plugin.managed !== undefined && onUpdate !== undefined && (
            <IconButton
              variant="secondary"
              size="xs"
              icon={<HelmxIcon name="refresh-cw" size={10} className={updating ? 'spin' : undefined} />}
              className="plugin-card-update-btn"
              disabled={updating || updateDisabled}
              title={t(updating ? 'plugins.package.updating' : 'plugins.card.updateTitle')}
              aria-label={t('plugins.card.updateAria', { name })}
              onClick={(e) => { e.stopPropagation(); void onUpdate() }}
            />
          )}
          {primaryScreen !== null && actions !== null && (
            <>
              <Button
                size="xs"
                icon="play"
                className="plugin-card-open-btn"
                title={t('plugins.card.openViewTitle')}
                aria-label={t('plugins.card.openViewAria', { name })}
                onClick={(e) => {
                  e.stopPropagation()
                  actions.openTarget({
                    kind: 'screen',
                    pluginId: primaryScreen.pluginId,
                    screenId: primaryScreen.screenId,
                  })
                }}
              >
                {t('plugins.openView')}
              </Button>
              <IconButton
                variant="secondary"
                size="xs"
                icon="columns"
                className="split-toggle-btn plugin-card-split-btn"
                title={t('plugins.card.openSplitTitle')}
                aria-label={t('plugins.card.openSplitAria', { name })}
                onClick={(e) => {
                  e.stopPropagation()
                  actions.openTarget(
                    { kind: 'screen', pluginId: primaryScreen.pluginId, screenId: primaryScreen.screenId },
                    { split: true },
                  )
                }}
              />
            </>
          )}
          <div className="plugin-card-switch-wrap shrink-0" onClick={(e) => e.stopPropagation()}>
            <Switch
              checked={plugin.enabled}
              disabled={toggling || isLoadBroken}
              onChange={(checked) => { void onToggle(checked) }}
              aria-label={t('plugins.card.switchAria', { name })}
              title={t(
                isLoadBroken
                  ? 'plugins.card.switchLoadBrokenTitle'
                  : plugin.enabled
                    ? 'plugins.card.switchDisableTitle'
                    : 'plugins.card.switchEnableTitle',
              )}
            />
          </div>
        </Stack>
      }
    >
      {(hasCapabilityBadges || errorSummary !== null) && (
        <>
          {hasCapabilityBadges && (
            <Stack direction="horizontal" gap="xs" align="center" wrap>
              {plugin.humanChannel !== undefined && humanChannelLabel !== null && (
                <Badge
                  tone="accent"
                  icon={plugin.humanChannel.icon ?? plugin.icon ?? 'message-circle'}
                  title={t('plugins.card.humanChannelTitle', { label: humanChannelLabel })}
                >
                  {humanChannelLabel}
                </Badge>
              )}
              {toolCount > 0 && (
                <Badge tone="neutral" mono icon="wrench" title={t('plugins.card.toolsTitle', { count: toolCount })}>
                  {`${toolCount} Tools`}
                </Badge>
              )}
              {actionCount > 0 && (
                <Badge tone="neutral" mono icon="zap" title={t('plugins.card.actionsTitle', { count: actionCount })}>
                  {`${actionCount} Actions`}
                </Badge>
              )}
              {hookCount > 0 && (
                <Badge tone="neutral" mono icon="layers" title={t('plugins.card.hooksTitle', { count: hookCount })}>
                  {`${hookCount} Hooks`}
                </Badge>
              )}
            </Stack>
          )}
          {errorSummary !== null && (
            <div className="plugin-card-error-summary text-xs text-err truncate" title={errorSummary}>
              {errorSummary}
            </div>
          )}
        </>
      )}
    </SelectCard>
  )
}
