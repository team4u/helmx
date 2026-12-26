/**
 * Standby composer: thin outer shell over `ComposerInputShell` / `useComposerShellWiring`
 * bound to the standby draft store (no conversationId until first send).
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
import { Button, HelmxIcon, IconButton, Tooltip } from '@helmx/ui'
import { PluginSlot } from '@helmx/plugin-client'
import type { ModelCatalogDefaults } from '../../lib/api.js'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import type { QualifiedCommand } from '../../lib/commands-model.js'
import { useStoreActions } from '../../lib/store-context.js'
import { useHideKeyboardHints } from '../../lib/use-media-query.js'
import { formatModShortcut } from '../../shell/shortcuts-model.js'
import { standbySkillScope } from '../../skills/skill-scope-model.js'
import { ComposerCommandBanner, ComposerRecoveryBanner } from '../ComposerCommandBanner.js'
import { ComposerInputShell, type ComposerAttachmentItem } from '../ComposerInputShell.js'
import {
  useComposerShellWiring,
  useComposerTemplateControls,
  validateComposerTemplate,
} from '../composer-shell-props.js'
import { mergeContextReferences, removeContextReference } from '../context-references.js'
import {
  buildMergedInputHistory,
  canRestoreStandbyDraft,
  clearStandbyDraft,
  getStandbyDraft,
  recallComposerHistory,
  releaseStandbyAnchor,
  resolveStandbyEffectiveModel,
  setStandbyDraftInputMeta,
  standbyDraftScopeKey,
  updateStandbyDraft,
  useComposerDraftPersistence,
  useComposerInputHistory,
  type StandbyDraftState,
  type StandbyModelDefaultEnv,
} from '../conversation-stores.js'
import { StandbyModelPicker } from '../StandbyControls.js'
import { TemplateSlotComposer, type TemplateSlotComposerHandle } from '../TemplateSlotComposer.js'
import { useLocalFilePreviewUrls } from '../preview-blob-hooks.js'
import { buildStandbyAttachmentItems, type StandbyDraftActions, type StandbyPluginCommands } from './standby-hooks.js'

interface StandbyComposerProps extends Pick<ComposerToolbarSlotProps, 'draftScope' | 'setDraftScope'> {
  draftKey: string
  draft: StandbyDraftState
  profile: Profile
  modelDefaults: ModelCatalogDefaults
  effectiveModel?: string
  modelDefaultEnv?: StandbyModelDefaultEnv
  envError: string | null
  anchoredConversation: ConversationSummary | undefined
  standbyScopeTarget?: ConversationScopeTarget
  commands: Pick<StandbyPluginCommands, 'commandRegistry' | 'runningCommand' | 'runPluginCommand' | 'runPluginCommandDirect'>
  draftActions: Pick<StandbyDraftActions, 'addFiles' | 'applyStarter' | 'applySlashTemplate'>
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  isSplit?: boolean
  textareaRef: RefObject<HTMLTextAreaElement | null>
  templateHandleRef?: RefObject<TemplateSlotComposerHandle | null>
  onSend: () => void
}

export function StandbyComposer({
  draftScope,
  setDraftScope,
  draftKey,
  draft,
  profile,
  modelDefaults,
  effectiveModel: effectiveModelProp,
  modelDefaultEnv,
  envError,
  anchoredConversation,
  standbyScopeTarget,
  commands,
  draftActions,
  slashPluginCommands,
  isSplit,
  textareaRef,
  templateHandleRef: templateHandleRefProp,
  onSend,
}: StandbyComposerProps) {
  const { runningCommand } = commands
  const anchored = draft.conversationId !== undefined
  const { t } = useWebLocale()
  const hideShortcutHints = useHideKeyboardHints()
  const { openTarget, openArtifactPreview } = useStoreActions()
  const draftPersistence = useComposerDraftPersistence()
  const persistenceScopeKey = standbyDraftScopeKey(draftKey)
  const sessionHistory = useComposerInputHistory(persistenceScopeKey)
  const mergedStandbyHistory = useMemo(() => buildMergedInputHistory(sessionHistory), [sessionHistory])
  const [restoredSessionDraft, setRestoredSessionDraft] = useState(false)
  const restoredScopeRef = useRef<string | null>(null)
  const scopeTarget = anchoredConversation === undefined ? standbyScopeTarget : undefined
  const busy = draft.sending
  const inFlight = busy || runningCommand !== null
  const hasContent = draft.text.trim() !== '' || draft.references.length > 0 || draft.localFiles.length > 0 || draft.uploaded.length > 0
  const sendDisabled = inFlight || !hasContent || envError !== null
  const effectiveModel = effectiveModelProp ?? (anchoredConversation?.model || resolveStandbyEffectiveModel(draft.model, profile.model, modelDefaults.defaultModel))

  const readLiveDraft = useCallback((): string => getStandbyDraft(draftKey).text, [draftKey])
  const setDraftState = useCallback((next: string): void => {
    setRestoredSessionDraft(false)
    updateStandbyDraft(draftKey, { text: next, templateSession: undefined })
  }, [draftKey])
  const setDraftMeta = useCallback((metaKey: string, value: unknown) => setStandbyDraftInputMeta(draftKey, metaKey, value), [draftKey])
  const stageReferences = useCallback((refs: ReadonlyArray<ContextReference>): void => {
    const cur = getStandbyDraft(draftKey)
    if (cur.sending) return
    const merged = mergeContextReferences(cur.references, refs)
    if (merged.changed) updateStandbyDraft(draftKey, { references: merged.references })
  }, [draftKey])
  const removeReference = useCallback((ref: ContextReference) => {
    updateStandbyDraft(draftKey, { references: removeContextReference(getStandbyDraft(draftKey).references, ref) })
  }, [draftKey])
  const stageReference = useCallback((ref: ContextReference) => stageReferences([ref]), [stageReferences])
  useEffect(() => {
    if (restoredScopeRef.current === persistenceScopeKey) return
    restoredScopeRef.current = persistenceScopeKey
    const current = getStandbyDraft(draftKey)
    const saved = canRestoreStandbyDraft(current) ? draftPersistence.readSavedDraft(persistenceScopeKey) : null
    if (saved !== null) updateStandbyDraft(draftKey, { text: saved.text, references: saved.references })
    setRestoredSessionDraft(saved !== null)
  }, [draftKey, draftPersistence, persistenceScopeKey])

  useEffect(() => {
    // Hydration above may already have put the restored text in the store during this commit.
    const current = getStandbyDraft(draftKey)
    if (current.sending || current.conversationId !== undefined) setRestoredSessionDraft(false)
    else if (!current.uneditedPrefill && current.templateSession === undefined) draftPersistence.writeSavedDraft(persistenceScopeKey, current)
  }, [draftKey, draft.conversationId, draft.references, draft.sending, draft.templateSession, draft.text, draft.uneditedPrefill, draftPersistence, persistenceScopeKey])

  const handleClearRestoredDraft = useCallback(() => {
    setRestoredSessionDraft(false)
    updateStandbyDraft(draftKey, { text: '', references: [], templateSession: undefined })
    draftPersistence.clearSavedDraft(persistenceScopeKey)
  }, [draftKey, draftPersistence, persistenceScopeKey])

  const handleHistoryRecall = useCallback(
    (recalledText: string, recalledReferences?: ReadonlyArray<ContextReference>, mode: 'replace' | 'append' = 'replace'): void => {
      if (busy) return
      setRestoredSessionDraft(false)
      updateStandbyDraft(draftKey, recallComposerHistory(getStandbyDraft(draftKey), recalledText, recalledReferences, mode))
      requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [busy, draftKey, textareaRef],
  )

  const fallbackTemplateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const templateHandleRef = templateHandleRefProp ?? fallbackTemplateHandleRef
  const readTemplateSession = useCallback(() => getStandbyDraft(draftKey).templateSession, [draftKey])
  const patchTemplateDraft = useCallback(
    (patch: { text?: string; templateSession: StandbyDraftState['templateSession'] }) => updateStandbyDraft(draftKey, patch),
    [draftKey],
  )
  const clearStandbyTemplate = useCallback(() => {
    const rollback = getStandbyDraft(draftKey).templateModelRollback
    updateStandbyDraft(draftKey, {
      text: '',
      templateSession: undefined,
      ...(rollback ? { model: rollback.model, thinkingLevel: rollback.thinkingLevel, nextTurnModel: rollback.nextTurnModel, nextTurnThinkingLevel: rollback.nextTurnThinkingLevel, templateModelRollback: undefined } : {}),
    })
  }, [draftKey])
  const { updateTemplateSlot, exitTemplateToPlainText, clearTemplateSession } = useComposerTemplateControls({
    templateSession: draft.templateSession,
    textareaRef,
    readSession: readTemplateSession,
    onPatch: patchTemplateDraft,
    onClear: clearStandbyTemplate,
  })

  const handleSend = useCallback(() => {
    if (!validateComposerTemplate(getStandbyDraft(draftKey).templateSession, templateHandleRef)) return
    if (!sendDisabled) onSend()
  }, [draftKey, onSend, sendDisabled, templateHandleRef])

  const browseNodeId = draft.envCustomized ? (draft.envNodeId || 'local') : (modelDefaultEnv?.nodeId || profile.nodeId || 'local')
  const standbyScope = useMemo(() => standbySkillScope(draft, profile), [draft.envCustomized, draft.envNodeId, draft.envCwd, profile])
  const slotBase = { ownerPluginId: 'builtin:composer', conversationId: anchoredConversation?.id, scopeTarget }
  const draftSlotProps = { effectiveModel, profileId: profile.id, draftMeta: draft.inputMeta, setDraftMeta, draftScope, setDraftScope, disabled: inFlight || anchored }

  const wiring = useComposerShellWiring({
    textareaRef,
    ...commands,
    ...draftActions,
    text: draft.text,
    readLiveDraft,
    setDraftState,
    ariaLabel: t('composer.standby.firstMessageAria', { name: profile.name || profile.id }),
    placeholder: (mobile) => (mobile || hideShortcutHints ? t('composer.standby.placeholderMobile') : t('composer.standby.placeholder', { modV: formatModShortcut('V') })),
    locked: busy,
    isSplit,
    conversation: anchoredConversation,
    scopeTarget,
    profile,
    skillScope: standbyScope,
    slashPluginCommands,
    resetKey: draftKey,
    references: draft.references,
    stageReference,
    removeReference,
    stageReferences,
    onFiles: draftActions.addFiles,
    targetConversationId: draft.conversationId,
    acceptArtifact: (att, targetId) => {
      const current = getStandbyDraft(draftKey)
      if (current.conversationId !== targetId || current.uploaded.some(u => u.artifactId === att.artifactId)) return
      updateStandbyDraft(draftKey, { uploaded: [...current.uploaded, att] })
    },
    commandsDisabled: inFlight,
    startersDisabled: inFlight,
    renderMenuSlot: (closeMenu) => (
      <PluginSlot {...slotBase} name={COMPOSER_MENU_SLOT} slotProps={{ ...draftSlotProps, onCloseMenu: closeMenu } satisfies ComposerMenuSlotProps} />
    ),
    onSubmitEnter: handleSend,
  })

  const previewInput = useMemo(() => draft.localFiles.map((att) => ({ key: att.key, file: att.file, mimeType: att.mimeType })), [draft.localFiles])
  const imagePreviewUrls = useLocalFilePreviewUrls(previewInput)
  const attachmentItems = useMemo<ComposerAttachmentItem[]>(() => buildStandbyAttachmentItems(draft, draftKey, busy, t, imagePreviewUrls, openArtifactPreview), [draft.localFiles, draft.uploaded, draft.conversationId, draftKey, busy, t, imagePreviewUrls, openArtifactPreview])

  return (
    <ComposerInputShell
      {...wiring.shellProps}
      attachments={attachmentItems}
      slots={{
        aboveBox: (
          <>
            {draft.conversationId !== undefined ? (
              <div className="agent-standby-anchored callout" role="status">
                <HelmxIcon name="lock" size={12} />
                <span className="agent-standby-anchored-text">{t('composer.standby.anchoredNotice', { id: draft.conversationId })}</span>
                <div className="agent-standby-callout-actions">
                  <Tooltip content={t('composer.standby.startOverHint')} side="top">
                    <Button size="sm" variant="ghost" disabled={draft.sending} onClick={() => { releaseStandbyAnchor(draftKey) }}>{t('composer.standby.startOver')}</Button>
                  </Tooltip>
                  <Tooltip content={t('composer.standby.openCreatedInPanel')} side="top">
                    <Button
                      size="sm"
                      onClick={() => {
                        if (draft.conversationId === undefined) return
                        const targetConversationId = draft.conversationId
                        if (!hasContent) clearStandbyDraft(draftKey)
                        openTarget({ kind: 'conversation', conversationId: targetConversationId }, isSplit ? { split: true } : undefined)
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
                  <Button size="sm" disabled={sendDisabled} onClick={handleSend}>{t('common.retry')}</Button>
                  <IconButton size="sm" variant="ghost" icon={<HelmxIcon name="x" size={12} />} label={t('common.close')} onClick={() => updateStandbyDraft(draftKey, { error: null })} />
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
                <ComposerRecoveryBanner icon="history" className="composer-session-draft-banner" text={t('composer.draft.restoredBanner')}>
                  <Button variant="ghost" size="xs" icon="x" onClick={handleClearRestoredDraft}>{t('composer.draft.clearRestored')}</Button>
                </ComposerRecoveryBanner>
              ) : null}
            </>
          ) : undefined,
        templateEditor:
          draft.templateSession !== undefined ? (
            <TemplateSlotComposer handleRef={templateHandleRef} session={draft.templateSession} disabled={busy} browseNodeId={browseNodeId} onSlotChange={updateTemplateSlot} onSubmit={handleSend} onEditAsText={exitTemplateToPlainText} onClear={clearTemplateSession} onPasteFiles={wiring.shellProps.files.onPaste} />
          ) : undefined,
        modelPicker: (
          <StandbyModelPicker draftKey={draftKey} draft={draft} profile={profile} modelDefaults={modelDefaults} anchoredConversation={anchoredConversation} disabled={busy} isSplit={isSplit} onReturnFocus={wiring.returnFocusToTextarea} />
        ),
        history: { items: mergedStandbyHistory, disabled: busy || draft.templateSession !== undefined, onSelect: handleHistoryRecall },
        toolbar: <PluginSlot {...slotBase} name={COMPOSER_TOOLBAR_SLOT} className="composer-toolbar-slot" slotProps={draftSlotProps satisfies ComposerToolbarSlotProps} />,
        sendControls: (
          <span className="composer-toolbar-right">
            <IconButton variant="primary" size="md" pill pending={inFlight} disabled={sendDisabled} className="btn-send" icon={<HelmxIcon name="arrow-up" size={18} />} onClick={handleSend} title={envError ?? t(hideShortcutHints ? 'composer.standby.sendTitleMobile' : 'composer.standby.sendTitle')} aria-label={busy ? t('composer.standby.sendingAria') : runningCommand !== null ? t('composer.command.runningAria') : t('composer.sendControls.send')} />
          </span>
        ),
        statusRow: <PluginSlot {...slotBase} name={COMPOSER_STATUS_SLOT} className="composer-status-slot" slotProps={{ effectiveModel, profileId: profile.id } satisfies ComposerStatusSlotProps} />,
      }}
    />
  )
}
