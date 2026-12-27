import type { ContextReference } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useStoreActions } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import type { ComposerContent } from './composer-model.js'
import { mergeContextReferences, quoteMergeIssue, removeContextReference } from './context-references.js'

function recallComposerHistory(
  draft: { text: string; references: ContextReference[] },
  recalledText: string,
  recalledReferences: ReadonlyArray<ContextReference> | undefined,
  mode: 'replace' | 'append',
): { text: string; references: ContextReference[]; templateSession: undefined } {
  const append = mode === 'append'
  const text = append && draft.text.trim() !== '' ? `${draft.text.trimEnd()}\n\n${recalledText}` : recalledText
  const baseRefs = append ? draft.references : []
  const references = recalledReferences?.length ? mergeContextReferences(baseRefs, recalledReferences).references : baseRefs
  return { text, references, templateSession: undefined }
}

/** A draft snapshot is also the revision used by asynchronous editors. */
export function useComposerEdits(
  read: () => ComposerContent,
  sending: () => boolean,
  patch: (change: Partial<ComposerContent>, source: 'text' | 'stage' | 'remove') => void,
  focusHistory: () => void,
) {
  const { locale } = useWebLocale()
  const { pushNotice } = useStoreActions()
  const readLiveDraft = useStableCallback(() => read().text)
  const setDraftState = useStableCallback((text: string) => patch({ text, templateSession: undefined }, 'text'))
  const stageReferences = useStableCallback((incoming: readonly ContextReference[]) => {
    if (sending()) {
      if (incoming.some(ref => ref.quote)) pushNotice({ type: 'notification', level: 'warning',
        title: locale === 'zh-CN' ? '正在发送，未添加原文。请稍后重新选择。' : 'Sending in progress. Select the passage again when finished.' })
      return
    }
    const merged = mergeContextReferences(read().references, incoming)
    const issue = quoteMergeIssue(merged, locale)
    if (issue) { pushNotice({ type: 'notification', level: 'error', title: issue }); return }
    if (merged.changed) patch({ references: merged.references }, 'stage')
  })
  const stageReference = useStableCallback((ref: ContextReference) => stageReferences([ref]))
  const removeReference = useStableCallback((ref: Pick<ContextReference, 'provider' | 'id'>) => {
    const current = read().references
    const references = removeContextReference(current, ref)
    if (references.length !== current.length) patch({ references }, 'remove')
  })
  const applyHistoryRecall = useStableCallback((text: string, refs?: readonly ContextReference[], mode: 'replace' | 'append' = 'replace') => {
    if (sending()) return
    patch(recallComposerHistory(read(), text, refs, mode), 'text')
    focusHistory()
  })
  return { readLiveDraft, setDraftState, stageReferences, stageReference, removeReference, applyHistoryRecall }
}
