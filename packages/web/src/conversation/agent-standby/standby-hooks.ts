import type { HelmxStoreValue } from '../../lib/types.js'
import { previewIntent, type PreviewModifiers } from '../../lib/preview-model.js'
/**
 * Consolidated standby hooks and helpers: focus discipline, plugin slash commands,
 * send path, draft actions, profile/env navigation, and attachment items.
 * Pure .ts module (Fast Refresh safe).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { isPluginSummaryActive, type ComposerToolbarSlotProps, type DraftScope, type HelmxLocale, type Profile } from '@helmx/protocol/browser'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { useStableCallback } from '../../lib/use-stable-callback.js'
import { useIsomorphicLayoutEffect, useScreenTabHost } from '@helmx/ui'
import { createComposerCommandRegistry, type ComposerCommandInvokeMeta } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { assertAssistantTarget } from '../../assistant/personal.js'
import { conversationsApi } from '../../lib/api.js'
import { matchPluginSlash, type QualifiedCommand } from '../../lib/commands-model.js'
import { resolveVisiblePanel } from '../../lib/panel-focus.js'
import { isElementVisibleInDocument } from '../../lib/dom-visibility.js'
import { errorText } from '../../lib/error-text.js'
import { draftGroup } from '../../lib/conversation-directory.js'
import { useActiveModal, useHelmxExternalStore, useLocationTargets, useStoreActions } from '../../lib/store-context.js'
import type { HelmxStoreActions } from '../../lib/store/types.js'
import { agentSlot, agentStandbyTarget, type AgentTarget } from '../../lib/target-path-model.js'
import { isInlineRightStageViewport, isSameResolvedTarget } from '../../lib/types.js'
import { useIsMobileViewport } from '../../lib/use-media-query.js'
import { openNewTopic } from '../../shell/new-topic-navigation.js'
import { recordLastCreatedProfile } from '../../profiles/last-created-profile.js'
import type { AgentStandbyPaneProps } from '../AgentStandbyPane.js'
import type { ComposerAttachmentItem } from '../ComposerInputShell.js'
import { useComposerPrompts } from '../composer-shell-props.js'
import {
  PERSONAL_DRAFT_PURPOSE,
  admitStandbyFiles,
  clearStandbyDraft,
  clearStandbyFocusRequest,
  conversationDraftScopeKey,
  currentStandbyDraftEpoch,
  executeStandbySend,
  getStandbyDraft,
  getStandbyFocusRequest,
  resetEnvStandbyDraft,
  shouldAutoFocusStandbyTextarea,
  standbyDraftKey,
  standbyDraftScopeKey,
  standbyManageAction,
  transferStandbyDraftOnProfileSwitch,
  updateStandbyDraft,
  useComposerDraftPersistence,
  useFocusComposerShortcut,
  useStandbyFocusRequest,
  type FocusComposerShortcutTarget,
  type StandbyDraftState,
  type StandbyFocusRequest,
  type StandbyModelDefaultEnv,
  type StandbySendModelPreflight,
  type StandbySendResult,
} from '../conversation-stores.js'
import { commandEdit, dispatchPluginSlashCommand, useCommandMenu } from '../plugin-command-exec.js'
import type { PromptTemplateModelPreset } from '../prompt-templates-model.js'

// ---- Attachment chips ----
export function buildStandbyAttachmentItems(
  draft: StandbyDraftState,
  draftKey: string,
  busy: boolean,
  t: WebMessageTranslator,
  previewUrls?: ReadonlyMap<string, string>,
  openArtifactPreview?: HelmxStoreValue['openArtifactPreview'],
): ComposerAttachmentItem[] {
  return [
    ...draft.localFiles.map((att): ComposerAttachmentItem => ({
      key: att.key,
      name: att.name,
      size: att.size,
      icon: 'file',
      previewUrl: previewUrls?.get(att.key),
      badge: { label: t('composer.standby.attachmentPending'), tone: 'neutral', className: 'agent-standby-attachment-state' },
      removeDisabled: busy,
      onRemove: () => updateStandbyDraft(draftKey, { localFiles: getStandbyDraft(draftKey).localFiles.filter(i => i.key !== att.key) }),
    })),
    ...draft.uploaded.map((att): ComposerAttachmentItem => ({
      key: att.artifactId,
      name: att.name,
      size: att.size,
      icon: 'paperclip',
      ...(openArtifactPreview && draft.conversationId !== undefined ? { onPreview: (event: PreviewModifiers) => openArtifactPreview({ artifactId: att.artifactId, conversationId: draft.conversationId, siblings: draft.uploaded.map((a) => a.artifactId), ...previewIntent(event) }) } : {}),
      badge: { label: t('composer.standby.attachmentUploaded'), tone: 'ok', className: 'agent-standby-attachment-state' },
      removeDisabled: busy,
      onRemove: () => updateStandbyDraft(draftKey, { uploaded: getStandbyDraft(draftKey).uploaded.filter(i => i.artifactId !== att.artifactId) }),
    })),
  ]
}

// ---- Focus discipline ----
export interface StandbyFocusInput {
  panel: 'primary' | 'split'
  profileId: string
  draftScope?: DraftScope
  embedded?: boolean
  standbyIdentity: string
  standbyReady: boolean
  assetsLoaded: boolean
  humanSelectable: boolean
  sending: boolean
  textareaRef: RefObject<HTMLTextAreaElement | null>
  templateComposerRef?: RefObject<FocusComposerShortcutTarget | null>
  paneRef: RefObject<HTMLDivElement | null>
}

export function useStandbyFocus(input: StandbyFocusInput): void {
  const { panel, embedded, standbyIdentity, standbyReady, assetsLoaded, humanSelectable, sending, textareaRef, templateComposerRef, paneRef } = input
  const { focusedPanel, rightOpen, rightMaximized } = useLocationTargets()
  const activeModal = useActiveModal()
  const rightOverlayOpen = rightOpen && !isInlineRightStageViewport()
  const isMobile = useIsMobileViewport()

  const { active } = useScreenTabHost()
  useFocusComposerShortcut({ textareaRef, templateComposerRef, panel, staged: !embedded || (active && standbyReady && !sending) })

  const autoFocusedKeyRef = useRef<string | null>(null)
  const focusRequest = useStandbyFocusRequest()
  const slot = agentSlot(input)
  const matchingReq = focusRequest && focusRequest.panel === panel && agentSlot(focusRequest) === slot ? focusRequest : null
  const matchingSeq = matchingReq?.seq ?? null
  const consumedSeqRef = useRef<number | null>(null)
  const tryFocus = useStableCallback((req: StandbyFocusRequest | null): boolean => {
    const el = textareaRef.current
    const ctx = { panel, focusedPanel, rightOpen, rightMaximized, rightOverlayOpen, activeModal, isMobile, sending }
    if (!el || !el.isConnected || el.disabled || ctx.sending) return false
    if (!shouldAutoFocusStandbyTextarea({ ...ctx, explicitFocus: req !== null && req.explicit, textarea: el, paneEl: paneRef.current })) return false
    el.focus({ preventScroll: true })
    if (typeof document !== 'undefined' && document.activeElement !== el) return false
    if (req?.caret !== undefined) {
      const caret = req.caret === 'end' ? el.value.length : 0
      el.setSelectionRange(caret, caret)
    }
    autoFocusedKeyRef.current = standbyIdentity
    if (req !== null) { consumedSeqRef.current = req.seq; clearStandbyFocusRequest(req.seq) }
    return true
  })

  useIsomorphicLayoutEffect(() => {
    if (embedded || !matchingReq || matchingReq.seq === consumedSeqRef.current) return
    if (!standbyReady) {
      if (assetsLoaded && !humanSelectable) clearStandbyFocusRequest(matchingReq.seq)
      return
    }
    tryFocus(matchingReq)
  }, [embedded, standbyIdentity, standbyReady, assetsLoaded, humanSelectable, focusedPanel, rightOpen, rightMaximized, activeModal, rightOverlayOpen, matchingSeq, tryFocus])

  useEffect(() => {
    if (embedded || !standbyReady) return
    if ((!matchingReq || matchingReq.seq === consumedSeqRef.current) && autoFocusedKeyRef.current === standbyIdentity) return
    const run = (): void => {
      const raw = getStandbyFocusRequest()
      const live = raw && raw.panel === panel && agentSlot(raw) === slot && raw.seq !== consumedSeqRef.current ? raw : null
      if (!live && autoFocusedKeyRef.current === standbyIdentity) return
      tryFocus(live)
    }
    if (typeof requestAnimationFrame !== 'function') { run(); return }
    const rafId = requestAnimationFrame(run)
    return () => cancelAnimationFrame(rafId)
  }, [embedded, standbyIdentity, standbyReady, focusedPanel, rightOpen, rightMaximized, activeModal, rightOverlayOpen, matchingSeq, panel, slot, tryFocus])
}

// ---- Draft actions ----
export type StandbyDraftActions = ReturnType<typeof useStandbyDraftActions>

export function useStandbyDraftActions(input: {
  draftKey: string
  textareaRef: RefObject<HTMLTextAreaElement | null>
  pushNotice: HelmxStoreActions['pushNotice']
  t: WebMessageTranslator
  canAutoSend?: () => boolean
  onAutoSend?: () => void
}) {
  const { draftKey, textareaRef, pushNotice, t, canAutoSend, onAutoSend } = input

  const addFiles = useCallback((files: ReadonlyArray<File>) => {
    if (files.length === 0 || getStandbyDraft(draftKey).sending) return
    const { draft: patch, rejected } = admitStandbyFiles(getStandbyDraft(draftKey), files, t)
    updateStandbyDraft(draftKey, patch)
    for (const item of rejected) {
      pushNotice({ type: 'notification', level: 'error', title: t('composer.standby.attachmentRejectedTitle', { name: item.file.name || t('composer.standby.unnamedFile') }), body: item.reason })
    }
  }, [draftKey, pushNotice, t])

  const { applyStarter, applySlashTemplate } = useComposerPrompts({
    textareaRef, deferFocus: true,
    read() {
      const draft = getStandbyDraft(draftKey)
      return draft.sending ? undefined : draft
    },
    warn: reason => pushNotice({ type: 'notification', level: 'warning', title: t(reason) }),
    apply(change, preset) {
      const draft = getStandbyDraft(draftKey)
      if (!preset || draft.conversationId !== undefined) return updateStandbyDraft(draftKey, change)
      const { model, thinkingLevel, nextTurnModel, nextTurnThinkingLevel } = draft
      const templateModelRollback = draft.templateModelRollback ?? { model, thinkingLevel, nextTurnModel, nextTurnThinkingLevel }
      const override = preset.modelScope === 'session'
        ? { model: preset.model, thinkingLevel: preset.thinkingLevel, nextTurnModel: undefined, nextTurnThinkingLevel: undefined }
        : { nextTurnModel: preset.model, nextTurnThinkingLevel: preset.thinkingLevel }
      updateStandbyDraft(draftKey, { ...change, ...override, templateModelRollback })
    },
    autoSend() {
      if (!onAutoSend || canAutoSend?.() === false) return false
      onAutoSend()
      return true
    },
  })

  const applyPinnedStarter = useCallback((prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => {
    applyStarter(prompt, preset, { onlyIfEmpty: true, ...(options?.autoSend ? { autoSend: true } : {}) })
  }, [applyStarter])

  return { addFiles, applyStarter, applyPinnedStarter, applySlashTemplate }
}

// ---- Plugin commands ----
export type StandbyPluginCommands = ReturnType<typeof useStandbyPluginCommands>

export function useStandbyPluginCommands(input: {
  draftKey: string
  textareaRef: RefObject<HTMLTextAreaElement | null>
  invokePluginAction: HelmxStoreActions['invokePluginAction']
  pushNotice: HelmxStoreActions['pushNotice']
  locale: HelmxLocale
  t: WebMessageTranslator
}) {
  const { draftKey, textareaRef, invokePluginAction, pushNotice, locale, t } = input
  const [commandRegistry] = useState(() => createComposerCommandRegistry())
  const commandRegistryVersion = useSyncExternalStore(commandRegistry.subscribe, commandRegistry.getVersion, commandRegistry.getVersion)
  const command = useMemo(() => {
    const store = createStore<QualifiedCommand | null>(() => null)
    return { store, generation: 0, mounted: false, get current() { return store.getState() !== null } }
  }, [draftKey])
  const runningCommand = useStore(command.store)
  useIsomorphicLayoutEffect(() => {
    command.mounted = true
    return () => { command.mounted = false }
  }, [command])

  const executeStandbyPluginCommand = useStableCallback(
    (cmd: QualifiedCommand, mode: 'token' | 'clear' | 'none', invokeMeta?: ComposerCommandInvokeMeta) => {
      const rec = getStandbyDraft(draftKey)
      if (command.current || rec.sending) return
      const gen = ++command.generation
      const epoch = currentStandbyDraftEpoch()
      const edit = commandEdit(mode, textareaRef, () => getStandbyDraft(draftKey),
        patch => updateStandbyDraft(draftKey, patch), before => updateStandbyDraft(draftKey, { text: before.text }),
        () => command.mounted && epoch === currentStandbyDraftEpoch() && gen === command.generation)
      void dispatchPluginSlashCommand({
        cmd,
        generation: gen,
        isCurrentGeneration: (g) => g === command.generation,
        commandRegistry,
        ...(rec.conversationId !== undefined ? { conversationId: rec.conversationId, noticeTarget: { kind: 'conversation' as const, conversationId: rec.conversationId } } : {}),
        invokePluginAction,
        pushNotice,
        locale,
        t,
        ...(invokeMeta !== undefined ? { invokeMeta } : {}),
        ...edit,
        setPending: (_, value) => command.store.setState(value, true),
      }).catch(() => {})
    },
  )

  const menuCommands = useCommandMenu(executeStandbyPluginCommand)
  return { commandRegistry, commandRegistryVersion, runningCommand, commandPendingRef: command, executeStandbyPluginCommand, ...menuCommands }
}

// ---- Send ----
export type StandbySendActions = ReturnType<typeof useStandbySend>

export function useStandbySend(input: {
  purpose?: AgentStandbyPaneProps['purpose']
  draftKey: string
  target: AgentTarget
  modelDefaultEnv?: StandbyModelDefaultEnv
  modelPreflight?: StandbySendModelPreflight
  profile?: Pick<Profile, 'nodeId' | 'cwd'>
  isSplit?: boolean
  embedded?: boolean
  paneRef?: RefObject<HTMLDivElement | null>
  commandPendingRef: RefObject<boolean>
  executeStandbyPluginCommand: (cmd: QualifiedCommand, mode: 'token' | 'clear', invokeMeta?: ComposerCommandInvokeMeta) => void
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  pushNotice: HelmxStoreActions['pushNotice']
  t: WebMessageTranslator
}) {
  const { draftKey, target, modelDefaultEnv, modelPreflight, profile, isSplit, embedded, paneRef, purpose, commandPendingRef, executeStandbyPluginCommand, slashPluginCommands, pushNotice, t } = input
  const { openTarget } = useStoreActions()
  const draftPersistence = useComposerDraftPersistence()
  const store = useHelmxExternalStore()
  const uiState = store?.uiState
  const scopeKey = standbyDraftScopeKey(draftKey)
  const { active } = useScreenTabHost()
  const generation = useRef(0)
  useIsomorphicLayoutEffect(() => {
    // A hidden Activity can reappear with the same target before the request settles.
    return () => { generation.current += 1 }
  }, [active, draftKey, embedded, isSplit])

  const send = (): Promise<StandbySendResult> => {
    const origin = store?.getNavSlice()
    const personal = purpose?.key === PERSONAL_DRAFT_PURPOSE && !target.draftScope
    const source = personal ? { kind: 'assistant' } as const : target
    const started = generation.current
    const viewingPanel = () => {
      if (!store || !origin) return null
      if (personal) {
        const nav = store.getNavSlice()
        if (nav.primaryTarget.kind === 'assistant') return 'primary'
        if (nav.rightTarget?.kind === 'assistant') return 'split'
        return null
      }
      if (embedded) {
        const nav = store.getNavSlice()
        if (!active || generation.current !== started || !isSameResolvedTarget(origin.primaryTarget, nav.primaryTarget)) return null
        if (!isElementVisibleInDocument(paneRef?.current ?? null, { checkInert: true, checkVisibilityStyle: true })) return null
        const rightFocused = resolveVisiblePanel(nav) === 'split'
        if (isSplit) return rightFocused && isSameResolvedTarget(origin.rightTarget, nav.rightTarget) ? 'split' : null
        return rightFocused ? null : 'primary'
      }
      // While create/upload is pending, a scoped editor may have moved to the other panel.
      if ((!isSplit || target.draftScope) && isSameResolvedTarget(store.getPrimaryTarget(), target)) return 'primary'
      if ((isSplit || target.draftScope) && isSameResolvedTarget(store.getRightTarget(), target)) return 'split'
      return null
    }
    return executeStandbySend({ panel: isSplit ? 'split' : 'primary', ...target, purpose: purpose?.key }, {
      action: purpose?.action,
      assertIndependent: id => assertAssistantTarget(store, id, t),
      isProviderActive: id => !!store?.getPlugins().some(p => p.id === id && isPluginSummaryActive(p)),
      isScopeAvailable: scope => {
        if (!store?.getPlugins().some(p => p.id === scope.pluginId && isPluginSummaryActive(p))) return false
        const items = store.getGroupedUi().sidebarItems
        const group = draftGroup(scope, items, store.getPluginDoc)
        return !!group && !group.archived
      },
      create: (init) => conversationsApi.create(init),
      patchThinkingLevel: (id, thinkingLevel) => conversationsApi.patch(id, { thinkingLevel: thinkingLevel || null }).then(() => undefined),
      upload: (id, file) => conversationsApi.uploadArtifact(id, file),
      submit: async (id, payload) => {
        const result = await conversationsApi.submitInput(id, payload)
        if (purpose && result.status !== 'accepted' && result.status !== 'completed') throw new Error(t('composer.standby.inputHandled'))
      },
      notifyError: (title, err, conversationId) => pushNotice({ type: 'notification', level: 'error', title, body: errorText(err), ...(conversationId !== undefined ? { target: { kind: 'conversation', conversationId } } : {}) }),
      notifySentInBackground: (conversationId) => pushNotice({ type: 'notification', level: 'info', title: t('composer.standby.sentInBackgroundTitle'), body: t('composer.standby.sentInBackgroundBody', { id: conversationId }), target: { kind: 'conversation', conversationId } }),
      navigateToConversation: purpose?.isDialogOpen ? purpose.onAccepted : (conversationId) => openTarget({ kind: 'conversation', conversationId }, {
        tabMode: 'pinned', ...(viewingPanel() === 'split' && { split: true }),
        ...(embedded ? { history: 'push' } : { history: 'replace', replaceTarget: source }),
      }),
      isStillViewing: purpose?.isDialogOpen ?? (() => viewingPanel() !== null),
      onCreated: uiState && ((createdProfileId) => recordLastCreatedProfile(uiState, createdProfileId)),
      onSubmitted: ({ conversationId, text, references }) => {
        const current = getStandbyDraft(draftKey)
        if (current.text || current.references.length) {
          if (!current.uneditedPrefill && !current.templateSession) draftPersistence.writeSavedDraft(scopeKey, current)
        } else draftPersistence.clearSavedDraft(scopeKey)
        draftPersistence.recordInputHistory(purpose?.action ? conversationDraftScopeKey(conversationId) : scopeKey, text, references)
        if (!purpose?.isDialogOpen) purpose?.onAccepted(conversationId)
      },
    }, t, modelDefaultEnv, modelPreflight, profile).finally(() => {
      // A send owns the draft until settlement, even if the source tab is closed.
      if (purpose?.isDialogOpen && !purpose.isDialogOpen()) {
        clearStandbyDraft(draftKey)
        uiState?.evictScope(scopeKey)
      }
    })
  }

  const submitDraft = useStableCallback(() => {
    const rec = getStandbyDraft(draftKey)
    if (commandPendingRef.current || rec.sending) return
    // Quoted commands in a task or question are user content, never local commands.
    if (purpose?.action) { void send(); return }
    const matched = matchPluginSlash(rec.text.trim(), slashPluginCommands)
    if (matched) { executeStandbyPluginCommand(matched.cmd, 'clear', { ...(matched.args ? { args: matched.args } : {}), source: 'slash' }); return }
    const action = standbyManageAction(rec.text)
    if (action) {
      if (action.kind === 'clear-draft') {
        clearStandbyDraft(draftKey)
        draftPersistence.clearSavedDraft(scopeKey)
        pushNotice({ type: 'notification', level: 'info', title: t('composer.standby.newDraftStartedTitle'), body: t('composer.standby.newDraftStartedBody') })
      } else {
        pushNotice({ type: 'notification', level: 'warning', title: t('composer.standby.needsConversationTitle', { command: action.command }), body: t('composer.standby.needsConversationBody') })
      }
      return
    }
    void send()
  })

  return { submitDraft }
}

// ---- Profile / Env Navigation ----
export interface StandbyProfileNavigation {
  readonly resetEnvToDefault: () => void
  readonly switchProfile: (nextProfileId: string, closePicker?: () => void) => void
  readonly setDraftScope: NonNullable<ComposerToolbarSlotProps['setDraftScope']>
}

export function useStandbyProfileNavigation(input: {
  purpose?: AgentStandbyPaneProps['purpose']
  draftKey: string
  panel: 'primary' | 'split'
  target: AgentTarget
  embedded?: boolean
  pushNotice: HelmxStoreActions['pushNotice']
  t: WebMessageTranslator
}): StandbyProfileNavigation {
  const { draftKey, panel, target, embedded, purpose, pushNotice, t } = input
  const { profileId, draftScope } = target
  const { openTarget } = useStoreActions()
  const store = useHelmxExternalStore()
  const persistence = useComposerDraftPersistence()
  const isSplit = panel === 'split'
  const targetPanel = (next: AgentTarget) => isSplit && isSameResolvedTarget(next, store?.getPrimaryTarget() ?? null) ? 'primary' : panel
  const locked = () => {
    const draft = getStandbyDraft(draftKey)
    return draft.sending || draft.conversationId !== undefined
  }

  const setDraftScope: StandbyProfileNavigation['setDraftScope'] = (scope, environment) => {
    if (locked()) return
    // Select the destination draft without carrying text, attachments or metadata across scopes.
    const next = agentStandbyTarget(profileId, scope, environment)
    if (scope && environment && agentSlot(target) === agentSlot(next)) {
      // Choosing a project directory again supersedes a manual edit at that coordinate.
      const key = standbyDraftKey({ panel, ...next })
      const draft = getStandbyDraft(key)
      if (draft.envCustomized && !draft.sending && draft.conversationId === undefined) resetEnvStandbyDraft(key, key)
    }
    openNewTopic({
      target: next, panel, openTarget, t, pushNotice, store,
    })
  }

  const resetEnvToDefault = () => {
    if (locked()) return
    const next: AgentTarget = { kind: 'agent', profileId, ...(draftScope && { draftScope }) }
    const toKey = standbyDraftKey({ panel: targetPanel(next), ...next, purpose: purpose?.key })
    if (toKey === draftKey) { resetEnvStandbyDraft(draftKey, toKey); return }
    if (persistence.readSavedDraft(standbyDraftScopeKey(toKey)) || !resetEnvStandbyDraft(draftKey, toKey)) {
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.standby.defaultEnvHasDraftTitle'), body: t('composer.standby.defaultEnvHasDraftBody') })
    } else persistence.clearSavedDraft(standbyDraftScopeKey(draftKey))
    if (purpose) { purpose.select(next); return }
    if (embedded) openNewTopic({ target: next, panel, openTarget, t, pushNotice, store })
    else openTarget(next, isSplit ? { split: true } : undefined)
  }

  const switchProfile = (nextProfileId: string, closePicker?: () => void) => {
    if (nextProfileId === profileId) { closePicker?.(); return }
    if (locked()) return
    const next: AgentTarget = draftScope ? { ...target, profileId: nextProfileId } : { kind: 'agent', profileId: nextProfileId }
    const destination = { panel: targetPanel(next), ...next }
    const toKey = standbyDraftKey({ ...destination, purpose: purpose?.key })
    const result = persistence.readSavedDraft(standbyDraftScopeKey(toKey)) ? 'target-occupied'
      : transferStandbyDraftOnProfileSwitch(draftKey, toKey, !!draftScope)
    if (result === 'target-occupied') {
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.standby.switchProfileTargetOccupiedTitle'), body: t('composer.standby.switchProfileTargetOccupiedBody') })
    } else if (result === 'moved') persistence.clearSavedDraft(standbyDraftScopeKey(draftKey))
    if (purpose) { closePicker?.(); purpose.select(next); return }
    openNewTopic({ target: next, panel, openTarget, t, pushNotice, store }, {
      onNavigate: closePicker,
      navigation: embedded ? { history: 'push', tabMode: 'pinned' }
        : { history: 'replace', ...(result !== 'target-occupied' && { replaceTarget: target }) },
    })
  }

  return { resetEnvToDefault, switchProfile, setDraftScope }
}
