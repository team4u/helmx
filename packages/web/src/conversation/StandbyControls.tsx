/**
 * Standby-specific model picker and starting-environment bar extracted from
 * AgentStandbyPane to keep standby orchestration concise and reuse shared
 * ComposerEnvFields + ModelPickerControl primitives.
 */
import { useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import {
  MODEL_TIER_PREFIX,
  parseModelTierRef,
  type ConversationSummary,
  type Profile,
} from '@helmx/protocol/browser'
import { Button, HelmxIcon } from '@helmx/ui'
import { formatModelShortName, ModelPickerControl, resolveEffectiveThinkingLevel, useHostModels } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi, type ModelCatalogDefaults } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useModels, useNodes, useStoreActions } from '../lib/store-context.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { ComposerEnvFields } from './ComposerEnvFields.js'
import { envDraftOnNodeChange } from './composer-model.js'
import { COMPOSER_SHORTCUTS } from './keybindings-model.js'
import { useModelPickerControlAdapter } from './model-picker-adapter.js'
import {
  isCoarseTouchViewport,
  resolveStandbyEffectiveModel,
  resolveStandbyThinkingLevel,
  updateStandbyDraft,
  type StandbyDraftState,
  type StandbyModelDefaultEnv,
} from './standby-model.js'

export interface StandbyModelPickerProps {
  draftKey: string
  draft: StandbyDraftState
  profile: Profile
  modelDefaults: ModelCatalogDefaults
  anchoredConversation?: ConversationSummary
  disabled: boolean
  isSplit?: boolean
  onReturnFocus?: () => boolean | void
}

export function StandbyModelPicker({
  draftKey,
  draft,
  profile,
  modelDefaults,
  anchoredConversation,
  disabled,
  isSplit,
  onReturnFocus,
}: StandbyModelPickerProps): React.JSX.Element {
  const models = useModels()
  const hostModels = useHostModels()
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const { copy, onNotice, onOpenModelsCenter } = useModelPickerControlAdapter(anchoredConversation?.id, isSplit)
  const [patching, setPatching] = useState(false)
  const lockedNote = t('composer.model.lockedNote')
  const pickerDisabled = disabled || patching

  const anchoredModel =
    anchoredConversation?.model !== undefined && anchoredConversation.model !== ''
      ? anchoredConversation.model
      : undefined
  const anchoredTierRef =
    anchoredConversation?.effectiveModelRef !== undefined && anchoredConversation.effectiveModelRef !== ''
      ? anchoredConversation.effectiveModelRef
      : undefined
  const effectiveModel =
    anchoredModel ??
    resolveStandbyEffectiveModel(
      draft.model,
      profile.model,
      modelDefaults.defaultModel,
    )
  const activeTier =
    effectiveModel !== undefined && parseModelTierRef(effectiveModel) !== undefined
      ? hostModels?.modelTiers?.find((tier) => `${MODEL_TIER_PREFIX}/${tier.id}` === effectiveModel)
      : undefined
  const resolvedConcreteModel = activeTier?.model ?? effectiveModel
  const currentModel = resolvedConcreteModel !== undefined
    ? models.find((model) => model.id === resolvedConcreteModel)
    : undefined
  const currentLevels = currentModel?.thinkingLevels ?? activeTier?.thinkingLevels ?? ['off']
  const supportsThinking = currentLevels.some((level) => level !== 'off')
  const effectiveThinkingLevel = resolveStandbyThinkingLevel(
    currentLevels,
    anchoredConversation?.thinkingLevel || draft.thinkingLevel || activeTier?.thinkingLevel,
    resolvedConcreteModel !== undefined ? modelDefaults.modelThinkingLevels?.[resolvedConcreteModel] : undefined,
    profile.thinkingLevel,
    modelDefaults.defaultThinkingLevel,
  )
  const showThinkingBadge = supportsThinking && effectiveThinkingLevel !== '' && effectiveThinkingLevel !== 'off'
  const thinkingSuffix = showThinkingBadge ? t('composer.model.thinkingSuffix', { level: effectiveThinkingLevel }) : ''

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

  const stagedNextTurnModel =
    draft.nextTurnModel !== undefined && draft.nextTurnModel !== '' ? draft.nextTurnModel : undefined
  const stagedNextTurnThinking =
    draft.nextTurnThinkingLevel !== undefined && draft.nextTurnThinkingLevel !== ''
      ? draft.nextTurnThinkingLevel
      : undefined
  const hasStagedNextTurn = stagedNextTurnModel !== undefined || stagedNextTurnThinking !== undefined

  let buttonTitle: string
  if (pickerDisabled) {
    buttonTitle = lockedNote
  } else if (hasStagedNextTurn) {
    const stagedTargetModel = stagedNextTurnModel ?? effectiveModel
    const stagedLevels = resolveLevelsFor(stagedTargetModel)
    const stagedSupportsThinking = stagedLevels.some((level) => level !== 'off')
    const stagedThinkingInput =
      stagedNextTurnThinking ?? (stagedNextTurnModel !== undefined ? '' : effectiveThinkingLevel)
    const stagedEffectiveLevel = resolveEffectiveThinkingLevel(stagedLevels, stagedThinkingInput)
    const stagedShowLevel =
      stagedSupportsThinking && stagedEffectiveLevel !== '' && stagedEffectiveLevel !== 'off'
    const stagedThinkingSuffix = stagedShowLevel
      ? t('composer.model.thinkingSuffix', { level: stagedEffectiveLevel })
      : ''
    const baselineLabel =
      effectiveModel !== undefined && effectiveModel !== ''
        ? effectiveModel
        : t('composer.model.baselineDefault')
    buttonTitle = t('composer.model.nextTurnTitle', {
      model: stagedTargetModel ?? baselineLabel,
      thinking: stagedThinkingSuffix,
      baseline: baselineLabel,
      shortcut: COMPOSER_SHORTCUTS.toggleModelPicker,
    })
  } else {
    buttonTitle =
      effectiveModel !== undefined && effectiveModel !== ''
        ? t('composer.model.currentTitle', {
            model: effectiveModel,
            thinking: thinkingSuffix,
            shortcut: COMPOSER_SHORTCUTS.toggleModelPicker,
          })
        : t('composer.model.followsDefaultTitle', {
            thinking: thinkingSuffix,
            shortcut: COMPOSER_SHORTCUTS.toggleModelPicker,
          })
  }

  const applyModel = async (model: string, level: string | null): Promise<void> => {
    const anchoredId = draft.conversationId
    const shortModel = formatModelShortName(model) || model
    if (anchoredId === undefined) {
      updateStandbyDraft(draftKey, {
        model,
        thinkingLevel: level ?? undefined,
        thinkingLevelSynced: undefined,
        templateModelRollback: undefined,
        error: null,
      })
      pushNotice({
        type: 'notification',
        level: 'info',
        title: t('composer.model.switchedSessionTitle', { model: shortModel }),
      })
      return
    }
    setPatching(true)
    try {
      const body = level === null ? { model } : { model, thinkingLevel: level }
      await conversationsApi.patch(anchoredId, body)
      updateStandbyDraft(draftKey, {
        model,
        thinkingLevel: level ?? undefined,
        thinkingLevelSynced: true,
        templateModelRollback: undefined,
        error: null,
      })
      pushNotice({
        type: 'notification',
        level: 'info',
        title: t('composer.model.switchedSessionTitle', { model: shortModel }),
        target: { kind: 'conversation', conversationId: anchoredId },
      })
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('composer.model.switchFailed'),
        body: errorText(err),
        target: { kind: 'conversation', conversationId: anchoredId },
      })
    } finally {
      setPatching(false)
    }
  }

  const resetModel = async (): Promise<void> => {
    const anchoredId = draft.conversationId
    if (anchoredId === undefined) {
      updateStandbyDraft(draftKey, {
        model: undefined,
        thinkingLevel: undefined,
        thinkingLevelSynced: undefined,
        templateModelRollback: undefined,
        error: null,
      })
      pushNotice({
        type: 'notification',
        level: 'info',
        title: t('composer.model.restoredDefaultNotice'),
      })
      return
    }
    setPatching(true)
    try {
      await conversationsApi.patch(anchoredId, { model: '', thinkingLevel: '' })
      updateStandbyDraft(draftKey, {
        model: undefined,
        thinkingLevel: undefined,
        thinkingLevelSynced: true,
        templateModelRollback: undefined,
        error: null,
      })
      pushNotice({
        type: 'notification',
        level: 'info',
        title: t('composer.model.restoredDefaultNotice'),
        target: { kind: 'conversation', conversationId: anchoredId },
      })
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('composer.model.restoreFailed'),
        body: errorText(err),
        target: { kind: 'conversation', conversationId: anchoredId },
      })
    } finally {
      setPatching(false)
    }
  }

  return (
    <ModelPickerControl
      effectiveModel={effectiveModel}
      effectiveTierRef={anchoredTierRef}
      activeThinkingLevel={effectiveThinkingLevel}
      fallbackPanel={isSplit ? 'split' : 'primary'}
      nextTurnMode={{
        model: draft.nextTurnModel,
        thinkingLevel: draft.nextTurnThinkingLevel,
        disabled: pickerDisabled,
        busy: draft.sending || patching,
        onChange: (override) => {
          const nextModel = override?.model?.trim()
          const nextThinking = override?.thinkingLevel?.trim()
          const cleanModel = nextModel !== undefined && nextModel !== '' ? nextModel : undefined
          const cleanThinking =
            nextThinking !== undefined && nextThinking !== '' ? nextThinking : undefined
          updateStandbyDraft(draftKey, {
            nextTurnModel: cleanModel,
            nextTurnThinkingLevel: cleanThinking,
            templateModelRollback: undefined,
            error: null,
          })
          if (cleanModel !== undefined || cleanThinking !== undefined) {
            const labelModel = cleanModel !== undefined ? formatModelShortName(cleanModel) || cleanModel : formatModelShortName(effectiveModel) || effectiveModel
            const suffix = cleanThinking !== undefined ? ` · ${cleanThinking}` : ''
            pushNotice({
              type: 'notification',
              level: 'info',
              title: t('composer.model.stagedNextTurnNotice', { model: `${labelModel}${suffix}` }),
              ...(draft.conversationId !== undefined ? { target: { kind: 'conversation', conversationId: draft.conversationId } } : {}),
            })
          }
        },
      }}
      resetLabel={
        profile.model !== undefined && profile.model !== ''
          ? t('composer.model.followProfileDefaultModel', { model: profile.model })
          : t('composer.model.followProfileDefault')
      }
      resetTitle={t('composer.model.standbyResetTitle')}
      buttonTitle={buttonTitle}
      disabled={pickerDisabled}
      pending={patching}
      copy={copy}
      onNotice={onNotice}
      onOpenModelsCenter={onOpenModelsCenter}
      onReturnFocus={onReturnFocus}
      onApply={applyModel}
      onResetDefault={resetModel}
    />
  )
}

export interface StandbyEnvBarProps {
  draftKey: string
  draft: StandbyDraftState
  profile: Profile
  modelDefaultEnv?: StandbyModelDefaultEnv
  disabled: boolean
  onResetToDefault: () => void
}

export function StandbyEnvBar({
  draftKey,
  draft,
  profile,
  modelDefaultEnv,
  disabled,
  onResetToDefault,
}: StandbyEnvBarProps): React.JSX.Element {
  const nodes = useNodes()
  const { t } = useWebLocale()
  const isMobile = useIsMobileViewport()
  const envBarRef = useRef<HTMLDivElement | null>(null)
  const pendingFocusKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (!draft.envCustomized || pendingFocusKeyRef.current !== draftKey) return
    pendingFocusKeyRef.current = null
    if (disabled || isMobile || isCoarseTouchViewport()) return
    const focusEnvField = (): void => {
      const container = envBarRef.current
      if (container === null) return
      const target =
        container.querySelector<HTMLInputElement>('input.composer-env-cwd-input:not(:disabled)') ??
        container.querySelector<HTMLElement>(
          '.composer-env-select [role="combobox"]:not(:disabled), .composer-env-select button:not(:disabled)',
        )
      target?.focus({ preventScroll: true })
    }
    if (typeof requestAnimationFrame !== 'function') {
      focusEnvField()
      return
    }
    const rafId = requestAnimationFrame(focusEnvField)
    return () => cancelAnimationFrame(rafId)
  }, [draft.envCustomized, draftKey, disabled, isMobile])

  if (!draft.envCustomized) {
    const defaultNodeId =
      modelDefaultEnv?.nodeId ??
      (profile.nodeId !== undefined && profile.nodeId !== '' ? profile.nodeId : undefined)
    const defaultCwd =
      modelDefaultEnv?.nodeId !== undefined
        ? (modelDefaultEnv.cwd ?? (modelDefaultEnv.nodeId === (profile.nodeId || 'local') ? profile.cwd : undefined))
        : (modelDefaultEnv?.cwd ?? profile.cwd)
    const envLabel = t('composer.standby.envFollowsProfile', {
      node: defaultNodeId !== undefined ? t('composer.standby.envSuffix', { value: defaultNodeId }) : '',
      cwd: defaultCwd ? t('composer.standby.envSuffix', { value: defaultCwd }) : '',
    })
    return (
      <div className="composer-env-bar agent-standby-env-bar">
        <HelmxIcon name="monitor" size={12} />
        <span className="agent-standby-env-hint" title={envLabel}>{envLabel}</span>
        <Button
          size="sm"
          variant="inline"
          disabled={disabled}
          onClick={() => {
            if (disabled) return
            pendingFocusKeyRef.current = draftKey
            updateStandbyDraft(draftKey, {
              envCustomized: true,
              envNodeId: defaultNodeId || 'local',
              envCwd: defaultCwd ?? '',
            })
          }}
        >
          {t('composer.standby.customEnvButton')}
        </Button>
      </div>
    )
  }

  const nodeId = draft.envNodeId || 'local'
  const draftNode = nodes.find((n) => n.id === nodeId)
  return (
    <div ref={envBarRef} className="composer-env-bar agent-standby-env-bar" data-dirty="true">
      <ComposerEnvFields
        nodeId={nodeId}
        cwd={draft.envCwd ?? ''}
        disabled={disabled}
        nodeAriaLabel={t('composer.standby.envNodeAria')}
        cwdAriaLabel={t('composer.standby.envCwdAria')}
        cwdPlaceholder={t('composer.env.cwdPlaceholder')}
        onNodeChange={(nextNodeId) => {
          const next = envDraftOnNodeChange({ nodeId, cwd: draft.envCwd ?? '' }, nextNodeId)
          updateStandbyDraft(draftKey, { envNodeId: next.nodeId, envCwd: next.cwd })
        }}
        onCwdChange={(nextCwd) => updateStandbyDraft(draftKey, { envCwd: nextCwd })}
      />
      <Button
        size="sm"
        disabled={disabled}
        onClick={onResetToDefault}
        title={disabled ? t('composer.standby.envLockedTitle') : t('composer.standby.clearEnvTitle')}
      >
        {t('composer.standby.restoreDefaults')}
      </Button>
      <span className="composer-env-hint">{t('composer.standby.envEffectOnSend')}</span>
      {draftNode !== undefined && !draftNode.online && draft.envNodeId !== 'local' ? (
        <span className="composer-env-warn">{t('composer.standby.nodeOfflineWarn')}</span>
      ) : null}
    </div>
  )
}
