/** Standby-specific model picker and starting-environment bar. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { type ConversationSummary, type Profile } from '@helmx/protocol/browser'
import {
  Button, Dialog, DialogTitle, DialogTrigger, ErrorText, HelmxIcon, MobileSheet,
  Popover, PopoverContent, PopoverHeader, PopoverTrigger, useModelDisplay,
  isCoarseTouchViewport,
} from '@helmx/ui'
import { ModelPickerControl } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ModelCatalogDefaults } from '../lib/api.js'
import { standbyWriteScope } from './agent-standby/conversation-draft-scope.js'
import { useHelmxExternalStore, useNodes } from '../lib/store-context.js'
import { isImeComposing } from '../lib/ime.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { ComposerEnvFields } from './ComposerEnvFields.js'
import type { EnvDraft } from './composer-model.js'
import { applyStandbyModelPatch, getStandbyDraft, topicById, conflictingTopic, updateStandbyDraft, type StandbyDraftState } from './agent-standby/standby-drafts.js'
import {
  resolveStandbyEffectiveModel, resolveStandbyThinkingLevel, standbyEnvError, type StandbyDefaultEnv,
} from './agent-standby/standby-model.js'
import { useComposerModelPicker } from './model-picker-adapter.js'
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
  const displayModel = useModelDisplay()
  const { t } = useWebLocale()
  const { adapter, tier, levels, thinking, shortcut, patch, pending: patching } = useComposerModelPicker(draft.conversationId, isSplit)
  const store = useHelmxExternalStore()
  const pickerDisabled = disabled || patching

  const anchoredModel = anchoredConversation?.model || undefined
  const anchoredTierRef = anchoredConversation?.effectiveModelRef || undefined
  const effectiveModel = anchoredModel ?? resolveStandbyEffectiveModel(draft.model, profile.model, modelDefaults.defaultModel)
  const activeTier = tier(effectiveModel)
  const resolvedConcrete = activeTier?.model ?? effectiveModel
  const currentLevels = levels(resolvedConcrete, activeTier)
  const effectiveThinkingLevel = resolveStandbyThinkingLevel(
    currentLevels,
    anchoredConversation?.thinkingLevel || draft.thinkingLevel || activeTier?.thinkingLevel,
    resolvedConcrete ? modelDefaults.modelThinkingLevels?.[resolvedConcrete] : undefined,
    profile.thinkingLevel,
    modelDefaults.defaultThinkingLevel,
  )
  const thinkingSuffix = thinking(resolvedConcrete, effectiveThinkingLevel, currentLevels).suffix

  const stagedModel = draft.nextTurnModel || undefined
  const stagedThinking = draft.nextTurnThinkingLevel || undefined
  const currentDisplay = displayModel(effectiveModel)
  let buttonTitle: string
  if (pickerDisabled) {
    buttonTitle = t('composer.model.lockedNote')
  } else if (stagedModel || stagedThinking) {
    const targetModel = stagedModel ?? effectiveModel
    const stagedSuffix = thinking(targetModel, stagedThinking ?? (stagedModel ? '' : effectiveThinkingLevel)).suffix
    const baseline = currentDisplay.title || t('composer.model.baselineDefault')
    buttonTitle = t('composer.model.nextTurnTitle', { model: displayModel(targetModel).title || baseline, thinking: stagedSuffix, baseline, shortcut })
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
    const expectedScope = draft.conversationId && standbyWriteScope(store, draft.conversationId, topicById(draftKey)?.draftScope)
    await patch({ ...patchBody, ...(expectedScope && { expectedScope }) }, failKey, () => {
      if (getStandbyDraft(draftKey).conversationId !== draft.conversationId) return
      applyStandbyModelPatch(store, draftKey, {
        ...draftPatch, thinkingLevelSynced: draft.conversationId === undefined ? undefined : true,
        templateModelRollback: undefined, error: null,
      })
    })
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
      resetLabel={profile.model ? t('composer.model.followProfileDefaultModel', { model: displayModel(profile.model).title }) : t('composer.model.followProfileDefault')}
      resetTitle={t('composer.model.standbyResetTitle')}
      buttonTitle={buttonTitle}
      disabled={pickerDisabled}
      pending={patching}
      {...adapter}
      onReturnFocus={onReturnFocus}
      onApply={(model, level) => patchOrUpdate(level === null ? { model } : { model, thinkingLevel: level }, { model, thinkingLevel: level ?? undefined }, 'composer.model.switchFailed')}
      onResetDefault={() => patchOrUpdate({ model: null, thinkingLevel: null }, { model: undefined, thinkingLevel: undefined }, 'composer.model.restoreFailed')}
    />
  )
}

export interface StandbyEnvBarProps {
  draftKey: string
  draft: StandbyDraftState
  resources?: Profile['resources']
  defaultEnv: StandbyDefaultEnv
  disabled: boolean
  onResetToDefault: () => void
}

export function StandbyEnvBar({ draftKey, draft, resources, defaultEnv, disabled, onResetToDefault }: StandbyEnvBarProps): React.JSX.Element {
  const nodes = useNodes()
  const store = useHelmxExternalStore()
  const { t } = useWebLocale()
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const [open, setOpen] = useState(false)
  const [home, setHome] = useState<string>()
  const fieldsRef = useRef<HTMLDivElement>(null)
  // A directory in use can be a prefix of the path the user is still typing.
  const [conflict, setConflict] = useState<EnvDraft>()
  const initialEnv = useRef<Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd'> | null>(null)
  const nodeId = conflict?.nodeId ?? (draft.envCustomized ? draft.envNodeId || 'local' : defaultEnv.nodeId)
  const cwd = conflict?.cwd ?? (draft.envCustomized ? draft.envCwd ?? '' : defaultEnv.cwd ?? home ?? '')
  const editEnv = useCallback(({ nodeId, cwd }: EnvDraft) => {
    const topic = topicById(draftKey)
    if (topic && conflictingTopic(draftKey, { ...topic, nodeId, cwd: cwd.trim() || undefined }, store)) {
      // Never leave a partially typed path as the send destination after dismissing the picker.
      if (initialEnv.current) updateStandbyDraft(draftKey, initialEnv.current)
      setConflict({ nodeId, cwd })
      return
    }
    setConflict(undefined)
    updateStandbyDraft(draftKey, { envCustomized: true, envNodeId: nodeId, envCwd: cwd })
  }, [draftKey, store])
  const applyNodeHome = useCallback((next: EnvDraft) => {
    // Node changes clear cwd synchronously. A late home lookup must not undo /new or a directory selection.
    const current = getStandbyDraft(draftKey)
    if (next.cwd && (!current.envCustomized || current.envNodeId !== next.nodeId || current.envCwd !== '')) return
    editEnv(next)
  }, [draftKey, editEnv])
  const { resolving, error, onNodeChange, resolveHome, clearError, cancelPending } = useEnvNodeHome(applyNodeHome)
  const invalid = conflict ? t('composer.standby.targetOccupied') : standbyEnvError(draft, t)
  const offline = nodeId !== 'local' && nodes.find((n) => n.id === nodeId)?.online === false
  const node = nodeId === 'local' ? t('common.localMachine') : nodeId
  const path = defaultEnv.cwd ?? (invalid ? t('composer.env.notSet') : t('composer.standby.defaultDirectory'))
  const label = t('composer.standby.environment')
  const warning = invalid ?? (offline ? t('composer.standby.nodeOfflineWarn') : null)
  const summary = `${node} · ${path}`

  const changeOpen = (next: boolean) => {
    if (next) {
      const { envCustomized, envNodeId, envCwd } = getStandbyDraft(draftKey)
      initialEnv.current = { envCustomized, envNodeId, envCwd }
    }
    setConflict(undefined)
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
        resolving={resolving} disabled={disabled}
        nodeAriaLabel={t('composer.standby.envNodeAria')}
        cwdAriaLabel={t('composer.standby.envCwdAria')}
        cwdPlaceholder={t('composer.env.cwdPlaceholder')}
        cwdInvalid={!resolving && !!invalid}
        resources={resources} onWorkspaceChange={next => { cancelPending(); editEnv(next) }}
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
          onClick={() => { cancelPending(); changeOpen(false); onResetToDefault() }} title={t('composer.standby.clearEnvTitle')}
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
