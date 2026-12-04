import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ComposerMenuSlotProps, ComposerScopeProps, ConversationSummary, WhenBusy } from '@helmx/protocol/browser'
import {
  COMPOSER_DOCK_SLOT,
  COMPOSER_MENU_SLOT,
  COMPOSER_STATUS_SLOT,
  COMPOSER_TOOLBAR_SLOT,
  CORE_WORKSPACE_REF_PROVIDER,
} from '@helmx/protocol/browser'
import { Button, HelmxIcon, Kbd } from '@helmx/ui'
import {
  ComposerCommandContext,
  PluginSlot,
  createComposerCommandRegistry,
  useSharedNowMs,
  type ModelPickerNextTurnMode,
} from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { findComposerShortcutCommand, pluginSlashCommandsFor } from '../lib/commands-model.js'
import { isImeComposing } from '../lib/ime.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import {
  useConversationDetail,
  useGroupedUi,
  useHelmxExternalStore,
  useProfilesSlice,
  useStoreActions,
  useTemplates,
} from '../lib/store-context.js'
import { shouldOpenCenterInRightSplit } from '../lib/types.js'
import { conversationSkillScope } from '../skills/skill-scope-model.js'
import { useLocalFilePreviewUrls } from './use-image-preview-urls.js'
import { AskDock } from './AskDock.js'
import { ComposerCommandBanner } from './ComposerCommandBanner.js'
import {
  ComposerInputShell,
  type ComposerAttachmentItem,
  type ComposerReferenceItem,
} from './ComposerInputShell.js'
import {
  contextReferenceKey,
  contextReferenceTooltip,
  parseWorkspaceReferenceTarget,
} from './context-references.js'
import {
  buildComposerCompletionGroup,
  buildComposerDndGroup,
  buildComposerDraftGroup,
  buildComposerPlusMenuGroup,
} from './composer-shell-props.js'
import { ComposerSendControls } from './ComposerSendControls.js'
import { ModelPicker } from './ModelPicker.js'
import { SessionEnvBar } from './SessionEnvBar.js'
import {
  focusComposerInput,
  useComposerController,
  useFocusComposerShortcut,
} from './composer-controller.js'
import {
  busyEnterMode,
  canConfigureSessionEnv,
  getComposerPlaceholder,
  normalizeNextTurnOverride,
  sameNextTurnOverride,
  type NextTurnModelOverride,
} from './composer-model.js'
import { useComposerSend, type ComposerPrefill } from './composer-send.js'
import {
  conversationDurationLabel,
  conversationDurationNeedsLiveClock,
} from './conversation-duration-model.js'
import { useConversationDirtySink } from './conversation-window-model.js'
import {
  canRecallOnArrowUp,
  isComposerSubmitEnterEvent,
  isPlainArrowUpEvent,
  latestRecallableQueuedInput,
} from './keybindings-model.js'
import {
  mergePromptTemplates,
  presetOfTemplate,
  type PromptTemplateModelPreset,
  type ResolvedPromptTemplate,
} from './prompt-templates-model.js'
import { lastEditableHumanInput } from './timeline-model.js'
import {
  TemplateSlotComposer,
  type TemplateSlotComposerHandle,
} from './TemplateSlotComposer.js'
import { useComposerAttachments } from './use-composer-attachments.js'
import { useComposerCompletions } from './use-composer-completions.js'

export interface ComposerProps {
  conversation: ConversationSummary
  /** 请求回填文本（时间线「编辑并重发」）；每次递增 tick 保证同文本也能再次触发。 */
  prefill: ComposerPrefill | null
  /** 当前正在编辑的历史消息 entryId（通知父层同步高亮时间线对应条目）。 */
  onEditingEntryIdChange?: (entryId: number | null) => void
  /** 真实发送请求开始/结束时通知父层（在途反馈；斜杠命令不触发）。 */
  onSendingChange?: (sending: boolean) => void
  /** /new 新话题入口：进入本智能体待命页（首次发送才落库）；宿主传入面板位置明确的导航回调。 */
  onNewThread?: (opts?: { flush?: boolean }) => void
  isSplit?: boolean
  staged?: boolean
}

function ConversationDurationStatus({ conversation }: { conversation: ConversationSummary }) {
  const { t } = useWebLocale()
  const liveActive = conversationDurationNeedsLiveClock(conversation)
  const nowMs = useSharedNowMs(liveActive)
  const label = conversationDurationLabel(conversation, nowMs, t)
  if (label === null) return null
  return (
    <span className="composer-duration-status">
      <span className="mono tabular-nums">{label}</span>
    </span>
  )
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
  const { openTarget, openArtifactPreview, openFilePreview } = useStoreActions()
  const detail = useConversationDetail(conversation.id)
  const groupedUi = useGroupedUi()
  const { profiles } = useProfilesSlice()
  const globalTemplates = useTemplates()
  const { locale, t } = useWebLocale()
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  useFocusComposerShortcut({
    textareaRef,
    panel: isSplit ? 'split' : 'primary',
    staged,
  })

  const compacting = conversation.contextUsage?.compacting === true
  const working = conversation.status === 'working' || conversation.status === 'blocked' || compacting
  const isMobile = useIsMobileViewport()
  const detailEntries = detail?.nextCursor && !detail.entries.some((entry) => entry.kind === 'pi.reset')
    ? undefined
    : detail?.entries
  const envConfigurable = canConfigureSessionEnv(detailEntries, conversation.status)

  const slashPluginCommands = useMemo(
    () => pluginSlashCommandsFor(groupedUi.commands, conversation),
    [groupedUi.commands, conversation],
  )
  const menuSlotPluginIds = useMemo(
    () =>
      new Set(
        groupedUi.pluginSlots
          .filter((entry) => entry.spec.target === COMPOSER_MENU_SLOT)
          .map((entry) => entry.pluginId),
      ),
    [groupedUi.pluginSlots],
  )
  const plusMenuCommands = useMemo(
    () => slashPluginCommands.filter((cmd) => !menuSlotPluginIds.has(cmd.pluginId)),
    [slashPluginCommands, menuSlotPluginIds],
  )

  const [nextTurnState, setNextTurnState] = useState<{
    conversationId: number
    override: NextTurnModelOverride
  } | null>(null)
  const rawNextTurnOverride =
    nextTurnState !== null && nextTurnState.conversationId === conversation.id
      ? nextTurnState.override
      : null
  const consumeNextTurnOverride = useCallback(
    (consumed: NextTurnModelOverride) => {
      setNextTurnState((current) => {
        if (current === null || current.conversationId !== conversation.id) return current
        return sameNextTurnOverride(current.override, consumed) ? null : current
      })
    },
    [conversation.id],
  )
  const nextTurnAllowedRef = useRef(false)
  const applyTemplateNextTurnOverride = useCallback(
    (preset: PromptTemplateModelPreset) => {
      const normalized = normalizeNextTurnOverride(preset)
      if (normalized === undefined) return
      if (!nextTurnAllowedRef.current) {
        externalStore?.actions.pushNotice({
          type: 'notification',
          level: 'info',
          title: t('composer.template.presetSkippedTitle'),
          body: t('composer.template.presetSkippedBody'),
          target: { kind: 'conversation', conversationId: conversation.id },
        })
        return
      }
      setNextTurnState({
        conversationId: conversation.id,
        override: {
          ...normalized,
          modelScope: preset.modelScope ?? 'nextTurn',
          fromTemplate: true,
        },
      })
    },
    [conversation.id, externalStore, t],
  )
  const handleClearTemplatePreset = useCallback(() => {
    setNextTurnState((current) =>
      current?.conversationId === conversation.id && current.override.fromTemplate === true
        ? null
        : current,
    )
  }, [conversation.id])
  const composerDirtyKey = useId()
  const dirtySink = useConversationDirtySink()
  const [commandRegistry] = useState(() => createComposerCommandRegistry())
  const {
    text,
    templateSession,
    attachments,
    references,
    editingEntryId,
    sending,
    uploading,
    runningCommand,
    envBlocker,
    recoverableDraft,
    restoreRecoverableDraft,
    dismissRecoverableDraft,
    sendInFlight,
    setDraftState,
    insertTextState,
    applyStarter,
    applySlashTemplate,
    updateTemplateSlot,
    exitTemplateToPlainText,
    clearTemplateSession,
    readLiveDraft,
    cancelEdit,
    uploadFiles,
    removeAttachment,
    stageReference,
    removeReference,
    applyHistoryEdit,
    withdrawQueuedInput,
    send,
    sendExplicit,
    runPluginCommand,
    runPluginCommandDirect,
    handleEnvBlocker,
    notifyError,
  } = useComposerSend(
    {
      conversation,
      prefill,
      onSendingChange,
      onNewThread,
      textareaRef,
      slashPluginCommands,
      envConfigurable,
      working,
      dirtyKey: composerDirtyKey,
      dirtySink,
      commandRegistry,
      nextTurnOverride:
        !working && conversation.pendingAskCount === 0 ? rawNextTurnOverride : null,
      onApplyNextTurnOverride: applyTemplateNextTurnOverride,
      onClearTemplatePreset: handleClearTemplatePreset,
      onConsumeNextTurnOverride: consumeNextTurnOverride,
    },
    t,
  )

  const nextTurnAllowed =
    !working && conversation.pendingAskCount === 0 && editingEntryId === null
  nextTurnAllowedRef.current = nextTurnAllowed
  useEffect(() => {
    onEditingEntryIdChange?.(editingEntryId)
  }, [editingEntryId, onEditingEntryIdChange])
  useEffect(() => {
    return () => {
      onEditingEntryIdChange?.(null)
    }
  }, [onEditingEntryIdChange])
  const nextTurnOverride = nextTurnAllowed ? rawNextTurnOverride : null
  useEffect(() => {
    if (nextTurnState === null) return
    if (nextTurnState.conversationId !== conversation.id || !nextTurnAllowed) {
      setNextTurnState(null)
    }
  }, [nextTurnState, conversation.id, nextTurnAllowed])

  const handleNextTurnChange = useCallback(
    (override: { model?: string; thinkingLevel?: string } | null) => {
      const normalized = normalizeNextTurnOverride(override)
      setNextTurnState(
        normalized === undefined
          ? null
          : {
              conversationId: conversation.id,
              override: { ...normalized, fromTemplate: false },
            },
      )
    },
    [conversation.id],
  )
  const nextTurnMode = useMemo<ModelPickerNextTurnMode>(
    () => ({
      model: nextTurnOverride?.model,
      thinkingLevel: nextTurnOverride?.thinkingLevel,
      scope: nextTurnOverride?.modelScope,
      busy: working || conversation.pendingAskCount > 0 || editingEntryId !== null || sending,
      onChange: handleNextTurnChange,
    }),
    [
      nextTurnOverride?.model,
      nextTurnOverride?.thinkingLevel,
      nextTurnOverride?.modelScope,
      working,
      conversation.pendingAskCount,
      editingEntryId,
      sending,
      handleNextTurnChange,
    ],
  )

  const conversationProfile = useMemo(
    () => profiles.find((p) => p.id === conversation.profileId),
    [profiles, conversation.profileId],
  )
  const profileStarters =
    conversationProfile?.starters !== undefined && conversationProfile.starters.length > 0
      ? conversationProfile.starters
      : undefined
  const mergedTemplates = useMemo(
    () => mergePromptTemplates(profileStarters, globalTemplates),
    [profileStarters, globalTemplates],
  )
  const handleSelectSlashTemplate = useCallback(
    (tpl: ResolvedPromptTemplate) => {
      applySlashTemplate(tpl.prompt, presetOfTemplate(tpl))
    },
    [applySlashTemplate],
  )
  const templateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const sendWithTemplateValidation = useCallback(
    async (busyMode?: WhenBusy, strict?: boolean): Promise<void> => {
      if (templateSession !== undefined && templateHandleRef.current !== null) {
        if (!templateHandleRef.current.validateAndFocusMissing()) {
          if (strict) throw new Error(t('composer.send.busyOrEmpty'))
          return
        }
      }
      await send(busyMode, strict)
    },
    [send, t, templateSession],
  )
  const conversationScope = useMemo(
    () => conversationSkillScope(conversation),
    [conversation.nodeId, conversation.cwd],
  )

  const completions = useComposerCompletions({
    textareaRef,
    draftText: text,
    isMobile,
    readLiveDraft,
    setDraftState,
    conversation,
    profile: conversationProfile,
    skillScope: conversationScope,
    slashPluginCommands,
    onRunPluginCommand: runPluginCommand,
    templates: mergedTemplates,
    onSelectTemplate: handleSelectSlashTemplate,
    locale,
    resetKey: conversation.id,
    onStageReference: stageReference,
  })

  const handleUploadFiles = useCallback((files: File[]) => {
    void uploadFiles(files)
  }, [uploadFiles])

  const fileHandlers = useComposerAttachments({ onFiles: handleUploadFiles })

  const submitDraft = useCallback(
    (whenBusy?: WhenBusy) => send(whenBusy ?? 'steer', true),
    [send],
  )

  const composer = useComposerController({
    text,
    readDraft: readLiveDraft,
    attachments,
    sending,
    textareaRef,
    setDraftState,
    insertTextState,
    submitDraft,
    submitExplicitText: sendExplicit,
  })

  const composerSlotProps = useMemo<ComposerScopeProps & Record<string, unknown>>(
    () => ({ conversation, composer }),
    [conversation, composer],
  )

  const returnFocusToTextarea = useCallback(() => {
    return focusComposerInput(textareaRef)
  }, [])

  const abortTurn = async (): Promise<void> => {
    try {
      await conversationsApi.abort(conversation.id)
    } catch (err) {
      notifyError(t('conv.composer.abortFailed'), err)
    }
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.defaultPrevented || e.nativeEvent.defaultPrevented) return
    if (completions.shouldDeferKeyToPopover(e)) return
    if (e.key === 'Escape' && !completions.slashOpen && !completions.completionOpen && editingEntryId !== null) {
      e.preventDefault()
      e.stopPropagation()
      cancelEdit()
      return
    }
    if (isComposerSubmitEnterEvent(e) && !isImeComposing(e)) {
      e.preventDefault()
      if (editingEntryId !== null) {
        void send('followUp')
        return
      }
      void send(working ? busyEnterMode(e.metaKey || e.ctrlKey) : 'followUp')
      return
    }
    if (
      isPlainArrowUpEvent(e) &&
      !isImeComposing(e) &&
      editingEntryId === null &&
      canRecallOnArrowUp(e.currentTarget.value, e.currentTarget.selectionStart)
    ) {
      const liveQueued = externalStore?.getConversationLive(conversation.id)?.queuedInputs
      const queued = latestRecallableQueuedInput(liveQueued)
      if (queued !== undefined) {
        e.preventDefault()
        void withdrawQueuedInput(queued)
        return
      }
      const target = lastEditableHumanInput(detail?.entries ?? [])
      if (target !== undefined) {
        e.preventDefault()
        applyHistoryEdit(target)
      }
    }
  }

  const imagePreviewInput = useMemo(
    () => attachments.map((att) => ({ key: att.artifactId, file: att.localFile, mimeType: att.mimeType })),
    [attachments],
  )
  const imagePreviewUrls = useLocalFilePreviewUrls(imagePreviewInput)

  const attachmentItems = useMemo<ComposerAttachmentItem[]>(
    () =>
      attachments.map((att) => ({
        key: att.artifactId,
        name: att.name,
        size: att.size,
        icon: 'paperclip',
        previewUrl: imagePreviewUrls.get(att.artifactId),
        onPreview: () =>
          openArtifactPreview({
            artifactId: att.artifactId,
            conversationId: conversation.id,
          }),
        onRemove: () => removeAttachment(att.artifactId),
      })),
    [attachments, imagePreviewUrls, removeAttachment, openArtifactPreview, conversation.id],
  )

  const referenceItems = useMemo<ComposerReferenceItem[]>(
    () =>
      references.map((ref) => {
        const workspaceTarget =
          ref.provider === CORE_WORKSPACE_REF_PROVIDER
            ? parseWorkspaceReferenceTarget(ref.id)
            : null
        const targetUrl =
          ref.provider !== CORE_WORKSPACE_REF_PROVIDER &&
          ref.target !== undefined &&
          ref.target !== ''
            ? ref.target
            : undefined
        const onPreview =
          workspaceTarget !== null
            ? () =>
                openFilePreview({
                  conversationId: conversation.id,
                  path: workspaceTarget.path,
                  ...(workspaceTarget.startLine !== undefined ? { startLine: workspaceTarget.startLine } : {}),
                  ...(workspaceTarget.endLine !== undefined ? { endLine: workspaceTarget.endLine } : {}),
                })
            : targetUrl !== undefined
              ? () => openTarget(targetUrl, { split: true })
              : undefined
        return {
          key: contextReferenceKey(ref),
          label: ref.label,
          icon: ref.icon ?? 'file-text',
          title: contextReferenceTooltip(ref),
          ...(onPreview !== undefined ? { onPreview } : {}),
          removeDisabled: sending,
          onRemove: () => removeReference(ref),
        }
      }),
    [references, conversation.id, openFilePreview, openTarget, sending, removeReference],
  )

  return (
    <ComposerCommandContext.Provider value={commandRegistry}>
      <ComposerInputShell
          attachments={attachmentItems}
          references={referenceItems}
          shortcuts={{
            panel: isSplit ? 'split' : 'primary',
            active: staged,
            onRunShortcutCommand: (pluginId, commandId, source) => {
              const cmd = findComposerShortcutCommand(
                groupedUi.commands,
                pluginId,
                commandId,
                conversation,
                { hasLocalHandler: (p, id) => commandRegistry.has(p, id) },
              )
              if (cmd !== undefined) runPluginCommandDirect(cmd, { source: source ?? 'shortcut' })
            },
          }}
          draft={buildComposerDraftGroup({
            textareaRef,
            ariaLabel: t('conv.composer.inputAria'),
            value: text,
            placeholder: getComposerPlaceholder(working, isMobile, t),
            onDraftTextChange: setDraftState,
            onKeyDown,
            completions,
            fileHandlers,
          })}
          dnd={buildComposerDndGroup(fileHandlers)}
          plusMenu={buildComposerPlusMenuGroup(fileHandlers, {
            uploadButtonLabel: t('composer.plusMenu.upload'),
            renderSlot: (closeMenu) => (
              <PluginSlot
                ownerPluginId="builtin:composer"
                name={COMPOSER_MENU_SLOT}
                conversationId={conversation.id}
                composer={composer}
                slotProps={{ ...composerSlotProps, onCloseMenu: closeMenu } satisfies ComposerMenuSlotProps & Record<string, unknown>}
              />
            ),
            commands: plusMenuCommands,
            commandsDisabled: runningCommand !== null,
            onRunCommand: runPluginCommandDirect,
            onManageTemplates: () =>
              openTarget(
                { kind: 'profiles', tab: 'templates' },
                shouldOpenCenterInRightSplit(isSplit, externalStore?.getRightStage().tabs.length ?? 0)
                  ? { split: true }
                  : undefined,
              ),
            ...(profileStarters !== undefined || globalTemplates.length > 0
              ? {
                  starters: profileStarters,
                  globalTemplates: globalTemplates.length > 0 ? globalTemplates : undefined,
                  startersDisabled: sendInFlight,
                  onApplyStarter: applyStarter,
                }
              : {}),
          })}
          completions={buildComposerCompletionGroup(completions)}
          slots={{
            aboveBox: (
              <>
                <PluginSlot
                  ownerPluginId="builtin:composer"
                  name={COMPOSER_DOCK_SLOT}
                  conversationId={conversation.id}
                  composer={composer}
                  className="composer-dock-slot"
                  slotProps={composerSlotProps}
                />
                <AskDock
                  conversationId={conversation.id}
                  shortcutPanel={isSplit ? 'split' : 'primary'}
                  shortcutActive={staged}
                  onFocusReturn={returnFocusToTextarea}
                />
                {envConfigurable ? (
                  <SessionEnvBar
                    key={`env-${conversation.id}`}
                    conversation={conversation}
                    sendBlocked={sendInFlight}
                    onBlockerChange={handleEnvBlocker}
                  />
                ) : null}
              </>
            ),
            boxBanner:
              editingEntryId !== null || runningCommand !== null || recoverableDraft !== null ? (
                <>
                  {runningCommand !== null ? <ComposerCommandBanner command={runningCommand} /> : null}
                  {recoverableDraft !== null ? (
                    <div className="composer-recovery-banner" role="status">
                      <span className="composer-edit-banner-text">
                        <HelmxIcon name="rotate-ccw" size={12} />
                        <span>
                          {t(
                            recoverableDraft.kind === 'failed'
                              ? 'composer.send.recoverableBannerFailed'
                              : 'composer.send.recoverableBannerWithdrawn',
                          )}
                        </span>
                      </span>
                      <span className="composer-recovery-actions">
                        <Button
                          variant="secondary"
                          size="xs"
                          onClick={restoreRecoverableDraft}
                        >
                          {t('composer.send.restoreDraft')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          icon="x"
                          onClick={dismissRecoverableDraft}
                        >
                          {t('composer.send.dismissDraft')}
                        </Button>
                      </span>
                    </div>
                  ) : null}
                  {editingEntryId !== null ? (
                    <div className="composer-edit-banner" role="status">
                      <span className="composer-edit-banner-text">
                        <HelmxIcon name="edit" size={12} />
                        <span>{working ? t('conv.composer.editingWorking') : t('conv.composer.editingIdle')}</span>
                      </span>
                      <Button
                        variant="ghost"
                        size="xs"
                        icon="x"
                        className="composer-edit-cancel"
                        onClick={cancelEdit}
                        title={t('conv.composer.cancelEditTitle')}
                      >
                        <span>{t('common.cancel')}</span>
                        <Kbd size="sm" desktopOnly>Esc</Kbd>
                      </Button>
                    </div>
                  ) : null}
                </>
              ) : undefined,
            templateEditor:
              templateSession !== undefined ? (
                <TemplateSlotComposer
                  handleRef={templateHandleRef}
                  session={templateSession}
                  disabled={sendInFlight}
                  browseNodeId={conversation.nodeId || 'local'}
                  onSlotChange={updateTemplateSlot}
                  onSubmit={(ev) => {
                    void sendWithTemplateValidation(working ? busyEnterMode(ev.metaKey || ev.ctrlKey) : 'followUp')
                  }}
                  onEditAsText={exitTemplateToPlainText}
                  onClear={clearTemplateSession}
                  onPasteFiles={fileHandlers.onPaste}
                />
              ) : undefined,
            modelPicker: (
              <ModelPicker
                conversation={conversation}
                isSplit={isSplit}
                nextTurnMode={nextTurnMode}
                onReturnFocus={returnFocusToTextarea}
              />
            ),
            toolbar: (
              <PluginSlot
                ownerPluginId="builtin:composer"
                name={COMPOSER_TOOLBAR_SLOT}
                conversationId={conversation.id}
                composer={composer}
                className="composer-toolbar-slot"
                slotProps={composerSlotProps}
              />
            ),
            sendControls: (
              <ComposerSendControls
                working={working}
                editingEntryId={editingEntryId}
                sending={sending}
                uploading={uploading}
                commandRunning={runningCommand !== null}
                envBlocker={envBlocker}
                text={text}
                hasAttachments={attachments.length > 0}
                hasReferences={references.length > 0}
                send={sendWithTemplateValidation}
                abortTurn={abortTurn}
              />
            ),
            statusRow: (
              <>
                <ConversationDurationStatus conversation={conversation} />
                <PluginSlot
                  ownerPluginId="builtin:composer"
                  name={COMPOSER_STATUS_SLOT}
                  conversationId={conversation.id}
                  composer={composer}
                  className="composer-status-slot"
                  slotProps={composerSlotProps}
                />
              </>
            ),
          }}
        />
    </ComposerCommandContext.Provider>
  )
})
