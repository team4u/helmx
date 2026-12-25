/** Host adapter for shared ModelPickerControl (i18n copy + notice + models center). */
import { useCallback, useMemo } from 'react'
import { resolveModelPickerCopy, type ModelPickerControlCopy } from '@helmx/plugin-client'
import { formatModelDisplay, type HelmxLocale, type HostModelEntry, type UiNoticeLevel } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useOptionalStoreActions } from '../lib/store-context.js'
import { shouldOpenCenterInRightSplit } from '../lib/types.js'
import { useHideKeyboardHints } from '../lib/use-media-query.js'
import { COMPOSER_SHORTCUTS } from './keybindings-model.js'

export const resolveModelDisplay = (models: readonly HostModelEntry[] | undefined, ref: string | undefined) =>
  formatModelDisplay(ref, ref ? models?.find((m) => m.id === ref)?.label : undefined)

export const useModelPickerShortcutHint = (): string =>
  useHideKeyboardHints() ? '' : ` (${COMPOSER_SHORTCUTS.toggleModelPicker})`

export function buildModelPickerControlCopy(t: WebMessageTranslator, locale: HelmxLocale): ModelPickerControlCopy {
  return {
    ...resolveModelPickerCopy(locale),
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
  }
}

export function useModelPickerControlAdapter(conversationId?: number, isSplit?: boolean): {
  copy: ModelPickerControlCopy
  onNotice: ((message: string, tone: UiNoticeLevel, body?: string) => void) | undefined
  onOpenModelsCenter: (() => void) | undefined
} {
  const { t, locale } = useWebLocale()
  const externalStore = useHelmxExternalStore()
  const actions = useOptionalStoreActions()
  const copy = useMemo(() => buildModelPickerControlCopy(t, locale), [t, locale])
  const onNotice = useCallback(
    (message: string, tone: UiNoticeLevel, body?: string) => {
      actions?.pushNotice({
        type: 'notification', level: tone, title: message,
        ...(body !== undefined ? { body } : {}),
        ...(conversationId !== undefined && tone !== 'success' ? { target: { kind: 'conversation', conversationId } } : {}),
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
