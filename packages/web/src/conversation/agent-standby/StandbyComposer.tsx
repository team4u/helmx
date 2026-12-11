/**
 * Standby composer: the input shell (shared with the active-conversation Composer) bound to
 * the standby draft store — completions, file handlers, attachment chips, plugin menu /
 * toolbar / status slots, env bar, model picker and the send control. The draft itself lives
 * in `standby-model` (per standby key), not in component state.
 */
import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react'
import {
  COMPOSER_MENU_SLOT,
  COMPOSER_STATUS_SLOT,
  COMPOSER_TOOLBAR_SLOT,
  CORE_WORKSPACE_REF_PROVIDER,
  type ComposerMenuSlotProps,
  type ComposerStatusSlotProps,
  type ComposerToolbarSlotProps,
  type ContextReference,
  type ConversationScopeTarget,
  type ConversationSummary,
  type Profile,
} from '@helmx/protocol/browser'
import { HelmxIcon, IconButton } from '@helmx/ui'
import { PluginSlot, type ComposerCommandInvokeMeta, type ComposerCommandRegistry } from '@helmx/plugin-client'
import type { ModelCatalogDefaults } from '../../lib/api.js'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { findComposerShortcutCommand, type QualifiedCommand } from '../../lib/commands-model.js'
import { useGroupedUi, useHelmxExternalStore, useStoreActions, useTemplates } from '../../lib/store-context.js'
import { useIsMobileViewport } from '../../lib/use-media-query.js'
import { formatModShortcut } from '../../shell/shortcuts-model.js'
import { shouldOpenCenterInRightSplit } from '../../lib/types.js'
import { isImeComposing } from '../../lib/ime.js'
import { ComposerCommandBanner } from '../ComposerCommandBanner.js'
import {
  ComposerInputShell,
  type ComposerAttachmentItem,
  type ComposerReferenceItem,
} from '../ComposerInputShell.js'
import { focusComposerInput } from '../composer-controller.js'
import {
  buildComposerCompletionGroup,
  buildComposerDndGroup,
  buildComposerDraftGroup,
  buildComposerPlusMenuGroup,
} from '../composer-shell-props.js'
import { StandbyModelPicker } from '../StandbyControls.js'
import { resolveStandbyEffectiveModel, setStandbyDraftInputMeta, updateStandbyDraft, getStandbyDraft, type StandbyDraftState, type StandbyModelDefaultEnv } from '../standby-model.js'
import { standbySkillScope } from '../../skills/skill-scope-model.js'
import { isComposerSubmitEnterEvent } from '../keybindings-model.js'
import { useComposerAttachments } from '../use-composer-attachments.js'
import { useComposerCompletions } from '../use-composer-completions.js'
import { useLocalFilePreviewUrls } from '../use-image-preview-urls.js'
import {
  TemplateSlotComposer,
  type TemplateSlotComposerHandle,
} from '../TemplateSlotComposer.js'
import {
  mergePromptTemplates,
  presetOfTemplate,
  type ApplyStarterOptions,
  type PromptTemplateModelPreset,
  type ResolvedPromptTemplate,
} from '../prompt-templates-model.js'
import { updateTemplateSessionValue } from '../template-slots-model.js'
import {
  contextReferenceKey,
  contextReferenceTooltip,
  mergeContextReferences,
  parseWorkspaceReferenceTarget,
  removeContextReference,
} from '../context-references.js'
import { buildStandbyAttachmentItems } from './standby-attachment-items.js'
import { StandbyComposerAboveBox } from './StandbyComposerAboveBox.js'

interface StandbyComposerProps {
  draftKey: string
  draft: StandbyDraftState
  profile: Profile
  modelDefaults: ModelCatalogDefaults
  modelDefaultEnv?: StandbyModelDefaultEnv
  envError: string | null
  anchored: boolean
  anchoredConversation: ConversationSummary | undefined
  standbyScopeTarget?: ConversationScopeTarget
  commandRegistry?: ComposerCommandRegistry
  runningCommand: QualifiedCommand | null
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  onRunPluginCommand: (cmd: QualifiedCommand) => void
  onRunPluginCommandDirect?: (cmd: QualifiedCommand, meta?: ComposerCommandInvokeMeta) => void
  isSplit?: boolean
  textareaRef: RefObject<HTMLTextAreaElement | null>
  templateHandleRef?: RefObject<TemplateSlotComposerHandle | null>
  onSend: () => void
  onAddFiles: (files: ReadonlyArray<File>) => void
  onApplyStarter?: (
    prompt: string,
    preset?: PromptTemplateModelPreset,
    options?: ApplyStarterOptions,
  ) => void
  onApplySlashTemplate?: (
    prompt: string,
    preset?: PromptTemplateModelPreset,
    options?: { autoSend?: boolean },
  ) => void
  onResetEnvToDefault: () => void
}

export function StandbyComposer({
  draftKey,
  draft,
  profile,
  modelDefaults,
  modelDefaultEnv,
  envError,
  anchored,
  anchoredConversation,
  standbyScopeTarget,
  commandRegistry,
  runningCommand,
  slashPluginCommands,
  onRunPluginCommand,
  onRunPluginCommandDirect,
  isSplit,
  textareaRef,
  templateHandleRef: templateHandleRefProp,
  onSend,
  onAddFiles,
  onApplyStarter,
  onApplySlashTemplate,
  onResetEnvToDefault,
}: StandbyComposerProps) {
  const { locale, t } = useWebLocale()
  const externalStore = useHelmxExternalStore()
  const { openTarget, openFilePreview } = useStoreActions()
  const groupedUi = useGroupedUi()
  const globalTemplates = useTemplates()
  const isMobile = useIsMobileViewport()
  const scopeTarget = anchoredConversation === undefined ? standbyScopeTarget : undefined
  const runCommandDirect = onRunPluginCommandDirect ?? onRunPluginCommand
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
  const busy = draft.sending
  const inFlight = busy || runningCommand !== null
  const hasContent =
    draft.text.trim() !== '' ||
    draft.references.length > 0 ||
    draft.localFiles.length > 0 ||
    draft.uploaded.length > 0
  const sendDisabled = inFlight || !hasContent || envError !== null
  const configLocked = busy || anchored
  const effectiveModel = anchoredConversation?.model || resolveStandbyEffectiveModel(
    draft.model,
    profile.model,
    modelDefaults.defaultModel,
  )

  const readLiveDraft = useCallback((): string => getStandbyDraft(draftKey).text, [draftKey])
  const setDraftState = useCallback((next: string): void => {
    updateStandbyDraft(draftKey, { text: next, templateSession: undefined })
  }, [draftKey])
  const setDraftMeta = useCallback((metaKey: string, value: unknown): void => {
    setStandbyDraftInputMeta(draftKey, metaKey, value)
  }, [draftKey])
  const stageReference = useCallback((ref: ContextReference): void => {
    const current = getStandbyDraft(draftKey)
    if (current.sending) return
    const merged = mergeContextReferences(current.references, [ref])
    if (merged.changed) {
      updateStandbyDraft(draftKey, { references: merged.references })
    }
  }, [draftKey])

  const fallbackTemplateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const templateHandleRef = templateHandleRefProp ?? fallbackTemplateHandleRef
  const pendingTextareaFocusRef = useRef<'end' | 'start' | null>(null)

  useEffect(() => {
    if (draft.templateSession !== undefined || pendingTextareaFocusRef.current === null) return
    const mode = pendingTextareaFocusRef.current
    pendingTextareaFocusRef.current = null
    focusComposerInput(textareaRef, mode)
  }, [draft.templateSession, textareaRef])

  const handleTemplateSlotChange = useCallback(
    (name: string, value: string): void => {
      const current = getStandbyDraft(draftKey).templateSession
      if (current === undefined) return
      const next = updateTemplateSessionValue(current, name, value)
      updateStandbyDraft(draftKey, { templateSession: next.session, text: next.text })
    },
    [draftKey],
  )

  const handleExitTemplateToPlainText = useCallback((): void => {
    pendingTextareaFocusRef.current = 'end'
    updateStandbyDraft(draftKey, { templateSession: undefined })
  }, [draftKey])

  const handleClearTemplateSession = useCallback((): void => {
    pendingTextareaFocusRef.current = 'start'
    const rollback = getStandbyDraft(draftKey).templateModelRollback
    updateStandbyDraft(draftKey, {
      text: '',
      templateSession: undefined,
      ...(rollback !== undefined
        ? {
            model: rollback.model,
            thinkingLevel: rollback.thinkingLevel,
            nextTurnModel: rollback.nextTurnModel,
            nextTurnThinkingLevel: rollback.nextTurnThinkingLevel,
            templateModelRollback: undefined,
          }
        : {}),
    })
  }, [draftKey])

  const handleSend = useCallback((): void => {
    if (getStandbyDraft(draftKey).templateSession !== undefined && templateHandleRef.current !== null) {
      if (!templateHandleRef.current.validateAndFocusMissing()) return
    }
    if (!sendDisabled) onSend()
  }, [draftKey, onSend, sendDisabled])

  const profileStarters =
    profile.starters !== undefined && profile.starters.length > 0 ? profile.starters : undefined
  const mergedTemplates = useMemo(
    () => mergePromptTemplates(profileStarters, globalTemplates),
    [profileStarters, globalTemplates],
  )
  const handleSelectSlashTemplate = useCallback(
    (tpl: ResolvedPromptTemplate) => {
      onApplySlashTemplate?.(
        tpl.prompt,
        presetOfTemplate(tpl),
        tpl.autoSend === true ? { autoSend: true } : undefined,
      )
    },
    [onApplySlashTemplate],
  )
  const browseNodeId = draft.envCustomized
    ? (draft.envNodeId || 'local')
    : (modelDefaultEnv?.nodeId || profile.nodeId || 'local')

  const standbyScope = useMemo(
    () => standbySkillScope(draft, profile),
    [draft.envCustomized, draft.envNodeId, draft.envCwd, profile],
  )

  const completions = useComposerCompletions({
    textareaRef,
    draftText: draft.text,
    isMobile,
    readLiveDraft,
    setDraftState,
    conversation: anchoredConversation,
    scopeTarget,
    profile,
    skillScope: standbyScope,
    slashPluginCommands,
    onRunPluginCommand,
    templates: onApplySlashTemplate !== undefined ? mergedTemplates : undefined,
    onSelectTemplate: onApplySlashTemplate !== undefined ? handleSelectSlashTemplate : undefined,
    locale,
    resetKey: draftKey,
    onStageReference: stageReference,
    disabled: busy,
  })

  const fileHandlers = useComposerAttachments({ onFiles: onAddFiles, disabled: busy })

  const returnFocusToTextarea = useCallback(() => {
    return focusComposerInput(textareaRef)
  }, [textareaRef])

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.defaultPrevented || e.nativeEvent.defaultPrevented) return
    if (completions.shouldDeferKeyToPopover(e)) return
    if (isComposerSubmitEnterEvent(e) && !isImeComposing(e)) {
      e.preventDefault()
      if (!sendDisabled) onSend()
    }
  }

  const standbyPreviewInput = useMemo(
    () => draft.localFiles.map((att) => ({ key: att.key, file: att.file, mimeType: att.mimeType })),
    [draft.localFiles],
  )
  const imagePreviewUrls = useLocalFilePreviewUrls(standbyPreviewInput)

  const attachmentItems = useMemo<ComposerAttachmentItem[]>(
    () => buildStandbyAttachmentItems(draft, draftKey, busy, t, imagePreviewUrls),
    [draft.localFiles, draft.uploaded, draftKey, busy, t, imagePreviewUrls],
  )
  const referenceItems = useMemo<ComposerReferenceItem[]>(
    () =>
      draft.references.map((ref) => {
        const workspaceTarget =
          ref.provider === CORE_WORKSPACE_REF_PROVIDER && anchoredConversation !== undefined
            ? parseWorkspaceReferenceTarget(ref.id)
            : null
        const targetUrl =
          ref.provider !== CORE_WORKSPACE_REF_PROVIDER &&
          ref.target !== undefined &&
          ref.target !== ''
            ? ref.target
            : undefined
        const onPreview =
          workspaceTarget !== null && anchoredConversation !== undefined
            ? () =>
                openFilePreview({
                  conversationId: anchoredConversation.id,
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
          removeDisabled: busy,
          onRemove: () => {
            const current = getStandbyDraft(draftKey)
            updateStandbyDraft(draftKey, {
              references: removeContextReference(current.references, ref),
            })
          },
        }
      }),
    [draft.references, draftKey, busy, anchoredConversation, openFilePreview, openTarget],
  )

  return (
    <ComposerInputShell
      attachments={attachmentItems}
      references={referenceItems}
      shortcuts={{
        panel: isSplit ? 'split' : 'primary',
        onRunShortcutCommand: (pluginId, commandId, source) => {
          const cmd = findComposerShortcutCommand(
            groupedUi.commands,
            pluginId,
            commandId,
            anchoredConversation,
            {
              standbyTarget: scopeTarget,
              hasLocalHandler: (p, id) => commandRegistry?.has(p, id) ?? false,
            },
          )
          if (cmd !== undefined) runCommandDirect(cmd, { source: source ?? 'shortcut' })
        },
      }}
      draft={buildComposerDraftGroup({
        textareaRef,
        ariaLabel: t('composer.standby.firstMessageAria', { name: profile.name || profile.id }),
        value: draft.text,
        readOnly: busy,
        placeholder: isMobile
          ? t('composer.standby.placeholderMobile')
          : t('composer.standby.placeholder', { modV: formatModShortcut('V') }),
        onDraftTextChange: setDraftState,
        onKeyDown,
        completions,
        fileHandlers,
      })}
      dnd={buildComposerDndGroup(fileHandlers)}
      plusMenu={buildComposerPlusMenuGroup(fileHandlers, {
        uploadButtonLabel: t('composer.plusMenu.upload'),
        uploadDisabled: busy,
        disabled: busy,
        renderSlot: (closeMenu) => (
          <PluginSlot
            ownerPluginId="builtin:composer"
            name={COMPOSER_MENU_SLOT}
            conversationId={anchoredConversation?.id}
            scopeTarget={scopeTarget}
            slotProps={{
              effectiveModel,
              profileId: profile.id,
              draftMeta: draft.inputMeta,
              setDraftMeta,
              disabled: configLocked,
              onCloseMenu: closeMenu,
            } satisfies ComposerMenuSlotProps}
          />
        ),
        commands: plusMenuCommands,
        commandsDisabled: inFlight,
        onRunCommand: runCommandDirect,
        onManageTemplates: () =>
          openTarget(
            { kind: 'profiles', tab: 'templates' },
            shouldOpenCenterInRightSplit(isSplit, externalStore?.getRightStage().tabs.length ?? 0)
              ? { split: true }
              : undefined,
          ),
        ...(onApplyStarter !== undefined && (profileStarters !== undefined || globalTemplates.length > 0)
          ? {
              starters: profileStarters,
              globalTemplates: globalTemplates.length > 0 ? globalTemplates : undefined,
              startersDisabled: inFlight,
              onApplyStarter,
            }
          : {}),
      })}
      completions={buildComposerCompletionGroup(completions)}
      slots={{
        aboveBox: (
          <StandbyComposerAboveBox
            draftKey={draftKey}
            draft={draft}
            profile={profile}
            modelDefaultEnv={modelDefaultEnv}
            isSplit={isSplit}
            disabled={configLocked}
            onResetToDefault={onResetEnvToDefault}
            onRetry={onSend}
          />
        ),
        boxBanner: runningCommand !== null ? <ComposerCommandBanner command={runningCommand} /> : undefined,
        templateEditor:
          draft.templateSession !== undefined ? (
            <TemplateSlotComposer
              handleRef={templateHandleRef}
              session={draft.templateSession}
              disabled={busy}
              browseNodeId={browseNodeId}
              onSlotChange={handleTemplateSlotChange}
              onSubmit={() => handleSend()}
              onEditAsText={handleExitTemplateToPlainText}
              onClear={handleClearTemplateSession}
              onPasteFiles={fileHandlers.onPaste}
            />
          ) : undefined,
        modelPicker: (
          <StandbyModelPicker
            draftKey={draftKey}
            draft={draft}
            profile={profile}
            modelDefaults={modelDefaults}
            disabled={configLocked}
            isSplit={isSplit}
            onReturnFocus={returnFocusToTextarea}
          />
        ),
        toolbar: (
          <PluginSlot
            ownerPluginId="builtin:composer"
            name={COMPOSER_TOOLBAR_SLOT}
            conversationId={anchoredConversation?.id}
            scopeTarget={scopeTarget}
            className="composer-toolbar-slot"
            slotProps={{
              effectiveModel,
              profileId: profile.id,
              draftMeta: draft.inputMeta,
              setDraftMeta,
              disabled: configLocked,
            } satisfies ComposerToolbarSlotProps}
          />
        ),
        sendControls: (
          <span className="composer-toolbar-right">
            <IconButton
              variant="primary"
              size="md"
              pill
              pending={inFlight}
              disabled={sendDisabled}
              className="btn-send"
              icon={<HelmxIcon name="arrow-up" size={18} />}
              onClick={handleSend}
              title={envError !== null ? envError : t('composer.standby.sendTitle')}
              aria-label={busy ? t('composer.standby.sendingAria') : runningCommand !== null ? t('composer.command.runningAria') : t('composer.sendControls.send')}
            />
          </span>
        ),
        statusRow: (
          <PluginSlot
            ownerPluginId="builtin:composer"
            name={COMPOSER_STATUS_SLOT}
            conversationId={anchoredConversation?.id}
            scopeTarget={scopeTarget}
            className="composer-status-slot"
            slotProps={{ effectiveModel, profileId: profile.id } satisfies ComposerStatusSlotProps}
          />
        ),
      }}
    />
  )
}
