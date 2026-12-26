/** Host adapter for shared ModelPickerControl (i18n copy + notice + models center). */
import { useCallback, useMemo } from 'react'
import { resolveModelPickerCopy, type ModelPickerControlCopy } from '@helmx/plugin-client'
import type { HelmxLocale, UiNoticeLevel } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useOptionalStoreActions } from '../lib/store-context.js'
import { shouldOpenCenterInRightSplit } from '../lib/types.js'
import { useHideKeyboardHints } from '../lib/use-media-query.js'
import { COMPOSER_SHORTCUTS } from './keybindings-model.js'

export const useModelPickerShortcutHint = (): string =>
  useHideKeyboardHints() ? '' : ` (${COMPOSER_SHORTCUTS.toggleModelPicker})`

export function buildModelPickerControlCopy(t: WebMessageTranslator, locale: HelmxLocale): ModelPickerControlCopy {
  return {
    ...resolveModelPickerCopy(locale),
    nextTurnModeHint: t('composer.model.nextTurnModeHint'),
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
