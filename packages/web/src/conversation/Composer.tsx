import { previewIntent, type PreviewModifiers } from '../lib/preview-model.js'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  COMPOSER_DOCK_SLOT,
  COMPOSER_MENU_SLOT,
  COMPOSER_STATUS_SLOT,
  COMPOSER_TOOLBAR_SLOT,
  type ComposerMenuSlotProps,
  type ComposerScopeProps,
  type ConversationSummary,
  type WhenBusy,
} from '@helmx/protocol/browser'
import { Badge, Button, ConfirmDialog, HelmxIcon, Kbd, useModelDisplay } from '@helmx/ui'
import {
  ComposerCommandContext,
  PluginSlot,
  createComposerCommandRegistry,
  useHostModels,
  type ModelPickerNextTurnMode,
} from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { matchPluginSlash, pluginSlashCommandsFor } from '../lib/commands-model.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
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
import { useHideKeyboardHints, useMediaQuery } from '../lib/use-media-query.js'
import { conversationSkillScope } from '../skills/skill-scope-model.js'
import { useAskDockPendingKey } from './ask-dock-model.js'
import { AskDock } from './AskDock.js'
import { ComposerCommandBanner, ComposerRecoveryBanner } from './ComposerCommandBanner.js'
import { ComposerInputShell, type ComposerAttachmentItem, type ComposerUploadTaskItem } from './ComposerInputShell.js'
import { ComposerSendControls } from './ComposerSendControls.js'
import { ModelPicker } from './ModelPicker.js'
import { SessionEnvBar } from './SessionEnvBar.js'
import { TemplateSlotComposer, type TemplateSlotComposerHandle } from './TemplateSlotComposer.js'
import {
  canConfigureSessionEnv,
  COMPOSER_COLLAPSE_MEDIA_QUERY,
  getComposerPlaceholder,
  modelSendBlockerKey,
  parseCompactSlashCommand,
  resolveComposerCollapsed,
  resolveComposerEnvTelemetry,
  resolveConversationDefaultEnv,
} from './composer-model.js'
import { useComposerSend, type ComposerPrefill } from './composer-send.js'
import { useComposerArtifactDrop, useComposerShellWiring, validateComposerTemplate } from './composer-shell-props.js'
import {
  buildMergedInputHistory,
  conversationDraftScopeKey,
  flushPendingComposerInserts,
  focusComposerInput,
  registerComposerInsertTarget,
  resolveStandbyModelDefaultEnv,
  useComposerController,
  useComposerInputHistory,
  useFocusComposerShortcut,
} from './conversation-stores.js'
import { useConversationDirtySink } from './conversation-window-model.js'
import { canRecallOnArrowUp, isPlainArrowUpEvent, latestRecallableQueuedInput } from './keybindings-model.js'
import { isConversationTailTrimmed } from './entry-window-model.js'
import { lastEditableHumanInput } from './timeline-model.js'
import { useLocalFilePreviewUrls } from './preview-blob-hooks.js'

export interface ComposerProps {
  conversation: ConversationSummary
  prefill: ComposerPrefill | null
  onEditingEntryIdChange?: (entryId: number | null) => void
  onSendingChange?: (sending: boolean) => void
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
  onEditingEntryIdChange,
  onSendingChange,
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
  const { t } = useWebLocale()
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const templateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const panel = isSplit ? 'split' : 'primary'

  useFocusComposerShortcut({ textareaRef, templateComposerRef: templateHandleRef, panel, staged })

  const compacting = conversation.contextUsage?.compacting === true
  const working = conversation.status === 'working' || conversation.status === 'blocked' || compacting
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
  const sendState = useComposerSend(
    {
      confirmGroupChange: question => new Promise(resolve => {
        if (pendingGroupChange.current) { resolve(false); return }
        pendingGroupChange.current = resolve
        setGroupQuestion(question)
      }),
      conversation,
      prefill,
      onSendingChange,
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

  useEffect(() => { onEditingEntryIdChange?.(sendState.editingEntryId) }, [sendState.editingEntryId, onEditingEntryIdChange])
  useEffect(() => () => onEditingEntryIdChange?.(null), [onEditingEntryIdChange])
  const draftModel = sendState.modelOverride
  const command = sendState.text.trim()
  const isCommand = sendState.editingEntryId === null && command.startsWith('/') &&
    (command === '/new' || command === '/clear' || parseCompactSlashCommand(command) !== null || matchPluginSlash(command, slashPluginCommands) !== undefined)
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

  const handleUploadFiles = useCallback((files: File[]) => void sendState.uploadFiles(files), [sendState.uploadFiles])
  const { handleDropArtifacts, handleDropRejectedArtifact } = useComposerArtifactDrop({
    targetConversationId: conversation.id,
    scopeIdentity: conversation.id,
    onAccept: (att) => sendState.stageAttachment(att),
  })
  const submitDraft = useCallback((whenBusy?: WhenBusy) => sendState.send(whenBusy, true), [sendState.send])

  const composer = useComposerController({
    text: sendState.text,
    readDraft: sendState.readLiveDraft,
    attachments: sendState.attachments,
    sending: sendState.sending,
    textareaRef,
    setDraftState: sendState.setDraftState,
    insertTextState: sendState.insertTextState,
    submitDraft,
    submitExplicitText: sendState.sendExplicit,
  })
  const composerSlotProps = useMemo<ComposerScopeProps & Record<string, unknown>>(() => ({ conversation, composer }), [conversation, composer])
  const slotBase = { ownerPluginId: 'builtin:composer', conversationId: conversation.id, composer }

  const wiring = useComposerShellWiring({
    textareaRef,
    draftText: sendState.text,
    readLiveDraft: sendState.readLiveDraft,
    setDraftState: sendState.setDraftState,
    ariaLabel: t('conv.composer.inputAria'),
    placeholder: (mobile) => modelSendBlocker !== undefined
      ? t('composer.placeholder.draft')
      : getComposerPlaceholder(working, mobile || hideKeyboardHints, t),
    isSplit,
    shortcutActive: staged,
    conversation,
    profile: conversationProfile,
    skillScope: conversationScope,
    slashPluginCommands,
    commandRegistry,
    onRunPluginCommand: sendState.runPluginCommand,
    onRunPluginCommandDirect: sendState.runPluginCommandDirect,
    resetKey: conversation.id,
    references: sendState.references,
    onStageReference: sendState.stageReference,
    onRemoveReference: sendState.removeReference,
    referencesDisabled: sendState.sending,
    onFiles: handleUploadFiles,
    onDropReferences: sendState.stageReferences,
    onDropArtifacts: handleDropArtifacts,
    onDropRejectedArtifact: handleDropRejectedArtifact,
    commandsDisabled: sendState.runningCommand !== null,
    startersDisabled: sendState.sendInFlight,
    renderMenuSlot: (closeMenu) => (
      <PluginSlot {...slotBase} name={COMPOSER_MENU_SLOT} slotProps={{ ...composerSlotProps, onCloseMenu: closeMenu } satisfies ComposerMenuSlotProps & Record<string, unknown>} />
    ),
    onApplyStarter: sendState.applyStarter,
    onApplySlashTemplate: sendState.applySlashTemplate,
    onSubmitEnter: (e) => { void sendState.send(working && (e.metaKey || e.ctrlKey) ? 'followUp' : undefined) },
    onExtraKeyDown: (e, completions) => {
      if (e.key === 'Escape' && !completions.slashOpen && !completions.completionOpen && sendState.editingEntryId !== null) {
        e.preventDefault()
        e.stopPropagation()
        sendState.cancelEdit()
        return
      }
      if (isPlainArrowUpEvent(e) && !isImeComposing(e) && sendState.editingEntryId === null && canRecallOnArrowUp(e.currentTarget.value, e.currentTarget.selectionStart)) {
        const queued = latestRecallableQueuedInput(externalStore?.getConversationLive(conversation.id)?.queuedInputs)
        if (queued !== undefined) { e.preventDefault(); void sendState.withdrawQueuedInput(queued); return }
        const target = lastEditableHumanInput(tailTrimmed ? [] : detail?.entries ?? [])
        if (target !== undefined) { e.preventDefault(); sendState.applyHistoryEdit(target) }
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
      if (payload.attachments.length > 0) handleDropArtifacts(payload.attachments)
      if (payload.insertText) sendState.insertTextState(payload.insertText)
      if (payload.focus) wiring.returnFocusToTextarea()
    },
  }), [conversation.id, panel, isComposerInsertVisible, sendState.stageReferences, handleDropArtifacts, sendState.insertTextState, wiring.returnFocusToTextarea])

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
  const uploadTaskItems = useMemo<ComposerUploadTaskItem[]>(
    () =>
      sendState.uploadTasks.map((task) => ({
        localId: task.key,
        name: task.name,
        size: task.size,
        status: task.status,
        error: task.error,
        onRetry: task.status === 'failed' ? () => void sendState.retryUpload(task.key) : undefined,
        onDismiss: () => sendState.dismissUpload(task.key),
      })),
    [sendState.uploadTasks, sendState.retryUpload, sendState.dismissUpload],
  )

  // Read-only environment telemetry: only deviations from the profile/model default, offline nodes and worktree checkouts.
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
  const envTooltip = t('composer.env.subtitleTooltip', { profileId: conversation.profileId, nodeId: envNodeTooltip, cwd: conversation.cwd || t('composer.env.notSet') })

  // Short-screen idle collapse: folds to one row while this conversation's dock shows pending cards.
  const dockPendingKey = useAskDockPendingKey(conversation.id)
  const shortViewport = useMediaQuery(COMPOSER_COLLAPSE_MEDIA_QUERY)
  const collapseRelevant = shortViewport && dockPendingKey !== ''
  const collapseRelevantRef = useRef(collapseRelevant)
  collapseRelevantRef.current = collapseRelevant
  const collapseRef = useRef<HTMLDivElement | null>(null)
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
  const collapsedRef = useRef(composerCollapsed)
  collapsedRef.current = composerCollapsed

  return (
    <ComposerCommandContext.Provider value={commandRegistry}>
      <div
        ref={collapseRef}
        className="composer-collapse"
        data-collapsed={composerCollapsed ? 'true' : undefined}
        onFocus={() => { if (collapseRelevantRef.current) bumpFocusTick((n) => n + 1) }}
        onBlur={() => { if (collapseRelevantRef.current) bumpFocusTick((n) => n + 1) }}
        onPointerDown={(e) => {
          // Tapping the folded input row (the textarea line only) opens the full composer, suppressing the default focus change
          // so the caret lands in the textarea. Everything else keeps its native pointer behaviour: the `+` and send controls,
          // and the ask cards / environment / plugin trays above the box (their inputs and tabs must not lose focus).
          if (collapsedRef.current && e.target instanceof Element && e.target.closest('.composer-box') !== null && e.target.closest('.composer-toolbar') === null) {
            e.preventDefault()
            focusComposerInput(textareaRef)
          }
        }}
      >
      <ComposerInputShell
        {...wiring.shellProps}
        attachments={attachmentItems}
        uploadTasks={uploadTaskItems}
        slots={{
          aboveBox: (
            <>
              <PluginSlot {...slotBase} name={COMPOSER_DOCK_SLOT} className="composer-dock-slot" slotProps={composerSlotProps} />
              <AskDock conversationId={conversation.id} shortcutPanel={panel} shortcutActive={staged} onFocusReturn={wiring.returnFocusToTextarea} />
              {envConfigurable ? (
                <SessionEnvBar key={`env-${conversation.id}`} conversation={conversation} sendBlocked={sendState.sendInFlight} onBlockerChange={sendState.handleEnvBlocker} />
              ) : envTelemetry.visible ? (
                <div className="composer-env-telemetry-row" title={envTooltip} data-worktree={envTelemetry.worktree ? 'true' : undefined}>
                  <span className="composer-env-telemetry">
                    {envTelemetry.showNode ? (
                      <span className="composer-env-telemetry-node" title={envNodeTooltip}>
                        <HelmxIcon name="server" size={11} />
                        <span>{envNodeLabel}</span>
                        {envTelemetry.offline ? <Badge tone="warn">{t('composer.env.nodeOfflineTag')}</Badge> : null}
                      </span>
                    ) : null}
                    {envTelemetry.showCwd ? (
                      <span className="composer-env-telemetry-cwd mono" title={envTelemetry.nonDefaultCwd ? t('composer.env.nonDefaultCwdTitle', { defaultCwd: envTelemetry.defaultCwd ?? '' }) : conversation.cwd}>
                        <HelmxIcon name="folder" size={11} /><span>{conversation.cwd}</span>
                      </span>
                    ) : null}
                    {envTelemetry.worktree ? <Badge tone="neutral">{t('composer.env.worktreeTag')}</Badge> : null}
                  </span>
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
                      : sendState.recoverableDraft.kind === 'withdrawn' ? 'composer.send.recoverableBannerWithdrawn' : 'composer.send.recoverableBannerDraft')}
                  >
                    <Button variant="secondary" size="xs" onClick={sendState.restoreRecoverableDraft}>{t('composer.send.restoreDraft')}</Button>
                    <Button variant="ghost" size="xs" icon="x" onClick={sendState.dismissRecoverableDraft}>{t('composer.send.dismissDraft')}</Button>
                  </ComposerRecoveryBanner>
                ) : sendState.savedSessionDraft !== null && sendState.editingEntryId === null ? (
                  <ComposerRecoveryBanner
                    icon="history"
                    className="composer-session-draft-banner"
                    text={t('composer.draft.savedSessionBanner', { preview: sendState.savedSessionDraft.text.replace(/\s+/g, ' ').trim().slice(0, 48) || displayModel(sendState.savedSessionDraft.modelOverride?.model).title || sendState.savedSessionDraft.modelOverride?.thinkingLevel || t('composer.queue.referencesCount', { count: sendState.savedSessionDraft.references.length }) })}
                  >
                    <Button variant="secondary" size="xs" onClick={sendState.restoreSavedSessionDraft}>{t('composer.send.restoreDraft')}</Button>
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
                    <Button variant="ghost" size="xs" icon="x" className="composer-edit-cancel" onClick={sendState.cancelEdit} title={hideKeyboardHints ? t('common.cancel') : t('conv.composer.cancelEditTitle')}>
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
                onPasteFiles={wiring.onPaste}
              />
            ) : undefined,
          modelPicker: <ModelPicker conversation={conversation} isSplit={isSplit} nextTurnMode={nextTurnMode}
            onSessionChange={() => sendState.clearModelOverride(draftModel)} onReturnFocus={wiring.returnFocusToTextarea} />,
          history: { items: mergedInputHistory, disabled: sendState.sending || sendState.templateSession !== undefined, onSelect: sendState.applyHistoryRecall },
          toolbar: <PluginSlot {...slotBase} name={COMPOSER_TOOLBAR_SLOT} className="composer-toolbar-slot" slotProps={composerSlotProps} />,
          sendControls: (
            <span className="composer-send-controls" onMouseDown={(e) => { if (collapsedRef.current) e.preventDefault() }}>
              <ComposerSendControls
                working={working}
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
