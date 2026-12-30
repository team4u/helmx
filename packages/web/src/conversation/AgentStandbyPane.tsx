/** Agent standby pane: first send persists the conversation. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { workspaceReferencesChanged } from './context-references.js'
import { COMPOSER_SCOPE_SLOT, DEFAULT_PROFILE_ID, type ComposerScopePickerSlotProps, type ConversationScopeTarget } from '@helmx/protocol/browser'
import {
  Button, HelmxIcon, isVisibleForInteraction, Stack, UiScopeContext, UiStateScopeContext, useScreenTabHost,
  useScreenTopbarNavigation, useScreenTopbarTrailing, useWindowHeader, useModelDisplay,
  isCoarseTouchViewport,
} from '@helmx/ui'
import { ComposerCommandContext, PluginClientContext, PluginSlot, nodeIssue, useHostModels, type ConversationDraftAction } from '@helmx/plugin-client'
import { ChangesButton } from '../assistant/AssistantActivity.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { defaultDraftScope, draftGroup, hasProjectChoice, readGroupCatalog } from '../lib/conversation-directory.js'
import { pluginSlashCommandsFor } from '../lib/commands-model.js'
import {
  useConversationSummaryState,
  useGroupedUi,
  useHelmxExternalStore,
  useHelmxSelector,
  useLoadError,
  useModelDefaults,
  useNodes,
  usePlugins,
  useProfilesSlice,
  useStoreActions,
} from '../lib/store-context.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { agentSlot, type AgentTarget } from '../lib/target-path-model.js'
import { shouldOpenCenterInRightSplit, SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { useLastCreatedProfileId } from '../profiles/last-created-profile.js'
import { collectEnabledPluginIds, isHumanSelectableProfile } from '../shell/conversation-status-model.js'
import { buildNewTopicCandidates, partitionSidebarUi } from '../shell/sidebar-model.js'
import {
  buildStandbyProfileOptions, inheritedEnvOf, resolveStandbyDefaultEnv, resolveStandbyDraft,
  resolveStandbyEffectiveModel, resolveStandbyModelReadiness,
  standbyEnvError,
} from './agent-standby/standby-model.js'
import {
  detachAnchoredStandbyDraft, isAnchoredConversationProgressed, standbyDraftKey, updateStandbyDraft,
  canRestoreStandbyDraft, conflictingTopic, getStandbyDraft, subscribeStandbyDrafts, useStandbyDraft,
} from './agent-standby/standby-drafts.js'
import { focusComposerInput } from './composer-focus.js'
import { selectEmptyPinnedStarters } from './prompt-templates-model.js'
import { openStandbyWithFocus, useOtherStandbyEditor } from './standby-focus.js'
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
  embedded?: boolean
  purpose?: { key: string; changeProject?: (target: AgentTarget) => void; action?: ConversationDraftAction; isDialogOpen?: () => boolean; select: (target: AgentTarget) => void; onAccepted: (id: number) => void }
}

export function AgentStandbyPane(props: AgentStandbyPaneProps) {
  const { purpose, draftId, profileId, nodeId, cwd, workspaceId, draftScope } = props
  const topicId = useMemo(() => purpose ? undefined : draftId ?? standbyDraftKey({ panel: 'primary', profileId, nodeId, cwd, workspaceId, draftScope }),
    [purpose, draftId, profileId, nodeId, cwd, workspaceId, draftScope?.pluginId, draftScope?.id])
  const pane = <StandbyPaneContent {...props} draftId={topicId} />
  if (!props.embedded) return pane
  // The composer owns its history and slots even inside a plugin's locked UI scope.
  return (
    <PluginClientContext.Provider value={null}>
      <UiScopeContext.Provider value={undefined}>
        <UiStateScopeContext.Provider value={null}>{pane}</UiStateScopeContext.Provider>
      </UiScopeContext.Provider>
    </PluginClientContext.Provider>
  )
}

function StandbyPaneContent({ profileId, nodeId, cwd, workspaceId, draftScope, draftId, isSplit, purpose, embedded = false }: AgentStandbyPaneProps) {
  const externalStore = useHelmxExternalStore()
  const { active } = useScreenTabHost()
  const displayModel = useModelDisplay()
  const hostModels = useHostModels()
  const hostTopbarTrailing = useScreenTopbarTrailing()
  const hostNavigation = useScreenTopbarNavigation()
  const modelDefaults = useModelDefaults()
  const profilesLoadError = useLoadError('assets:profiles')
  const { profiles, assetsLoaded } = useProfilesSlice()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const pinnedIds = useMemo(() => new Set([...partitionSidebarUi(groupedUi.sidebarItems).pinnedConversationIds].filter(Number.isSafeInteger)), [groupedUi.sidebarItems])
  const { summaries: conversations } = useRetainedConversationSummaries(pinnedIds)
  const { invokePluginAction, openTarget, pushNotice, refreshAssets, collapseRightStage, setFocusedPanel } = useStoreActions()
  const { locale, t } = useWebLocale()
  const isMobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const panel: 'primary' | 'split' = isSplit ? 'split' : 'primary'
  const target = useMemo<AgentTarget>(() => ({
    kind: 'agent', profileId, ...(draftId && { draftId }), ...inheritedEnvOf({ nodeId, cwd }), ...(workspaceId && { workspaceId }), ...(draftScope && { draftScope }),
  }), [profileId, nodeId, cwd, workspaceId, draftScope, draftId])
  const draftKey = useMemo(() => standbyDraftKey({ panel, ...target, purpose: purpose?.key }), [panel, target, purpose?.key])
  const draft = resolveStandbyDraft(useStandbyDraft(draftKey), target)
  const projectDocs = useHelmxSelector(s => s.live.pluginDocs)
  const defaultScope = useMemo(() => defaultDraftScope(groupedUi.sidebarItems, key => projectDocs[key]), [groupedUi.sidebarItems, projectDocs])
  const scope = draftScope ?? defaultScope
  const project = useHelmxSelector(({ live, groupedUi }) => scope && draftGroup(scope, groupedUi.sidebarItems, key => live.pluginDocs[key]))
  const multiple = useHelmxSelector(({ live, groupedUi }) => groupedUi.sidebarItems.some(({ pluginId, spec }) => {
    if (pluginId !== scope?.pluginId || !spec.conversationGroups) return false
    const groups = readGroupCatalog(live.pluginDocs[`${pluginId}/${spec.conversationGroups.doc}`])
    return groups && hasProjectChoice(groups)
  }))
  const projectName = !embedded && multiple ? project?.label : undefined
  const panelOpen = useHelmxSelector(({ nav }) => !isSplit || nav.rightOpen)
  const paneRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const templateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const configLocked = draft.sending || draft.conversationId !== undefined || !!draft.pendingRequest

  const action = purpose?.action
  const defaults = action?.defaults?.(profileId)
  const profile = useMemo(() => {
    const current = profiles.find(p => p.id === profileId)
    if (!current || (!defaults?.model && !defaults?.thinkingLevel)) return current
    return { ...current, model: defaults?.model ?? current.model, thinkingLevel: defaults?.thinkingLevel ?? current.thinkingLevel }
  }, [profiles, profileId, defaults?.model, defaults?.thinkingLevel])
  const enabledPluginIds = useMemo(() => collectEnabledPluginIds(plugins), [plugins])
  const humanSelectable = profile !== undefined && isHumanSelectableProfile(profile, enabledPluginIds)
  const lastCreatedProfileId = useLastCreatedProfileId()
  const profileCandidates = useMemo(
    () => buildNewTopicCandidates({ profiles, conversations, plugins, sidebarItems: groupedUi.sidebarItems, locale }, lastCreatedProfileId),
    [profiles, conversations, plugins, groupedUi.sidebarItems, locale, lastCreatedProfileId],
  )
  const standbyProfileOptions = useMemo(() => buildStandbyProfileOptions(profileCandidates, profiles, displayModel), [profileCandidates, profiles, displayModel])
  const editorFocused = useCallback(() => document.activeElement === textareaRef.current ||
    !!templateHandleRef.current?.getRootElement?.()?.contains(document.activeElement), [])
  const focus = useCallback(() => {
    const template = templateHandleRef.current
    if (!isVisibleForInteraction(template?.getRootElement?.() ?? textareaRef.current)) return false
    if (template) template.focusFirstSlot()
    else focusComposerInput(textareaRef)
    if (!editorFocused()) return false
    if (embedded) document.activeElement?.scrollIntoView?.({ block: 'nearest' })
    return true
  }, [editorFocused, embedded])
  const topicSlot = embedded && draftScope && !purpose ? agentSlot(target) : undefined
  // A previously empty tab can become the destination of a move from another pane.
  const occupied = useSyncExternalStore(subscribeStandbyDrafts, () => {
    if (purpose || !canRestoreStandbyDraft(getStandbyDraft(draftKey))) return
    return conflictingTopic(draftKey, target, externalStore)
  }, () => undefined)
  const otherEditor = useOtherStandbyEditor({ host: externalStore, topicSlot, key: draftKey, panel, embedded, focus }, !occupied && active && panelOpen && assetsLoaded && humanSelectable)
  const standbyReady = !occupied && !otherEditor && assetsLoaded && profile !== undefined && humanSelectable
  useEffect(() => {
    if (!purpose || !standbyReady || isMobile) return
    const frame = requestAnimationFrame(() => {
      const modal = paneRef.current?.closest('[role="dialog"]')
      if (modal && (document.activeElement === modal || document.activeElement === document.body)) focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [purpose?.key, standbyReady, isMobile, focus])
  // A restored slot template focuses its first field on mount. Only a newly chosen template should do that.
  const [interactiveDraft, setInteractiveDraft] = useState<string | null>(null)
  useEffect(() => {
    if (embedded) setInteractiveDraft(standbyReady ? draftKey : null)
  }, [embedded, standbyReady, draftKey])
  const restoringTemplate = embedded && draft.templateSession !== undefined && interactiveDraft !== draftKey
  const label = profile?.name || profileId

  useStandbyFocus({
    panel, profileId, draftScope, draftId, embedded, standbyIdentity: `${panel}:${draftKey}`, standbyReady, assetsLoaded, humanSelectable,
    sending: draft.sending, textareaRef, templateComposerRef: templateHandleRef, paneRef,
  })

  const commands = useStandbyPluginCommands({ draftKey, textareaRef, invokePluginAction, pushNotice, locale, t })
  const anchoredConversation = useConversationSummaryState(draft.conversationId)?.summary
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

  const nodes = useNodes()
  const defaultEnv = useMemo(() => anchoredConversation ? { nodeId: anchoredConversation.nodeId || 'local', cwd: anchoredConversation.cwd }
    : resolveStandbyDefaultEnv(draft, project), [draft, project, anchoredConversation])
  const environmentError = (current: typeof draft, env: typeof defaultEnv) => {
    const checkNode = !action?.inheritedEnvironment && !current.conversationId && env.nodeId !== 'local' &&
      (purpose || nodes.some(node => node.id === env.nodeId))
    const offline = checkNode ? nodeIssue(nodes, env.nodeId, (en, zh) => locale === 'zh-CN' ? zh : en) : undefined
    const stale = !action?.inheritedEnvironment && current.pendingRequest?.kind !== 'submit' && workspaceReferencesChanged(current.references, env)
    return standbyEnvError(current, t) ?? offline ?? (stale ? t('composer.standby.workspaceChanged') : null)
  }
  const envError = environmentError(draft, defaultEnv)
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

  const canAutoSend = () => {
    const current = resolveStandbyDraft(getStandbyDraft(draftKey), target)
    if (action || current.pendingRequest || !hasUsableModel || commands.commandPendingRef.current) return false
    return environmentError(current, resolveStandbyDefaultEnv(current, project)) === null
  }

  const { submitDraft, historyId } = useStandbySend({
    draftKey, target, modelPreflight, isSplit, embedded, paneRef, purpose,
    commandPendingRef: commands.commandPendingRef, executeStandbyPluginCommand: commands.executeStandbyPluginCommand,
    slashPluginCommands, pushNotice, t,
  })
  const draftActions = useStandbyDraftActions({
    draftKey, textareaRef, pushNotice, t, canAutoSend, onAutoSend: submitDraft,
  })
  const { resetEnvToDefault, switchProfile, setDraftScope, carryDraft } = useStandbyProfileNavigation({ draftKey, panel, target, embedded, purpose, pushNotice, t })
  const returnFocusToTextarea = useCallback(
    (explicit = false): boolean => {
      if (embedded) return explicit
      if (!explicit && (isMobile || isCoarseTouchViewport())) return false
      return focusComposerInput(textareaRef)
    },
    [embedded, isMobile],
  )

  const personal = (!draftScope || (draftScope.pluginId === defaultScope?.pluginId && draftScope.id === defaultScope.id)) && !purpose && profileId === DEFAULT_PROFILE_ID
  const headerRef = useWindowHeader<HTMLElement>()
  const pinnedStarters = !embedded && profile ? selectEmptyPinnedStarters(profile.starters) : []
  const isNoDefaultModelCta = modelReadiness === 'no-default-model'

  return (
    <div ref={paneRef} data-draft-id={draftId} inert={restoringTemplate} className={embedded ? 'agent-standby-embedded' : 'helmx-pane agent-standby-pane'} data-agent={profileId}>
      {!embedded && (
        <header ref={headerRef} className="pane-topbar conversation-topbar">
          <div className="pane-title-group">
            {hostNavigation.leading !== undefined && <span className="pane-topbar-nav-leading shrink-0">{hostNavigation.leading}</span>}
            <span className="pane-title">{t('composer.standby.newTopic')}</span>
            {standbyReady && draft.conversationId === undefined && (
              <span className="pane-cwd-subtitle"><span className="env-subtitle-full">{t('composer.standby.introHint')}</span></span>
            )}
          </div>
          {personal || hostNavigation.trailing !== undefined || (!isSplit && hostTopbarTrailing != null) ? (
            <div className="pane-actions">
              {personal && <ChangesButton />}
              {hostNavigation.trailing}
              {!isSplit && hostTopbarTrailing}
            </div>
          ) : null}
        </header>
      )}
      <div className="agent-standby-body">
        {occupied ? (
          <div className="timeline-empty-state">
            <Button size="sm" onClick={() => openTarget(occupied, { split: isSplit })}>{t('composer.standby.focusDraft')}</Button>
          </div>
        ) : otherEditor ? (
          <div className="timeline-empty-state">
            <Button size="sm" onClick={() => {
              const reveal = () => {
                if (isSplit && otherEditor.panel === 'primary') collapseRightStage()
                setFocusedPanel(otherEditor.panel)
              }
              if (otherEditor.embedded) { flushSync(reveal); otherEditor.focus() }
              else openStandbyWithFocus({ panel: otherEditor.panel, ...target }, reveal)
            }}>
              {t(!embedded && otherEditor.panel === 'primary' ? 'shell.pane.main' : 'composer.standby.focusDraft')}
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
            {!embedded && (
              <div className="agent-standby-hero">
                <h1 className="agent-standby-heading">
                  {projectName ? t('composer.standby.projectHeading', { name: projectName }) : t('composer.standby.heading')}
                </h1>
                {pinnedStarters.length > 0 && (
                  <StarterPromptList starters={pinnedStarters} disabled={draft.sending} className="agent-standby-starters" onSelect={draftActions.applyPinnedStarter} />
                )}
              </div>
            )}
            <div className="agent-standby-intro">
              {standbyReady && (!purpose || purpose.changeProject) && <PluginSlot name={COMPOSER_SCOPE_SLOT} ownerPluginId="builtin:composer" mode="single"
                scopeTarget={standbyScopeTarget} slotProps={{
                  profileId, draftScope: scope, setDraftScope, carryDraft, disabled: configLocked || commands.runningCommand !== null,
                  editorFocused: topicSlot ? editorFocused : undefined, onReturnFocus: focus,
                } satisfies ComposerScopePickerSlotProps} />}
              <StandbyProfilePicker
                profileId={profileId}
                label={label}
                options={standbyProfileOptions}
                canSwitch={standbyReady && profileCandidates.length > 1 && !configLocked}
                panel={panel}
                onSelectProfile={switchProfile}
                onReturnFocus={returnFocusToTextarea}
                onFallbackFocusComposer={focus}
                editorFocused={topicSlot ? editorFocused : undefined}
              />
              {!action?.inheritedEnvironment && <StandbyEnvBar key={draftKey} compact={!multiple && !draft.envCustomized && !defaultEnv.cwd} draftKey={draftKey} draft={draft} defaultEnv={defaultEnv} disabled={configLocked} onResetToDefault={resetEnvToDefault} />}
            </div>
            {envError && <div className="agent-standby-env-error" role="alert">{envError}</div>}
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
              historyId={historyId}
              action={action}
              draftScope={scope}
              setDraftScope={purpose ? undefined : setDraftScope}
              carryDraft={carryDraft}
              draftKey={draftKey}
              draft={draft}
              profile={profile}
              modelDefaults={modelDefaults}
              effectiveModel={effectiveModel}
              defaultEnv={defaultEnv}
              envError={envError}
              anchoredConversation={anchoredConversation}
              standbyScopeTarget={standbyScopeTarget}
              commands={commands}
              draftActions={draftActions}
              slashPluginCommands={slashPluginCommands}
              isSplit={isSplit}
              textareaRef={textareaRef}
              templateHandleRef={templateHandleRef}
              onSend={submitDraft}
            />
          </ComposerCommandContext.Provider>
        ) : null}
      </div>
    </div>
  )
}
