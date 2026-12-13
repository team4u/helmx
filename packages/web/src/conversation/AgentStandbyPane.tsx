/**
 * Agent standby pane (rendered on the main stage / split):
 * - entering the standby state creates no conversation; the first send persists it;
 * - shares `ComposerInputShell` / `useComposerShellWiring` and `ComposerEnvFields` with
 *   active-conversation `Composer`;
 * - reads global model defaults from store (`useModelDefaults`) with zero redundant fetch.
 * The remaining standby-specific concerns live in `agent-standby/` (focus, plugin commands,
 * send, draft actions, profile navigation, intro, composer) and compose in a fixed order so
 * effect phases keep their order.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { ConversationScopeTarget } from '@helmx/protocol/browser'
import { Button, HelmxIcon, useScreenTopbarTrailing } from '@helmx/ui'
import { ComposerCommandContext, useHostModels } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { pluginSlashCommandsFor } from '../lib/commands-model.js'
import {
  useConversations,
  useGroupedUi,
  useLoadError,
  useModelDefaults,
  usePlugins,
  useProfilesSlice,
  useStoreActions,
} from '../lib/store-context.js'
import { collectEnabledPluginIds, isHumanSelectableProfile } from '../shell/conversation-status-model.js'
import { buildNewTopicCandidates } from '../shell/sidebar-model.js'
import {
  buildStandbyProfileOptions,
  detachAnchoredStandbyDraft,
  getStandbyDraft,
  inheritedEnvOf,
  isAnchoredConversationProgressed,
  resolveStandbyEffectiveModel,
  resolveStandbyModelDefaultEnv,
  resolveStandbyModelReadiness,
  standbyDraftKey,
  standbyEnvError,
  updateStandbyDraft,
  useStandbyDraft,
} from './standby-model.js'
import { StandbyEnvBar } from './StandbyControls.js'
import { StandbyComposer } from './agent-standby/StandbyComposer.js'
import { StandbyIntro } from './agent-standby/StandbyIntro.js'
import { useStandbyDraftActions } from './agent-standby/use-standby-draft-actions.js'
import { useStandbyFocus } from './agent-standby/use-standby-focus.js'
import { useStandbyPluginCommands } from './agent-standby/use-standby-plugin-commands.js'
import { useStandbyProfileNavigation } from './agent-standby/use-standby-profile-navigation.js'
import { useStandbySend } from './agent-standby/use-standby-send.js'
import type { TemplateSlotComposerHandle } from './TemplateSlotComposer.js'

export interface AgentStandbyPaneProps {
  profileId: string
  /** Draft environment carried by the target (delete-navigation / new-topic
   * inheritance; remote coordinates never silently fall back to local). */
  nodeId?: string
  cwd?: string
  isSplit?: boolean
}

export function AgentStandbyPane({ profileId, nodeId, cwd, isSplit }: AgentStandbyPaneProps) {
  const hostModels = useHostModels()
  const hostTopbarTrailing = useScreenTopbarTrailing()
  const modelDefaults = useModelDefaults()
  const profilesLoadError = useLoadError('assets:profiles')
  const { profiles, assetsLoaded } = useProfilesSlice()
  const plugins = usePlugins()
  const conversations = useConversations()
  const groupedUi = useGroupedUi()
  const { invokePluginAction, openTarget, pushNotice, refreshAssets } = useStoreActions()
  const { locale, t } = useWebLocale()
  const panel: 'primary' | 'split' = isSplit ? 'split' : 'primary'
  const inheritedNodeId = nodeId !== undefined && nodeId !== '' ? nodeId : undefined
  const inheritedCwd = cwd !== undefined && cwd !== '' ? cwd : undefined
  const draftKey = standbyDraftKey({ panel, profileId, nodeId: inheritedNodeId, cwd: inheritedCwd })
  const draft = useStandbyDraft(draftKey)
  const paneRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const templateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const configLocked = draft.sending || draft.conversationId !== undefined

  const profile = useMemo(() => profiles.find((p) => p.id === profileId), [profiles, profileId])
  const enabledPluginIds = useMemo(() => collectEnabledPluginIds(plugins), [plugins])
  const humanSelectable = profile !== undefined && isHumanSelectableProfile(profile, enabledPluginIds)
  const profileCandidates = useMemo(
    () =>
      buildNewTopicCandidates({
        profiles,
        conversations,
        plugins,
        sidebarItems: groupedUi.sidebarItems,
        locale,
      }),
    [profiles, conversations, plugins, groupedUi.sidebarItems, locale],
  )
  const standbyProfileOptions = useMemo(
    () => buildStandbyProfileOptions(profileCandidates, profiles),
    [profileCandidates, profiles],
  )
  const currentRemoteNodeId = useMemo(() => {
    const matched = standbyProfileOptions.find((opt) => opt.profileId === profileId)
    if (matched !== undefined) return matched.remoteNodeId
    const rawNodeId = profile?.nodeId
    return rawNodeId !== undefined && rawNodeId !== '' && rawNodeId !== 'local' ? rawNodeId : null
  }, [standbyProfileOptions, profileId, profile?.nodeId])
  const standbyReady = assetsLoaded && profile !== undefined && humanSelectable
  const canSwitchProfile = standbyReady && profileCandidates.length > 1 && !configLocked
  const label = profile?.name || profileId
  const standbyIdentity = `${panel}:${draftKey}`

  useStandbyFocus({
    panel,
    profileId,
    standbyIdentity,
    standbyReady,
    assetsLoaded,
    humanSelectable,
    sending: draft.sending,
    textareaRef,
    templateComposerRef: templateHandleRef,
    paneRef,
  })

  const commands = useStandbyPluginCommands({ draftKey, textareaRef, invokePluginAction, pushNotice, locale, t })
  const anchoredConversation = useMemo(
    () => (draft.conversationId !== undefined ? conversations.find((c) => c.id === draft.conversationId) : undefined),
    [draft.conversationId, conversations],
  )
  const draftEffectiveModel = resolveStandbyEffectiveModel(draft.model, profile?.model, modelDefaults.defaultModel)
  const effectiveModel = anchoredConversation?.model || draftEffectiveModel
  const standbyScopeTarget = useMemo<ConversationScopeTarget | undefined>(
    () =>
      profile !== undefined && humanSelectable
        ? {
            profileId: profile.id,
            tags: [],
            ownedBy: 'human',
            ...(effectiveModel !== undefined && effectiveModel !== '' ? { model: effectiveModel } : {}),
          }
        : undefined,
    [profile, humanSelectable, effectiveModel],
  )
  const slashPluginCommands = useMemo(
    () =>
      pluginSlashCommandsFor(groupedUi.commands, anchoredConversation, {
        standbyTarget: anchoredConversation === undefined ? standbyScopeTarget : undefined,
        hasLocalHandler: (pluginId, commandId) => commands.commandRegistry.has(pluginId, commandId),
      }),
    [groupedUi.commands, anchoredConversation, standbyScopeTarget, commands.commandRegistry, commands.commandRegistryVersion],
  )

  // A target-carried environment (new-topic / delete-navigation inheritance) becomes the
  // draft's own customized environment on first visit; later inheritance never overwrites it.
  useEffect(() => {
    const record = getStandbyDraft(draftKey)
    if (record.envCustomized) return
    const env = inheritedEnvOf({ nodeId: inheritedNodeId, cwd: inheritedCwd })
    if (env.nodeId === undefined && env.cwd === undefined) return
    updateStandbyDraft(draftKey, { envCustomized: true, envNodeId: env.nodeId, envCwd: env.cwd })
  }, [draftKey, inheritedNodeId, inheritedCwd])

  const envError = standbyEnvError(draft, t)
  const modelDefaultEnv = useMemo(
    () => resolveStandbyModelDefaultEnv(draftEffectiveModel, hostModels),
    [draftEffectiveModel, hostModels],
  )
  const hasUsableModel = useMemo(() => {
    if (hostModels === undefined) return true
    if (hostModels.models.some((m) => m.available && m.disabled !== true)) return true
    if ((hostModels.modelTiers ?? []).some((tier) => tier.available && tier.disabled !== true)) return true
    return false
  }, [hostModels])
  const modelReadiness =
    assetsLoaded && profile !== undefined
      ? resolveStandbyModelReadiness({
          catalogLoaded: hostModels !== undefined,
          hasUsableModel,
          effectiveModel,
          nextTurnModel: draft.nextTurnModel,
        })
      : 'ready'
  const baselineModel = resolveStandbyEffectiveModel(undefined, profile?.model, modelDefaults.defaultModel)
  const modelPreflight = useMemo(
    () => ({
      known: assetsLoaded && hostModels !== undefined,
      ...(baselineModel !== undefined ? { baselineModel } : {}),
    }),
    [assetsLoaded, hostModels, baselineModel],
  )
  // Release any standby anchor whose conversation has already progressed beyond an unsent empty shell.
  useEffect(() => {
    if (draft.sending || draft.conversationId === undefined || anchoredConversation === undefined) return
    if (isAnchoredConversationProgressed(anchoredConversation)) {
      detachAnchoredStandbyDraft(anchoredConversation.id)
    }
  }, [draft.sending, draft.conversationId, anchoredConversation])

  // Clear a stale send error when the standby pane transitions from unconfigured to having an effective model.
  const hasConfiguredModel =
    (effectiveModel !== undefined && effectiveModel.trim() !== '') ||
    (draft.nextTurnModel !== undefined && draft.nextTurnModel.trim() !== '')
  const prevHasConfiguredModelRef = useRef(hasConfiguredModel)
  useEffect(() => {
    const becameConfigured = !prevHasConfiguredModelRef.current && hasConfiguredModel
    prevHasConfiguredModelRef.current = hasConfiguredModel
    if (becameConfigured && !draft.sending && draft.error !== null) {
      updateStandbyDraft(draftKey, { error: null })
    }
  }, [draftKey, hasConfiguredModel, draft.sending, draft.error])

  const canAutoSendRef = useRef(false)
  canAutoSendRef.current = envError === null && hasUsableModel && !commands.commandPendingRef.current
  const canAutoSend = useCallback(() => canAutoSendRef.current, [])

  const { submitDraft } = useStandbySend({
    draftKey,
    profileId,
    inheritedNodeId,
    inheritedCwd,
    modelDefaultEnv,
    modelPreflight,
    isSplit,
    commandPendingRef: commands.commandPendingRef,
    executeStandbyPluginCommand: commands.executeStandbyPluginCommand,
    slashPluginCommands,
    pushNotice,
    t,
  })
  const { addFiles, applyStarter, applyPinnedStarter, applySlashTemplate } = useStandbyDraftActions({
    draftKey,
    textareaRef,
    pushNotice,
    t,
    canAutoSend,
    onAutoSend: submitDraft,
  })
  const { resetEnvToDefault, switchProfile } = useStandbyProfileNavigation({
    draftKey,
    draft,
    panel,
    profileId,
    isSplit,
    pushNotice,
    t,
  })

  return (
    <div ref={paneRef} className="helmx-pane agent-standby-pane" data-agent={profileId}>
      <header className="pane-topbar conversation-topbar">
        <div className="pane-title-group">
          <span className="pane-title">{t('composer.standby.newTopic')}</span>
          {standbyReady && draft.conversationId === undefined && (
            <span className="pane-cwd-subtitle">
              <span className="env-subtitle-full">{t('composer.standby.introHint')}</span>
            </span>
          )}
        </div>
        {!isSplit && hostTopbarTrailing !== null && hostTopbarTrailing !== undefined ? (
          <div className="pane-actions">{hostTopbarTrailing}</div>
        ) : null}
      </header>

      <div className="agent-standby-body">
        {profilesLoadError !== undefined ? (
          <div className="timeline-empty-state" role="alert">
            <HelmxIcon name="alert-triangle" size={20} />
            <span>{t('composer.standby.profileLoadFailed', { error: profilesLoadError })}</span>
            <Button size="sm" onClick={() => void refreshAssets()}>
              {t('common.retry')}
            </Button>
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
            <Button size="sm" onClick={() => openTarget({ kind: 'profiles' })}>
              {t('composer.standby.goToProfiles')}
            </Button>
          </div>
        ) : !humanSelectable ? (
          <div className="timeline-empty-state" role="alert">
            <HelmxIcon name="lock" size={20} />
            <span>{t('composer.standby.notHumanSelectable')}</span>
          </div>
        ) : (
          <StandbyIntro
            panel={panel}
            profileId={profileId}
            label={label}
            isSplit={isSplit}
            profile={profile}
            modelReadiness={modelReadiness}
            canSwitchProfile={canSwitchProfile}
            currentRemoteNodeId={currentRemoteNodeId}
            standbyProfileOptions={standbyProfileOptions}
            sending={draft.sending}
            textareaRef={textareaRef}
            onSwitchProfile={switchProfile}
            onApplyStarter={applyPinnedStarter}
          >
            <StandbyEnvBar
              draftKey={draftKey}
              draft={draft}
              profile={profile}
              modelDefaultEnv={modelDefaultEnv}
              disabled={configLocked}
              onResetToDefault={resetEnvToDefault}
            />
          </StandbyIntro>
        )}
        {standbyReady && profile !== undefined ? (
          <ComposerCommandContext.Provider value={commands.commandRegistry}>
            <StandbyComposer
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
              showShortcuts={modelReadiness === 'ready'}
            />
          </ComposerCommandContext.Provider>
        ) : null}
      </div>
    </div>
  )
}
