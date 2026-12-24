import type { HelmxStoreValue } from '../../lib/types.js'
import { previewIntent, type PreviewModifiers } from '../../lib/preview-model.js'
/**
 * Consolidated standby hooks and helpers: focus discipline, plugin slash commands,
 * send path, draft actions, profile/env navigation, and attachment items.
 * Pure .ts module (Fast Refresh safe).
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import type { HelmxLocale, Profile } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { createComposerCommandRegistry, type ComposerCommandInvokeMeta, type ComposerCommandRegistry } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { conversationsApi } from '../../lib/api.js'
import { matchPluginSlash, removeTokenBeforeCaret, type QualifiedCommand } from '../../lib/commands-model.js'
import { focusedPaneShortcutScope, PaneShortcutContext } from '../../lib/pane-shortcuts.js'
import { errorText } from '../../lib/error-text.js'
import { useActiveModal, useHelmxExternalStore, useLocationTargets, useStoreActions } from '../../lib/store-context.js'
import type { HelmxStoreActions } from '../../lib/store/types.js'
import { isInlineRightStageViewport, isSameResolvedTarget, type ResolvedTarget } from '../../lib/types.js'
import { useIsMobileViewport } from '../../lib/use-media-query.js'
import { useStableCallback } from '../../lib/use-stable-callback.js'
import { recordLastCreatedProfile } from '../../profiles/last-created-profile.js'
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
import { openStandbyWithFocus } from '../standby-focus.js'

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
  const { panel, profileId, standbyIdentity, standbyReady, assetsLoaded, humanSelectable, sending, textareaRef, templateComposerRef, paneRef } = input
  const { focusedPanel, rightOpen, rightMaximized } = useLocationTargets()
  const externalStore = useHelmxExternalStore()
  const paneId = useContext(PaneShortcutContext)
  const activeModal = useActiveModal()
  const rightOverlayOpen = rightOpen && !isInlineRightStageViewport()
  const isMobile = useIsMobileViewport()

  useFocusComposerShortcut({ textareaRef, templateComposerRef, panel })

  const autoFocusedKeyRef = useRef<string | null>(null)
  const focusRequest = useStandbyFocusRequest()
  const matchingReq = focusRequest && focusRequest.panel === panel && focusRequest.profileId === profileId ? focusRequest : null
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
    if (!matchingReq || matchingReq.seq === consumedSeqRef.current) return
    if (!standbyReady) {
      if (assetsLoaded && !humanSelectable) clearStandbyFocusRequest(matchingReq.seq)
      return
    }
    tryFocus(matchingReq)
  }, [standbyIdentity, standbyReady, assetsLoaded, humanSelectable, focusedPanel, rightOpen, rightMaximized, activeModal, rightOverlayOpen, matchingSeq, tryFocus])

  useEffect(() => {
    if (!standbyReady) return
    const pendingReq = matchingReq && matchingReq.seq !== consumedSeqRef.current ? matchingReq : null
    if (!pendingReq && autoFocusedKeyRef.current === standbyIdentity) return
    const run = (): void => {
      const raw = getStandbyFocusRequest()
      const live = raw && raw.panel === panel && raw.profileId === profileId && raw.seq !== consumedSeqRef.current ? raw : null
      if (!live && autoFocusedKeyRef.current === standbyIdentity) return
      tryFocus(live)
    }
    if (typeof requestAnimationFrame !== 'function') { run(); return }
    const rafId = requestAnimationFrame(run)
    return () => cancelAnimationFrame(rafId)
  }, [standbyIdentity, standbyReady, focusedPanel, rightOpen, rightMaximized, activeModal, rightOverlayOpen, matchingSeq, panel, profileId, tryFocus])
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
  draftKey: string
  profileId: string
  inheritedNodeId: string | undefined
  inheritedCwd: string | undefined
  modelDefaultEnv?: StandbyModelDefaultEnv
  modelPreflight?: StandbySendModelPreflight
  profile?: Pick<Profile, 'nodeId' | 'cwd'>
  isSplit?: boolean
  commandPendingRef: RefObject<boolean>
  executeStandbyPluginCommand: (cmd: QualifiedCommand, mode: 'token' | 'clear', invokeMeta?: ComposerCommandInvokeMeta) => void
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  pushNotice: HelmxStoreActions['pushNotice']
  t: WebMessageTranslator
}): StandbySendActions {
  const { draftKey, profileId, inheritedNodeId, inheritedCwd, modelDefaultEnv, modelPreflight, profile, isSplit, commandPendingRef, executeStandbyPluginCommand, slashPluginCommands, pushNotice, t } = input
  const { openTarget } = useStoreActions()
  const { primaryTarget, rightTarget } = useLocationTargets()
  const draftPersistence = useComposerDraftPersistence()
  const uiState = useHelmxExternalStore()?.uiState
  const scopeKey = standbyDraftScopeKey(draftKey)
  const coordinateTarget = useMemo<ResolvedTarget>(
    () => ({ kind: 'agent', profileId, ...(inheritedNodeId !== undefined ? { nodeId: inheritedNodeId } : {}), ...(inheritedCwd !== undefined ? { cwd: inheritedCwd } : {}) }),
    [profileId, inheritedNodeId, inheritedCwd],
  )
  const viewingRef = useRef(false)
  const isViewing = isSplit ? isSameResolvedTarget(rightTarget, coordinateTarget) : isSameResolvedTarget(primaryTarget, coordinateTarget)
  useLayoutEffect(() => { viewingRef.current = isViewing }, [isViewing])
  useEffect(() => () => { viewingRef.current = false }, [])

  const send = useCallback((): Promise<StandbySendResult> =>
    executeStandbySend(draftKey, profileId, {
      create: (init) => conversationsApi.create(init),
      patchThinkingLevel: (id, thinkingLevel) => conversationsApi.patch(id, { thinkingLevel: thinkingLevel || null }).then(() => undefined),
      upload: (id, file) => conversationsApi.uploadArtifact(id, file),
      submit: (id, payload) => conversationsApi.submitInput(id, payload).then(() => undefined),
      notifyError: (title, err, conversationId) => pushNotice({ type: 'notification', level: 'error', title, body: errorText(err), ...(conversationId !== undefined ? { target: { kind: 'conversation', conversationId } } : {}) }),
      notifySentInBackground: (conversationId) => pushNotice({ type: 'notification', level: 'info', title: t('composer.standby.sentInBackgroundTitle'), body: t('composer.standby.sentInBackgroundBody', { id: conversationId }), target: { kind: 'conversation', conversationId } }),
      navigateToConversation: (conversationId) => openTarget({ kind: 'conversation', conversationId }, { history: 'replace', tabMode: 'pinned', ...(isSplit ? { split: true } : {}), replaceTarget: { kind: 'agent', profileId } }),
      isStillViewing: () => viewingRef.current,
      onCreated: uiState && ((createdProfileId) => recordLastCreatedProfile(uiState, createdProfileId)),
      onSubmitted: ({ text, references }) => {
        draftPersistence.clearSavedDraft(scopeKey)
        if (text.trim() !== '') draftPersistence.recordInputHistory(scopeKey, text, references)
      },
    }, t, modelDefaultEnv, modelPreflight, profile), [draftKey, draftPersistence, uiState, scopeKey, profileId, isSplit, openTarget, pushNotice, t, modelDefaultEnv, modelPreflight, profile])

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
}

export function useStandbyProfileNavigation(input: {
  draftKey: string
  draft: StandbyDraftState
  panel: 'primary' | 'split'
  profileId: string
  isSplit?: boolean
  pushNotice: HelmxStoreActions['pushNotice']
  t: WebMessageTranslator
}): StandbyProfileNavigation {
  const { draftKey, draft, panel, profileId, isSplit, pushNotice, t } = input
  const { openTarget } = useStoreActions()
  const { primaryTarget } = useLocationTargets()

  const resetEnvToDefault = useCallback(() => {
    if (draft.sending || draft.conversationId !== undefined) return
    const toKey = standbyDraftKey({ panel, profileId })
    if (toKey === draftKey) { resetEnvStandbyDraft(draftKey, toKey); return }
    if (!resetEnvStandbyDraft(draftKey, toKey)) {
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.standby.defaultEnvHasDraftTitle'), body: t('composer.standby.defaultEnvHasDraftBody') })
    }
    openTarget({ kind: 'agent', profileId }, isSplit ? { split: true } : undefined)
  }, [draft.sending, draft.conversationId, draftKey, isSplit, openTarget, panel, profileId, pushNotice, t])

  const switchProfile = useCallback((nextProfileId: string, closePicker?: () => void) => {
    if (nextProfileId === profileId) { closePicker?.(); return }
    if (draft.sending || draft.conversationId !== undefined) return
    const nextTarget = { kind: 'agent' as const, profileId: nextProfileId }
    const targetPanel: 'primary' | 'split' = isSplit && isSameResolvedTarget(nextTarget, primaryTarget) ? 'primary' : panel
    const result = transferStandbyDraftOnProfileSwitch(draftKey, standbyDraftKey({ panel: targetPanel, profileId: nextProfileId }))
    if (result === 'target-occupied') {
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.standby.switchProfileTargetOccupiedTitle'), body: t('composer.standby.switchProfileTargetOccupiedBody') })
    }
    openStandbyWithFocus({ panel: targetPanel, profileId: nextProfileId }, () => {
      closePicker?.()
      openTarget(nextTarget, { history: 'replace', ...(isSplit ? { split: true } : {}), ...(result !== 'target-occupied' ? { replaceTarget: { kind: 'agent', profileId } } : {}) })
    })
  }, [draft.sending, draft.conversationId, draftKey, isSplit, openTarget, panel, primaryTarget, profileId, pushNotice, t])

  return { resetEnvToDefault, switchProfile }
}
