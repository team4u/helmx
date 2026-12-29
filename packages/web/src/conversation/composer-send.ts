/**
 * Unified composer send-pipeline hook: draft/prefill/session/recoverable draft
 * restoration, env-blocker gating, uploads, slash/plugin commands, optimistic
 * send with rollback, queued withdrawal, and dirty reporting.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo } from 'react'
import {
  DEFAULT_HELMX_LOCALE,
  type ComposerController,
  type ConversationSummary,
  type DraftScope,
  type QueuedConversationInput,
  type WhenBusy,
} from '@helmx/protocol/browser'
import type { ComposerCommandInvokeMeta, ComposerCommandRegistry } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { defaultDraftScope } from '../lib/conversation-directory.js'
import { canUseAssistant } from '../assistant/personal.js'
import { useComposerUploads } from './use-composer-uploads.js'
import { conversationsApi } from '../lib/api.js'
import { insertAtCaret, type QualifiedCommand } from '../lib/commands-model.js'
import { useHelmxExternalStore, useOptionalLocale, useStoreActions } from '../lib/store-context.js'
import { isQuiet } from '../lib/quiet-turn.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import {
  composerInput, textRevision,
  ENV_BLOCKER_CLEAR,
  isHistoricalEdit,
  modelSendBlockerKey,
  normalizeNextTurnOverride,
  resolveComposerCommand,
  type ComposerCommand,
  type NextTurnModelOverride,
  type SessionEnvBlocker,
  type TemplateApplyReasonKey,
} from './composer-model.js'
import {
  composerGroupLabels, readComposerGroups, sameComposerGroups,
} from './composer-groups.js'
import { useComposerSession } from './use-composer-session.js'
import { useComposerPrompts, useComposerTemplateControls } from './composer-shell-props.js'
import { errorText } from '../lib/error-text.js'
import {
  editDraft, EMPTY_DRAFT, hasDraft, sameComposerDraft, uploadsInFlight, visibleAttachments,
  useComposerEditor, type ComposerDraft, type ComposerPrefill,
} from './composer-editor.js'
import { formatRecoverableDraftSummary, getRecoverableDraft } from './composer-recovery.js'
import { focusComposerInput, focusComposerInputWithCaret, takePendingCaret } from './composer-focus.js'
import { useComposerEdits } from './use-composer-edits.js'
import { loadFullEditTarget } from './history-edit.js'
import type { ConversationDirtySink } from './conversation-window-model.js'
import { isConversationTailTrimmed } from './entry-window-model.js'
import { commandEdit, dispatchPluginSlashCommand, useCommandMenu } from './plugin-command-exec.js'
import { presetOfTemplate } from './prompt-templates-model.js'
import { withdrawForEdit } from './timeline-actions.js'
import type { EditRequestTarget } from './timeline-input.js'

export type { ComposerPrefill, UploadFileTask } from './composer-editor.js'

export interface ComposerSendInput {
  confirmGroupChange: (question: string) => Promise<boolean>
  conversation: ConversationSummary
  prefill: ComposerPrefill | null
  onTimelineEditApplied?: () => void
  onSendingChange?: (sending: boolean) => void
  personalAssistant?: boolean
  onNewThread?: () => void
  textareaRef: { current: HTMLTextAreaElement | null }
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  envConfigurable: boolean
  working: boolean
  staged?: boolean
  dirtyKey?: string
  dirtySink?: ConversationDirtySink | null
  commandRegistry?: ComposerCommandRegistry
}

export function useComposerSend(input: ComposerSendInput, tOverride?: WebMessageTranslator) {
  const {
    conversation, prefill, onTimelineEditApplied, onSendingChange, onNewThread, textareaRef, slashPluginCommands,
    envConfigurable, working, commandRegistry,
  } = input
  const conversationId = conversation.id
  const { invokePluginAction, pushNotice, loadConversationDetail } = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const { t: localeT } = useWebLocale()
  const t = tOverride ?? localeT
  const locale = useOptionalLocale() ?? DEFAULT_HELMX_LOCALE

  const { editor, state, sendInFlight } = useComposerEditor(conversationId, input)
  const validAssistant = () => {
    if (!externalStore || !canUseAssistant(externalStore.zustand.getState(), conversationId, conversation)) return false
    const scope = defaultDraftScope(externalStore.getGroupedUi().sidebarItems, externalStore.getPluginDoc)
    const current = readComposerGroups(externalStore, conversationId)
    return current.ready && sameComposerGroups(current.groups, scope ? [scope] : [])
  }
  const { read, update, patch: patchDraft, replace: replaceFullDraft, isBusy } = editor
  const { draft, command, envBlocker, uploadTasks } = state
  const sending = !!state.sending
  const runningCommand = command === 'management' ? null : command
  const { text, templateSession, references, editingEntryId, modelOverride } = draft
  const attachments = visibleAttachments(state)
  const uploading = uploadsInFlight(state)
  // A submitted input lands at the live end; a window trimmed by deep paging must reload the latest page to show it.
  const revealSubmittedInput = useStableCallback((targetId: number): void => {
    if (isConversationTailTrimmed(externalStore?.getConversationDetail(targetId))) void loadConversationDetail(targetId, true, { silent: true, latest: true })
  })
  const handleEnvBlocker = useStableCallback((envBlocker: SessionEnvBlocker) => update({ envBlocker }))
  useEffect(() => {
    if (!envConfigurable && read().envBlocker.blocked) handleEnvBlocker(ENV_BLOCKER_CLEAR)
  }, [envConfigurable, editor])

  // ---- Draft & Persistence ----
  const setModelOverride = useCallback((value: NextTurnModelOverride | null) => {
    patchDraft({ modelOverride: normalizeNextTurnOverride(value) })
  }, [patchDraft])
  const clearModelOverride = useCallback((expected: NextTurnModelOverride | undefined) => {
    if (expected !== undefined && !editor.stale() && read().draft.modelOverride === expected) {
      patchDraft({ modelOverride: undefined })
    }
  }, [editor, patchDraft])
  const { scheduleExitFocus, updateTemplateSlot, exitTemplateToPlainText, clearTemplateSession } = useComposerTemplateControls({
    templateSession,
    textareaRef,
    readSession: () => read().draft.templateSession,
    onPatch: patchDraft,
    onClear: () => patchDraft({ text: '', templateSession: undefined, ...(read().draft.modelOverride?.fromTemplate && { modelOverride: undefined }) }),
  })
  const focusEndNextFrame = useCallback(() => {
    const revision = textRevision(read().draft)
    requestAnimationFrame(() => { if (editor.mounted && textRevision(read().draft) === revision) focusComposerInput(textareaRef, 'end') })
  }, [editor, textareaRef])

  const session = useComposerSession(editor, state, input.staged, focusEndNextFrame, locale)

  const notifyError = useCallback((title: string, err: unknown) => pushNotice({
    type: 'notification', level: 'error', title, body: errorText(err), target: { kind: 'conversation', conversationId },
  }), [conversationId, pushNotice])
  const warnBlocked = useCallback(
    (key: TemplateApplyReasonKey | 'composer.send.busyOrEmpty' | 'composer.command.checkGroup') => pushNotice({ type: 'notification', level: 'warning', title: t(key), target: { kind: 'conversation', conversationId } }),
    [conversationId, pushNotice, t],
  )

  const { applyStarter, applySlashTemplate } = useComposerPrompts({
    textareaRef, warn: warnBlocked,
    read() {
      if (!isBusy()) return read().draft
      warnBlocked('composer.draft.handleBeforeStarter')
    },
    apply(change, preset) {
      const previous = read().draft.modelOverride
      const normalized = preset && presetOfTemplate(preset)
      const modelOverride = normalized
        ? { ...normalized, fromTemplate: true }
        : previous?.fromTemplate ? undefined : previous
      patchDraft({ ...change, modelOverride }, 'edit')
    },
    autoSend() {
      if (working || conversation.pendingAskCount || read().draft.editingEntryId !== null || read().envBlocker.blocked) return false
      void send()
      return true
    },
  })

  const applyHistoryEdit = useCallback((target: EditRequestTarget, onApplied?: () => void) => {
    if (isBusy()) return
    const request = ++editor.historyRequest
    const apply = (full: EditRequestTarget) => {
      replaceFullDraft({ ...editDraft(full), ...(input.personalAssistant && { personalAssistant: true }) })
      focusEndNextFrame()
      onApplied?.()
    }
    if (!target.truncated) { apply(target); return }
    const draft = read().draft
    const current = () => editor.active() && editor.historyRequest === request
    void loadFullEditTarget(conversationId, target).then((full) => {
      if (current() && read().draft === draft && !isBusy()) apply(full)
    }).catch((error: unknown) => {
      if (current()) notifyError(t('conv.human.cannotEditTitle'), error)
    })
  }, [conversationId, editor, focusEndNextFrame, input.personalAssistant, notifyError, replaceFullDraft, t])

  useEffect(() => {
    if (!prefill || prefill === editor.prefill || prefill.tick === editor.prefill?.tick) return
    editor.prefill = prefill
    if (isBusy()) { warnBlocked('composer.draft.handleBeforeStarter'); return }
    if (prefill.truncated) { applyHistoryEdit(prefill, onTimelineEditApplied); return }
    editor.historyRequest++
    if (prefill.activateTemplate && prefill.onlyIfEmpty) {
      applyStarter(prefill.text, presetOfTemplate(prefill), { onlyIfEmpty: true, ...(prefill.autoSend ? { autoSend: true } : {}) })
      return
    }
    if (prefill.onlyIfEmpty) {
      const live = read().draft
      if (live.text.trim() !== '' || live.templateSession !== undefined || live.attachments.length > 0 || live.references.length > 0 || live.editingEntryId !== null) {
        warnBlocked('composer.draft.handleBeforeStarter'); return
      }
    }
    replaceFullDraft(editDraft(prefill))
    focusComposerInput(textareaRef, 'end')
    if (isHistoricalEdit(prefill)) onTimelineEditApplied?.()
  }, [prefill, onTimelineEditApplied, applyHistoryEdit, applyStarter, replaceFullDraft, warnBlocked, textareaRef])

  const edits = useComposerEdits(
    () => read().draft, () => !!read().sending,
    (change, source) => patchDraft(change, source === 'remove' ? 'merge' : 'edit'), focusEndNextFrame,
  )
  const { setDraftState } = edits
  useLayoutEffect(() => {
    const pending = editor.pendingCaret
    if (!pending || draft !== read().draft) return
    editor.pendingCaret = undefined
    if (pending.revision === textRevision(draft)) textareaRef.current?.setSelectionRange(pending.offset, pending.offset)
  }, [draft, editor, textareaRef])
  const insertTextState = useStableCallback((fragment: string) => {
    const live = read().draft
    const { text: current, templateSession: activeTemplate } = live
    const el = textareaRef.current
    if (!el) {
      setDraftState(current + fragment)
      if (activeTemplate !== undefined) scheduleExitFocus('end')
      return
    }
    // A second insert can arrive before React has replaced the old DOM selection.
    const pending = editor.pendingCaret
    const scheduled = takePendingCaret(el)
    const offset = pending && pending.revision === textRevision(live) ? pending.offset : el.value !== current ? scheduled : undefined
    const { next, nextCaret } = insertAtCaret(current, offset ?? el.selectionStart, fragment, offset ?? el.selectionEnd)
    const updated = patchDraft({ text: next, templateSession: undefined }, 'edit')
    editor.pendingCaret = { revision: textRevision(updated), offset: nextCaret }
    focusComposerInput(textareaRef)
  })

  const uploads = useComposerUploads(editor, conversation, input.personalAssistant, t, notifyError, warnBlocked)

  // ---- Slash & Plugin Commands ----
  const submitCommandDraft = async (cmd: QualifiedCommand, args: string, source: 'menu' | 'slash', strict: boolean) => {
    const before = read().draft
    const revision = textRevision(before)
    const membership = readComposerGroups(externalStore, conversationId)
    const current = membership.groups
    const original = before.groups ?? current
    const { model, thinkingLevel, modelScope, attachments, references } = composerInput(before, before.attachments, before.modelOverride)
    const title = t('composer.command.failed', { command: `/${cmd.spec.slash}` })
    update({ command: cmd })
    try {
      if (read().uploadTasks.length) throw new Error(t('composer.command.checkUploads'))
      if (read().envBlocker.blocked) throw new Error(t('composer.env.saveOrCancelFirst'))
      if (!membership.ready || !original[0] || original.length > 1 || !sameComposerGroups(original, current)) throw new Error(t('composer.command.checkGroup'))
      if ((input.personalAssistant || before.personalAssistant) && !validAssistant()) throw new Error(t('shell.assistant.unavailable'))
      const invoked = commandRegistry?.invoke(cmd.pluginId, cmd.spec.id, {
        args, source, draft: {
          expectedScope: original[0], profileId: conversation.profileId,
          ...(attachments && { attachments }), ...(references && { references }),
          ...(model && (modelScope === 'session' ? { model } : { nextTurnModel: model })),
          ...(thinkingLevel && (modelScope === 'session' ? { thinkingLevel } : { nextTurnThinkingLevel: thinkingLevel })),
        },
      })
      if (!invoked?.handled) throw new Error(t('composer.command.clientUnavailableHint'))
      await invoked.result
      if (editor.stale()) return
      session.settleCommand(before, revision)
    } catch (error) {
      if (!editor.stale() && (!editor.mounted || !sameComposerDraft(before, read().draft))) {
        editor.preserve(before)
      }
      notifyError(title, error)
      if (strict) throw error
    } finally { update({ command: null }) }
  }

  const executeCommand = async (
    command: ComposerCommand,
    mode: 'token' | 'clear' | 'none', strict: boolean, invokeMeta?: ComposerCommandInvokeMeta,
  ) => {
    if (isBusy()) { if (strict) throw new Error(t('composer.send.busyOrEmpty')); return }
    const target = { kind: 'conversation', conversationId } as const
    if (command.kind === 'new') {
      patchDraft({ text: '', templateSession: undefined })
      if (onNewThread) onNewThread()
      else pushNotice({ type: 'notification', level: 'warning', title: t('composer.send.newTopicFromTopBar'), target })
      return
    }
    if (command.kind === 'compact' && conversation.contextUsage?.compacting) {
      patchDraft({ text: '' })
      pushNotice({ type: 'notification', level: 'info', title: t('composer.compaction.inProgress'), target })
      return
    }

    if (command.kind === 'plugin' && command.cmd.spec.composerDraft && command.args) {
      return submitCommandDraft(command.cmd, command.args, invokeMeta?.source === 'menu' ? 'menu' : 'slash', strict)
    }
    const generation = ++editor.generation
    const isCurrentGeneration = () => generation === editor.generation
    const edit = commandEdit(mode, textareaRef, () => read().draft,
      change => patchDraft({ ...change, templateSession: undefined }),
      before => patchDraft({ text: before.text, templateSession: before.templateSession, groups: before.groups, personalAssistant: before.personalAssistant }),
      () => editor.active() && isCurrentGeneration())
    if (command.kind === 'plugin') {
      try {
        await dispatchPluginSlashCommand({
          cmd: command.cmd, generation, isCurrentGeneration, commandRegistry, conversationId,
          invokePluginAction, pushNotice, locale, t, awaitLocalResult: true, noticeTarget: target,
          invokeMeta: invokeMeta ?? { source: 'slash', ...(command.args ? { args: command.args } : {}) },
          ...edit,
          setPending: (_, command) => update({ command }),
        })
      } catch (err) { if (strict) throw err }
      return
    }

    update({ command: 'management' })
    edit.applyDraftUpdate()
    const reset = command.kind === 'clear'
    try {
      if (reset) await conversationsApi.reset(conversationId)
      else await conversationsApi.compact(conversationId, command.instructions)
      if (editor.mounted) pushNotice({ type: 'notification', level: reset ? 'success' : 'info', title: t(reset ? 'conv.context.resetDone' : 'conv.context.compactionSubmitted') })
    } catch (err) {
      edit.restoreDraftIfUntouched()
      notifyError(t(reset ? 'composer.compaction.resetFailed' : 'conv.context.compactionFailed'), err)
      if (strict) throw err
    } finally {
      if (isCurrentGeneration()) update({ command: null })
    }
  }

  const menuCommands = useCommandMenu((cmd, mode, meta) => void executeCommand({ kind: 'plugin', cmd }, mode, false, meta))

  const runDraftCommand = useStableCallback((cmd: QualifiedCommand) => {
    const live = read().draft
    if (isBusy() || editor.stale() || live.editingEntryId !== null || live.templateSession || !slashPluginCommands.includes(cmd)) return
    const payload = live.text.trim()
    const existing = resolveComposerCommand(payload, slashPluginCommands)
    if (existing) {
      if (existing.kind === 'plugin' && existing.cmd === cmd) void send()
      return
    }
    void executeCommand({ kind: 'plugin', cmd, args: payload }, 'none', false, { source: 'menu' })
  })

  // ---- Send & Withdraw ----
  const withdrawQueuedInput = useStableCallback(async (queued: QueuedConversationInput) => {
    if (editor.withdrawing || isBusy()) return
    editor.withdrawing = true
    try {
      await withdrawForEdit({ store: externalStore, conversation, personalAssistant: input.personalAssistant, pushNotice, t }, queued.submissionId, queued, target => {
        if (!editor.idle() || read().savedSessionDraft || hasDraft(read().draft)) return false
        replaceFullDraft({ ...editDraft(target), ...target.withdrawn })
        focusEndNextFrame()
        return true
      })
    } finally {
      editor.withdrawing = false
    }
  })

  // Re-read the committed conversation after an asynchronous confirmation. The draft and rewrite CAS stay pinned.
  const checkSend = useStableCallback((draft: ComposerDraft, command: boolean, strict: boolean) => {
    const target = { kind: 'conversation', conversationId } as const
    const reject = (title: string) => { if (strict) throw new Error(title) }
    const blocker = read().envBlocker
    if (blocker.blocked) {
      const title = t('composer.env.saveOrCancelFirst')
      pushNotice({ type: 'notification', level: 'warning', title, body: blocker.reason ?? undefined, target })
      return reject(title)
    }
    if (draft.expectedStateSeq !== undefined && conversation.stateChangeSeq !== draft.expectedStateSeq) {
      const title = t('conv.composer.editingStale')
      pushNotice({ type: 'notification', level: 'warning', title, target })
      return reject(title)
    }
    const pendingAsk = conversation.pendingAskCount > 0
    if (draft.editingEntryId !== null && (working || pendingAsk)) return reject(t('conv.composer.editingWorking'))
    const personalAssistant = input.personalAssistant || draft.personalAssistant
    if (personalAssistant && !validAssistant()) {
      const title = t('shell.assistant.unavailable')
      pushNotice({ type: 'notification', level: 'warning', title, target })
      return reject(title)
    }
    if (!command && draft.modelOverride) {
      const queued = !!externalStore?.getConversationLive(conversationId)?.queuedInputs?.length
      const blocked = modelSendBlockerKey(draft.modelOverride, queued, working, pendingAsk)
      if (blocked) {
        const title = t(blocked)
        reject(title)
        pushNotice({ type: 'notification', level: 'warning', title, target })
        return
      }
    }
    return { working, conversation }
  })

  const submit = useStableCallback(async (busyMode: WhenBusy | undefined, strict: boolean, explicit?: string) => {
    // Explicit plugin messages bypass commands, history and optimistic draft changes.
    const direct = explicit !== undefined
    const before = direct ? { ...EMPTY_DRAFT, text: explicit } : read().draft
    const { text: submittedText, editingEntryId: entryId, attachments, references, modelOverride } = before
    const message = composerInput(before, attachments, modelOverride)
    const target = { kind: 'conversation', conversationId } as const
    const reject = (title: string) => { if (strict) throw new Error(title) }
    if (editor.stale() || (!message.text && !attachments.length && !references.length) || isBusy()) {
      return reject(t('composer.send.busyOrEmpty'))
    }
    const command = !direct && entryId === null && resolveComposerCommand(message.text, slashPluginCommands)
    let context = checkSend(before, !!command, strict)
    if (!context) return
    const owner = before.commandOwner
    if (owner && (!command || command.kind !== 'plugin' || !command.cmd.spec.composerDraft ||
        command.cmd.pluginId !== owner.pluginId || command.cmd.spec.id !== owner.id)) {
      const title = t('composer.command.clientUnavailable', { command: `/${owner.slash}` })
      pushNotice({ type: 'notification', level: 'error', title, target })
      return reject(title)
    }
    if (command) return executeCommand(command, 'clear', strict)

    let current = readComposerGroups(externalStore, conversationId)
    if (!current.ready) {
      const title = t('composer.command.checkGroup')
      pushNotice({ type: 'notification', level: 'error', title, target })
      return reject(title)
    }
    if (before.groups && !sameComposerGroups(before.groups, current.groups)) {
      const label = (groups: DraftScope[]) => composerGroupLabels(externalStore, groups) || t('composer.send.unknownGroup')
      const question = t('composer.send.groupChanged', { from: label(before.groups), to: label(current.groups) })
      update({ sending: 'confirming' })
      let confirmed: boolean
      try { confirmed = await input.confirmGroupChange(question) }
      finally { update({ sending: false }) }
      if (!confirmed || !editor.idle() || read().draft !== before) return reject(t('composer.send.groupCancelled'))
      const latest = readComposerGroups(externalStore, conversationId)
      if (!latest.ready || !sameComposerGroups(current.groups, latest.groups)) return reject(t('composer.send.groupCancelled'))
      current = latest
      context = checkSend(before, false, strict)
      if (!context) return
    }

    const recordInputHistory = direct ? undefined : session.captureInputHistory()
    const cleared = direct ? null : session.beginDraftSend(before)
    if (direct) update({ sending: 'explicit' })
    onSendingChange?.(true)
    try {
      const payload = { ...message, ...current.input }
      if (entryId !== null) {
        await conversationsApi.rewrite(conversationId, { ...payload, entryId, expectedStateSeq: before.expectedStateSeq ?? context.conversation.stateChangeSeq })
      } else {
        const whenBusy = busyMode ?? (isQuiet(context.conversation) ? 'followUp' : 'steer')
        await conversationsApi.submitInput(conversationId, { ...payload, ...(context.working && { whenBusy }) })
      }
      if (editor.stale()) return
      revealSubmittedInput(conversationId)
      recordInputHistory?.(message.text, references)
    } catch (err) {
      if (editor.stale()) {
        if (strict) throw err
        return
      }
      const title = t(entryId !== null ? 'composer.send.updateFailed' : 'composer.send.sendFailed')
      if (cleared) {
        const untouched = read().draft === cleared
        if (untouched) replaceFullDraft(before)
        if (!untouched || !editor.mounted) editor.preserve(before, 'failed')
        const summary = formatRecoverableDraftSummary(submittedText, attachments, 'failed', t, references)
        pushNotice({ type: 'notification', level: 'error', title, body: [errorText(err), summary].filter(Boolean).join('\n'), target })
      } else if (editor.mounted) notifyError(title, err)
      if (strict) throw err
    } finally {
      update({ sending: false })
      onSendingChange?.(false)
    }
  })
  const send = useStableCallback((whenBusy?: WhenBusy, strict: boolean = false) => submit(whenBusy, strict))
  const sendExplicit = useStableCallback((text: string, whenBusy?: WhenBusy) => submit(whenBusy, true, text))

  // Plugins retain the controller. Keep its identity stable and read edits made before React commits.
  const draftAvailable = !sendInFlight && !hasDraft(draft) && !state.savedSessionDraft && !session.controls.recoverableDraft &&
    !envBlocker.blocked && uploadTasks.length === 0
  const insertEmptyDraft = useStableCallback((text: string): boolean => {
    const current = read()
    if (!editor.idle() || hasDraft(current.draft) || current.savedSessionDraft || getRecoverableDraft(conversationId) ||
      current.envBlocker.blocked || current.uploadTasks.length > 0 || !text.trim()) return false
    setDraftState(text)
    focusComposerInputWithCaret(textareaRef, text.length)
    return true
  })
  const composer = useMemo<ComposerController>(() => {
    return {
      get draft() { return read().draft.text },
      get attachments() {
        return visibleAttachments(read()).map(({ artifactId: id, name, mimeType, size }) => ({ id, name, mimeType, size }))
      },
      get sending() { return !!read().sending },
      setDraft(value) {
        if (!editor.active()) return
        setDraftState(value)
        focusComposerInputWithCaret(textareaRef, value.length)
      },
      insertText(fragment) { if (editor.active()) insertTextState(fragment) },
      submit(value, options) {
        if (!editor.active()) return Promise.reject(new Error('composer_busy'))
        if (value === undefined) return send(options?.whenBusy, true)
        if (read().sending === 'explicit') return Promise.reject(new Error('composer_busy'))
        return sendExplicit(value, options?.whenBusy)
      },
    }
  }, [editor, insertTextState, setDraftState, send, sendExplicit, textareaRef])

  return {
    composer, draftAvailable, insertEmptyDraft, ...edits, text, draftGroups: draft.groups, templateSession, attachments, uploadTasks: uploadTasks.filter(task => !task.hidden), references, editingEntryId, sending, uploading,
    runningCommand, envBlocker, ...session.controls,
    sendInFlight,
    modelOverride, setModelOverride, clearModelOverride, insertTextState, applyStarter, applySlashTemplate, updateTemplateSlot,
    exitTemplateToPlainText, clearTemplateSession, ...uploads,
    applyHistoryEdit, withdrawQueuedInput, send, sendExplicit,
    ...menuCommands, runDraftCommand, handleEnvBlocker, notifyError,
  }
}

export type ComposerSendApi = ReturnType<typeof useComposerSend>
