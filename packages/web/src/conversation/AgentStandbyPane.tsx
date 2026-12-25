/** Agent standby pane: first send persists the conversation. */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { ConversationScopeTarget } from '@helmx/protocol/browser'
import { Button, HelmxIcon, Stack, useScreenTopbarNavigation, useScreenTopbarTrailing, useWindowHeader } from '@helmx/ui'
import { ComposerCommandContext, useHostModels } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { pluginSlashCommandsFor } from '../lib/commands-model.js'
import {
  useConversations,
  useGroupedUi,
  useHelmxExternalStore,
  useHelmxSelector,
  useLoadError,
  useModelDefaults,
  usePlugins,
  useProfilesSlice,
  useStoreActions,
} from '../lib/store-context.js'
import type { AgentTarget } from '../lib/target-path-model.js'
import { isSameResolvedTarget, shouldOpenCenterInRightSplit } from '../lib/types.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { useLastCreatedProfileId } from '../profiles/last-created-profile.js'
import { collectEnabledPluginIds, isHumanSelectableProfile } from '../shell/conversation-status-model.js'
import { buildNewTopicCandidates } from '../shell/sidebar-model.js'
import {
  buildStandbyProfileOptions,
  detachAnchoredStandbyDraft,
  focusComposerInput,
  inheritedEnvOf,
  isAnchoredConversationProgressed,
  isCoarseTouchViewport,
  resolveStandbyDefaultEnv,
  resolveStandbyDraft,
  resolveStandbyEffectiveModel,
  resolveStandbyModelDefaultEnv,
  resolveStandbyModelReadiness,
  standbyDraftKey,
  standbyEnvError,
  updateStandbyDraft,
  useStandbyDraft,
} from './conversation-stores.js'
import { selectEmptyPinnedStarters } from './prompt-templates-model.js'
import { openStandbyWithFocus } from './standby-focus.js'
import { StandbyEnvBar } from './StandbyControls.js'
import { StandbyProfilePicker } from './StandbyProfilePicker.js'
import { StarterPromptList } from './StarterPromptList.js'
import { StandbyComposer } from './agent-standby/StandbyComposer.js'
import {
  useStandbyDraftActions,
  useStandbyFocus,
  useStandbyPluginCommands,
  useStandbyProfileNavigation,
  useStandbySend,
} from './agent-standby/standby-hooks.js'
import type { TemplateSlotComposerHandle } from './TemplateSlotComposer.js'

export interface AgentStandbyPaneProps extends Omit<AgentTarget, 'kind'> {
  isSplit?: boolean
}

export function AgentStandbyPane({ profileId, nodeId, cwd, draftScope, isSplit }: AgentStandbyPaneProps) {
  const externalStore = useHelmxExternalStore()
  const hostModels = useHostModels()
  const hostTopbarTrailing = useScreenTopbarTrailing()
  const hostNavigation = useScreenTopbarNavigation()
  const modelDefaults = useModelDefaults()
  const profilesLoadError = useLoadError('assets:profiles')
  const { profiles, assetsLoaded } = useProfilesSlice()
  const plugins = usePlugins()
  const conversations = useConversations()
  const groupedUi = useGroupedUi()
  const { invokePluginAction, openTarget, pushNotice, refreshAssets, collapseRightStage } = useStoreActions()
  const { locale, t } = useWebLocale()
  const isMobile = useIsMobileViewport()
  const panel: 'primary' | 'split' = isSplit ? 'split' : 'primary'
  const target = useMemo<AgentTarget>(() => ({
    kind: 'agent', profileId, ...inheritedEnvOf({ nodeId, cwd }), ...(draftScope && { draftScope }),
  }), [profileId, nodeId, cwd, draftScope])
  const draftKey = standbyDraftKey({ panel, ...target })
  const draft = resolveStandbyDraft(useStandbyDraft(draftKey), target)
  // A locked split can be expanded again after navigation collapsed a duplicate.
  const duplicate = useHelmxSelector(({ nav }) => !!isSplit && !!draftScope && isSameResolvedTarget(nav.primaryTarget, target))
  const paneRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const templateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const configLocked = draft.sending || draft.conversationId !== undefined

  const profile = useMemo(() => profiles.find((p) => p.id === profileId), [profiles, profileId])
  const enabledPluginIds = useMemo(() => collectEnabledPluginIds(plugins), [plugins])
  const humanSelectable = profile !== undefined && isHumanSelectableProfile(profile, enabledPluginIds)
  const lastCreatedProfileId = useLastCreatedProfileId()
  const profileCandidates = useMemo(
    () => buildNewTopicCandidates({ profiles, conversations, plugins, sidebarItems: groupedUi.sidebarItems, locale }, lastCreatedProfileId),
    [profiles, conversations, plugins, groupedUi.sidebarItems, locale, lastCreatedProfileId],
  )
  const standbyProfileOptions = useMemo(() => buildStandbyProfileOptions(profileCandidates, profiles), [profileCandidates, profiles])
  const standbyReady = !duplicate && assetsLoaded && profile !== undefined && humanSelectable
  const label = profile?.name || profileId

  useStandbyFocus({
    panel, profileId, draftScope, standbyIdentity: `${panel}:${draftKey}`, standbyReady, assetsLoaded, humanSelectable,
    sending: draft.sending, textareaRef, templateComposerRef: templateHandleRef, paneRef,
  })

  const commands = useStandbyPluginCommands({ draftKey, textareaRef, invokePluginAction, pushNotice, locale, t })
  const anchoredConversation = useMemo(
    () => (draft.conversationId !== undefined ? conversations.find((c) => c.id === draft.conversationId) : undefined),
    [draft.conversationId, conversations],
  )
  const draftEffectiveModel = resolveStandbyEffectiveModel(draft.model, profile?.model, modelDefaults.defaultModel)
  const effectiveModel = anchoredConversation?.model || draftEffectiveModel
  const standbyScopeTarget = useMemo<ConversationScopeTarget | undefined>(
    () => (profile && humanSelectable ? { profileId: profile.id, tags: [], ownedBy: 'human', ...(effectiveModel ? { model: effectiveModel } : {}) } : undefined),
    [profile, humanSelectable, effectiveModel],
  )
  const slashPluginCommands = useMemo(
    () => pluginSlashCommandsFor(groupedUi.commands, anchoredConversation, {
      standbyTarget: anchoredConversation === undefined ? standbyScopeTarget : undefined,
      hasLocalHandler: (p, id) => commands.commandRegistry.has(p, id),
    }),
    [groupedUi.commands, anchoredConversation, standbyScopeTarget, commands.commandRegistry, commands.commandRegistryVersion],
  )

  const envError = standbyEnvError(draft, t)
  const modelDefaultEnv = useMemo(() => resolveStandbyModelDefaultEnv(draftEffectiveModel, hostModels), [draftEffectiveModel, hostModels])
  const defaultEnv = useMemo(() => resolveStandbyDefaultEnv(draft, profile, modelDefaultEnv), [draft, profile, modelDefaultEnv])
  const currentRemoteNodeId = defaultEnv.nodeId !== 'local' ? defaultEnv.nodeId : null
  const hasUsableModel = useMemo(
    () => hostModels === undefined || hostModels.models.some((m) => m.available && m.disabled !== true) || (hostModels.modelTiers ?? []).some((tier) => tier.available && tier.disabled !== true),
    [hostModels],
  )
  const modelReadiness = assetsLoaded && profile
    ? resolveStandbyModelReadiness({ catalogLoaded: hostModels !== undefined, hasUsableModel, effectiveModel, nextTurnModel: draft.nextTurnModel })
    : 'ready'
  const baselineModel = resolveStandbyEffectiveModel(undefined, profile?.model, modelDefaults.defaultModel)
  const modelPreflight = useMemo(
    () => ({ known: assetsLoaded && hostModels !== undefined, ...(baselineModel !== undefined ? { baselineModel } : {}) }),
    [assetsLoaded, hostModels, baselineModel],
  )

  useEffect(() => {
    if (!draft.sending && draft.conversationId !== undefined && anchoredConversation && isAnchoredConversationProgressed(anchoredConversation)) {
      detachAnchoredStandbyDraft(anchoredConversation.id)
    }
  }, [draft.sending, draft.conversationId, anchoredConversation])

  const hasConfiguredModel = Boolean(effectiveModel?.trim() || draft.nextTurnModel?.trim())
  const prevHasModelRef = useRef(hasConfiguredModel)
  useEffect(() => {
    const becameConfigured = !prevHasModelRef.current && hasConfiguredModel
    prevHasModelRef.current = hasConfiguredModel
    if (becameConfigured && !draft.sending && draft.error !== null) updateStandbyDraft(draftKey, { error: null })
  }, [draftKey, hasConfiguredModel, draft.sending, draft.error])

  const canAutoSendRef = useRef(false)
  canAutoSendRef.current = envError === null && hasUsableModel && !commands.commandPendingRef.current
  const canAutoSend = useCallback(() => canAutoSendRef.current, [])

  const { submitDraft } = useStandbySend({
    draftKey, target, modelDefaultEnv, modelPreflight, profile, isSplit,
    commandPendingRef: commands.commandPendingRef, executeStandbyPluginCommand: commands.executeStandbyPluginCommand,
    slashPluginCommands, pushNotice, t,
  })
  const { addFiles, applyStarter, applyPinnedStarter, applySlashTemplate } = useStandbyDraftActions({
    draftKey, textareaRef, pushNotice, t, canAutoSend, onAutoSend: submitDraft,
  })
  const { resetEnvToDefault, switchProfile, setDraftScope } = useStandbyProfileNavigation({ draftKey, panel, target, pushNotice, t })
  const returnFocusToTextarea = useCallback(
    (explicit = false): boolean => (!explicit && (isMobile || isCoarseTouchViewport()) ? false : focusComposerInput(textareaRef)),
    [isMobile],
  )
  const fallbackFocusComposer = useCallback((): void => { focusComposerInput(textareaRef) }, [])

  const headerRef = useWindowHeader<HTMLElement>()
  const pinnedStarters = profile ? selectEmptyPinnedStarters(profile.starters) : []
  const isNoDefaultModelCta = modelReadiness === 'no-default-model'

  return (
    <div ref={paneRef} className="helmx-pane agent-standby-pane" data-agent={profileId}>
      <header ref={headerRef} className="pane-topbar conversation-topbar">
        <div className="pane-title-group">
          {hostNavigation.leading !== undefined && <span className="pane-topbar-nav-leading shrink-0">{hostNavigation.leading}</span>}
          <span className="pane-title">{t('composer.standby.newTopic')}</span>
          {standbyReady && draft.conversationId === undefined && (
            <span className="pane-cwd-subtitle"><span className="env-subtitle-full">{t('composer.standby.introHint')}</span></span>
          )}
        </div>
        {hostNavigation.trailing !== undefined || (!isSplit && hostTopbarTrailing != null) ? (
          <div className="pane-actions">
            {hostNavigation.trailing}
            {!isSplit && hostTopbarTrailing}
          </div>
        ) : null}
      </header>
      <div className="agent-standby-body">
        {duplicate ? (
          <div className="timeline-empty-state">
            <Button size="sm" onClick={() => openStandbyWithFocus({ panel: 'primary', ...target }, collapseRightStage)}>
              {t('shell.pane.main')}
            </Button>
          </div>
        ) : profilesLoadError !== undefined ? (
          <div className="timeline-empty-state" role="alert">
            <HelmxIcon name="alert-triangle" size={20} />
            <span>{t('composer.standby.profileLoadFailed', { error: profilesLoadError })}</span>
            <Button size="sm" onClick={() => void refreshAssets()}>{t('common.retry')}</Button>
          </div>
        ) : !assetsLoaded ? (
          <div className="timeline-empty-state" role="status">
            <HelmxIcon name="loader" size={20} className="spin-slow" />
            <span>{t('composer.standby.loadingProfile')}</span>
          </div>
        ) : profile === undefined ? (
          <div className="timeline-empty-state" role="alert">
            <HelmxIcon name="circle-slash" size={20} />
            <span>{t('composer.standby.profileMissing', { profileId })}</span>
            <Button size="sm" onClick={() => openTarget({ kind: 'profiles' })}>{t('composer.standby.goToProfiles')}</Button>
          </div>
        ) : !humanSelectable ? (
          <div className="timeline-empty-state" role="alert">
            <HelmxIcon name="lock" size={20} />
            <span>{t('composer.standby.notHumanSelectable')}</span>
          </div>
        ) : (
          <>
            <div className="agent-standby-hero">
              <h1 className="agent-standby-heading">
                <img src="/favicon.svg" alt="" width="42" height="42" />
                {t('composer.standby.heading')}
              </h1>
              {pinnedStarters.length > 0 ? (
                <StarterPromptList starters={pinnedStarters} disabled={draft.sending} className="agent-standby-starters" onSelect={applyPinnedStarter} />
              ) : null}
            </div>
            <div className="agent-standby-intro">
              <StandbyProfilePicker
                profileId={profileId}
                label={label}
                remoteNodeId={currentRemoteNodeId}
                options={standbyProfileOptions}
                canSwitch={standbyReady && profileCandidates.length > 1 && !configLocked}
                panel={panel}
                onSelectProfile={switchProfile}
                onReturnFocus={returnFocusToTextarea}
                onFallbackFocusComposer={fallbackFocusComposer}
              />
              <StandbyEnvBar draftKey={draftKey} draft={draft} defaultEnv={defaultEnv} disabled={configLocked} onResetToDefault={resetEnvToDefault} />
            </div>
            {modelReadiness !== 'ready' ? (
              <div className="callout callout-warn" role="status">
                <HelmxIcon name="alert-triangle" size={14} />
                <Stack gap="xs" className="flex-1">
                  <strong>{t(isNoDefaultModelCta ? 'composer.standby.noDefaultModelTitle' : 'composer.standby.noModelsTitle')}</strong>
                  <span className="callout-text">{t(isNoDefaultModelCta ? 'composer.standby.noDefaultModelHint' : 'composer.standby.noModelsHint')}</span>
                  <div>
                    <Button
                      variant="primary"
                      size="xs"
                      icon={isNoDefaultModelCta ? 'sliders' : 'key'}
                      onClick={() => openTarget({ kind: 'models' }, shouldOpenCenterInRightSplit(isSplit, externalStore?.getRightStage().tabs.length ?? 0) ? { split: true } : undefined)}
                    >
                      {t(isNoDefaultModelCta ? 'composer.standby.setDefaultModel' : 'composer.standby.configureModels')}
                    </Button>
                  </div>
                </Stack>
              </div>
            ) : null}
          </>
        )}
        {standbyReady && profile !== undefined ? (
          <ComposerCommandContext.Provider value={commands.commandRegistry}>
            <StandbyComposer
              draftScope={draftScope}
              setDraftScope={setDraftScope}
              draftKey={draftKey}
              draft={draft}
              profile={profile}
              modelDefaults={modelDefaults}
              effectiveModel={effectiveModel}
              modelDefaultEnv={modelDefaultEnv}
              envError={envError}
              anchored={draft.conversationId !== undefined}
              anchoredConversation={anchoredConversation}
              standbyScopeTarget={standbyScopeTarget}
              commandRegistry={commands.commandRegistry}
              runningCommand={commands.runningCommand}
              slashPluginCommands={slashPluginCommands}
              onRunPluginCommand={commands.runPluginCommand}
              onRunPluginCommandDirect={commands.runPluginCommandDirect}
              isSplit={isSplit}
              textareaRef={textareaRef}
              templateHandleRef={templateHandleRef}
              onSend={submitDraft}
              onAddFiles={addFiles}
              onApplyStarter={applyStarter}
              onApplySlashTemplate={applySlashTemplate}
            />
          </ComposerCommandContext.Provider>
        ) : null}
      </div>
    </div>
  )
}
