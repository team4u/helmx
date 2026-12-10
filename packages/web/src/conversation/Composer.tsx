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
import { ComposerInputShell, type ComposerAttachmentItem, type ComposerReferenceItem } from './ComposerInputShell.js'
import { contextReferenceKey, contextReferenceTooltip, parseWorkspaceReferenceTarget } from './context-references.js'
import {
  buildComposerCompletionGroup,
  buildComposerDndGroup,
  buildComposerDraftGroup,
  buildComposerPlusMenuGroup,
} from './composer-shell-props.js'
import { ComposerSendControls } from './ComposerSendControls.js'
import { ModelPicker } from './ModelPicker.js'
import { SessionEnvBar } from './SessionEnvBar.js'
import { focusComposerInput, useComposerController, useFocusComposerShortcut } from './composer-controller.js'
import {
  busyEnterMode,
  canConfigureSessionEnv,
  getComposerPlaceholder,
  normalizeNextTurnOverride,
  sameNextTurnOverride,
  type NextTurnModelOverride,
} from './composer-model.js'
import { useComposerSend, type ComposerPrefill } from './composer-send.js'
import { conversationDurationLabel, conversationDurationNeedsLiveClock } from './conversation-duration-model.js'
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
import { TemplateSlotComposer, type TemplateSlotComposerHandle } from './TemplateSlotComposer.js'
import { useComposerAttachments } from './use-composer-attachments.js'
import { useComposerCompletions } from './use-composer-completions.js'

export interface ComposerProps {
  conversation: ConversationSummary
  prefill: ComposerPrefill | null
  onEditingEntryIdChange?: (entryId: number | null) => void
  onSendingChange?: (sending: boolean) => void
  onNewThread?: (opts?: { flush?: boolean }) => void
  isSplit?: boolean
  staged?: boolean
}

function ConversationDurationStatus({ conversation }: { conversation: ConversationSummary }) {
  const { t } = useWebLocale()
  const nowMs = useSharedNowMs(conversationDurationNeedsLiveClock(conversation))
  const label = conversationDurationLabel(conversation, nowMs, t)
  return label === null ? null : (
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
  const templateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const panel = isSplit ? 'split' : 'primary'

  useFocusComposerShortcut({ textareaRef, templateComposerRef: templateHandleRef, panel, staged })

  const compacting = conversation.contextUsage?.compacting === true
  const working = conversation.status === 'working' || conversation.status === 'blocked' || compacting
  const isMobile = useIsMobileViewport()
  const detailEntries =
    detail?.nextCursor && !detail.entries.some((entry) => entry.kind === 'pi.reset') ? undefined : detail?.entries
  const envConfigurable = canConfigureSessionEnv(detailEntries, conversation.status)

  const slashPluginCommands = useMemo(() => pluginSlashCommandsFor(groupedUi.commands, conversation), [groupedUi.commands, conversation])
  const plusMenuCommands = useMemo(() => {
    const slotIds = new Set(groupedUi.pluginSlots.filter((e) => e.spec.target === COMPOSER_MENU_SLOT).map((e) => e.pluginId))
    return slashPluginCommands.filter((cmd) => !slotIds.has(cmd.pluginId))
  }, [slashPluginCommands, groupedUi.pluginSlots])

  const [nextTurnState, setNextTurnState] = useState<{ conversationId: number; override: NextTurnModelOverride } | null>(null)
  const nextTurnAllowed = !working && conversation.pendingAskCount === 0
  const nextTurnAllowedRef = useRef(nextTurnAllowed)
  nextTurnAllowedRef.current = nextTurnAllowed
  const nextTurnOverride = nextTurnAllowed && nextTurnState?.conversationId === conversation.id ? nextTurnState.override : null

  const consumeNextTurnOverride = useCallback(
    (consumed: NextTurnModelOverride) => {
      setNextTurnState((cur) =>
        cur !== null && cur.conversationId === conversation.id && sameNextTurnOverride(cur.override, consumed) ? null : cur,
      )
    },
    [conversation.id],
  )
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
        override: { ...normalized, modelScope: preset.modelScope ?? 'nextTurn', fromTemplate: true },
      })
    },
    [conversation.id, externalStore, t],
  )
  const handleClearTemplatePreset = useCallback(() => {
    setNextTurnState((cur) => (cur?.conversationId === conversation.id && cur.override.fromTemplate === true ? null : cur))
  }, [conversation.id])

  const composerDirtyKey = useId()
  const dirtySink = useConversationDirtySink()
  const [commandRegistry] = useState(() => createComposerCommandRegistry())
  const sendState = useComposerSend(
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
      nextTurnOverride,
      onApplyNextTurnOverride: applyTemplateNextTurnOverride,
      onClearTemplatePreset: handleClearTemplatePreset,
      onConsumeNextTurnOverride: consumeNextTurnOverride,
    },
    t,
  )

  useEffect(() => {
    onEditingEntryIdChange?.(sendState.editingEntryId)
  }, [sendState.editingEntryId, onEditingEntryIdChange])
  useEffect(() => () => onEditingEntryIdChange?.(null), [onEditingEntryIdChange])
  useEffect(() => {
    if (nextTurnState !== null && (nextTurnState.conversationId !== conversation.id || !nextTurnAllowed)) setNextTurnState(null)
  }, [nextTurnState, conversation.id, nextTurnAllowed])

  const handleNextTurnChange = useCallback(
    (override: { model?: string; thinkingLevel?: string } | null) => {
      const normalized = normalizeNextTurnOverride(override)
      setNextTurnState(normalized ? { conversationId: conversation.id, override: { ...normalized, fromTemplate: false } } : null)
    },
    [conversation.id],
  )
  const nextTurnMode = useMemo<ModelPickerNextTurnMode>(
    () => ({
      model: nextTurnOverride?.model,
      thinkingLevel: nextTurnOverride?.thinkingLevel,
      scope: nextTurnOverride?.modelScope,
      busy: working || conversation.pendingAskCount > 0 || sendState.sending,
      onChange: handleNextTurnChange,
    }),
    [nextTurnOverride, working, conversation.pendingAskCount, sendState.sending, handleNextTurnChange],
  )

  const conversationProfile = useMemo(() => profiles.find((p) => p.id === conversation.profileId), [profiles, conversation.profileId])
  const profileStarters = conversationProfile?.starters?.length ? conversationProfile.starters : undefined
  const mergedTemplates = useMemo(() => mergePromptTemplates(profileStarters, globalTemplates), [profileStarters, globalTemplates])
  const handleSelectSlashTemplate = useCallback(
    (tpl: ResolvedPromptTemplate) =>
      sendState.applySlashTemplate(
        tpl.prompt,
        presetOfTemplate(tpl),
        tpl.autoSend === true ? { autoSend: true } : undefined,
      ),
    [sendState.applySlashTemplate],
  )
  const sendWithTemplateValidation = useCallback(
    async (busyMode?: WhenBusy, strict?: boolean): Promise<void> => {
      if (sendState.templateSession !== undefined && templateHandleRef.current && !templateHandleRef.current.validateAndFocusMissing()) {
        if (strict) throw new Error(t('composer.send.busyOrEmpty'))
        return
      }
      await sendState.send(busyMode, strict)
    },
    [sendState.send, sendState.templateSession, t],
  )
  const conversationScope = useMemo(() => conversationSkillScope(conversation), [conversation.nodeId, conversation.cwd])

  const completions = useComposerCompletions({
    textareaRef,
    draftText: sendState.text,
    isMobile,
    readLiveDraft: sendState.readLiveDraft,
    setDraftState: sendState.setDraftState,
    conversation,
    profile: conversationProfile,
    skillScope: conversationScope,
    slashPluginCommands,
    onRunPluginCommand: sendState.runPluginCommand,
    templates: mergedTemplates,
    onSelectTemplate: handleSelectSlashTemplate,
    locale,
    resetKey: conversation.id,
    onStageReference: sendState.stageReference,
  })

  const handleUploadFiles = useCallback((files: File[]) => void sendState.uploadFiles(files), [sendState.uploadFiles])
  const fileHandlers = useComposerAttachments({ onFiles: handleUploadFiles })
  const submitDraft = useCallback((whenBusy?: WhenBusy) => sendState.send(whenBusy ?? 'steer', true), [sendState.send])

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
  const returnFocusToTextarea = useCallback(() => focusComposerInput(textareaRef), [])

  const abortTurn = async (): Promise<void> => {
    try {
      await conversationsApi.abort(conversation.id)
    } catch (err) {
      sendState.notifyError(t('conv.composer.abortFailed'), err)
    }
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.defaultPrevented || e.nativeEvent.defaultPrevented || completions.shouldDeferKeyToPopover(e)) return
    if (e.key === 'Escape' && !completions.slashOpen && !completions.completionOpen && sendState.editingEntryId !== null) {
      e.preventDefault()
      e.stopPropagation()
      sendState.cancelEdit()
      return
    }
    if (isComposerSubmitEnterEvent(e) && !isImeComposing(e)) {
      e.preventDefault()
      void sendState.send(sendState.editingEntryId !== null ? 'followUp' : working ? busyEnterMode(e.metaKey || e.ctrlKey) : 'followUp')
      return
    }
    if (
      isPlainArrowUpEvent(e) &&
      !isImeComposing(e) &&
      sendState.editingEntryId === null &&
      canRecallOnArrowUp(e.currentTarget.value, e.currentTarget.selectionStart)
    ) {
      const queued = latestRecallableQueuedInput(externalStore?.getConversationLive(conversation.id)?.queuedInputs)
      if (queued !== undefined) {
        e.preventDefault()
        void sendState.withdrawQueuedInput(queued)
        return
      }
      const target = lastEditableHumanInput(detail?.entries ?? [])
      if (target !== undefined) {
        e.preventDefault()
        sendState.applyHistoryEdit(target)
      }
    }
  }

  const imagePreviewInput = useMemo(
    () => sendState.attachments.map((att) => ({ key: att.artifactId, file: att.localFile, mimeType: att.mimeType })),
    [sendState.attachments],
  )
  const imagePreviewUrls = useLocalFilePreviewUrls(imagePreviewInput)

  const attachmentItems = useMemo<ComposerAttachmentItem[]>(
    () =>
      sendState.attachments.map((att) => ({
        key: att.artifactId,
        name: att.name,
        size: att.size,
        icon: 'paperclip',
        previewUrl: imagePreviewUrls.get(att.artifactId),
        onPreview: () => openArtifactPreview({ artifactId: att.artifactId, conversationId: conversation.id }),
        onRemove: () => sendState.removeAttachment(att.artifactId),
      })),
    [sendState.attachments, imagePreviewUrls, sendState.removeAttachment, openArtifactPreview, conversation.id],
  )

  const referenceItems = useMemo<ComposerReferenceItem[]>(
    () =>
      sendState.references.map((ref) => {
        const ws = ref.provider === CORE_WORKSPACE_REF_PROVIDER ? parseWorkspaceReferenceTarget(ref.id) : null
        const targetUrl = ref.provider !== CORE_WORKSPACE_REF_PROVIDER && ref.target ? ref.target : undefined
        const onPreview = ws
          ? () =>
              openFilePreview({
                conversationId: conversation.id,
                path: ws.path,
                ...(ws.startLine !== undefined ? { startLine: ws.startLine } : {}),
                ...(ws.endLine !== undefined ? { endLine: ws.endLine } : {}),
              })
          : targetUrl
            ? () => openTarget(targetUrl, { split: true })
            : undefined
        return {
          key: contextReferenceKey(ref),
          label: ref.label,
          icon: ref.icon ?? 'file-text',
          title: contextReferenceTooltip(ref),
          ...(onPreview ? { onPreview } : {}),
          removeDisabled: sendState.sending,
          onRemove: () => sendState.removeReference(ref),
        }
      }),
    [sendState.references, conversation.id, openFilePreview, openTarget, sendState.sending, sendState.removeReference],
  )

  const slotBase = { ownerPluginId: 'builtin:composer', conversationId: conversation.id, composer }

  return (
    <ComposerCommandContext.Provider value={commandRegistry}>
      <ComposerInputShell
        attachments={attachmentItems}
        references={referenceItems}
        shortcuts={{
          panel,
          active: staged,
          onRunShortcutCommand: (pluginId, commandId, source) => {
            const cmd = findComposerShortcutCommand(groupedUi.commands, pluginId, commandId, conversation, {
              hasLocalHandler: (p, id) => commandRegistry.has(p, id),
            })
            if (cmd !== undefined) sendState.runPluginCommandDirect(cmd, { source: source ?? 'shortcut' })
          },
        }}
        draft={buildComposerDraftGroup({
          textareaRef,
          ariaLabel: t('conv.composer.inputAria'),
          value: sendState.text,
          placeholder: getComposerPlaceholder(working, isMobile, t),
          onDraftTextChange: sendState.setDraftState,
          onKeyDown,
          completions,
          fileHandlers,
        })}
        dnd={buildComposerDndGroup(fileHandlers)}
        plusMenu={buildComposerPlusMenuGroup(fileHandlers, {
          uploadButtonLabel: t('composer.plusMenu.upload'),
          renderSlot: (closeMenu) => (
            <PluginSlot
              {...slotBase}
              name={COMPOSER_MENU_SLOT}
              slotProps={{ ...composerSlotProps, onCloseMenu: closeMenu } satisfies ComposerMenuSlotProps & Record<string, unknown>}
            />
          ),
          commands: plusMenuCommands,
          commandsDisabled: sendState.runningCommand !== null,
          onRunCommand: sendState.runPluginCommandDirect,
          onManageTemplates: () =>
            openTarget(
              { kind: 'profiles', tab: 'templates' },
              shouldOpenCenterInRightSplit(isSplit, externalStore?.getRightStage().tabs.length ?? 0) ? { split: true } : undefined,
            ),
          ...(profileStarters !== undefined || globalTemplates.length > 0
            ? {
                starters: profileStarters,
                globalTemplates: globalTemplates.length > 0 ? globalTemplates : undefined,
                startersDisabled: sendState.sendInFlight,
                onApplyStarter: sendState.applyStarter,
              }
            : {}),
        })}
        completions={buildComposerCompletionGroup(completions)}
        slots={{
          aboveBox: (
            <>
              <PluginSlot {...slotBase} name={COMPOSER_DOCK_SLOT} className="composer-dock-slot" slotProps={composerSlotProps} />
              <AskDock conversationId={conversation.id} shortcutPanel={panel} shortcutActive={staged} onFocusReturn={returnFocusToTextarea} />
              {envConfigurable ? (
                <SessionEnvBar key={`env-${conversation.id}`} conversation={conversation} sendBlocked={sendState.sendInFlight} onBlockerChange={sendState.handleEnvBlocker} />
              ) : null}
            </>
          ),
          boxBanner:
            sendState.editingEntryId !== null || sendState.runningCommand !== null || sendState.recoverableDraft !== null ? (
              <>
                {sendState.runningCommand !== null ? <ComposerCommandBanner command={sendState.runningCommand} /> : null}
                {sendState.recoverableDraft !== null ? (
                  <div className="composer-recovery-banner" role="status">
                    <span className="composer-edit-banner-text">
                      <HelmxIcon name="rotate-ccw" size={12} />
                      <span>
                        {t(
                          sendState.recoverableDraft.kind === 'failed'
                            ? 'composer.send.recoverableBannerFailed'
                            : 'composer.send.recoverableBannerWithdrawn',
                        )}
                      </span>
                    </span>
                    <span className="composer-recovery-actions">
                      <Button variant="secondary" size="xs" onClick={sendState.restoreRecoverableDraft}>{t('composer.send.restoreDraft')}</Button>
                      <Button variant="ghost" size="xs" icon="x" onClick={sendState.dismissRecoverableDraft}>{t('composer.send.dismissDraft')}</Button>
                    </span>
                  </div>
                ) : null}
                {sendState.editingEntryId !== null ? (
                  <div className="composer-edit-banner" role="status">
                    <span className="composer-edit-banner-text">
                      <HelmxIcon name="edit" size={12} />
                      <span>{t(working ? 'conv.composer.editingWorking' : 'conv.composer.editingIdle')}</span>
                    </span>
                    <Button variant="ghost" size="xs" icon="x" className="composer-edit-cancel" onClick={sendState.cancelEdit} title={t('conv.composer.cancelEditTitle')}>
                      <span>{t('common.cancel')}</span>
                      <Kbd size="sm" desktopOnly>Esc</Kbd>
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
                onSubmit={(ev) => void sendWithTemplateValidation(working ? busyEnterMode(ev.metaKey || ev.ctrlKey) : 'followUp')}
                onEditAsText={sendState.exitTemplateToPlainText}
                onClear={sendState.clearTemplateSession}
                onPasteFiles={fileHandlers.onPaste}
              />
            ) : undefined,
          modelPicker: <ModelPicker conversation={conversation} isSplit={isSplit} nextTurnMode={nextTurnMode} onReturnFocus={returnFocusToTextarea} />,
          toolbar: <PluginSlot {...slotBase} name={COMPOSER_TOOLBAR_SLOT} className="composer-toolbar-slot" slotProps={composerSlotProps} />,
          sendControls: (
            <ComposerSendControls
              working={working}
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
          ),
          statusRow: (
            <>
              <ConversationDurationStatus conversation={conversation} />
              <PluginSlot {...slotBase} name={COMPOSER_STATUS_SLOT} className="composer-status-slot" slotProps={composerSlotProps} />
            </>
          ),
        }}
      />
    </ComposerCommandContext.Provider>
  )
})
