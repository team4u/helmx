import type { HelmxStoreValue } from '../../lib/types.js'
import { previewIntent, type PreviewModifiers } from '../../lib/preview-model.js'
/**
 * Consolidated standby hooks and helpers: focus discipline, plugin slash commands,
 * send path, draft actions, profile/env navigation, and attachment items.
 * Pure .ts module (Fast Refresh safe).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { isPluginSummaryActive, type ComposerToolbarSlotProps, type DraftScope, type HelmxLocale } from '@helmx/protocol/browser'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { useStableCallback } from '../../lib/use-stable-callback.js'
import { isElementVisibleInDocument, useIsomorphicLayoutEffect, useScreenTabHost } from '@helmx/ui'
import { createComposerCommandRegistry, nodeIssue, type ComposerCommandInvokeMeta } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { conversationsApi } from '../../lib/api.js'
import { selectHostNodes } from '../../lib/store/zustand-state.js'
import { collectEnabledPluginIds, isHumanSelectableProfile } from '../../shell/conversation-status-model.js'
import { matchPluginSlash, type QualifiedCommand } from '../../lib/commands-model.js'
import { resolveVisiblePanel } from '../../lib/panel-focus.js'
import { errorText } from '../../lib/error-text.js'
import { defaultDraftScope, draftGroup } from '../../lib/conversation-directory.js'
import { useActiveModal, useHelmxExternalStore, useLocationTargets, useStoreActions } from '../../lib/store-context.js'
import type { HelmxStoreActions } from '../../lib/store/types.js'
import { agentSlot, agentStandbyTarget, type AgentTarget } from '../../lib/target-path-model.js'
import { isInlineRightStageViewport, isSameResolvedTarget } from '../../lib/types.js'
import { useIsMobileViewport } from '../../lib/use-media-query.js'
import { newTopicPreset } from '../../shell/contextual-new-topic.js'
import { openNewTopic, settleTopicTab } from '../../shell/new-topic-navigation.js'
import { recordLastCreatedProfile } from '../../profiles/last-created-profile.js'
import type { AgentStandbyPaneProps } from '../AgentStandbyPane.js'
import type { ComposerAttachmentItem } from '../ComposerInputShell.js'
import { useComposerPrompts } from '../composer-shell-props.js'
import {
  admitStandbyFiles, clearStandbyDraft, currentStandbyDraftEpoch, getStandbyDraft, configureTopic,
  isStandbyDraftDirty, topicById, updateStandbyDraft, type StandbyDraftState,
} from './standby-drafts.js'
import {
  clearStandbyFocusRequest, getStandbyFocusRequest, shouldAutoFocusStandbyTextarea,
  useStandbyFocusRequest, type StandbyFocusRequest,
} from '../standby-focus.js'
import { conversationDraftScopeKey, standbyDraftScopeKey, useComposerDraftPersistence } from '../composer-persistence.js'
import { standbyWriteScope } from './conversation-draft-scope.js'
import { executeStandbySend, standbyRequestOptions, type StandbySendModelPreflight, type StandbySendResult } from './standby-send.js'
import { standbyManageAction } from './standby-model.js'
import { useFocusComposerShortcut, type FocusComposerShortcutTarget } from '../composer-focus.js'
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
  draftId?: string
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

  useIsomorphicLayoutEffect(() => {
    const el = textareaRef.current
    const id = input.draftId
    if (!id || !el || !standbyReady) return
    const { selection } = getStandbyDraft(id)
    if (selection) {
      el.setSelectionRange(selection.start, selection.end, selection.direction)
      el.scrollTop = selection.scrollTop
    }
    return () => {
      const draft = getStandbyDraft(id)
      if (!draft.text || el.value !== draft.text || !topicById(id)) return
      updateStandbyDraft(id, { selection: { start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection, scrollTop: el.scrollTop } })
    }
  }, [input.draftId, standbyReady, textareaRef])

  const autoFocusedKeyRef = useRef<string | null>(null)
  const focusRequest = useStandbyFocusRequest()
  const slot = input.draftId ?? agentSlot(input)
  const matchingReq = focusRequest && focusRequest.panel === panel && (focusRequest.draftId ?? agentSlot(focusRequest)) === slot ? focusRequest : null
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
      const live = raw && raw.panel === panel && (raw.draftId ?? agentSlot(raw)) === slot && raw.seq !== consumedSeqRef.current ? raw : null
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
      if (!preset || draft.conversationId !== undefined) { updateStandbyDraft(draftKey, change); return }
      const { model, thinkingLevel, nextTurnModel, nextTurnThinkingLevel } = draft
      const templateModelRollback = draft.templateModelRollback ?? { model, thinkingLevel, nextTurnModel, nextTurnThinkingLevel }
      const override = preset.modelScope === 'session'
        ? { model: preset.model, thinkingLevel: preset.thinkingLevel, nextTurnModel: undefined, nextTurnThinkingLevel: undefined }
        : { nextTurnModel: preset.model, nextTurnThinkingLevel: preset.thinkingLevel }
      updateStandbyDraft(draftKey, { ...change, ...override, templateModelRollback })
      return true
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
  modelPreflight?: StandbySendModelPreflight
  isSplit?: boolean
  embedded?: boolean
  paneRef?: RefObject<HTMLDivElement | null>
  commandPendingRef: RefObject<boolean>
  executeStandbyPluginCommand: (cmd: QualifiedCommand, mode: 'token' | 'clear', invokeMeta?: ComposerCommandInvokeMeta) => void
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  pushNotice: HelmxStoreActions['pushNotice']
  t: WebMessageTranslator
}) {
  const { draftKey, target, modelPreflight, isSplit, embedded, paneRef, purpose, commandPendingRef, executeStandbyPluginCommand, slashPluginCommands, pushNotice, t } = input
  const { openTarget } = useStoreActions()
  const draftPersistence = useComposerDraftPersistence()
  const store = useHelmxExternalStore()
  const uiState = store?.uiState
  const scopeKey = standbyDraftScopeKey(draftKey)
  const { active } = useScreenTabHost()
  const [lastSent, setLastSent] = useState<{ slot: string; id: number }>()
  const generation = useRef(0)
  const mounted = useRef(false)
  useIsomorphicLayoutEffect(() => {
    mounted.current = true
    // A hidden Activity can reappear with the same target before the request settles.
    return () => { mounted.current = false; generation.current += 1 }
  }, [active, draftKey, embedded, isSplit])

  const send = (): Promise<StandbySendResult> => {
    const origin = store?.getNavSlice()
    const started = generation.current
    const viewingPanel = () => {
      if (!store || !origin) return null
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
    const recordInputHistory = draftPersistence.captureInputHistory()
    const source = purpose ? target : { ...target, draftId: draftKey }
    const scope = target.draftScope ?? (store ? defaultDraftScope(store.getGroupedUi().sidebarItems, store.getPluginDoc) : undefined)
    const project = scope && store ? draftGroup(scope, store.getGroupedUi().sidebarItems, store.getPluginDoc) : undefined
    return executeStandbySend({ panel: isSplit ? 'split' : 'primary', ...source, purpose: purpose?.key }, {
      action: purpose?.action,
      defaultScope: scope,
      assertTarget: nodeId => {
        const current = store?.getProfilesSlice().profiles.find(p => p.id === target.profileId)
        if (!scope && store?.getGroupedUi().sidebarItems.some(item => item.spec.conversationGroups?.membershipField)) throw new Error(t('shell.scope.loadFailed'))
        if (!store || !current) throw new Error(t('composer.standby.profileMissing', { profileId: target.profileId }))
        if (!isHumanSelectableProfile(current, collectEnabledPluginIds(store.getPlugins()))) throw new Error(t('composer.standby.notHumanSelectable'))
        if (nodeId && nodeId !== 'local') {
          const issue = nodeIssue(selectHostNodes(store.getState()), nodeId, (en, zh) => store.getLocale() === 'zh-CN' ? zh : en)
          if (issue) throw new Error(issue)
        }
      },
      isProviderActive: id => !!store?.getPlugins().some(p => p.id === id && isPluginSummaryActive(p)),
      isPluginId: id => !!store?.getPlugins().some(p => p.id === id),
      isScopeAvailable: scope => {
        if (!store?.getPlugins().some(p => p.id === scope.pluginId && isPluginSummaryActive(p))) return false
        const items = store.getGroupedUi().sidebarItems
        const group = draftGroup(scope, items, store.getPluginDoc)
        return !!group && !group.archived
      },
      create: init => conversationsApi.create(init, standbyRequestOptions(draftKey, init)),
      patchThinkingLevel: (id, thinkingLevel) => conversationsApi.patch(id, {
        thinkingLevel: thinkingLevel || null, ...(scope && { expectedScope: standbyWriteScope(store, scope) }),
      }),
      upload: (id, file) => conversationsApi.uploadArtifact(id, file, standbyWriteScope(store, scope)),
      verify: (id, payload) => conversationsApi.submitInput(id, payload, { ...standbyRequestOptions(draftKey, payload), verifyOnly: true }),
      submit: (id, payload) => conversationsApi.submitInput(id, payload, standbyRequestOptions(draftKey, payload)),
      notifyError: (title, err, conversationId) => pushNotice({ type: 'notification', level: 'error', title, body: errorText(err), ...(conversationId !== undefined ? { target: { kind: 'conversation', conversationId } } : {}) }),
      notifySentInBackground: (conversationId) => pushNotice({ type: 'notification', level: 'info', title: t('composer.standby.sentInBackgroundTitle'), body: t('composer.standby.sentInBackgroundBody', { id: conversationId }), target: { kind: 'conversation', conversationId } }),
      settleTopic: !purpose && !embedded ? id => !!store && settleTopicTab(store, source, id) : undefined,
      navigateToConversation: purpose?.isDialogOpen ? purpose.onAccepted : (conversationId) => openTarget({ kind: 'conversation', conversationId }, {
        tabMode: 'pinned', ...(viewingPanel() === 'split' && { split: true }),
        ...(embedded ? { history: 'push' } : { history: 'replace', replaceTarget: target }),
      }),
      isStillViewing: purpose?.isDialogOpen ?? (() => viewingPanel() !== null),
      onCreated: uiState && ((createdProfileId) => {
        recordLastCreatedProfile(uiState, createdProfileId)
      }),
      discardIfClosed: () => {
        if (!purpose?.isDialogOpen || purpose.isDialogOpen()) return
        clearStandbyDraft(draftKey)
        uiState?.evictScope(scopeKey)
      },
      onSubmitted: ({ conversationId, text, references }) => {
        if (purpose?.isDialogOpen && !purpose.isDialogOpen()) uiState?.evictScope(scopeKey)
        else if (purpose) {
          const current = getStandbyDraft(draftKey)
          if (current.text || current.references.length) {
            if (!current.uneditedPrefill && !current.templateSession) draftPersistence.writeSavedDraft(scopeKey, current)
          } else draftPersistence.clearSavedDraft(scopeKey)
        }
        recordInputHistory(purpose && !purpose.action ? scopeKey : conversationDraftScopeKey(conversationId), text, references)
        if (embedded && !purpose && mounted.current) setLastSent({ slot: agentSlot(target), id: conversationId })
        if (!purpose?.isDialogOpen) purpose?.onAccepted(conversationId)
      },
    }, t, project, modelPreflight)
  }

  const submitDraft = useStableCallback(() => {
    const rec = getStandbyDraft(draftKey)
    if (!mounted.current || !active || commandPendingRef.current || rec.sending) return
    // A retry must not run a newly typed slash command instead of verifying the previous write.
    if (purpose?.action || rec.pendingRequest) { void send(); return }
    const matched = matchPluginSlash(rec.text.trim(), slashPluginCommands)
    if (matched) { executeStandbyPluginCommand(matched.cmd, 'clear', { ...(matched.args ? { args: matched.args } : {}), source: 'slash' }); return }
    const action = standbyManageAction(rec.text)
    if (action) {
      if (action.kind === 'clear-draft') {
        clearStandbyDraft(draftKey, store)
        if (purpose) draftPersistence.clearSavedDraft(scopeKey)
        pushNotice({ type: 'notification', level: 'info', title: t('composer.standby.newDraftStartedTitle'), body: t('composer.standby.newDraftStartedBody') })
      } else {
        pushNotice({ type: 'notification', level: 'warning', title: t('composer.standby.needsConversationTitle', { command: action.command }), body: t('composer.standby.needsConversationBody') })
      }
      return
    }
    void send()
  })

  return { submitDraft, historyId: embedded && lastSent?.slot === agentSlot(target) ? lastSent.id : undefined }
}

// ---- Profile / Env Navigation ----
export interface StandbyProfileNavigation {
  readonly resetEnvToDefault: () => void
  readonly switchProfile: (nextProfileId: string, closePicker?: () => void) => void
  readonly setDraftScope: NonNullable<ComposerToolbarSlotProps['setDraftScope']>
  readonly carryDraft?: ComposerToolbarSlotProps['carryDraft']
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
  const draft = getStandbyDraft(draftKey)
  const locked = () => {
    const current = getStandbyDraft(draftKey)
    return current.sending || current.conversationId !== undefined || !!current.pendingRequest
  }
  const change = (next: AgentTarget, closePicker?: () => void) => {
    if (locked()) return
    if (purpose) {
      updateStandbyDraft(draftKey, { envCustomized: false, envNodeId: undefined, envCwd: undefined })
      closePicker?.()
      purpose.select(next)
      return
    }
    const updated = configureTopic(draftKey, next, store)
    if (!updated) {
      closePicker?.()
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.standby.targetOccupied') })
      return
    }
    openNewTopic({ target: updated, panel, openTarget, store }, {
      onNavigate: () => { store?.updateTopicTargets(updated); closePicker?.() },
      navigation: embedded ? { history: 'push', tabMode: 'pinned' } : { history: 'replace', replaceTarget: target },
    })
  }
  const setDraftScope: StandbyProfileNavigation['setDraftScope'] = (scope, environment) => {
    if (!scope || locked()) return
    const currentScope = draftScope ?? (store && defaultDraftScope(store.getGroupedUi().sidebarItems, store.getPluginDoc))
    if (scope.pluginId === currentScope?.pluginId && scope.id === currentScope.id) {
      change(agentStandbyTarget(profileId, scope, environment))
      return
    }
    const next = store && newTopicPreset(store, { draftScope: scope, ...environment })
    if (next?.kind === 'agent' && purpose?.changeProject) return purpose.changeProject(next)
    if (!next || purpose) {
      pushNotice({ type: 'notification', level: 'error', title: t('shell.scope.loadFailed') })
      return
    }
    openNewTopic({ target: next, panel, openTarget, store })
  }
  const switchProfile: StandbyProfileNavigation['switchProfile'] = (id, close) => {
    if (id === profileId) { close?.(); return }
    const env = draft.envCustomized ? { nodeId: draft.envNodeId, cwd: draft.envCwd } : target
    change(agentStandbyTarget(id, draftScope, env), close)
  }
  const blocked = !!(draft.inputMeta || draft.uploaded.length || draft.references.length)
  const move: StandbyProfileNavigation['setDraftScope'] = (scope, environment) => {
    const current = getStandbyDraft(draftKey)
    const group = store && scope && draftGroup(scope, store.getGroupedUi().sidebarItems, store.getPluginDoc)
    if (!group || group.archived || locked() || blocked || current !== draft || topicById(draftKey)?.draftScope?.id !== draftScope?.id ||
      group.nodeId !== environment?.nodeId || group.cwd !== environment?.cwd) {
      pushNotice({ type: 'notification', level: 'warning', title: t('shell.scope.loadFailed') })
      return
    }
    change(agentStandbyTarget(profileId, scope))
  }
  return {
    resetEnvToDefault: () => change(agentStandbyTarget(profileId, draftScope)), switchProfile, setDraftScope,
    carryDraft: !purpose && isStandbyDraftDirty(draftKey) ? { blocked, move, files: draft.localFiles.length, references: draft.references.length } : undefined,
  }
}
