/**
 * Draft edits of the standby pane: admitting files (per-file rejections notify explicitly)
 * and starter prompts (only fill an idle, empty draft; otherwise warn and leave it alone).
 */
import { useCallback, type RefObject } from 'react'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { removeTokenBeforeCaret } from '../../lib/commands-model.js'
import type { HelmxStoreActions } from '../../lib/store/types.js'
import { focusComposerInput } from '../composer-controller.js'
import type { PromptTemplateModelPreset } from '../prompt-templates-model.js'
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
  /** Starter prompt: fills an idle empty draft and focuses the textarea (plus optional one-turn model preset). */
  readonly applyStarter: (prompt: string, preset?: PromptTemplateModelPreset) => void
  /** Slash-menu template selection: strips only the triggering `/` token; warns without overwriting if other draft content exists. */
  readonly applySlashTemplate: (prompt: string, preset?: PromptTemplateModelPreset) => void
}

export function useStandbyDraftActions(input: {
  draftKey: string
  textareaRef: RefObject<HTMLTextAreaElement | null>
  pushNotice: HelmxStoreActions['pushNotice']
  t: WebMessageTranslator
}): StandbyDraftActions {
  const { draftKey, textareaRef, pushNotice, t } = input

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

  const commitStarter = useCallback(
    (prompt: string, preset: PromptTemplateModelPreset | undefined, conversationAnchored: boolean): void => {
      let presetPatch: Partial<StandbyDraftState> = {}
      if (preset !== undefined && !conversationAnchored) {
        const current = getStandbyDraft(draftKey)
        const rollback = current.templateModelRollback ?? {
          model: current.model,
          thinkingLevel: current.thinkingLevel,
          nextTurnModel: current.nextTurnModel,
          nextTurnThinkingLevel: current.nextTurnThinkingLevel,
        }
        if (preset.modelScope === 'session') {
          presetPatch = {
            model: preset.model,
            thinkingLevel: preset.thinkingLevel,
            nextTurnModel: undefined,
            nextTurnThinkingLevel: undefined,
            templateModelRollback: rollback,
          }
        } else {
          presetPatch = {
            nextTurnModel: preset.model,
            nextTurnThinkingLevel: preset.thinkingLevel,
            templateModelRollback: rollback,
          }
        }
      }
      const templateInit = createTemplateSession(prompt)
      if (templateInit !== null) {
        updateStandbyDraft(draftKey, {
          templateSession: templateInit.session,
          text: templateInit.text,
          ...presetPatch,
        })
        return
      }
      updateStandbyDraft(draftKey, { text: prompt, templateSession: undefined, ...presetPatch })
      requestAnimationFrame(() => {
        focusComposerInput(textareaRef, 'end')
      })
    },
    [draftKey, textareaRef],
  )

  const applyStarter = useCallback((prompt: string, preset?: PromptTemplateModelPreset): void => {
    const record = getStandbyDraft(draftKey)
    if (record.sending) return
    if (
      record.text.trim() !== '' ||
      record.templateSession !== undefined ||
      record.localFiles.length > 0 ||
      record.uploaded.length > 0
    ) {
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.draft.handleBeforeStarter') })
      return
    }
    commitStarter(prompt, preset, record.conversationId !== undefined)
  }, [commitStarter, draftKey, pushNotice, t])

  const applySlashTemplate = useCallback((prompt: string, preset?: PromptTemplateModelPreset): void => {
    const record = getStandbyDraft(draftKey)
    if (record.sending) return
    const caret = textareaRef.current?.selectionStart ?? record.text.length
    const remainingText = removeTokenBeforeCaret(record.text, caret).next.trim()
    if (
      remainingText !== '' ||
      record.templateSession !== undefined ||
      record.localFiles.length > 0 ||
      record.uploaded.length > 0
    ) {
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.draft.handleBeforeStarter') })
      return
    }
    commitStarter(prompt, preset, record.conversationId !== undefined)
  }, [commitStarter, draftKey, pushNotice, t, textareaRef])

  return { addFiles, applyStarter, applySlashTemplate }
}
