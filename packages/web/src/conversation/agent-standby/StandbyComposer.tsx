/**
 * Standby composer: the input shell (shared with active-conversation `Composer` via
 * `useComposerShellWiring`) bound to the standby draft store — attachment chips, plugin
 * menu / toolbar / status slots, quick actions, anchored/retry notices, model picker and send control.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  COMPOSER_MENU_SLOT,
  COMPOSER_STATUS_SLOT,
  COMPOSER_TOOLBAR_SLOT,
  type ComposerMenuSlotProps,
  type ComposerStatusSlotProps,
  type ComposerToolbarSlotProps,
  type ContextReference,
  type ConversationScopeTarget,
  type ConversationSummary,
  type Profile,
} from '@helmx/protocol/browser'
import { Button, HelmxIcon, IconButton, Kbd, Tooltip } from '@helmx/ui'
import { PluginSlot, type ComposerCommandInvokeMeta, type ComposerCommandRegistry, type HelmxShortcutEventDetail } from '@helmx/plugin-client'
import type { ModelCatalogDefaults } from '../../lib/api.js'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import type { QualifiedCommand } from '../../lib/commands-model.js'
import { useConversations, useHelmxExternalStore, useStoreActions } from '../../lib/store-context.js'
import { useHideKeyboardHints } from '../../lib/use-media-query.js'
import { formatModShortcut } from '../../shell/shortcuts-model.js'
import { standbySkillScope } from '../../skills/skill-scope-model.js'
import { ComposerCommandBanner } from '../ComposerCommandBanner.js'
import { ComposerInputShell, type ComposerAttachmentItem } from '../ComposerInputShell.js'
import {
  resolveVerifiedAuthorizedArtifact,
  type DroppedArtifactDescriptor,
} from '../composer-drag-drop.js'
import {
  buildMergedInputHistory,
  standbyDraftScopeKey,
  useComposerDraftPersistence,
  useComposerInputHistory,
} from '../composer-history-draft.js'
import { useComposerShellWiring, useTemplateExitFocus } from '../composer-shell-props.js'
import { mergeContextReferences, removeContextReference } from '../context-references.js'
import type { ApplyStarterOptions, PromptTemplateModelPreset } from '../prompt-templates-model.js'
import { StandbyModelPicker } from '../StandbyControls.js'
import {
  clearStandbyDraft,
  getStandbyDraft,
  releaseStandbyAnchor,
  resolveStandbyEffectiveModel,
  setStandbyDraftInputMeta,
  updateStandbyDraft,
  type StandbyDraftState,
  type StandbyModelDefaultEnv,
} from '../standby-model.js'
import { TemplateSlotComposer, type TemplateSlotComposerHandle } from '../TemplateSlotComposer.js'
import { updateTemplateSessionValue } from '../template-slots-model.js'
import { useLocalFilePreviewUrls } from '../use-image-preview-urls.js'
import { buildStandbyAttachmentItems } from './standby-attachment-items.js'

interface StandbyComposerProps {
  draftKey: string
  draft: StandbyDraftState
  profile: Profile
  modelDefaults: ModelCatalogDefaults
  effectiveModel?: string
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
  showShortcuts: boolean
}

export function StandbyComposer({
  draftKey,
  draft,
  profile,
  modelDefaults,
  effectiveModel: effectiveModelProp,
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
  showShortcuts,
}: StandbyComposerProps) {
  const { t } = useWebLocale()
  const hideShortcutHints = useHideKeyboardHints()
  const externalStore = useHelmxExternalStore()
  const { loadConversationArtifacts, openTarget, pushNotice, setActiveModal } = useStoreActions()
  const conversations = useConversations()
  const activeDraftKeyRef = useRef(draftKey)
  activeDraftKeyRef.current = draftKey
  const draftPersistence = useComposerDraftPersistence()
  const persistenceScopeKey = standbyDraftScopeKey(draftKey)
  const { sessionHistory } = useComposerInputHistory(persistenceScopeKey)
  const mergedStandbyHistory = useMemo(() => buildMergedInputHistory(sessionHistory), [sessionHistory])
  const [restoredSessionDraft, setRestoredSessionDraft] = useState(false)
  const [hydratedScopeKey, setHydratedScopeKey] = useState<string | null>(null)
  const restoredScopeRef = useRef<string | null>(null)
  const scopeTarget = anchoredConversation === undefined ? standbyScopeTarget : undefined
  const runCommandDirect = onRunPluginCommandDirect ?? onRunPluginCommand
  const busy = draft.sending
  const inFlight = busy || runningCommand !== null
  const hasContent =
    draft.text.trim() !== '' ||
    draft.references.length > 0 ||
    draft.localFiles.length > 0 ||
    draft.uploaded.length > 0
  const sendDisabled = inFlight || !hasContent || envError !== null
  const configLocked = busy || anchored
  const effectiveModel =
    effectiveModelProp ??
    (anchoredConversation?.model || resolveStandbyEffectiveModel(draft.model, profile.model, modelDefaults.defaultModel))

  const readLiveDraft = useCallback((): string => getStandbyDraft(draftKey).text, [draftKey])
  const setDraftState = useCallback((next: string): void => {
    setRestoredSessionDraft(false)
    updateStandbyDraft(draftKey, { text: next, templateSession: undefined })
  }, [draftKey])
  const setDraftMeta = useCallback((metaKey: string, value: unknown): void => {
    setStandbyDraftInputMeta(draftKey, metaKey, value)
  }, [draftKey])
  const stageReference = useCallback((ref: ContextReference): void => {
    const current = getStandbyDraft(draftKey)
    if (current.sending) return
    const merged = mergeContextReferences(current.references, [ref])
    if (merged.changed) updateStandbyDraft(draftKey, { references: merged.references })
  }, [draftKey])
  const removeReference = useCallback((ref: ContextReference): void => {
    const current = getStandbyDraft(draftKey)
    updateStandbyDraft(draftKey, { references: removeContextReference(current.references, ref) })
  }, [draftKey])

  const handleDropReferences = useCallback(
    (refs: ReadonlyArray<ContextReference>): void => {
      for (const ref of refs) stageReference(ref)
    },
    [stageReference],
  )
  const handleDropArtifacts = useCallback(
    (dropped: ReadonlyArray<DroppedArtifactDescriptor>): void => {
      const targetId = draft.conversationId
      const targetDraftKey = draftKey
      void (async () => {
        for (const att of dropped) {
          if (att.conversationId === undefined) {
            pushNotice({
              type: 'notification',
              level: 'warning',
              title: t('composer.attach.untrustedSource'),
              ...(targetId !== undefined ? { target: { kind: 'conversation', conversationId: targetId } } : {}),
            })
            continue
          }
          if (targetId === undefined) {
            pushNotice({
              type: 'notification',
              level: 'warning',
              title: t('composer.attach.crossConversationRejected'),
            })
            continue
          }
          const result = await resolveVerifiedAuthorizedArtifact(targetId, conversations, att, {
            getCachedArtifacts: (cid) => externalStore?.getConversationArtifactsMap()[cid],
            fetchConversationArtifacts: async (cid) => {
              try {
                return await loadConversationArtifacts(cid, { silent: true })
              } catch {
                return undefined
              }
            },
          })
          if (activeDraftKeyRef.current !== targetDraftKey) return
          if (!result.ok) {
            pushNotice({
              type: 'notification',
              level: 'warning',
              title:
                result.reason === 'untrusted_source'
                  ? t('composer.attach.untrustedSource')
                  : result.reason === 'oversized'
                    ? t('composer.attach.tooLarge')
                    : t('composer.attach.crossConversationRejected'),
              target: { kind: 'conversation', conversationId: targetId },
            })
            continue
          }
          const current = getStandbyDraft(targetDraftKey)
          if (current.conversationId !== targetId) continue
          if (!current.uploaded.some((u) => u.artifactId === result.attachment.artifactId)) {
            updateStandbyDraft(targetDraftKey, {
              uploaded: [...current.uploaded, result.attachment],
            })
          }
        }
      })()
    },
    [conversations, draft.conversationId, draftKey, externalStore, loadConversationArtifacts, pushNotice, t],
  )
  const handleDropRejectedArtifact = useCallback(() => {
    pushNotice({
      type: 'notification',
      level: 'warning',
      title: t('composer.attach.untrustedSource'),
    })
  }, [pushNotice, t])

  useEffect(() => {
    const scopeToken = `${draftKey}:${persistenceScopeKey}`
    if (restoredScopeRef.current !== scopeToken) {
      restoredScopeRef.current = scopeToken
      const current = getStandbyDraft(draftKey)
      if (
        current.text !== '' ||
        current.references.length > 0 ||
        current.localFiles.length > 0 ||
        current.uploaded.length > 0 ||
        current.templateSession !== undefined ||
        current.sending ||
        current.conversationId !== undefined
      ) {
        setRestoredSessionDraft(false)
      } else {
        const saved = draftPersistence.readSavedDraft(persistenceScopeKey)
        if (saved !== null) {
          updateStandbyDraft(draftKey, { text: saved.text, references: saved.references })
          setRestoredSessionDraft(true)
        } else {
          setRestoredSessionDraft(false)
        }
      }
    }
    setHydratedScopeKey(persistenceScopeKey)
  }, [draftKey, draftPersistence, persistenceScopeKey])

  useEffect(() => {
    if (draft.sending || draft.conversationId !== undefined) {
      setRestoredSessionDraft(false)
    }
  }, [draft.conversationId, draft.sending])

  useEffect(() => {
    if (hydratedScopeKey !== persistenceScopeKey) return
    if (draft.sending || draft.templateSession !== undefined || draft.conversationId !== undefined) return
    draftPersistence.writeSavedDraft(persistenceScopeKey, {
      text: draft.text,
      references: draft.references,
    })
  }, [draft.conversationId, draft.references, draft.sending, draft.templateSession, draft.text, draftPersistence, hydratedScopeKey, persistenceScopeKey])

  const handleClearRestoredDraft = useCallback((): void => {
    setRestoredSessionDraft(false)
    updateStandbyDraft(draftKey, { text: '', references: [], templateSession: undefined })
    draftPersistence.clearSavedDraft(persistenceScopeKey)
  }, [draftKey, draftPersistence, persistenceScopeKey])

  const handleHistoryRecall = useCallback(
    (recalledText: string, recalledReferences?: ReadonlyArray<ContextReference>, mode: 'replace' | 'append' = 'replace'): void => {
      if (busy) return
      setRestoredSessionDraft(false)
      const current = getStandbyDraft(draftKey)
      const nextText =
        mode === 'append' && current.text.trim() !== ''
          ? `${current.text.replace(/\s+$/, '')}\n\n${recalledText}`
          : recalledText
      const baseRefs = mode === 'append' ? current.references : []
      const nextRefs =
        recalledReferences !== undefined && recalledReferences.length > 0
          ? mergeContextReferences(baseRefs, recalledReferences).references
          : [...baseRefs]
      updateStandbyDraft(draftKey, { text: nextText, references: nextRefs, templateSession: undefined })
      requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [busy, draftKey, textareaRef],
  )

  const fallbackTemplateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const templateHandleRef = templateHandleRefProp ?? fallbackTemplateHandleRef
  const scheduleExitFocus = useTemplateExitFocus(draft.templateSession, textareaRef)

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
    scheduleExitFocus('end')
    updateStandbyDraft(draftKey, { templateSession: undefined })
  }, [draftKey, scheduleExitFocus])
  const handleClearTemplateSession = useCallback((): void => {
    scheduleExitFocus('start')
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
  }, [draftKey, scheduleExitFocus])

  const handleSend = useCallback((): void => {
    if (getStandbyDraft(draftKey).templateSession !== undefined && templateHandleRef.current !== null) {
      if (!templateHandleRef.current.validateAndFocusMissing()) return
    }
    if (!sendDisabled) {
      onSend()
    }
  }, [draftKey, onSend, sendDisabled, templateHandleRef])

  const browseNodeId = draft.envCustomized
    ? (draft.envNodeId || 'local')
    : (modelDefaultEnv?.nodeId || profile.nodeId || 'local')
  const standbyScope = useMemo(
    () => standbySkillScope(draft, profile),
    [draft.envCustomized, draft.envNodeId, draft.envCwd, profile],
  )

  const slotBase = {
    ownerPluginId: 'builtin:composer',
    conversationId: anchoredConversation?.id,
    scopeTarget,
  }
  const draftSlotProps = {
    effectiveModel,
    profileId: profile.id,
    draftMeta: draft.inputMeta,
    setDraftMeta,
    disabled: configLocked,
  }

  const wiring = useComposerShellWiring({
    textareaRef,
    draftText: draft.text,
    readLiveDraft,
    setDraftState,
    ariaLabel: t('composer.standby.firstMessageAria', { name: profile.name || profile.id }),
    placeholder: (mobile) =>
      mobile || hideShortcutHints
        ? t('composer.standby.placeholderMobile')
        : t('composer.standby.placeholder', { modV: formatModShortcut('V') }),
    locked: busy,
    isSplit,
    conversation: anchoredConversation,
    scopeTarget,
    profile,
    skillScope: standbyScope,
    slashPluginCommands,
    commandRegistry,
    onRunPluginCommand,
    onRunPluginCommandDirect: runCommandDirect,
    resetKey: draftKey,
    references: draft.references,
    onStageReference: stageReference,
    onRemoveReference: removeReference,
    onFiles: onAddFiles,
    onDropReferences: handleDropReferences,
    onDropArtifacts: handleDropArtifacts,
    onDropRejectedArtifact: handleDropRejectedArtifact,
    commandsDisabled: inFlight,
    startersDisabled: inFlight,
    renderMenuSlot: (closeMenu) => (
      <PluginSlot
        {...slotBase}
        name={COMPOSER_MENU_SLOT}
        slotProps={{ ...draftSlotProps, onCloseMenu: closeMenu } satisfies ComposerMenuSlotProps}
      />
    ),
    onApplyStarter,
    onApplySlashTemplate,
    onSubmitEnter: () => handleSend(),
  })

  const standbyPreviewInput = useMemo(
    () => draft.localFiles.map((att) => ({ key: att.key, file: att.file, mimeType: att.mimeType })),
    [draft.localFiles],
  )
  const imagePreviewUrls = useLocalFilePreviewUrls(standbyPreviewInput)
  const attachmentItems = useMemo<ComposerAttachmentItem[]>(
    () => buildStandbyAttachmentItems(draft, draftKey, busy, t, imagePreviewUrls),
    [draft.localFiles, draft.uploaded, draftKey, busy, t, imagePreviewUrls],
  )

  const composer = (
    <ComposerInputShell
      {...wiring.shellProps}
      attachments={attachmentItems}
      slots={{
        aboveBox: (
          <>
            {draft.conversationId !== undefined ? (
              <div className="agent-standby-anchored callout" role="status">
                <HelmxIcon name="lock" size={12} />
                <span className="agent-standby-anchored-text">
                  {t('composer.standby.anchoredNotice', { id: draft.conversationId })}
                </span>
                <div className="agent-standby-callout-actions">
                  <Tooltip content={t('composer.standby.startOverHint')} side="top">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={draft.sending}
                      onClick={() => {
                        releaseStandbyAnchor(draftKey)
                      }}
                    >
                      {t('composer.standby.startOver')}
                    </Button>
                  </Tooltip>
                  <Tooltip content={t('composer.standby.openCreatedInPanel')} side="top">
                    <Button
                      size="sm"
                      onClick={() => {
                        if (draft.conversationId === undefined) return
                        const targetConversationId = draft.conversationId
                        if (!hasContent) clearStandbyDraft(draftKey)
                        openTarget(
                          { kind: 'conversation', conversationId: targetConversationId },
                          isSplit ? { split: true } : undefined,
                        )
                      }}
                    >
                      {t('composer.standby.viewConversation')}
                    </Button>
                  </Tooltip>
                </div>
              </div>
            ) : null}
            {draft.error !== null ? (
              <div className="agent-standby-error callout callout-error" role="alert">
                <span className="agent-standby-error-text">{draft.error}</span>
                <div className="agent-standby-callout-actions">
                  <Button size="sm" disabled={sendDisabled} onClick={handleSend}>
                    {t('common.retry')}
                  </Button>
                  <IconButton
                    size="sm"
                    variant="ghost"
                    icon={<HelmxIcon name="x" size={12} />}
                    label={t('common.close')}
                    onClick={() => updateStandbyDraft(draftKey, { error: null })}
                  />
                </div>
              </div>
            ) : null}
          </>
        ),
        boxBanner:
          runningCommand !== null || restoredSessionDraft ? (
            <>
              {runningCommand !== null ? <ComposerCommandBanner command={runningCommand} /> : null}
              {restoredSessionDraft ? (
                <div className="composer-recovery-banner composer-session-draft-banner" role="status">
                  <span className="composer-edit-banner-text">
                    <HelmxIcon name="history" size={12} />
                    <span>{t('composer.draft.restoredBanner')}</span>
                  </span>
                  <span className="composer-recovery-actions">
                    <Button variant="ghost" size="xs" icon="x" onClick={handleClearRestoredDraft}>
                      {t('composer.draft.clearRestored')}
                    </Button>
                  </span>
                </div>
              ) : null}
            </>
          ) : undefined,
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
              onPasteFiles={wiring.onPaste}
            />
          ) : undefined,
        modelPicker: (
          <StandbyModelPicker
            draftKey={draftKey}
            draft={draft}
            profile={profile}
            modelDefaults={modelDefaults}
            anchoredConversation={anchoredConversation}
            disabled={busy}
            isSplit={isSplit}
            onReturnFocus={wiring.returnFocusToTextarea}
          />
        ),
        history: {
          items: mergedStandbyHistory,
          disabled: busy || draft.templateSession !== undefined,
          onSelect: handleHistoryRecall,
        },
        toolbar: (
          <PluginSlot
            {...slotBase}
            name={COMPOSER_TOOLBAR_SLOT}
            className="composer-toolbar-slot"
            slotProps={draftSlotProps satisfies ComposerToolbarSlotProps}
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
              title={envError !== null ? envError : t(hideShortcutHints ? 'composer.standby.sendTitleMobile' : 'composer.standby.sendTitle')}
              aria-label={busy ? t('composer.standby.sendingAria') : runningCommand !== null ? t('composer.command.runningAria') : t('composer.sendControls.send')}
            />
          </span>
        ),
        statusRow: (
          <PluginSlot
            {...slotBase}
            name={COMPOSER_STATUS_SLOT}
            className="composer-status-slot"
            slotProps={{ effectiveModel, profileId: profile.id } satisfies ComposerStatusSlotProps}
          />
        ),
      }}
    />
  )

  const showAllStandbyShortcuts = !hideShortcutHints
  const searchShortcutHint = showAllStandbyShortcuts
    ? `${t('composer.standby.shortcutSearch')} (${formatModShortcut('K')})`
    : undefined
  const { plusMenu, draft: input } = wiring.shellProps
  return (
    <>
      {composer}
      {showShortcuts && (
        <div className="agent-standby-shortcuts" role="group" aria-label={t('composer.standby.shortcutsAria')}>
          {showAllStandbyShortcuts ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                icon="paperclip"
                className="agent-standby-shortcuts-secondary"
                disabled={busy}
                onClick={plusMenu.onOpenFilePicker}
              >
                {plusMenu.uploadButtonLabel}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon="terminal"
                className="agent-standby-shortcuts-secondary"
                disabled={inFlight || draft.text !== '' || draft.templateSession !== undefined}
                onClick={() => {
                  input.onTextChange('/', 1)
                  wiring.returnFocusToTextarea()
                }}
              >
                {t('composer.standby.shortcutCommands')}
                <Kbd size="sm" desktopOnly>/</Kbd>
              </Button>
            </>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            icon="search"
            aria-label={searchShortcutHint}
            title={searchShortcutHint}
            onClick={() => setActiveModal({ kind: 'command-palette' })}
          >
            {t('composer.standby.shortcutSearch')}
          </Button>
          {showAllStandbyShortcuts ? (
            <Button
              size="sm"
              variant="ghost"
              icon="keyboard"
              className="agent-standby-shortcuts-all"
              onClick={() => window.dispatchEvent(new CustomEvent<HelmxShortcutEventDetail>('helmx:shortcut', {
                detail: { action: 'open-shortcuts', panel: isSplit ? 'split' : 'primary' },
              }))}
            >
              {t('composer.standby.shortcutAll')}
              <Kbd size="sm" desktopOnly>{formatModShortcut('/')}</Kbd>
            </Button>
          ) : null}
        </div>
      )}
    </>
  )
}
