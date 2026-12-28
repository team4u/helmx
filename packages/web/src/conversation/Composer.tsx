import { previewIntent, type PreviewModifiers } from '../lib/preview-model.js'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  COMPOSER_DOCK_SLOT,
  COMPOSER_ENV_SLOT,
  COMPOSER_MENU_SLOT,
  COMPOSER_STATUS_SLOT,
  COMPOSER_TOOLBAR_SLOT,
  type ComposerEnvSlotProps,
  type ComposerMenuSlotProps,
  type ComposerScopeProps,
  type ConversationSummary,
  type WhenBusy,
} from '@helmx/protocol/browser'
import { isElementVisibleInDocument, isVisibleForInteraction, DropdownMenuItem, resolveLocalizedText, Badge, Button, ConfirmDialog, HelmxIcon, Kbd, useModelDisplay } from '@helmx/ui'
import {
  ComposerCommandContext,
  PluginSlot,
  createComposerCommandRegistry,
  useHostModels,
  type ModelPickerNextTurnMode,
} from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { pluginSlashCommandsFor } from '../lib/commands-model.js'
import { isQuiet } from '../lib/quiet-turn.js'
import { isImeComposing } from '../lib/ime.js'
import {
  useConversationDetail,
  useHelmxSelector,
  useGroupedUi,
  useHelmxExternalStore,
  useNodes,
  useProfilesSlice,
  useStoreActions,
} from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { useHideKeyboardHints, useMediaQuery } from '../lib/use-media-query.js'
import { conversationSkillScope } from '../skills/skill-scope-model.js'
import { useAskDockPendingKey } from './ask-dock-model.js'
import { AskDock, type AskDockProps } from './AskDock.js'
import { ComposerCommandBanner, ComposerRecoveryBanner } from './ComposerCommandBanner.js'
import { ComposerInputShell, type ComposerAttachmentItem } from './ComposerInputShell.js'
import { useConversationMenuItems } from '../ui/use-conversation-menu-items.js'
import { ConversationSelection } from './ConversationSelection.js'
import { ComposerSendControls } from './ComposerSendControls.js'
import { ModelPicker } from './ModelPicker.js'
import { SessionEnvBar } from './SessionEnvBar.js'
import { TemplateSlotComposer, type TemplateSlotComposerHandle } from './TemplateSlotComposer.js'
import {
  canConfigureSessionEnv,
  COMPOSER_COLLAPSE_MEDIA_QUERY,
  getComposerPlaceholder,
  modelSendBlockerKey,
  resolveComposerCommand,
  resolveComposerCollapsed,
  resolveComposerEnvTelemetry,
  resolveConversationDefaultEnv,
} from './composer-model.js'
import { useComposerSend, type ComposerPrefill } from './composer-send.js'
import { useComposerShellWiring, validateComposerTemplate } from './composer-shell-props.js'
import { buildMergedInputHistory, conversationDraftScopeKey, useComposerInputHistory } from './composer-persistence.js'
import { flushPendingComposerInserts, registerComposerInsertTarget } from './composer-inserts.js'
import { focusComposerInput, useFocusComposerShortcut } from './composer-focus.js'
import { resolveStandbyModelDefaultEnv } from './agent-standby/standby-model.js'
import { useConversationDirtySink } from './conversation-window-model.js'
import { canRecallOnArrowUp, isPlainArrowUpEvent, latestRecallableQueuedInput } from './keybindings-model.js'
import { entryEnd, isConversationTailTrimmed } from './entry-window-model.js'
import { resolveForkAnchorEntryId } from './fork-context-model.js'
import { lastEditableHumanInput } from './timeline-input.js'
import { useLocalFilePreviewUrls } from './preview-blob-hooks.js'

export interface ComposerDraftTarget {
  conversationId: number
  available: boolean
  insert(text: string): boolean
}

export interface ComposerProps {
  conversation: ConversationSummary
  prefill: ComposerPrefill | null
  initialAskId?: string
  onAskSelect?: AskDockProps['onAskSelect']
  onEditingEntryIdChange?: (entryId: number | null) => void
  onSendingChange?: (sending: boolean) => void
  onDraftTargetChange?: (target: ComposerDraftTarget) => void
  independent?: boolean
  onNewThread?: (opts?: { flush?: boolean }) => void
  isSplit?: boolean
  staged?: boolean
}

/** Portalled composer surfaces (Radix popovers/menus) are React children of the shell but not DOM descendants. */
const COMPOSER_PORTALLED_SURFACE_SELECTOR = '.composer-popover, .composer-model-popover, .composer-history-popover, .composer-plus-menu, .composer-busy-dropdown-content, [data-composer-keyboard-scope="true"]'
/** Focus inside the input box (or its portalled popovers) counts as "composing"; focus in the ask cards above it does not. */
function isComposerInputFocused(wrapper: HTMLElement): boolean {
  const box = wrapper.querySelector('.composer-box')
  const active = wrapper.ownerDocument.activeElement
  if (box === null || active === null) return false
  return box.contains(active) || active.closest(COMPOSER_PORTALLED_SURFACE_SELECTOR) !== null
}

export const Composer = memo(function Composer({
  conversation,
  prefill,
  initialAskId,
  onAskSelect,
  onEditingEntryIdChange,
  onSendingChange,
  onDraftTargetChange,
  independent,
  onNewThread,
  isSplit = false,
  staged = true,
}: ComposerProps) {
  const externalStore = useHelmxExternalStore()
  const { openArtifactPreview } = useStoreActions()
  const nodes = useNodes()
  const detail = useConversationDetail(conversation.id)
  const groupedUi = useGroupedUi()
  const { profiles } = useProfilesSlice()
  const displayModel = useModelDisplay()
  const hostModels = useHostModels()
  const { locale, t } = useWebLocale()
  const collapseRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const templateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const panel = isSplit ? 'split' : 'primary'

  useFocusComposerShortcut({ textareaRef, templateComposerRef: templateHandleRef, panel, staged })

  const compacting = conversation.contextUsage?.compacting === true
  const working = conversation.status === 'working' || conversation.status === 'blocked' || compacting
  const queueOnly = working && isQuiet(conversation)
  const hideKeyboardHints = useHideKeyboardHints()
  // Env configuration and "edit last input" need the live end; a trimmed window (either side) cannot answer for it.
  const tailTrimmed = isConversationTailTrimmed(detail)
  const detailEntries = tailTrimmed ? undefined : detail?.nextCursor && !detail.entries.some((entry) => entry.kind === 'pi.reset') ? undefined : detail?.entries
  const envConfigurable = canConfigureSessionEnv(detailEntries, conversation.status)
  const slashPluginCommands = useMemo(() => pluginSlashCommandsFor(groupedUi.commands, conversation), [groupedUi.commands, conversation])

  const hasQueuedInputs = useHelmxSelector((state) => staged &&
    (state.live.conversationLives[conversation.id]?.queuedInputs?.length ?? 0) > 0)

  const composerDirtyKey = useId()
  const dirtySink = useConversationDirtySink()
  const [commandRegistry] = useState(() => createComposerCommandRegistry())
  const sessionHistory = useComposerInputHistory(conversationDraftScopeKey(conversation.id))
  const mergedInputHistory = useMemo(() => buildMergedInputHistory(sessionHistory, detail?.entries), [sessionHistory, detail?.entries])
  const [groupQuestion, setGroupQuestion] = useState<string>()
  const pendingGroupChange = useRef<(accepted: boolean) => void>(undefined)
  const answerGroupChange = (accepted: boolean) => {
    pendingGroupChange.current?.(accepted)
    pendingGroupChange.current = undefined
    setGroupQuestion(undefined)
  }
  useEffect(() => () => pendingGroupChange.current?.(false), [])

  // Only a successful timeline request moves attention here. Restoring a draft or a tab must stay quiet.
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const canHighlightEdit = staged && !hideKeyboardHints && !reducedMotion
  const editHighlight = useRef<Animation | null>(null)
  const onTimelineEditApplied = useStableCallback(() => {
    if (!canHighlightEdit) return
    const box = collapseRef.current?.querySelector('.composer-box')
    if (!box) return
    editHighlight.current?.cancel()
    const glow = { borderColor: 'var(--accent)', boxShadow: '0 0 0 3px var(--accent-border), 0 0 14px var(--accent-border)' }
    const animation = box.animate([{ ...glow, offset: 0.1 }, { ...glow, offset: 0.27, easing: 'ease-out' }], 1500)
    editHighlight.current = animation
    const clear = () => { if (editHighlight.current === animation) editHighlight.current = null }
    void animation.finished.then(clear, clear)
  })
  const sendState = useComposerSend(
    {
      confirmGroupChange: question => new Promise(resolve => {
        if (pendingGroupChange.current) { resolve(false); return }
        pendingGroupChange.current = resolve
        setGroupQuestion(question)
      }),
      conversation,
      prefill,
      onTimelineEditApplied,
      onSendingChange,
      independent,
      onNewThread,
      textareaRef,
      slashPluginCommands,
      envConfigurable,
      working,
      staged,
      dirtyKey: composerDirtyKey,
      dirtySink,
      commandRegistry,
    },
    t,
  )

  const composingRef = useRef(false)
  const [composing, setComposing] = useState(false)
  const insertDraft = useStableCallback((text: string): boolean => {
    const input = textareaRef.current
    if (!staged || composingRef.current || !input || input.value !== '' || input.readOnly || input.disabled || !isVisibleForInteraction(input)) return false
    return sendState.insertEmptyDraft(text)
  })
  const draftAvailable = sendState.draftAvailable && !composing
  useLayoutEffect(() => {
    onDraftTargetChange?.({ conversationId: conversation.id, available: draftAvailable, insert: insertDraft })
  }, [onDraftTargetChange, conversation.id, draftAvailable, insertDraft])

  const highlightingEdit = canHighlightEdit && sendState.editingEntryId !== null
  useLayoutEffect(() => {
    if (highlightingEdit) return () => editHighlight.current?.cancel()
  }, [highlightingEdit])
  useEffect(() => { onEditingEntryIdChange?.(sendState.editingEntryId) }, [sendState.editingEntryId, onEditingEntryIdChange])
  useEffect(() => () => onEditingEntryIdChange?.(null), [onEditingEntryIdChange])
  const draftModel = sendState.modelOverride
  const isCommand = sendState.editingEntryId === null && resolveComposerCommand(sendState.text.trim(), slashPluginCommands)
  const modelBlockerKey = isCommand ? undefined : modelSendBlockerKey(draftModel, hasQueuedInputs, working, conversation.pendingAskCount > 0)
  const modelSendBlocker = modelBlockerKey === undefined ? undefined : t(modelBlockerKey)
  const nextTurnMode: ModelPickerNextTurnMode = {
    model: draftModel?.model,
    thinkingLevel: draftModel?.thinkingLevel,
    scope: draftModel?.modelScope,
    busy: sendState.sending,
    onChange: sendState.setModelOverride,
  }

  const conversationProfile = useMemo(() => profiles.find((p) => p.id === conversation.profileId), [profiles, conversation.profileId])
  const conversationScope = useMemo(() => conversationSkillScope(conversation), [conversation.id, conversation.nodeId, conversation.cwd])
  const sendWithTemplateValidation = useCallback(
    async (busyMode?: WhenBusy, strict?: boolean): Promise<void> => {
      if (!validateComposerTemplate(sendState.templateSession, templateHandleRef)) {
        if (strict) throw new Error(t('composer.send.busyOrEmpty'))
        return
      }
      await sendState.send(busyMode, strict)
    },
    [sendState.send, sendState.templateSession, t],
  )

  const { menuGroups, registerMenuItems } = useConversationMenuItems()
  const canUseDraft = staged && sendState.editingEntryId === null && !sendState.templateSession
  const { composer } = sendState
  const composerSlotProps = useMemo<ComposerScopeProps & Record<string, unknown>>(() => ({ conversation, composer }), [conversation, composer])
  const slotBase = { ownerPluginId: 'builtin:composer', conversationId: conversation.id, composer }

  const wiring = useComposerShellWiring({
    textareaRef,
    ...sendState,
    targetConversationId: conversation.id,
    acceptArtifact: sendState.stageAttachment,
    ariaLabel: t('conv.composer.inputAria'),
    placeholder: (mobile) => modelSendBlocker !== undefined
      ? t('composer.placeholder.draft')
      : queueOnly ? t('composer.sendControls.queueHint') : getComposerPlaceholder(working, mobile || hideKeyboardHints, t),
    isSplit,
    shortcutActive: staged,
    conversation,
    profile: conversationProfile,
    skillScope: conversationScope,
    slashPluginCommands,
    commandRegistry,
    resetKey: conversation.id,
    referencesDisabled: sendState.sending,
    onFiles: sendState.uploadFiles,
    startersDisabled: sendState.sendInFlight,
    renderMenuSlot: closeMenu => <>
      {canUseDraft && slashPluginCommands.map(cmd => cmd.spec.composerDraft && (!isCommand || (isCommand.kind === 'plugin' && isCommand.cmd === cmd)) && (
        <DropdownMenuItem key={cmd.spec.slash} icon={cmd.spec.icon} shortcut={`/${cmd.spec.slash}`} disabled={sendState.sendInFlight}
          onSelect={() => { closeMenu(); sendState.runDraftCommand(cmd) }}>
          {resolveLocalizedText(cmd.spec.title, locale)}
        </DropdownMenuItem>
      ))}
      {menuGroups.flat().map(item => <DropdownMenuItem key={item.id} icon={item.icon} disabled={sendState.sendInFlight || item.disabled}
        onSelect={() => { closeMenu(); item.onSelect() }}>{item.label}</DropdownMenuItem>)}
      <PluginSlot {...slotBase} name={COMPOSER_MENU_SLOT} slotProps={{ ...composerSlotProps, disabled: sendState.sendInFlight, onCloseMenu: closeMenu } satisfies ComposerMenuSlotProps & Record<string, unknown>} />
    </>,
    onSubmitEnter: (e) => { void sendState.send(working && (e.metaKey || e.ctrlKey) ? 'followUp' : undefined) },
    onExtraKeyDown: (e, completions) => {
      if (e.key === 'Escape' && !completions.slashOpen && !completions.completionOpen && sendState.editingEntryId !== null) {
        e.preventDefault()
        e.stopPropagation()
        sendState.cancelEdit()
        return
      }
      if (isPlainArrowUpEvent(e) && !isImeComposing(e) && sendState.editingEntryId === null && canRecallOnArrowUp(e.currentTarget.value, e.currentTarget.selectionStart)) {
        const queue = externalStore?.getConversationLive(conversation.id)?.queuedInputs
        const queued = latestRecallableQueuedInput(queue)
        if (queued !== undefined) { e.preventDefault(); void sendState.withdrawQueuedInput(queued); return }
        if (working || conversation.pendingAskCount > 0 || tailTrimmed || isQuiet(conversation) || queue?.some(item => !isQuiet(item))) return
        const tailEntry = detail?.entries.at(-1)
        if (conversation.lastEntryId && (!tailEntry || entryEnd(tailEntry) < conversation.lastEntryId)) return
        const forkAnchor = resolveForkAnchorEntryId(conversation.forkedFrom ?? detail?.forkedFrom)
        const afterEntryId = Math.max(forkAnchor ?? 0, detail?.latestResetEntryId ?? 0)
        const target = lastEditableHumanInput(detail?.entries ?? [], { afterEntryId })
        if (target !== undefined) { e.preventDefault(); sendState.applyHistoryEdit({ ...target, expectedStateSeq: conversation.stateChangeSeq }) }
      }
    },
  })

  const abortTurn = async (): Promise<void> => {
    try { await conversationsApi.abort(conversation.id) }
    catch (err) { sendState.notifyError(t('conv.composer.abortFailed'), err) }
  }

  const isComposerInsertVisible = useCallback((): boolean => {
    if (!staged) return false
    const el = textareaRef.current ?? templateHandleRef.current?.getRootElement?.() ?? null
    return el !== null && el.isConnected && isElementVisibleInDocument(el, { checkInert: true, checkVisibilityStyle: true }) && el.closest('[inert], [aria-hidden="true"]') === null
  }, [staged])

  useEffect(() => registerComposerInsertTarget({
    conversationId: conversation.id,
    panel,
    isActive: isComposerInsertVisible,
    apply: (payload) => {
      if (payload.references.length > 0) sendState.stageReferences(payload.references)
      if (payload.attachments.length > 0) void wiring.onDropArtifacts(payload.attachments)
      if (payload.insertText) sendState.insertTextState(payload.insertText)
      if (payload.focus) wiring.returnFocusToTextarea()
    },
  }), [conversation.id, panel, isComposerInsertVisible, sendState.stageReferences, wiring.onDropArtifacts, sendState.insertTextState, wiring.returnFocusToTextarea])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    const onFocusIn = (): void => { flushPendingComposerInserts(conversation.id, panel) }
    el.addEventListener('focus', onFocusIn)
    return () => el.removeEventListener('focus', onFocusIn)
  }, [conversation.id, panel])

  const imagePreviewInput = useMemo(() => sendState.attachments.map((att) => ({ key: att.artifactId, file: att.localFile, mimeType: att.mimeType })), [sendState.attachments])
  const imagePreviewUrls = useLocalFilePreviewUrls(imagePreviewInput)
  const attachmentItems = useMemo<ComposerAttachmentItem[]>(
    () =>
      sendState.attachments.map((att) => ({
        key: att.artifactId,
        name: att.name,
        size: att.size,
        icon: 'paperclip',
        previewUrl: imagePreviewUrls.get(att.artifactId),
        onPreview: (event: PreviewModifiers) => openArtifactPreview({ artifactId: att.artifactId, conversationId: conversation.id, siblings: sendState.attachments.map((a) => a.artifactId), ...previewIntent(event) }),
        onRemove: () => sendState.removeAttachment(att.artifactId),
      })),
    [sendState.attachments, imagePreviewUrls, sendState.removeAttachment, openArtifactPreview, conversation.id],
  )
  const hasEnvSlot = staged && !!conversation.cwd.trim() && groupedUi.pluginSlots.some(({ spec }) => spec.target === COMPOSER_ENV_SLOT)
  const envNodeId = conversation.nodeId || 'local'
  const envNodeInfo = useMemo(() => nodes.find((n) => n.id === envNodeId), [nodes, envNodeId])
  const envNodeLabel = envNodeId === 'local' ? t('common.localMachine') : envNodeId
  const envNodeHostname = envNodeInfo?.hostname?.trim() || ''
  const envNodeTooltip = envNodeHostname && envNodeHostname !== envNodeLabel && envNodeHostname !== envNodeId ? `${envNodeLabel} (${envNodeHostname})` : envNodeLabel
  const envTelemetry = useMemo(() => {
    const modelDefaultEnv = resolveStandbyModelDefaultEnv(conversation.effectiveModelRef || conversation.model, hostModels)
    const defaultEnv = resolveConversationDefaultEnv({
      profileNodeId: conversationProfile?.nodeId, profileCwd: conversationProfile?.cwd,
      modelNodeId: modelDefaultEnv?.nodeId, modelCwd: modelDefaultEnv?.cwd,
    })
    return resolveComposerEnvTelemetry({ nodeId: envNodeId, cwd: conversation.cwd, defaultEnv, nodeOnline: envNodeInfo?.online })
  }, [conversation.effectiveModelRef, conversation.model, conversation.cwd, conversationProfile, hostModels, envNodeId, envNodeInfo])
  const envTooltip = t('composer.env.subtitleTooltip', {
    profileLabel: conversationProfile?.name?.trim() || conversation.profileId,
    nodeId: envNodeTooltip, cwd: conversation.cwd || t('composer.env.notSet'),
  })

  // Short-screen idle collapse: folds to one row while this conversation's dock shows pending cards.
  const dockPendingKey = useAskDockPendingKey(conversation.id)
  const shortViewport = useMediaQuery(COMPOSER_COLLAPSE_MEDIA_QUERY)
  const collapseRelevant = shortViewport && dockPendingKey !== ''
  // Focus is read from the DOM at render time so a pending card that arrives mid-typing never folds the composer under the caret;
  // the tick only re-renders on focus changes (portalled popovers count as "inside", ask cards do not).
  const [, bumpFocusTick] = useState(0)
  const composerFocused = collapseRelevant && collapseRef.current !== null && isComposerInputFocused(collapseRef.current)
  const composerCollapsed = resolveComposerCollapsed({
    shortViewport,
    hasPendingAsks: dockPendingKey !== '',
    focused: composerFocused,
    draftEmpty: sendState.text === '' && sendState.attachments.length === 0 && sendState.references.length === 0 && sendState.uploadTasks.length === 0,
    stateful: sendState.editingEntryId !== null || sendState.runningCommand !== null || sendState.recoverableDraft !== null || sendState.savedSessionDraft !== null
      || sendState.templateSession !== undefined || sendState.envBlocker.blocked,
  })

  return (
    <ComposerCommandContext.Provider value={commandRegistry}>
      <div
        ref={collapseRef}
        className="composer-collapse"
        data-collapsed={composerCollapsed ? 'true' : undefined}
        onCompositionStart={onDraftTargetChange && (event => {
          if (event.target !== textareaRef.current) return
          composingRef.current = true
          setComposing(true)
        })}
        onCompositionEnd={onDraftTargetChange && (event => {
          if (event.target !== textareaRef.current) return
          composingRef.current = false
          setComposing(false)
        })}
        onFocus={() => { if (collapseRelevant) bumpFocusTick((n) => n + 1) }}
        onBlur={event => {
          if (event.target instanceof HTMLTextAreaElement && event.target === textareaRef.current && composingRef.current) {
            composingRef.current = false
            setComposing(false)
          }
          if (collapseRelevant) bumpFocusTick((n) => n + 1)
        }}
        onPointerDown={(e) => {
          // Tapping the folded input row (the textarea line only) opens the full composer, suppressing the default focus change
          // so the caret lands in the textarea. Everything else keeps its native pointer behaviour: the `+` and send controls,
          // and the ask cards / environment / plugin trays above the box (their inputs and tabs must not lose focus).
          if (composerCollapsed && e.target instanceof Element && e.target.closest('.composer-box') !== null && e.target.closest('.composer-toolbar') === null) {
            e.preventDefault()
            focusComposerInput(textareaRef)
          }
        }}
      >
      <ComposerInputShell
        {...wiring.shellProps}
        attachments={attachmentItems}
        uploads={sendState}
        slots={{
          aboveBox: (
            <>
              <ConversationSelection conversationId={conversation.id} isSplit={isSplit} draftGroups={sendState.draftGroups} text={sendState.text}
                references={sendState.references} hasAttachments={!!(sendState.attachments.length || sendState.uploadTasks.length)}
                hasModelOverride={!!draftModel} registerMenuItems={canUseDraft && !isCommand ? registerMenuItems : undefined} />
              <PluginSlot {...slotBase} name={COMPOSER_DOCK_SLOT} className="composer-dock-slot" slotProps={composerSlotProps} />
              <AskDock conversationId={conversation.id} initialAskId={initialAskId} onAskSelect={onAskSelect} shortcutPanel={panel} shortcutActive={staged} onFocusReturn={wiring.returnFocusToTextarea} />
              {envConfigurable ? (
                <SessionEnvBar key={`env-${conversation.id}`} conversation={conversation} resources={conversationProfile?.resources} sendBlocked={sendState.sendInFlight} onBlockerChange={sendState.handleEnvBlocker} />
              ) : envTelemetry.visible || hasEnvSlot ? (
                <div className="composer-env-telemetry-row" title={envTooltip} data-badge-only={!envTelemetry.visible || undefined}>
                  <div className="composer-env-telemetry">
                    {envTelemetry.showNode ? (
                      <span className="composer-env-telemetry-node" title={envNodeTooltip}>
                        <HelmxIcon name="server" size={11} />
                        <span>{envNodeLabel}</span>
                        {envTelemetry.offline ? <Badge tone="warn">{t('composer.env.nodeOfflineTag')}</Badge> : null}
                      </span>
                    ) : null}
                    {envTelemetry.showCwd || hasEnvSlot ? (
                      <span className="composer-env-telemetry-cwd mono" data-badge-only={!envTelemetry.showCwd || undefined}
                        title={envTelemetry.nonDefaultCwd ? t('composer.env.nonDefaultCwdTitle', { defaultCwd: envTelemetry.defaultCwd ?? '' }) : conversation.cwd}>
                        <HelmxIcon name="folder" size={11} /><span>{conversation.cwd}</span>
                      </span>
                    ) : null}
                    {hasEnvSlot ? (
                      <PluginSlot
                        ownerPluginId="builtin:composer" name={COMPOSER_ENV_SLOT} className="composer-env-slot" conversationId={conversation.id}
                        slotProps={{ conversationId: conversation.id, nodeId: envNodeId, cwd: conversation.cwd, offline: envTelemetry.offline } satisfies ComposerEnvSlotProps}
                      />
                    ) : null}
                  </div>
                </div>
              ) : null}
            </>
          ),
          boxBanner:
            sendState.editingEntryId !== null || sendState.runningCommand !== null || sendState.recoverableDraft !== null || sendState.savedSessionDraft !== null || modelSendBlocker !== undefined ? (
              <>
                {sendState.runningCommand !== null ? <ComposerCommandBanner command={sendState.runningCommand} /> : null}
                {sendState.recoverableDraft !== null ? (
                  <ComposerRecoveryBanner
                    icon="rotate-ccw"
                    text={t(sendState.recoverableDraft.kind === 'failed' ? 'composer.send.recoverableBannerFailed'
                      : sendState.recoverableDraft.kind === 'prefill' ? 'composer.send.recoverableBannerPrefill'
                      : sendState.recoverableDraft.kind === 'withdrawn' ? 'composer.send.recoverableBannerWithdrawn' : 'composer.send.recoverableBannerDraft')}
                  >
                    <Button variant="secondary" size="xs" disabled={sendState.sendInFlight} onClick={sendState.restoreRecoverableDraft}>{t('composer.send.restoreDraft')}</Button>
                    <Button variant="ghost" size="xs" icon="x" onClick={sendState.dismissRecoverableDraft}>{t('composer.send.dismissDraft')}</Button>
                  </ComposerRecoveryBanner>
                ) : sendState.savedSessionDraft !== null && sendState.editingEntryId === null ? (
                  <ComposerRecoveryBanner
                    icon="history"
                    className="composer-session-draft-banner"
                    text={t('composer.draft.savedSessionBanner', { preview: sendState.savedSessionDraft.text.replace(/\s+/g, ' ').trim().slice(0, 48) || displayModel(sendState.savedSessionDraft.modelOverride?.model).title || sendState.savedSessionDraft.modelOverride?.thinkingLevel || sendState.savedSessionDraft.attachments?.[0]?.name || t('composer.queue.referencesCount', { count: sendState.savedSessionDraft.references.length }) })}
                  >
                    <Button variant="secondary" size="xs" disabled={sendState.sendInFlight} onClick={sendState.restoreSavedSessionDraft}>{t('composer.send.restoreDraft')}</Button>
                    <Button variant="ghost" size="xs" icon="x" onClick={sendState.dismissSavedSessionDraft}>{t('composer.send.dismissDraft')}</Button>
                  </ComposerRecoveryBanner>
                ) : null}
                {modelSendBlocker !== undefined && sendState.editingEntryId === null ? (
                  <div className="composer-edit-banner" role="status">
                    <span className="composer-edit-banner-text"><HelmxIcon name="clock" size={12} />{modelSendBlocker}</span>
                  </div>
                ) : null}
                {sendState.editingEntryId !== null ? (
                  <div className="composer-edit-banner" role="status">
                    <span className="composer-edit-banner-text">
                      <HelmxIcon name="edit" size={12} />
                      <span>{t(working ? 'conv.composer.editingWorking' : 'conv.composer.editingIdle')}</span>
                    </span>
                    <Button variant="ghost" size="xs" icon="x" className="composer-edit-cancel" disabled={sendState.sendInFlight} onClick={sendState.cancelEdit} title={hideKeyboardHints ? t('common.cancel') : t('conv.composer.cancelEditTitle')}>
                      <span>{t('common.cancel')}</span>
                      {hideKeyboardHints ? null : <Kbd size="sm" desktopOnly>Esc</Kbd>}
                    </Button>
                  </div>
                ) : null}
              </>
            ) : undefined,
          templateEditor:
            sendState.templateSession !== undefined ? (
              <TemplateSlotComposer
                handleRef={templateHandleRef}
                session={sendState.templateSession}
                disabled={sendState.sendInFlight}
                browseNodeId={conversation.nodeId || 'local'}
                onSlotChange={sendState.updateTemplateSlot}
                onSubmit={(ev) => void sendWithTemplateValidation(working && (ev.metaKey || ev.ctrlKey) ? 'followUp' : undefined)}
                onEditAsText={sendState.exitTemplateToPlainText}
                onClear={sendState.clearTemplateSession}
                onPasteFiles={wiring.shellProps.files.onPaste}
              />
            ) : undefined,
          modelPicker: <ModelPicker conversation={conversation} isSplit={isSplit} nextTurnMode={nextTurnMode}
            onSessionChange={() => sendState.clearModelOverride(draftModel)} onReturnFocus={wiring.returnFocusToTextarea} />,
          history: { items: mergedInputHistory, disabled: sendState.sending || sendState.templateSession !== undefined, onSelect: sendState.applyHistoryRecall },
          toolbar: <PluginSlot {...slotBase} name={COMPOSER_TOOLBAR_SLOT} className="composer-toolbar-slot" slotProps={composerSlotProps} />,
          sendControls: (
            <span className="composer-send-controls" onMouseDown={(e) => { if (composerCollapsed) e.preventDefault() }}>
              <ComposerSendControls
                working={working}
                queueOnly={queueOnly}
                modelSendBlocker={modelSendBlocker}
                editingEntryId={sendState.editingEntryId}
                sending={sendState.sending}
                uploading={sendState.uploading}
                commandRunning={sendState.runningCommand !== null}
                envBlocker={sendState.envBlocker}
                text={sendState.text}
                hasAttachments={sendState.attachments.length > 0}
                hasReferences={sendState.references.length > 0}
                send={sendWithTemplateValidation}
                abortTurn={abortTurn}
              />
            </span>
          ),
          statusRow: <PluginSlot {...slotBase} name={COMPOSER_STATUS_SLOT} className="composer-status-slot" slotProps={composerSlotProps} />,
        }}
      />
      </div>
      {groupQuestion && <ConfirmDialog open title={t('composer.send.groupChangedTitle')} description={groupQuestion}
        confirmText={t('composer.sendControls.send')} onConfirm={() => answerGroupChange(true)}
        onOpenChange={open => { if (!open) answerGroupChange(false) }} />}
    </ComposerCommandContext.Provider>
  )
})
