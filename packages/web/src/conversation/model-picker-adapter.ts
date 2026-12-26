/** Host adapter for shared ModelPickerControl (i18n copy + notice + models center). */
import { useCallback, useMemo, useState } from 'react'
import { resolveEffectiveThinkingLevel, useHostModels, resolveModelPickerCopy, type ModelPickerControlCopy } from '@helmx/plugin-client'
import { MODEL_TIER_PREFIX, parseModelTierRef, type HelmxLocale, type UiNoticeLevel } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useOptionalStoreActions, useModels, useStoreActions } from '../lib/store-context.js'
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

export function useComposerModelPicker(id?: number, isSplit?: boolean) {
  const adapter = useModelPickerControlAdapter(id, isSplit)
  const models = useModels()
  const host = useHostModels()
  const shortcut = useModelPickerShortcutHint()
  const { t } = useWebLocale()
  const { pushNotice } = useStoreActions()
  const [patching, setPatching] = useState<number>()
  const tier = (ref?: string) => ref && parseModelTierRef(ref) !== undefined
    ? host?.modelTiers?.find(item => `${MODEL_TIER_PREFIX}/${item.id}` === ref) : undefined
  const levels = (ref?: string, fallback = tier(ref)) => models.find(item => item.id === ref)?.thinkingLevels ?? fallback?.thinkingLevels ?? ['off']
  const thinking = (ref?: string, input?: string, choices = levels(ref)) => {
    const level = resolveEffectiveThinkingLevel(choices, input ?? '')
    const show = choices.some(value => value !== 'off') && level !== '' && level !== 'off'
    return { level, show, suffix: show ? t('composer.model.thinkingSuffix', { level }) : '' }
  }
  async function patch(body: Record<string, unknown>, failKey: 'composer.model.thinkingSwitchFailed' | 'composer.model.switchFailed' | 'composer.model.restoreFailed', applied?: () => void) {
    if (id === undefined) return applied?.()
    setPatching(id)
    try {
      await conversationsApi.patch(id, body)
      applied?.()
    } catch (err) {
      pushNotice({ type: 'notification', level: 'error', title: t(failKey), body: errorText(err), target: { kind: 'conversation', conversationId: id } })
    } finally { setPatching(current => current === id ? undefined : current) }
  }
  return { adapter, tier, levels, thinking, shortcut, patch, pending: id !== undefined && patching === id }
}
