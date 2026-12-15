/** Host adapter for shared ModelPickerControl (i18n copy + notice + models center). */
import { useCallback, useMemo } from 'react'
import type { ModelPickerControlCopy } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useOptionalStoreActions } from '../lib/store-context.js'
import { shouldOpenCenterInRightSplit } from '../lib/types.js'
import { useHideKeyboardHints } from '../lib/use-media-query.js'
import { COMPOSER_SHORTCUTS } from './keybindings-model.js'

export const useModelPickerShortcutHint = (): string =>
  useHideKeyboardHints() ? '' : ` (${COMPOSER_SHORTCUTS.toggleModelPicker})`

export function buildModelPickerControlCopy(t: WebMessageTranslator): ModelPickerControlCopy {
  return {
    buttonAria: t('composer.model.buttonAria'),
    levelSuffix: t('composer.model.levelSuffix'),
    defaultLabel: t('composer.model.defaultLabel'),
    defaultModeLabel: t('composer.model.defaultModeLabel'),
    nextTurnModeLabel: t('composer.model.nextTurnModeLabel'),
    nextTurnModeHint: t('composer.model.nextTurnModeHint'),
    sessionModeHint: t('composer.model.sessionModeHint'),
    tempOverrideBadge: t('composer.model.tempOverrideBadge'),
    sessionPresetBadge: t('composer.model.sessionPresetBadge'),
    clearNextTurnLabel: t('composer.model.clearNextTurnLabel'),
    clearStagedSessionLabel: t('composer.model.clearStagedSessionLabel'),
    modeBarAria: t('composer.model.modeBarAria'),
    catalogUnavailable: t('composer.model.catalogUnavailable'),
    searchAria: t('composer.model.searchAria'),
    searchPlaceholder: t('composer.model.searchPlaceholder'),
    refreshCatalog: t('composer.model.refreshCatalog'),
    tiersHeader: t('composer.model.tiersHeader'),
    tierRowTitle: t('composer.model.tierRowTitle'),
    listHeader: t('composer.model.listHeader'),
    navHint: t('composer.kbd.navConfirm'),
    emptyCatalog: t('composer.model.emptyCatalog'),
    openModelsCenter: t('composer.model.openModelsCenter'),
    noMatches: t('composer.model.noMatches'),
    thinkingHeader: t('composer.model.thinkingHeader'),
    rowDefaultTitle: t('composer.model.rowDefaultTitle'),
    levelChipTitle: t('composer.model.levelChipTitle'),
    catalogPartialFailure: t('composer.model.catalogPartialFailure'),
    catalogRefreshed: t('composer.model.catalogRefreshed'),
    catalogRefreshFailed: t('composer.model.catalogRefreshFailed'),
  }
}

export function useModelPickerControlAdapter(conversationId?: number, isSplit?: boolean): {
  copy: ModelPickerControlCopy
  onNotice: ((message: string, tone: 'info' | 'warning' | 'error') => void) | undefined
  onOpenModelsCenter: (() => void) | undefined
} {
  const { t } = useWebLocale()
  const externalStore = useHelmxExternalStore()
  const actions = useOptionalStoreActions()
  const copy = useMemo(() => buildModelPickerControlCopy(t), [t])
  const onNotice = useCallback(
    (message: string, tone: 'info' | 'warning' | 'error') => {
      actions?.pushNotice({
        type: 'notification', level: tone, title: message,
        ...(conversationId !== undefined ? { target: { kind: 'conversation', conversationId } } : {}),
      })
    },
    [actions, conversationId],
  )
  const onOpenModelsCenter = useMemo(
    () => actions ? () => {
      const primaryKind = externalStore?.getPrimaryTarget().kind
      const inConv = conversationId !== undefined || isSplit !== undefined || primaryKind === 'conversation' || primaryKind === 'agent'
      const split = inConv && shouldOpenCenterInRightSplit(isSplit, externalStore?.getRightStage().tabs.length ?? 0)
      actions.openTarget({ kind: 'models' }, split ? { split: true } : undefined)
    } : undefined,
    [actions, conversationId, externalStore, isSplit],
  )
  return { copy, onNotice, onOpenModelsCenter }
}
