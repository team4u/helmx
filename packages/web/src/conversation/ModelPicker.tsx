import { useState } from 'react'
import {
  MODEL_TIER_PREFIX,
  parseModelTierRef,
  type ConversationSummary,
} from '@helmx/protocol/browser'
import { conversationsApi } from '../lib/api.js'
import {
  formatModelShortName,
  ModelPickerControl,
  resolveEffectiveThinkingLevel,
  useHostModels,
  type ModelPickerNextTurnMode,
} from '@helmx/plugin-client'
import { useModels, useStoreActions } from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { COMPOSER_SHORTCUTS } from './keybindings-model.js'
import { useModelPickerControlAdapter } from './model-picker-adapter.js'

// ---------------------------------------------------------------------------
// ModelPicker (conversation mode): thin host adapter over the shared SDK
// ModelPickerControl — applies model / thinking-level overrides via
// conversationsApi.patch, supports one-turn local draft overrides via
// `nextTurnMode`, and surfaces `conversation.runtimeModelOverride` when a
// temporary per-turn override is active on the server. The trigger always
// shows the resolved concrete model (same as timeline entry headers); the tier
// the model was resolved from (`effectiveModelRef`) only highlights the tier
// row in the list and appears in the hover title.
// ---------------------------------------------------------------------------

const nonBlank = (v: string | undefined): string | undefined => (v !== undefined && v !== '' ? v : undefined)

export interface ModelPickerProps {
  conversation: ConversationSummary
  isSplit?: boolean
  nextTurnMode?: ModelPickerNextTurnMode
  onReturnFocus?: () => boolean | void
}

export function ModelPicker({ conversation, isSplit, nextTurnMode, onReturnFocus }: ModelPickerProps) {
  const models = useModels()
  const hostModels = useHostModels()
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const { copy, onNotice, onOpenModelsCenter } = useModelPickerControlAdapter(conversation.id, isSplit)
  const [pending, setPending] = useState(false)

  const isRuntimeOverrideActive = conversation.runtimeModelOverride === true
  const persistedOverride = nonBlank(conversation.modelOverride)
  // 当前生效模型解析自哪个档位（基线或临时覆盖；持久化覆盖本身是档位引用时也算）；只用于列表高亮与悬停提示
  const persistedTierRef =
    persistedOverride !== undefined && parseModelTierRef(persistedOverride) !== undefined
      ? persistedOverride
      : undefined
  const tierRef = nonBlank(conversation.effectiveModelRef) ?? persistedTierRef
  // 按钮始终显示解析后的具体模型（与时间线条目头一致）
  const displayEffectiveModel = nonBlank(conversation.model) ?? persistedOverride ?? tierRef ?? ''
  // 悬停里的「基线」：临时覆盖期间 effectiveModelRef / model 都指向临时模型，基线只能看持久化配置；
  // 非运行时覆盖时依次回落到持久化覆盖 → 档位 → 当前具体模型
  const knownBaseline = isRuntimeOverrideActive
    ? persistedOverride
    : (persistedOverride ?? tierRef ?? nonBlank(conversation.model))
  const baselineLabel = knownBaseline ?? t('composer.model.baselineDefault')
  const displayThinkingLevel = conversation.thinkingLevel

  const stagedNextTurnModel =
    nextTurnMode?.model !== undefined && nextTurnMode.model !== '' ? nextTurnMode.model : undefined
  const stagedNextTurnThinking =
    nextTurnMode?.thinkingLevel !== undefined && nextTurnMode.thinkingLevel !== ''
      ? nextTurnMode.thinkingLevel
      : undefined
  const hasStagedNextTurn =
    nextTurnMode !== undefined &&
    (stagedNextTurnModel !== undefined || stagedNextTurnThinking !== undefined)
  const isRuntimeOverride =
    conversation.runtimeModelOverride === true && !hasStagedNextTurn

  const apply = async (model: string, level: string | null): Promise<void> => {
    // Same model + null level only clears the thinking override (back to the
    // default chain); a model switch without an explicit level lets the kernel
    // drop the stale override automatically. While a temporary runtime override
    // is active, promote any explicit selection as a full `{ model }` patch.
    // 重新选中当前生效的档位（或其解析出的具体模型 / 持久化覆盖）仍只更新思考等级。
    const sameModel =
      conversation.runtimeModelOverride !== true &&
      (model === displayEffectiveModel || model === tierRef || model === persistedOverride)
    const body = sameModel
      ? { thinkingLevel: level ?? '' }
      : level === null
        ? { model }
        : { model, thinkingLevel: level }
    setPending(true)
    try {
      await conversationsApi.patch(conversation.id, body)
      nextTurnMode?.onChange(null)
      const shortModel = formatModelShortName(model) || model
      pushNotice({
        type: 'notification',
        level: 'info',
        title: sameModel
          ? t('composer.model.thinkingSwitchedTitle', { level: level ?? 'off' })
          : t('composer.model.switchedSessionTitle', { model: shortModel }),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: sameModel ? t('composer.model.thinkingSwitchFailed') : t('composer.model.switchFailed'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    } finally {
      setPending(false)
    }
  }

  const resetToProfileDefault = async (): Promise<void> => {
    setPending(true)
    try {
      await conversationsApi.patch(conversation.id, { model: '', thinkingLevel: '' })
      nextTurnMode?.onChange(null)
      pushNotice({
        type: 'notification',
        level: 'info',
        title: t('composer.model.restoredDefaultNotice'),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('composer.model.restoreFailed'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    } finally {
      setPending(false)
    }
  }

  const resolveLevelsFor = (modelId: string | undefined): ReadonlyArray<string> => {
    if (modelId === undefined || modelId === '') return ['off']
    const concrete = models.find((model) => model.id === modelId)
    if (concrete !== undefined) return concrete.thinkingLevels ?? ['off']
    if (parseModelTierRef(modelId) !== undefined) {
      const tier = hostModels?.modelTiers?.find((item) => `${MODEL_TIER_PREFIX}/${item.id}` === modelId)
      if (tier !== undefined) return tier.thinkingLevels ?? ['off']
    }
    return ['off']
  }

  const currentLevels = resolveLevelsFor(conversation.model || displayEffectiveModel)
  const supportsThinking = currentLevels.some((level) => level !== 'off')
  const effectiveLevel = resolveEffectiveThinkingLevel(currentLevels, displayThinkingLevel)
  const showLevel = supportsThinking && effectiveLevel !== '' && effectiveLevel !== 'off'
  const thinkingSuffix = showLevel ? t('composer.model.thinkingSuffix', { level: effectiveLevel }) : ''
  // 悬停提示：生效模型解析自档位时写成「tier/<id> (具体模型)」，运行时覆盖期间同样如此
  const titleModel =
    tierRef !== undefined && tierRef !== displayEffectiveModel
      ? `${tierRef} (${displayEffectiveModel})`
      : displayEffectiveModel

  let buttonTitle: string
  let buttonAriaLabel: string | undefined
  if (hasStagedNextTurn) {
    const stagedTargetModel = stagedNextTurnModel ?? displayEffectiveModel
    const stagedLevels = resolveLevelsFor(stagedTargetModel)
    const stagedSupportsThinking = stagedLevels.some((level) => level !== 'off')
    const stagedThinkingInput =
      stagedNextTurnThinking ?? (stagedNextTurnModel !== undefined ? '' : conversation.thinkingLevel)
    const stagedEffectiveLevel = resolveEffectiveThinkingLevel(stagedLevels, stagedThinkingInput)
    const stagedShowLevel =
      stagedSupportsThinking && stagedEffectiveLevel !== '' && stagedEffectiveLevel !== 'off'
    const stagedThinkingSuffix = stagedShowLevel
      ? t('composer.model.thinkingSuffix', { level: stagedEffectiveLevel })
      : ''
    const titleKey =
      nextTurnMode?.scope === 'session'
        ? 'composer.model.stagedSessionTitle'
        : 'composer.model.nextTurnTitle'
    buttonTitle = t(titleKey, {
      model: stagedTargetModel,
      thinking: stagedThinkingSuffix,
      baseline: baselineLabel,
      shortcut: COMPOSER_SHORTCUTS.toggleModelPicker,
    })
  } else if (isRuntimeOverride) {
    const shortEffective =
      formatModelShortName(displayEffectiveModel) ||
      displayEffectiveModel ||
      t('composer.model.defaultLabel')
    const levelAriaSuffix = showLevel ? t('composer.model.levelSuffix', { level: effectiveLevel }) : ''
    if (knownBaseline !== undefined) {
      buttonTitle = t('composer.model.runtimeOverrideTitle', {
        model: titleModel,
        thinking: thinkingSuffix,
        baseline: knownBaseline,
        shortcut: COMPOSER_SHORTCUTS.toggleModelPicker,
      })
      buttonAriaLabel = t('composer.model.runtimeOverrideAria', {
        model: shortEffective,
        level: levelAriaSuffix,
        baseline: formatModelShortName(knownBaseline) || knownBaseline,
      })
    } else {
      // 无持久化覆盖：基线跟随角色 / 全局默认，文案直接说明而不是笼统的「默认」
      buttonTitle = t('composer.model.runtimeOverrideDefaultTitle', {
        model: titleModel,
        thinking: thinkingSuffix,
        shortcut: COMPOSER_SHORTCUTS.toggleModelPicker,
      })
      buttonAriaLabel = t('composer.model.runtimeOverrideDefaultAria', {
        model: shortEffective,
        level: levelAriaSuffix,
      })
    }
  } else {
    buttonTitle = t('composer.model.currentTitle', {
      model: titleModel,
      thinking: thinkingSuffix,
      shortcut: COMPOSER_SHORTCUTS.toggleModelPicker,
    })
  }

  const wrappedNextTurnMode: ModelPickerNextTurnMode | undefined =
    nextTurnMode !== undefined
      ? {
          ...nextTurnMode,
          onChange: (next) => {
            nextTurnMode.onChange(next)
            if (next !== null) {
              const targetModel =
                next.model !== undefined && next.model !== ''
                  ? formatModelShortName(next.model) || next.model
                  : formatModelShortName(displayEffectiveModel) || displayEffectiveModel
              const suffix =
                next.thinkingLevel !== undefined && next.thinkingLevel !== ''
                  ? ` · ${next.thinkingLevel}`
                  : ''
              pushNotice({
                type: 'notification',
                level: 'info',
                title: t('composer.model.stagedNextTurnNotice', { model: `${targetModel}${suffix}` }),
                target: { kind: 'conversation', conversationId: conversation.id },
              })
            }
          },
        }
      : undefined

  return (
    <ModelPickerControl
      effectiveModel={displayEffectiveModel}
      effectiveTierRef={tierRef}
      activeThinkingLevel={displayThinkingLevel}
      nextTurnMode={wrappedNextTurnMode}
      runtimeOverride={isRuntimeOverride}
      resetLabel={t('composer.model.clearOverride')}
      resetTitle={t('composer.model.clearOverride')}
      buttonTitle={buttonTitle}
      buttonAriaLabel={buttonAriaLabel}
      pending={pending}
      copy={copy}
      onNotice={onNotice}
      onOpenModelsCenter={onOpenModelsCenter}
      onApply={apply}
      onResetDefault={resetToProfileDefault}
      onReturnFocus={onReturnFocus}
    />
  )
}
