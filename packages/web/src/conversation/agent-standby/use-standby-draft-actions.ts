/**
 * Draft edits of the standby pane: admitting files (per-file rejections notify explicitly)
 * and starter prompts (only fill an idle, empty draft; otherwise warn and leave it alone).
 */
import { useCallback, type RefObject } from 'react'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { insertAtCaret, removeTokenBeforeCaret, replaceSlashToken } from '../../lib/commands-model.js'
import type { HelmxStoreActions } from '../../lib/store/types.js'
import { focusComposerInputWithCaret } from '../composer-controller.js'
import type { ApplyStarterOptions, PromptTemplateModelPreset } from '../prompt-templates-model.js'
import {
  admitStandbyFiles,
  getStandbyDraft,
  updateStandbyDraft,
  type StandbyDraftState,
} from '../standby-model.js'
import { createTemplateSession } from '../template-slots-model.js'

export interface StandbyDraftActions {
  /** Admit pasted / dropped files into the draft (rejects with an explicit notice per file). */
  readonly addFiles: (files: ReadonlyArray<File>) => void
  /** Starter prompt (`+` menu inserts plain prompts at caret/selection; `onlyIfEmpty` preserves empty-page chip guard). */
  readonly applyStarter: (
    prompt: string,
    preset?: PromptTemplateModelPreset,
    options?: ApplyStarterOptions,
  ) => void
  /** Empty-page pinned starter chip action (fills only when draft text is empty while preserving attachments/references). */
  readonly applyPinnedStarter: (
    prompt: string,
    preset?: PromptTemplateModelPreset,
    options?: { autoSend?: boolean },
  ) => void
  /** Slash-menu template selection: replaces the triggering `/` token for plain prompts, or opens slot mode when remaining text is empty. */
  readonly applySlashTemplate: (
    prompt: string,
    preset?: PromptTemplateModelPreset,
    options?: { autoSend?: boolean },
  ) => void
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

  const addFiles = useCallback((files: ReadonlyArray<File>): void => {
    if (files.length === 0 || getStandbyDraft(draftKey).sending) return
    const { draft: patch, rejected } = admitStandbyFiles(getStandbyDraft(draftKey), files, t)
    updateStandbyDraft(draftKey, patch)
    for (const item of rejected) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('composer.standby.attachmentRejectedTitle', { name: item.file.name || t('composer.standby.unnamedFile') }),
        body: item.reason,
      })
    }
  }, [draftKey, pushNotice, t])

  const buildPresetPatch = useCallback(
    (preset: PromptTemplateModelPreset | undefined, conversationAnchored: boolean): Partial<StandbyDraftState> => {
      if (preset === undefined || conversationAnchored) return {}
      const current = getStandbyDraft(draftKey)
      const rollback = current.templateModelRollback ?? {
        model: current.model,
        thinkingLevel: current.thinkingLevel,
        nextTurnModel: current.nextTurnModel,
        nextTurnThinkingLevel: current.nextTurnThinkingLevel,
      }
      if (preset.modelScope === 'session') {
        return {
          model: preset.model,
          thinkingLevel: preset.thinkingLevel,
          nextTurnModel: undefined,
          nextTurnThinkingLevel: undefined,
          templateModelRollback: rollback,
        }
      }
      return {
        nextTurnModel: preset.model,
        nextTurnThinkingLevel: preset.thinkingLevel,
        templateModelRollback: rollback,
      }
    },
    [draftKey],
  )

  const commitPlainStarter = useCallback(
    (
      next: string,
      nextCaret: number,
      preset: PromptTemplateModelPreset | undefined,
      conversationAnchored: boolean,
      shouldAutoSend = false,
    ): void => {
      const presetPatch = buildPresetPatch(preset, conversationAnchored)
      updateStandbyDraft(draftKey, { text: next, templateSession: undefined, ...presetPatch })
      if (shouldAutoSend && onAutoSend !== undefined && (canAutoSend === undefined || canAutoSend())) {
        onAutoSend()
        return
      }
      requestAnimationFrame(() => {
        focusComposerInputWithCaret(textareaRef, nextCaret)
      })
    },
    [buildPresetPatch, canAutoSend, draftKey, onAutoSend, textareaRef],
  )

  const applyStarter = useCallback(
    (prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions): void => {
      const record = getStandbyDraft(draftKey)
      if (record.sending) return
      if (record.templateSession !== undefined) {
        pushNotice({ type: 'notification', level: 'warning', title: t('composer.draft.handleBeforeStarter') })
        return
      }
      const onlyIfEmpty = options?.onlyIfEmpty === true
      const templateInit = createTemplateSession(prompt)
      const el = textareaRef.current
      const currentText = record.text
      const selStart = !onlyIfEmpty && el !== null ? (el.selectionStart ?? currentText.length) : 0
      const selEnd = !onlyIfEmpty && el !== null ? (el.selectionEnd ?? selStart) : 0

      if (templateInit !== null) {
        const remainingText = onlyIfEmpty
          ? currentText.trim()
          : (currentText.slice(0, selStart) + currentText.slice(selEnd)).trim()
        if (remainingText !== '') {
          pushNotice({
            type: 'notification',
            level: 'warning',
            title: t(onlyIfEmpty ? 'composer.draft.handleBeforeStarter' : 'composer.draft.clearTextBeforeTemplate'),
          })
          return
        }
        const presetPatch = buildPresetPatch(preset, record.conversationId !== undefined)
        updateStandbyDraft(draftKey, {
          templateSession: templateInit.session,
          text: templateInit.text,
          ...presetPatch,
        })
        return
      }

      const draftTextWasEmpty = currentText.trim() === ''
      const shouldAutoSend = options?.autoSend === true && draftTextWasEmpty

      if (onlyIfEmpty) {
        if (!draftTextWasEmpty) {
          pushNotice({ type: 'notification', level: 'warning', title: t('composer.draft.handleBeforeStarter') })
          return
        }
        commitPlainStarter(prompt, prompt.length, preset, record.conversationId !== undefined, shouldAutoSend)
        return
      }

      if (el === null) {
        const appended = currentText + prompt
        commitPlainStarter(appended, appended.length, preset, record.conversationId !== undefined, shouldAutoSend)
        return
      }
      const { next, nextCaret } = insertAtCaret(currentText, selStart, prompt, selEnd)
      commitPlainStarter(next, nextCaret, preset, record.conversationId !== undefined, shouldAutoSend)
    },
    [buildPresetPatch, commitPlainStarter, draftKey, pushNotice, t, textareaRef],
  )

  const applyPinnedStarter = useCallback(
    (prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }): void => {
      applyStarter(prompt, preset, {
        onlyIfEmpty: true,
        ...(options?.autoSend === true ? { autoSend: true } : {}),
      })
    },
    [applyStarter],
  )

  const applySlashTemplate = useCallback(
    (prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }): void => {
      const record = getStandbyDraft(draftKey)
      if (record.sending) return
      if (record.templateSession !== undefined) {
        pushNotice({ type: 'notification', level: 'warning', title: t('composer.draft.handleBeforeStarter') })
        return
      }
      const caret = textareaRef.current?.selectionStart ?? record.text.length
      const remainingText = removeTokenBeforeCaret(record.text, caret).next.trim()
      const templateInit = createTemplateSession(prompt)
      if (templateInit !== null) {
        if (remainingText !== '') {
          pushNotice({ type: 'notification', level: 'warning', title: t('composer.draft.clearTextBeforeTemplate') })
          return
        }
        const presetPatch = buildPresetPatch(preset, record.conversationId !== undefined)
        updateStandbyDraft(draftKey, {
          templateSession: templateInit.session,
          text: templateInit.text,
          ...presetPatch,
        })
        return
      }
      const { next, nextCaret } = replaceSlashToken(record.text, caret, prompt)
      commitPlainStarter(
        next,
        nextCaret,
        preset,
        record.conversationId !== undefined,
        options?.autoSend === true && remainingText === '',
      )
    },
    [buildPresetPatch, commitPlainStarter, draftKey, pushNotice, t, textareaRef],
  )

  return { addFiles, applyStarter, applyPinnedStarter, applySlashTemplate }
}
