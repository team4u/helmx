/** Standby-specific model picker and starting-environment bar. */
import { useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { MODEL_TIER_PREFIX, parseModelTierRef, type ConversationSummary, type Profile } from '@helmx/protocol/browser'
import { Button, HelmxIcon } from '@helmx/ui'
import { ModelPickerControl, resolveEffectiveThinkingLevel, useHostModels } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi, type ModelCatalogDefaults } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useModels, useNodes, useStoreActions } from '../lib/store-context.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { ComposerEnvFields } from './ComposerEnvFields.js'
import { envDraftOnNodeChange } from './composer-model.js'
import {
  isCoarseTouchViewport,
  resolveStandbyEffectiveModel,
  resolveStandbyThinkingLevel,
  updateStandbyDraft,
  type StandbyDraftState,
  type StandbyModelDefaultEnv,
} from './conversation-stores.js'
import { useModelPickerControlAdapter, useModelPickerShortcutHint } from './model-picker-adapter.js'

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
  const shortcut = useModelPickerShortcutHint()
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const { copy, onNotice, onOpenModelsCenter } = useModelPickerControlAdapter(anchoredConversation?.id, isSplit)
  const [patching, setPatching] = useState(false)
  const pickerDisabled = disabled || patching

  const anchoredModel = anchoredConversation?.model || undefined
  const anchoredTierRef = anchoredConversation?.effectiveModelRef || undefined
  const effectiveModel = anchoredModel ?? resolveStandbyEffectiveModel(draft.model, profile.model, modelDefaults.defaultModel)
  const findTier = (id: string | undefined) =>
    id && parseModelTierRef(id) !== undefined ? hostModels?.modelTiers?.find((tier) => `${MODEL_TIER_PREFIX}/${tier.id}` === id) : undefined
  const activeTier = findTier(effectiveModel)
  const resolvedConcrete = activeTier?.model ?? effectiveModel
  const currentLevels = (resolvedConcrete ? models.find((m) => m.id === resolvedConcrete)?.thinkingLevels : undefined) ?? activeTier?.thinkingLevels ?? ['off']
  const effectiveThinkingLevel = resolveStandbyThinkingLevel(
    currentLevels,
    anchoredConversation?.thinkingLevel || draft.thinkingLevel || activeTier?.thinkingLevel,
    resolvedConcrete ? modelDefaults.modelThinkingLevels?.[resolvedConcrete] : undefined,
    profile.thinkingLevel,
    modelDefaults.defaultThinkingLevel,
  )
  const thinkingSuffix =
    currentLevels.some((l) => l !== 'off') && effectiveThinkingLevel && effectiveThinkingLevel !== 'off'
      ? t('composer.model.thinkingSuffix', { level: effectiveThinkingLevel })
      : ''

  const stagedModel = draft.nextTurnModel || undefined
  const stagedThinking = draft.nextTurnThinkingLevel || undefined
  let buttonTitle: string
  if (pickerDisabled) {
    buttonTitle = t('composer.model.lockedNote')
  } else if (stagedModel || stagedThinking) {
    const targetModel = stagedModel ?? effectiveModel
    const levels = (targetModel ? models.find((m) => m.id === targetModel)?.thinkingLevels : undefined) ?? findTier(targetModel)?.thinkingLevels ?? ['off']
    const stagedLevel = resolveEffectiveThinkingLevel(levels, stagedThinking ?? (stagedModel ? '' : effectiveThinkingLevel))
    const stagedSuffix = levels.some((l) => l !== 'off') && stagedLevel && stagedLevel !== 'off' ? t('composer.model.thinkingSuffix', { level: stagedLevel }) : ''
    const baseline = effectiveModel || t('composer.model.baselineDefault')
    buttonTitle = t('composer.model.nextTurnTitle', { model: targetModel ?? baseline, thinking: stagedSuffix, baseline, shortcut })
  } else {
    buttonTitle = effectiveModel
      ? t('composer.model.currentTitle', { model: effectiveModel, thinking: thinkingSuffix, shortcut })
      : t('composer.model.followsDefaultTitle', { thinking: thinkingSuffix, shortcut })
  }

  const patchOrUpdate = async (
    patchBody: { model: string | null; thinkingLevel?: string | null },
    draftPatch: Partial<StandbyDraftState>,
    failKey: 'composer.model.switchFailed' | 'composer.model.restoreFailed',
  ): Promise<void> => {
    const anchoredId = draft.conversationId
    if (anchoredId === undefined) {
      updateStandbyDraft(draftKey, { ...draftPatch, thinkingLevelSynced: undefined, templateModelRollback: undefined, error: null })
      return
    }
    setPatching(true)
    try {
      await conversationsApi.patch(anchoredId, patchBody)
      updateStandbyDraft(draftKey, { ...draftPatch, thinkingLevelSynced: true, templateModelRollback: undefined, error: null })
    } catch (err) {
      pushNotice({ type: 'notification', level: 'error', title: t(failKey), body: errorText(err), target: { kind: 'conversation', conversationId: anchoredId } })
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
        onChange: (override) =>
          updateStandbyDraft(draftKey, {
            nextTurnModel: override?.model?.trim() || undefined,
            nextTurnThinkingLevel: override?.thinkingLevel?.trim() || undefined,
            templateModelRollback: undefined,
            error: null,
          }),
      }}
      resetLabel={profile.model ? t('composer.model.followProfileDefaultModel', { model: profile.model }) : t('composer.model.followProfileDefault')}
      resetTitle={t('composer.model.standbyResetTitle')}
      buttonTitle={buttonTitle}
      disabled={pickerDisabled}
      pending={patching}
      copy={copy}
      onNotice={onNotice}
      onOpenModelsCenter={onOpenModelsCenter}
      onReturnFocus={onReturnFocus}
      onApply={(model, level) => patchOrUpdate(level === null ? { model } : { model, thinkingLevel: level }, { model, thinkingLevel: level ?? undefined }, 'composer.model.switchFailed')}
      onResetDefault={() => patchOrUpdate({ model: null, thinkingLevel: null }, { model: undefined, thinkingLevel: undefined }, 'composer.model.restoreFailed')}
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

export function StandbyEnvBar({ draftKey, draft, profile, modelDefaultEnv, disabled, onResetToDefault }: StandbyEnvBarProps): React.JSX.Element {
  const nodes = useNodes()
  const { t } = useWebLocale()
  const isMobile = useIsMobileViewport()
  const envBarRef = useRef<HTMLDivElement | null>(null)
  const pendingFocusKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (!draft.envCustomized || pendingFocusKeyRef.current !== draftKey) return
    pendingFocusKeyRef.current = null
    if (disabled || isMobile || isCoarseTouchViewport()) return
    const focusField = (): void => {
      const c = envBarRef.current
      const target = c?.querySelector<HTMLInputElement>('input.composer-env-cwd-input:not(:disabled)') ??
        c?.querySelector<HTMLElement>('.composer-env-select [role="combobox"]:not(:disabled), .composer-env-select button:not(:disabled)')
      target?.focus({ preventScroll: true })
    }
    if (typeof requestAnimationFrame !== 'function') { focusField(); return }
    const rafId = requestAnimationFrame(focusField)
    return () => cancelAnimationFrame(rafId)
  }, [draft.envCustomized, draftKey, disabled, isMobile])

  if (!draft.envCustomized) {
    const defaultNodeId = modelDefaultEnv?.nodeId ?? (profile.nodeId || undefined)
    const defaultCwd =
      modelDefaultEnv?.nodeId !== undefined
        ? (modelDefaultEnv.cwd ?? (modelDefaultEnv.nodeId === (profile.nodeId || 'local') ? profile.cwd : undefined))
        : (modelDefaultEnv?.cwd ?? profile.cwd)
    const envLabel = t('composer.standby.envFollowsProfile', {
      node: defaultNodeId ? t('composer.standby.envSuffix', { value: defaultNodeId }) : '',
      cwd: defaultCwd ? t('composer.standby.envSuffix', { value: defaultCwd }) : '',
    })
    return (
      <div className="composer-env-bar agent-standby-env-bar">
        <HelmxIcon name="monitor" size={12} />
        <span className="agent-standby-env-hint" title={envLabel}>{envLabel}</span>
        <Button size="sm" variant="inline" disabled={disabled} onClick={() => {
          if (disabled) return
          pendingFocusKeyRef.current = draftKey
          updateStandbyDraft(draftKey, { envCustomized: true, envNodeId: defaultNodeId || 'local', envCwd: defaultCwd ?? '' })
        }}>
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
      <Button size="sm" disabled={disabled} onClick={onResetToDefault} title={t(disabled ? 'composer.standby.envLockedTitle' : 'composer.standby.clearEnvTitle')}>
        {t('composer.standby.restoreDefaults')}
      </Button>
      <span className="composer-env-hint">{t('composer.standby.envEffectOnSend')}</span>
      {draftNode !== undefined && !draftNode.online && draft.envNodeId !== 'local' ? (
        <span className="composer-env-warn">{t('composer.standby.nodeOfflineWarn')}</span>
      ) : null}
    </div>
  )
}
