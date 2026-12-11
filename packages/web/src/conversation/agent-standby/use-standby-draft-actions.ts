/**
 * Draft edits of the standby pane: admitting files (per-file rejections notify explicitly)
 * and starter / slash-template prompts (delegating pure resolution to `composer-model.ts`).
 */
import { useCallback, type RefObject } from 'react'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { HelmxStoreActions } from '../../lib/store/types.js'
import { focusComposerInputWithCaret } from '../composer-controller.js'
import {
  resolveSlashTemplateApplication,
  resolveStarterApplication,
  type TemplateApplyDecision,
} from '../composer-model.js'
import type { ApplyStarterOptions, PromptTemplateModelPreset } from '../prompt-templates-model.js'
import {
  admitStandbyFiles,
  getStandbyDraft,
  updateStandbyDraft,
  type StandbyDraftState,
} from '../standby-model.js'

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

  const applyTemplateDecision = useCallback(
    (
      decision: TemplateApplyDecision,
      preset: PromptTemplateModelPreset | undefined,
      conversationAnchored: boolean,
    ): void => {
      if (decision.kind === 'blocked') {
        pushNotice({ type: 'notification', level: 'warning', title: t(decision.reasonKey) })
        return
      }
      const presetPatch = buildPresetPatch(preset, conversationAnchored)
      if (decision.kind === 'template') {
        updateStandbyDraft(draftKey, {
          templateSession: decision.init.session,
          text: decision.init.text,
          ...presetPatch,
        })
        return
      }
      updateStandbyDraft(draftKey, { text: decision.text, templateSession: undefined, ...presetPatch })
      if (decision.shouldAutoSend && onAutoSend !== undefined && (canAutoSend === undefined || canAutoSend())) {
        onAutoSend()
        return
      }
      requestAnimationFrame(() => {
        focusComposerInputWithCaret(textareaRef, decision.nextCaret)
      })
    },
    [buildPresetPatch, canAutoSend, draftKey, onAutoSend, pushNotice, t, textareaRef],
  )

  const applyStarter = useCallback(
    (prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions): void => {
      const record = getStandbyDraft(draftKey)
      if (record.sending) return
      applyTemplateDecision(
        resolveStarterApplication(record.text, record.templateSession !== undefined, textareaRef.current, prompt, options),
        preset,
        record.conversationId !== undefined,
      )
    },
    [applyTemplateDecision, draftKey, textareaRef],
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
      applyTemplateDecision(
        resolveSlashTemplateApplication(record.text, record.templateSession !== undefined, textareaRef.current, prompt, options),
        preset,
        record.conversationId !== undefined,
      )
    },
    [applyTemplateDecision, draftKey, textareaRef],
  )

  return { addFiles, applyStarter, applyPinnedStarter, applySlashTemplate }
}
