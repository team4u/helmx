import { useCallback } from 'react'
import { selectionReference, selectionSizeIssue } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useStoreActions } from '../lib/store-context.js'
import { dispatchComposerInsert, type ComposerInsertPayload } from './composer-inserts.js'
import { formatPreviewDisplayRange, type PreviewLineRange, type PreviewSelectionSnapshot } from './preview-selection-model.js'

interface PreviewReference extends Pick<ComposerInsertPayload, 'attachments' | 'references'> {
  fallback?: string
  outsideCwd?: boolean
}

export function usePreviewComposer({ conversationId, onClose, reference, title, artifactId, sourceConversationId, range }: {
  conversationId?: number
  onClose?: () => void
  reference: (start?: number, end?: number) => PreviewReference
  title: string
  artifactId?: string
  sourceConversationId?: number
  range?: PreviewLineRange
}) {
  const { t, locale } = useWebLocale()
  const { openTarget, pushNotice } = useStoreActions()
  // Highlighted lines can be unrelated to the actual DOM selection.
  const quote = useCallback(({ text, startLine, endLine }: PreviewSelectionSnapshot) => {
    const ref = reference(startLine, endLine)
    const source = ref.references?.[0] ?? {
      id: artifactId ? `artifact:${artifactId}` : title,
      label: `${title}${formatPreviewDisplayRange(startLine, endLine)}`,
      ...(artifactId && { target: `artifact:${artifactId}` }),
    }
    return selectionReference(text, source, artifactId ? sourceConversationId : conversationId)
  }, [reference, artifactId, sourceConversationId, title, conversationId])
  const insert = useCallback((selection?: PreviewSelectionSnapshot) => {
    if (conversationId === undefined) return
    const ref = selection && quote(selection)
    const issue = ref && selectionSizeIssue(ref, locale)
    if (issue) { pushNotice({ type: 'notification', level: 'error', title: issue }); return }
    const { fallback, outsideCwd, ...payload }: PreviewReference = ref
      ? { references: [ref] } : reference(range?.start, range?.end)
    const delivered = dispatchComposerInsert({ conversationId, ...payload, insertText: fallback, focus: true })
    if (!delivered) openTarget({ kind: 'conversation', conversationId })
    if (!selection) pushNotice({
      type: 'notification', level: 'success',
      title: t(outsideCwd ? 'conv.preview.outsideCwdTextRefNotice' : 'conv.preview.referencedNotice'),
    })
    onClose?.()
  }, [conversationId, onClose, reference, quote, range, openTarget, pushNotice, t, locale])
  const onReferenceToComposer = useCallback(() => insert(), [insert])
  return conversationId === undefined ? {} : { onReferenceToComposer, onAskSelection: insert, selectionReference: quote }
}
