/** Standby-specific model picker and starting-environment bar. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { MODEL_TIER_PREFIX, parseModelTierRef, type ConversationSummary, type Profile } from '@helmx/protocol/browser'
import {
  Button, Dialog, DialogTitle, DialogTrigger, ErrorText, HelmxIcon, MobileSheet,
  Popover, PopoverContent, PopoverHeader, PopoverTrigger,
} from '@helmx/ui'
import { ModelPickerControl, resolveEffectiveThinkingLevel, useHostModels } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi, type ModelCatalogDefaults } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useModels, useNodes, useStoreActions } from '../lib/store-context.js'
import { isImeComposing } from '../lib/ime.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { ComposerEnvFields } from './ComposerEnvFields.js'
import type { EnvDraft } from './composer-model.js'
import {
  getStandbyDraft,
  isCoarseTouchViewport,
  resolveStandbyEffectiveModel,
  resolveStandbyThinkingLevel,
  standbyEnvError,
  updateStandbyDraft,
  type StandbyDefaultEnv,
  type StandbyDraftState,
} from './conversation-stores.js'
import { resolveModelDisplay, useModelPickerControlAdapter, useModelPickerShortcutHint } from './model-picker-adapter.js'
import { useEnvNodeHome } from './use-env-node-home.js'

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
  const currentDisplay = resolveModelDisplay(models, effectiveModel)
  let buttonTitle: string
  if (pickerDisabled) {
    buttonTitle = t('composer.model.lockedNote')
  } else if (stagedModel || stagedThinking) {
    const targetModel = stagedModel ?? effectiveModel
    const levels = (targetModel ? models.find((m) => m.id === targetModel)?.thinkingLevels : undefined) ?? findTier(targetModel)?.thinkingLevels ?? ['off']
    const stagedLevel = resolveEffectiveThinkingLevel(levels, stagedThinking ?? (stagedModel ? '' : effectiveThinkingLevel))
    const stagedSuffix = levels.some((l) => l !== 'off') && stagedLevel && stagedLevel !== 'off' ? t('composer.model.thinkingSuffix', { level: stagedLevel }) : ''
    const baseline = currentDisplay.title || t('composer.model.baselineDefault')
    buttonTitle = t('composer.model.nextTurnTitle', { model: resolveModelDisplay(models, targetModel).title || baseline, thinking: stagedSuffix, baseline, shortcut })
  } else {
    buttonTitle = effectiveModel
      ? t('composer.model.currentTitle', { model: currentDisplay.title, thinking: thinkingSuffix, shortcut })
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
      resetLabel={profile.model ? t('composer.model.followProfileDefaultModel', { model: resolveModelDisplay(models, profile.model).title }) : t('composer.model.followProfileDefault')}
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
  defaultEnv: StandbyDefaultEnv
  disabled: boolean
  onResetToDefault: () => void
}

export function StandbyEnvBar({ draftKey, draft, defaultEnv, disabled, onResetToDefault }: StandbyEnvBarProps): React.JSX.Element {
  const nodes = useNodes()
  const { t } = useWebLocale()
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const [open, setOpen] = useState(false)
  const [home, setHome] = useState<string>()
  const fieldsRef = useRef<HTMLDivElement>(null)
  const nodeId = draft.envCustomized ? draft.envNodeId || 'local' : defaultEnv.nodeId
  const cwd = draft.envCustomized ? draft.envCwd ?? '' : defaultEnv.cwd ?? home ?? ''
  const editEnv = useCallback(({ nodeId, cwd }: EnvDraft) => {
    updateStandbyDraft(draftKey, { envCustomized: true, envNodeId: nodeId, envCwd: cwd })
  }, [draftKey])
  const applyNodeHome = useCallback((next: EnvDraft) => {
    // Node changes clear cwd synchronously. A late home lookup must not undo /new or a directory selection.
    const current = getStandbyDraft(draftKey)
    if (next.cwd && (!current.envCustomized || current.envNodeId !== next.nodeId || current.envCwd !== '')) return
    editEnv(next)
  }, [draftKey, editEnv])
  const { resolving, error, onNodeChange, resolveHome, clearError, cancelPending } = useEnvNodeHome(applyNodeHome)
  const invalid = standbyEnvError(draft, t)
  const offline = nodeId !== 'local' && nodes.find((n) => n.id === nodeId)?.online === false
  const node = nodeId === 'local' ? t('common.localMachine') : nodeId
  const path = defaultEnv.cwd ?? (invalid ? t('composer.env.notSet') : t('composer.standby.defaultDirectory'))
  const label = t('composer.standby.environment')
  const warning = invalid ?? (offline ? t('composer.standby.nodeOfflineWarn') : null)
  const summary = `${node} · ${path}`

  const changeOpen = (next: boolean) => {
    setOpen(next)
    // Looking up the default home is only a suggestion. Opening the panel must not pin an environment.
    if (next && !draft.envCustomized && !defaultEnv.cwd) {
      setHome(undefined)
      resolveHome(nodeId, setHome)
    }
  }
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])
  const focusCwd = useCallback(() => {
    if (!open || mobile || isCoarseTouchViewport() || resolving) return
    const field = fieldsRef.current?.querySelector<HTMLInputElement>('input.composer-env-cwd-input')
    field?.focus({ preventScroll: true })
  }, [open, mobile, resolving])
  useEffect(focusCwd, [focusCwd])

  const trigger = (
    <Button
      variant="ghost" size="sm" icon={warning ? 'alert-triangle' : 'monitor'} disabled={disabled}
      className="agent-standby-env-bar" data-invalid={invalid ? true : undefined} data-offline={offline || undefined}
      aria-label={`${label} · ${summary}`} title={disabled ? t('composer.standby.envLockedTitle') : warning ? `${summary} · ${warning}` : summary}
    >
      <span className="agent-standby-node truncate">{node}</span>
      <span aria-hidden="true">·</span>
      <span className="agent-standby-directory truncate">{path}</span>
      <HelmxIcon name="chevron-down" size={13} />
    </Button>
  )
  const fields = (
    <div className="agent-standby-env-fields" ref={fieldsRef}>
      <ComposerEnvFields
        nodeId={nodeId}
        cwd={cwd}
        disabled={disabled || resolving}
        nodeAriaLabel={t('composer.standby.envNodeAria')}
        cwdAriaLabel={t('composer.standby.envCwdAria')}
        cwdPlaceholder={t('composer.env.cwdPlaceholder')}
        cwdInvalid={!resolving && !!invalid}
        onNodeChange={(nextNodeId) => onNodeChange({ nodeId, cwd }, nextNodeId)}
        onCwdChange={(nextCwd) => { clearError(); editEnv({ nodeId, cwd: nextCwd }) }}
        onCwdKeyDown={(e) => {
          if (e.key !== 'Enter' || isImeComposing(e)) return
          e.preventDefault()
          if (!invalid) setOpen(false)
        }}
      />
      {resolving ? <span role="status">{t('common.loading')}</span>
        : error || invalid ? <ErrorText live>{error ?? invalid}</ErrorText>
        : offline ? <span className="agent-standby-offline">{warning}</span> : null}
      <div className="agent-standby-env-actions">
        <Button
          size="sm" variant="ghost" disabled={disabled || !draft.envCustomized}
          onClick={() => { cancelPending(); setOpen(false); onResetToDefault() }} title={t('composer.standby.clearEnvTitle')}
        >
          {t('composer.standby.restoreDefaults')}
        </Button>
        <Button size="sm" disabled={!!invalid} onClick={() => setOpen(false)}>{t('composer.standby.done')}</Button>
      </div>
    </div>
  )
  return mobile ? (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <MobileSheet heading={<DialogTitle>{label}</DialogTitle>}>{fields}</MobileSheet>
    </Dialog>
  ) : (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent portalled align="end" className="agent-standby-env-popover" aria-label={label} onOpenAutoFocus={(e) => { e.preventDefault(); focusCwd() }}>
        <PopoverHeader>{label}</PopoverHeader>
        {fields}
      </PopoverContent>
    </Popover>
  )
}
