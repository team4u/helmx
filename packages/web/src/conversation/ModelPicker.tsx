import { useState } from 'react'
import { useIsomorphicLayoutEffect, useKeepAliveBoundary, useModelDisplay } from '@helmx/ui'
import { parseModelTierRef, type ConversationSummary } from '@helmx/protocol/browser'
import {
  ModelPickerControl,
  type ModelPickerNextTurnMode,
} from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useComposerModelPicker } from './model-picker-adapter.js'

const nonBlank = (v: string | undefined): string | undefined => (v && v !== '' ? v : undefined)

export interface ModelPickerProps {
  conversation: ConversationSummary
  isSplit?: boolean
  nextTurnMode?: ModelPickerNextTurnMode
  onSessionChange?: () => void
  onReturnFocus?: () => boolean | void
}

export function ModelPicker({ conversation, isSplit, nextTurnMode, onSessionChange, onReturnFocus }: ModelPickerProps) {
  const displayModel = useModelDisplay()
  const { t } = useWebLocale()
  const { adapter, thinking, shortcut, patch, pending } = useComposerModelPicker(conversation.id, isSplit)
  const [open, setOpen] = useState(false)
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
  const baseline = displayModel(knownBaseline)
  const baselineLabel = baseline.title || t('composer.model.baselineDefault')

  const stagedModel = nonBlank(nextTurnMode?.model)
  const stagedThinking = nonBlank(nextTurnMode?.thinkingLevel)
  const hasStaged = nextTurnMode !== undefined && (stagedModel !== undefined || stagedThinking !== undefined)
  const isRuntimeOverride = isRuntimeOverrideActive && !hasStaged

  const current = thinking(displayEffectiveModel, conversation.thinkingLevel)
  const currentDisplay = displayModel(displayEffectiveModel)
  const titleModel = tierRef && tierRef !== displayEffectiveModel ? `${tierRef} (${currentDisplay.title})` : currentDisplay.title

  let buttonTitle: string
  let buttonAriaLabel: string | undefined
  if (hasStaged) {
    const targetModel = stagedModel ?? displayEffectiveModel
    const staged = thinking(targetModel, stagedThinking ?? (stagedModel ? '' : conversation.thinkingLevel))
    buttonTitle = t(nextTurnMode?.scope === 'session' ? 'composer.model.stagedSessionTitle' : 'composer.model.nextTurnTitle', {
      model: displayModel(targetModel).title,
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
      excludeAgentTurnModels={conversation.requiresHostTools}
      effectiveTierRef={tierRef}
      activeThinkingLevel={conversation.thinkingLevel}
      nextTurnMode={nextTurnMode}
      runtimeOverride={isRuntimeOverride}
      resetLabel={t('composer.model.restoreDefault')}
      resetTitle={t('composer.model.clearOverride')}
      buttonTitle={buttonTitle}
      buttonAriaLabel={buttonAriaLabel}
      pending={pending}
      {...adapter}
      onApply={(model, level) => {
        const sameModel = !isRuntimeOverrideActive && (model === displayEffectiveModel || model === tierRef || model === persistedOverride)
        return patch(sameModel ? { thinkingLevel: level } : level === null ? { model } : { model, thinkingLevel: level }, sameModel ? 'composer.model.thinkingSwitchFailed' : 'composer.model.switchFailed', onSessionChange)
      }}
      onResetDefault={() => patch({ model: null, thinkingLevel: null }, 'composer.model.restoreFailed', onSessionChange)}
      onReturnFocus={onReturnFocus}
    />
  )
}
