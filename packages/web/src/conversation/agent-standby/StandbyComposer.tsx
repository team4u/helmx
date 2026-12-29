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
  type ConversationScopeTarget,
  type ConversationSummary,
  type Profile,
} from '@helmx/protocol/browser'
import { Button, HelmxIcon, IconButton, Tooltip } from '@helmx/ui'
import { PluginSlot, type ConversationDraftAction } from '@helmx/plugin-client'
import type { ModelCatalogDefaults } from '../../lib/api.js'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import type { QualifiedCommand } from '../../lib/commands-model.js'
import { useConversationDetail, useHelmxExternalStore, useStoreActions } from '../../lib/store-context.js'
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
import {
  buildMergedInputHistory, conversationDraftScopeKey, standbyDraftScopeKey, useComposerDraftPersistence,
  useComposerInputHistory,
} from '../composer-persistence.js'
import {
  applyStandbyModelPatch, canRestoreStandbyDraft, clearStandbyDraft, getStandbyDraft, releaseStandbyAnchor, topicById,
  setStandbyDraftInputMeta, updateStandbyDraft, type StandbyDraftState,
} from './standby-drafts.js'
import { useComposerEdits } from '../use-composer-edits.js'
import { resolveStandbyEffectiveModel, type StandbyModelDefaultEnv } from './standby-model.js'
import { StandbyModelPicker } from '../StandbyControls.js'
import { TemplateSlotComposer, type TemplateSlotComposerHandle } from '../TemplateSlotComposer.js'
import { useLocalFilePreviewUrls } from '../preview-blob-hooks.js'
import { buildStandbyAttachmentItems, type StandbyDraftActions, type StandbyPluginCommands } from './standby-hooks.js'

interface StandbyComposerProps extends Pick<ComposerToolbarSlotProps, 'draftScope' | 'setDraftScope' | 'carryDraft'> {
  historyId?: number
  action?: ConversationDraftAction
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
  historyId,
  action,
  draftScope,
  setDraftScope,
  carryDraft,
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
  const store = useHelmxExternalStore()
  const draftPersistence = useComposerDraftPersistence()
  const persistenceScopeKey = standbyDraftScopeKey(draftKey)
  const historyConversation = action?.sourceConversationId ?? historyId
  const sessionHistory = useComposerInputHistory(historyConversation ? conversationDraftScopeKey(historyConversation) : persistenceScopeKey)
  const history = useConversationDetail(action?.sourceConversationId)
  const mergedStandbyHistory = useMemo(() => buildMergedInputHistory(sessionHistory, history?.entries), [sessionHistory, history?.entries])
  const [restoredSessionDraft, setRestoredSessionDraft] = useState(false)
  const restoredScopeRef = useRef<string | null>(null)
  const scopeTarget = anchoredConversation === undefined ? standbyScopeTarget : undefined
  const busy = draft.sending
  const inFlight = busy || runningCommand !== null
  const hasContent = draft.text.trim() !== '' || (!action && (draft.references.length > 0 || draft.localFiles.length > 0 || draft.uploaded.length > 0))
  const unconfirmed = !busy && draft.pendingRequest
  const verifySubmission = unconfirmed && unconfirmed.kind === 'submit'
  const sendDisabled = inFlight || (!hasContent && !verifySubmission) || envError !== null
  const effectiveModel = effectiveModelProp ?? (anchoredConversation?.model || resolveStandbyEffectiveModel(draft.model, profile.model, modelDefaults.defaultModel))

  const edits = useComposerEdits(
    () => getStandbyDraft(draftKey), () => getStandbyDraft(draftKey).sending,
    (change, source) => {
      if (source === 'text') setRestoredSessionDraft(false)
      updateStandbyDraft(draftKey, change)
    },
    () => requestAnimationFrame(() => textareaRef.current?.focus()),
  )
  const setDraftMeta = useCallback((metaKey: string, value: unknown) => setStandbyDraftInputMeta(draftKey, metaKey, value), [draftKey])
  useEffect(() => {
    if (restoredScopeRef.current === persistenceScopeKey) return
    restoredScopeRef.current = persistenceScopeKey
    const current = getStandbyDraft(draftKey)
    const saved = !topicById(draftKey) && canRestoreStandbyDraft(current) ? draftPersistence.readSavedDraft(persistenceScopeKey) : null
    if (saved !== null) updateStandbyDraft(draftKey, { text: saved.text, references: saved.references })
    setRestoredSessionDraft(saved !== null || !!current.restored)
  }, [draftKey, draftPersistence, persistenceScopeKey])

  useEffect(() => {
    // Hydration above may already have put the restored text in the store during this commit.
    const current = getStandbyDraft(draftKey)
    if (current.sending || current.conversationId !== undefined) setRestoredSessionDraft(false)
    else if (!topicById(draftKey) && !current.uneditedPrefill && current.templateSession === undefined) draftPersistence.writeSavedDraft(persistenceScopeKey, current)
  }, [draftKey, draft.conversationId, draft.references, draft.sending, draft.templateSession, draft.text, draft.uneditedPrefill, draftPersistence, persistenceScopeKey])

  const handleClearRestoredDraft = useCallback(() => {
    setRestoredSessionDraft(false)
    updateStandbyDraft(draftKey, { text: '', references: [], templateSession: undefined, restored: undefined })
    if (!topicById(draftKey)) draftPersistence.clearSavedDraft(persistenceScopeKey)
  }, [draftKey, draftPersistence, persistenceScopeKey])

  const fallbackTemplateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const templateHandleRef = templateHandleRefProp ?? fallbackTemplateHandleRef
  const { updateTemplateSlot, exitTemplateToPlainText, clearTemplateSession } = useComposerTemplateControls({
    templateSession: draft.templateSession,
    textareaRef,
    readSession: () => getStandbyDraft(draftKey).templateSession,
    onPatch: patch => updateStandbyDraft(draftKey, patch),
    onClear() {
      const rollback = getStandbyDraft(draftKey).templateModelRollback
      applyStandbyModelPatch(store, draftKey, { text: '', templateSession: undefined, ...rollback, templateModelRollback: undefined })
    },
  })

  const handleSend = useCallback(() => {
    if (!validateComposerTemplate(getStandbyDraft(draftKey).templateSession, templateHandleRef)) return
    if (!sendDisabled && !verifySubmission) onSend()
  }, [draftKey, onSend, sendDisabled, templateHandleRef, verifySubmission])

  const browseNodeId = draft.envCustomized ? (draft.envNodeId || 'local') : (modelDefaultEnv?.nodeId || profile.nodeId || 'local')
  const standbyScope = useMemo(() => standbySkillScope(draft, profile), [draft.envCustomized, draft.envNodeId, draft.envCwd, profile])
  const slotBase = { ownerPluginId: 'builtin:composer', conversationId: anchoredConversation?.id, scopeTarget }
  const draftSlotProps = { effectiveModel, profileId: profile.id, draftMeta: draft.inputMeta, setDraftMeta: action ? undefined : setDraftMeta, draftScope, setDraftScope, carryDraft, disabled: inFlight || anchored || !!unconfirmed }

  const wiring = useComposerShellWiring({
    textareaRef,
    ...commands,
    ...draftActions,
    text: draft.text,
    ...edits,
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
    onFiles: draftActions.addFiles,
    targetConversationId: draft.conversationId,
    acceptArtifact: (att, targetId) => {
      const current = getStandbyDraft(draftKey)
      if (current.conversationId !== targetId || current.uploaded.some(u => u.artifactId === att.artifactId)) return
      updateStandbyDraft(draftKey, { uploaded: [...current.uploaded, att] })
    },
    startersDisabled: inFlight,
    renderMenuSlot: (closeMenu) => (
      <PluginSlot {...slotBase} name={COMPOSER_MENU_SLOT} slotProps={{ ...draftSlotProps, onCloseMenu: closeMenu } satisfies ComposerMenuSlotProps} />
    ),
    onSubmitEnter: handleSend,
  })

  const imagePreviewUrls = useLocalFilePreviewUrls(draft.localFiles)
  const attachmentItems = useMemo<ComposerAttachmentItem[]>(() => buildStandbyAttachmentItems(draft, draftKey, busy, t, imagePreviewUrls, openArtifactPreview), [draft.localFiles, draft.uploaded, draft.conversationId, draftKey, busy, t, imagePreviewUrls, openArtifactPreview])

  return (
    <ComposerInputShell
      {...wiring.shellProps}
      attachments={attachmentItems}
      slots={{
        aboveBox: (
          <>
            {draft.conversationId !== undefined || unconfirmed ? (
              <div className="agent-standby-anchored callout" role="status">
                <HelmxIcon name="lock" size={12} />
                <span className="agent-standby-anchored-text">{draft.conversationId === undefined ? t('composer.standby.pendingCreate') : t(verifySubmission ? 'composer.standby.pendingSubmit' : 'composer.standby.anchoredNotice', { id: draft.conversationId })}</span>
                <div className="agent-standby-callout-actions">
                  <Tooltip content={t('composer.standby.startOverHint')} side="top">
                    <Button size="sm" variant="ghost" disabled={draft.sending} onClick={() => {
                      if (draft.conversationId === undefined) updateStandbyDraft(draftKey, { pendingRequest: undefined, error: null })
                      else releaseStandbyAnchor(draftKey)
                    }}>{t('composer.standby.startOver')}</Button>
                  </Tooltip>
                  {draft.conversationId !== undefined && <Tooltip content={t('composer.standby.openCreatedInPanel')} side="top">
                    <Button
                      size="sm"
                      onClick={() => {
                        if (draft.conversationId === undefined) return
                        const targetConversationId = draft.conversationId
                        if (!hasContent && !draft.pendingRequest && !busy) clearStandbyDraft(draftKey)
                        openTarget({ kind: 'conversation', conversationId: targetConversationId }, isSplit ? { split: true } : undefined)
                      }}
                    >
                      {t('composer.standby.viewConversation')}
                    </Button>
                  </Tooltip>}
                  {unconfirmed && <Button size="sm" disabled={sendDisabled} onClick={verifySubmission ? onSend : handleSend}>{t('common.retry')}</Button>}
                </div>
              </div>
            ) : null}
            {draft.error !== null ? (
              <div className="agent-standby-error callout callout-error" role="alert">
                <span className="agent-standby-error-text">{draft.error}</span>
                <div className="agent-standby-callout-actions">
                  {!unconfirmed && <Button size="sm" disabled={sendDisabled} onClick={handleSend}>{t('common.retry')}</Button>}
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
          <StandbyModelPicker draftKey={draftKey} draft={draft} profile={profile} modelDefaults={modelDefaults} anchoredConversation={anchoredConversation} disabled={busy || !!unconfirmed} isSplit={isSplit} onReturnFocus={wiring.returnFocusToTextarea} />
        ),
        history: { items: mergedStandbyHistory, disabled: busy || draft.templateSession !== undefined, onSelect: edits.applyHistoryRecall },
        toolbar: <PluginSlot {...slotBase} name={COMPOSER_TOOLBAR_SLOT} className="composer-toolbar-slot" slotProps={draftSlotProps satisfies ComposerToolbarSlotProps} />,
        sendControls: (
          <span className="composer-toolbar-right">
            {action ? <Button variant="primary" size="md" pill pending={inFlight} disabled={sendDisabled} onClick={handleSend}>
              {action.label}
            </Button> : <IconButton variant="primary" size="md" pill pending={inFlight} disabled={sendDisabled || !!verifySubmission} className="btn-send" icon={<HelmxIcon name="arrow-up" size={18} />} onClick={handleSend} title={envError ?? t(hideShortcutHints ? 'composer.standby.sendTitleMobile' : 'composer.standby.sendTitle')} aria-label={busy ? t('composer.standby.sendingAria') : runningCommand !== null ? t('composer.command.runningAria') : t('composer.sendControls.send')} />}
          </span>
        ),
        statusRow: <PluginSlot {...slotBase} name={COMPOSER_STATUS_SLOT} className="composer-status-slot" slotProps={{ effectiveModel, profileId: profile.id } satisfies ComposerStatusSlotProps} />,
      }}
    />
  )
}
