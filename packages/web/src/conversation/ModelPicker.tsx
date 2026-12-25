import { useState } from 'react'
import { useIsomorphicLayoutEffect, useKeepAliveBoundary } from '@helmx/ui'
import { MODEL_TIER_PREFIX, parseModelTierRef, type ConversationSummary } from '@helmx/protocol/browser'
import {
  ModelPickerControl,
  resolveEffectiveThinkingLevel,
  useHostModels,
  type ModelPickerNextTurnMode,
} from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { useModels, useStoreActions } from '../lib/store-context.js'
import { resolveModelDisplay, useModelPickerControlAdapter, useModelPickerShortcutHint } from './model-picker-adapter.js'

const nonBlank = (v: string | undefined): string | undefined => (v && v !== '' ? v : undefined)

export interface ModelPickerProps {
  conversation: ConversationSummary
  isSplit?: boolean
  nextTurnMode?: ModelPickerNextTurnMode
  onSessionChange?: () => void
  onReturnFocus?: () => boolean | void
}

export function ModelPicker({ conversation, isSplit, nextTurnMode, onSessionChange, onReturnFocus }: ModelPickerProps) {
  const models = useModels()
  const hostModels = useHostModels()
  const shortcut = useModelPickerShortcutHint()
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const { copy, onNotice, onOpenModelsCenter } = useModelPickerControlAdapter(conversation.id, isSplit)
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const boundary = useKeepAliveBoundary()
  useIsomorphicLayoutEffect(() => () => {
    // A hidden conversation keeps component state while Escape may only clear the model search.
    if (boundary?.isHidden()) setOpen(false)
  }, [boundary])

  const isRuntimeOverrideActive = conversation.runtimeModelOverride === true
  const persistedOverride = nonBlank(conversation.modelOverride)
  const persistedTierRef = persistedOverride && parseModelTierRef(persistedOverride) !== undefined ? persistedOverride : undefined
  const tierRef = nonBlank(conversation.effectiveModelRef) ?? persistedTierRef
  const displayEffectiveModel = nonBlank(conversation.model) ?? persistedOverride ?? tierRef ?? ''
  const knownBaseline = isRuntimeOverrideActive ? persistedOverride : (persistedOverride ?? tierRef ?? nonBlank(conversation.model))
  const baseline = resolveModelDisplay(models, knownBaseline)
  const baselineLabel = baseline.title || t('composer.model.baselineDefault')

  const stagedModel = nonBlank(nextTurnMode?.model)
  const stagedThinking = nonBlank(nextTurnMode?.thinkingLevel)
  const hasStaged = nextTurnMode !== undefined && (stagedModel !== undefined || stagedThinking !== undefined)
  const isRuntimeOverride = isRuntimeOverrideActive && !hasStaged

  const patchConv = async (body: Record<string, unknown>, failKey: 'composer.model.thinkingSwitchFailed' | 'composer.model.switchFailed' | 'composer.model.restoreFailed') => {
    setPending(true)
    try {
      await conversationsApi.patch(conversation.id, body)
      onSessionChange?.()
    } catch (err) {
      pushNotice({ type: 'notification', level: 'error', title: t(failKey), body: err instanceof Error ? err.message : String(err), target: { kind: 'conversation', conversationId: conversation.id } })
    } finally {
      setPending(false)
    }
  }

  const resolveLevelsFor = (modelId: string | undefined): ReadonlyArray<string> => {
    if (!modelId) return ['off']
    const concrete = models.find((m) => m.id === modelId)
    if (concrete) return concrete.thinkingLevels ?? ['off']
    if (parseModelTierRef(modelId) !== undefined) {
      const tier = hostModels?.modelTiers?.find((item) => `${MODEL_TIER_PREFIX}/${item.id}` === modelId)
      if (tier) return tier.thinkingLevels ?? ['off']
    }
    return ['off']
  }

  const formatThinkingSuffix = (levels: ReadonlyArray<string>, levelInput: string | undefined) => {
    const level = resolveEffectiveThinkingLevel(levels, levelInput ?? '')
    const show = levels.some((l) => l !== 'off') && level !== '' && level !== 'off'
    return { level, show, suffix: show ? t('composer.model.thinkingSuffix', { level }) : '' }
  }

  const current = formatThinkingSuffix(resolveLevelsFor(conversation.model || displayEffectiveModel), conversation.thinkingLevel)
  const currentDisplay = resolveModelDisplay(models, displayEffectiveModel)
  const titleModel = tierRef && tierRef !== displayEffectiveModel ? `${tierRef} (${currentDisplay.title})` : currentDisplay.title

  let buttonTitle: string
  let buttonAriaLabel: string | undefined
  if (hasStaged) {
    const targetModel = stagedModel ?? displayEffectiveModel
    const staged = formatThinkingSuffix(resolveLevelsFor(targetModel), stagedThinking ?? (stagedModel ? '' : conversation.thinkingLevel))
    buttonTitle = t(nextTurnMode?.scope === 'session' ? 'composer.model.stagedSessionTitle' : 'composer.model.nextTurnTitle', {
      model: resolveModelDisplay(models, targetModel).title,
      thinking: staged.suffix,
      baseline: baselineLabel,
      shortcut,
    })
  } else if (isRuntimeOverride) {
    const shortEffective = currentDisplay.name || t('composer.model.defaultLabel')
    const levelAriaSuffix = current.show ? t('composer.model.levelSuffix', { level: current.level }) : ''
    if (knownBaseline !== undefined) {
      buttonTitle = t('composer.model.runtimeOverrideTitle', { model: titleModel, thinking: current.suffix, baseline: baseline.title, shortcut })
      buttonAriaLabel = t('composer.model.runtimeOverrideAria', { model: shortEffective, level: levelAriaSuffix, baseline: baseline.name })
    } else {
      buttonTitle = t('composer.model.runtimeOverrideDefaultTitle', { model: titleModel, thinking: current.suffix, shortcut })
      buttonAriaLabel = t('composer.model.runtimeOverrideDefaultAria', { model: shortEffective, level: levelAriaSuffix })
    }
  } else {
    buttonTitle = t('composer.model.currentTitle', { model: titleModel, thinking: current.suffix, shortcut })
  }

  return (
    <ModelPickerControl
      open={open}
      onOpenChange={setOpen}
      effectiveModel={displayEffectiveModel}
      effectiveTierRef={tierRef}
      activeThinkingLevel={conversation.thinkingLevel}
      nextTurnMode={nextTurnMode}
      runtimeOverride={isRuntimeOverride}
      resetLabel={t('composer.model.restoreDefault')}
      resetTitle={t('composer.model.clearOverride')}
      buttonTitle={buttonTitle}
      buttonAriaLabel={buttonAriaLabel}
      pending={pending}
      copy={copy}
      onNotice={onNotice}
      onOpenModelsCenter={onOpenModelsCenter}
      onApply={(model, level) => {
        const sameModel = !isRuntimeOverrideActive && (model === displayEffectiveModel || model === tierRef || model === persistedOverride)
        return patchConv(sameModel ? { thinkingLevel: level } : level === null ? { model } : { model, thinkingLevel: level }, sameModel ? 'composer.model.thinkingSwitchFailed' : 'composer.model.switchFailed')
      }}
      onResetDefault={() => patchConv({ model: null, thinkingLevel: null }, 'composer.model.restoreFailed')}
      onReturnFocus={onReturnFocus}
    />
  )
}
