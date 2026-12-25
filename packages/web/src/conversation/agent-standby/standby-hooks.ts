import type { HelmxStoreValue } from '../../lib/types.js'
import { previewIntent, type PreviewModifiers } from '../../lib/preview-model.js'
/**
 * Consolidated standby hooks and helpers: focus discipline, plugin slash commands,
 * send path, draft actions, profile/env navigation, and attachment items.
 * Pure .ts module (Fast Refresh safe).
 */
import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { isPluginSummaryActive, type ComposerToolbarSlotProps, type DraftScope, type HelmxLocale, type Profile } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect, useScreenTabHost } from '@helmx/ui'
import { createComposerCommandRegistry, type ComposerCommandInvokeMeta, type ComposerCommandRegistry } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { conversationsApi } from '../../lib/api.js'
import { matchPluginSlash, removeTokenBeforeCaret, type QualifiedCommand } from '../../lib/commands-model.js'
import { resolveVisiblePanel } from '../../lib/panel-focus.js'
import { focusedPaneShortcutScope, PaneShortcutContext } from '../../lib/pane-shortcuts.js'
import { isElementVisibleInDocument } from '../../lib/dom-visibility.js'
import { errorText } from '../../lib/error-text.js'
import { draftGroup } from '../../lib/conversation-directory.js'
import { useActiveModal, useHelmxExternalStore, useLocationTargets, useStoreActions } from '../../lib/store-context.js'
import type { HelmxStoreActions } from '../../lib/store/types.js'
import { agentSlot, agentStandbyTarget, type AgentTarget } from '../../lib/target-path-model.js'
import { isInlineRightStageViewport, isSameResolvedTarget } from '../../lib/types.js'
import { useIsMobileViewport } from '../../lib/use-media-query.js'
import { useStableCallback } from '../../lib/use-stable-callback.js'
import { openNewTopic } from '../../shell/new-topic-navigation.js'
import { recordLastCreatedProfile } from '../../profiles/last-created-profile.js'
import type { AgentStandbyPaneProps } from '../AgentStandbyPane.js'
import type { ComposerAttachmentItem } from '../ComposerInputShell.js'
import { resolveSlashTemplateApplication, resolveStarterApplication, type TemplateApplyDecision } from '../composer-model.js'
import {
  admitStandbyFiles,
  clearStandbyDraft,
  clearStandbyFocusRequest,
  currentStandbyDraftEpoch,
  executeStandbySend,
  focusComposerInput,
  focusComposerInputWithCaret,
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
import { dispatchPluginSlashCommand } from '../plugin-command-exec.js'
import type { ApplyStarterOptions, PromptTemplateModelPreset } from '../prompt-templates-model.js'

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
      onRemove: () => updateStandbyDraft(draftKey, { localFiles: draft.localFiles.filter((i) => i.key !== att.key) }),
    })),
    ...draft.uploaded.map((att): ComposerAttachmentItem => ({
      key: att.artifactId,
      name: att.name,
      size: att.size,
      icon: 'paperclip',
      ...(openArtifactPreview && draft.conversationId !== undefined ? { onPreview: (event: PreviewModifiers) => openArtifactPreview({ artifactId: att.artifactId, conversationId: draft.conversationId, siblings: draft.uploaded.map((a) => a.artifactId), ...previewIntent(event) }) } : {}),
      badge: { label: t('composer.standby.attachmentUploaded'), tone: 'ok', className: 'agent-standby-attachment-state' },
      removeDisabled: busy,
      onRemove: () => updateStandbyDraft(draftKey, { uploaded: draft.uploaded.filter((i) => i.artifactId !== att.artifactId) }),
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
  const externalStore = useHelmxExternalStore()
  const paneId = useContext(PaneShortcutContext)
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
  const ctxRef = useRef({ panel, focusedPanel, rightOpen, rightMaximized, rightOverlayOpen, activeModal, isMobile, sending })
  ctxRef.current = { panel, focusedPanel, rightOpen, rightMaximized, rightOverlayOpen, activeModal, isMobile, sending }

  const tryFocus = useCallback((req: StandbyFocusRequest | null): boolean => {
    const el = textareaRef.current
    const ctx = ctxRef.current
    if (!el || !el.isConnected || el.disabled || ctx.sending) return false
    const scope = externalStore === null ? undefined : focusedPaneShortcutScope(externalStore)
    if (scope?.id !== paneId) return false
    const focusContext = scope ? { ...ctx, focusedPanel: 'primary' as const, rightOpen: false, rightMaximized: false, rightOverlayOpen: false } : ctx
    if (!shouldAutoFocusStandbyTextarea({ ...focusContext, explicitFocus: req !== null && req.explicit, textarea: el, paneEl: paneRef.current })) return false
    el.focus({ preventScroll: true })
    if (typeof document !== 'undefined' && document.activeElement !== el) return false
    if (req?.caret !== undefined) {
      const caret = req.caret === 'end' ? el.value.length : 0
      el.setSelectionRange(caret, caret)
    }
    autoFocusedKeyRef.current = standbyIdentity
    if (req !== null) { consumedSeqRef.current = req.seq; clearStandbyFocusRequest(req.seq) }
    return true
  }, [externalStore, paneId, paneRef, standbyIdentity, textareaRef])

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
    const pendingReq = matchingReq && matchingReq.seq !== consumedSeqRef.current ? matchingReq : null
    if (!pendingReq && autoFocusedKeyRef.current === standbyIdentity) return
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
export interface StandbyDraftActions {
  readonly addFiles: (files: ReadonlyArray<File>) => void
  readonly applyStarter: (prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions) => void
  readonly applyPinnedStarter: (prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => void
  readonly applySlashTemplate: (prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => void
}

export function useStandbyDraftActions(input: {
  draftKey: string
  textareaRef: RefObject<HTMLTextAreaElement | null>
  pushNotice: HelmxStoreActions['pushNotice']
  t: WebMessageTranslator
  canAutoSend?: () => boolean
  onAutoSend?: () => void
}): StandbyDraftActions {
  const { draftKey, textareaRef, pushNotice, t, canAutoSend, onAutoSend } = input

  const addFiles = useCallback((files: ReadonlyArray<File>) => {
    if (files.length === 0 || getStandbyDraft(draftKey).sending) return
    const { draft: patch, rejected } = admitStandbyFiles(getStandbyDraft(draftKey), files, t)
    updateStandbyDraft(draftKey, patch)
    for (const item of rejected) {
      pushNotice({ type: 'notification', level: 'error', title: t('composer.standby.attachmentRejectedTitle', { name: item.file.name || t('composer.standby.unnamedFile') }), body: item.reason })
    }
  }, [draftKey, pushNotice, t])

  const applyDecision = useCallback((decision: TemplateApplyDecision, preset: PromptTemplateModelPreset | undefined, anchored: boolean) => {
    if (decision.kind === 'blocked') { pushNotice({ type: 'notification', level: 'warning', title: t(decision.reasonKey) }); return }
    let presetPatch: Partial<StandbyDraftState> = {}
    if (preset && !anchored) {
      const cur = getStandbyDraft(draftKey)
      const rollback = cur.templateModelRollback ?? { model: cur.model, thinkingLevel: cur.thinkingLevel, nextTurnModel: cur.nextTurnModel, nextTurnThinkingLevel: cur.nextTurnThinkingLevel }
      presetPatch = preset.modelScope === 'session'
        ? { model: preset.model, thinkingLevel: preset.thinkingLevel, nextTurnModel: undefined, nextTurnThinkingLevel: undefined, templateModelRollback: rollback }
        : { nextTurnModel: preset.model, nextTurnThinkingLevel: preset.thinkingLevel, templateModelRollback: rollback }
    }
    if (decision.kind === 'template') {
      updateStandbyDraft(draftKey, { templateSession: decision.init.session, text: decision.init.text, ...presetPatch })
      return
    }
    updateStandbyDraft(draftKey, { text: decision.text, templateSession: undefined, ...presetPatch })
    if (decision.shouldAutoSend && onAutoSend && (!canAutoSend || canAutoSend())) { onAutoSend(); return }
    requestAnimationFrame(() => focusComposerInputWithCaret(textareaRef, decision.nextCaret))
  }, [canAutoSend, draftKey, onAutoSend, pushNotice, t, textareaRef])

  const applyStarter = useCallback((prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions) => {
    const rec = getStandbyDraft(draftKey)
    if (rec.sending) return
    applyDecision(resolveStarterApplication(rec.text, rec.templateSession !== undefined, textareaRef.current, prompt, options), preset, rec.conversationId !== undefined)
  }, [applyDecision, draftKey, textareaRef])

  const applyPinnedStarter = useCallback((prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => {
    applyStarter(prompt, preset, { onlyIfEmpty: true, ...(options?.autoSend ? { autoSend: true } : {}) })
  }, [applyStarter])

  const applySlashTemplate = useCallback((prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => {
    const rec = getStandbyDraft(draftKey)
    if (rec.sending) return
    applyDecision(resolveSlashTemplateApplication(rec.text, rec.templateSession !== undefined, textareaRef.current, prompt, options), preset, rec.conversationId !== undefined)
  }, [applyDecision, draftKey, textareaRef])

  return { addFiles, applyStarter, applyPinnedStarter, applySlashTemplate }
}

// ---- Plugin commands ----
export interface StandbyPluginCommands {
  readonly commandRegistry: ComposerCommandRegistry
  readonly commandRegistryVersion: number
  readonly runningCommand: QualifiedCommand | null
  readonly commandPendingRef: RefObject<boolean>
  readonly executeStandbyPluginCommand: (cmd: QualifiedCommand, mode: 'token' | 'clear' | 'none', invokeMeta?: ComposerCommandInvokeMeta) => void
  readonly runPluginCommand: (cmd: QualifiedCommand) => void
  readonly runPluginCommandDirect: (cmd: QualifiedCommand, meta?: ComposerCommandInvokeMeta) => void
}

export function useStandbyPluginCommands(input: {
  draftKey: string
  textareaRef: RefObject<HTMLTextAreaElement | null>
  invokePluginAction: HelmxStoreActions['invokePluginAction']
  pushNotice: HelmxStoreActions['pushNotice']
  locale: HelmxLocale
  t: WebMessageTranslator
}): StandbyPluginCommands {
  const { draftKey, textareaRef, invokePluginAction, pushNotice, locale, t } = input
  const [commandRegistry] = useState(() => createComposerCommandRegistry())
  const commandRegistryVersion = useSyncExternalStore(commandRegistry.subscribe, commandRegistry.getVersion, commandRegistry.getVersion)
  const commandPendingRef = useRef(false)
  const [runningCommand, setRunningCommand] = useState<QualifiedCommand | null>(null)
  const commandGenRef = useRef(0)
  const prevDraftKeyRef = useRef(draftKey)
  const mountedRef = useRef(true)

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  useEffect(() => {
    if (prevDraftKeyRef.current === draftKey) return
    prevDraftKeyRef.current = draftKey
    commandGenRef.current += 1
    commandPendingRef.current = false
    setRunningCommand(null)
  }, [draftKey])

  const executeStandbyPluginCommand = useCallback(
    (cmd: QualifiedCommand, mode: 'token' | 'clear' | 'none', invokeMeta?: ComposerCommandInvokeMeta) => {
      const rec = getStandbyDraft(draftKey)
      if (commandPendingRef.current || rec.sending) return
      const gen = ++commandGenRef.current
      const epoch = currentStandbyDraftEpoch()
      const beforeText = rec.text
      const caret = textareaRef.current?.selectionStart ?? beforeText.length
      const resolved = mode === 'token' ? removeTokenBeforeCaret(beforeText, caret) : { next: '', nextCaret: 0 }
      void dispatchPluginSlashCommand({
        cmd,
        generation: gen,
        isCurrentGeneration: (g) => g === commandGenRef.current,
        commandRegistry,
        ...(rec.conversationId !== undefined ? { conversationId: rec.conversationId, noticeTarget: { kind: 'conversation' as const, conversationId: rec.conversationId } } : {}),
        invokePluginAction,
        pushNotice,
        locale,
        t,
        ...(invokeMeta !== undefined ? { invokeMeta } : {}),
        applyDraftUpdate: () => {
          if (mode === 'none') return
          updateStandbyDraft(draftKey, { text: resolved.next })
          if (mode === 'token') focusComposerInputWithCaret(textareaRef, resolved.nextCaret)
        },
        restoreDraftIfUntouched: () => {
          if (mode !== 'none' && mountedRef.current && epoch === currentStandbyDraftEpoch() && gen === commandGenRef.current && getStandbyDraft(draftKey).text === resolved.next) {
            updateStandbyDraft(draftKey, { text: beforeText })
          }
        },
        setPending: (pending, command) => {
          commandPendingRef.current = pending
          if (mountedRef.current) setRunningCommand(command)
        },
        prefillTarget: {
          readDraft: () => getStandbyDraft(draftKey).text,
          replaceDraft: (next) => { if (!mountedRef.current) return; updateStandbyDraft(draftKey, { text: next }); focusComposerInputWithCaret(textareaRef, next.length) },
          focusEnd: () => { if (mountedRef.current) focusComposerInput(textareaRef, 'end') },
        },
      }).catch(() => {})
    },
    [commandRegistry, draftKey, invokePluginAction, locale, pushNotice, t],
  )

  const runPluginCommand = useStableCallback((cmd: QualifiedCommand) => executeStandbyPluginCommand(cmd, 'token', { source: 'menu' }))
  const runPluginCommandDirect = useStableCallback((cmd: QualifiedCommand, meta?: ComposerCommandInvokeMeta) => executeStandbyPluginCommand(cmd, 'none', meta ?? { source: 'menu' }))

  return { commandRegistry, commandRegistryVersion, runningCommand, commandPendingRef, executeStandbyPluginCommand, runPluginCommand, runPluginCommandDirect }
}

// ---- Send ----
export interface StandbySendActions {
  readonly submitDraft: () => void
}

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
}): StandbySendActions {
  const { draftKey, target, modelDefaultEnv, modelPreflight, profile, isSplit, embedded, paneRef, purpose, commandPendingRef, executeStandbyPluginCommand, slashPluginCommands, pushNotice, t } = input
  const { openTarget } = useStoreActions()
  const draftPersistence = useComposerDraftPersistence()
  const store = useHelmxExternalStore()
  const uiState = store?.uiState
  const scopeKey = standbyDraftScopeKey(draftKey)
  const { active } = useScreenTabHost()
  const paneId = useContext(PaneShortcutContext)
  const generation = useRef(0)
  useIsomorphicLayoutEffect(() => {
    // A hidden Activity can reappear with the same target before the request settles.
    return () => { generation.current += 1 }
  }, [active, draftKey, embedded, isSplit, paneId])

  const send = useCallback((): Promise<StandbySendResult> => {
    const origin = store?.getNavSlice()
    const started = generation.current
    const viewingPanel = () => {
      if (!store || !origin) return null
      if (embedded) {
        const nav = store.getNavSlice()
        if (!active || generation.current !== started || !isSameResolvedTarget(origin.primaryTarget, nav.primaryTarget)) return null
        if (!isElementVisibleInDocument(paneRef?.current ?? null, { checkInert: true, checkVisibilityStyle: true })) return null
        if (focusedPaneShortcutScope(store)?.id !== paneId) return null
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
      navigateToConversation: (conversationId) => openTarget({ kind: 'conversation', conversationId }, {
        tabMode: 'pinned', ...(viewingPanel() === 'split' && { split: true }),
        ...(embedded ? { history: 'push' } : { history: 'replace', replaceTarget: target }),
      }),
      isStillViewing: () => viewingPanel() !== null,
      onCreated: uiState && ((createdProfileId) => recordLastCreatedProfile(uiState, createdProfileId)),
      onSubmitted: ({ conversationId, text, references }) => {
        draftPersistence.clearSavedDraft(scopeKey)
        if (text.trim() !== '') draftPersistence.recordInputHistory(scopeKey, text, references)
        purpose?.onAccepted(conversationId)
      },
    }, t, modelDefaultEnv, modelPreflight, profile)
  }, [active, embedded, paneId, paneRef, purpose, draftPersistence, uiState, store, scopeKey, target, isSplit, openTarget, pushNotice, t, modelDefaultEnv, modelPreflight, profile])

  const submitDraft = useCallback(() => {
    const rec = getStandbyDraft(draftKey)
    if (commandPendingRef.current || rec.sending) return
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
  }, [draftKey, draftPersistence, executeStandbyPluginCommand, scopeKey, pushNotice, send, slashPluginCommands, t])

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
