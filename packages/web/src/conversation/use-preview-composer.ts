import { useCallback } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useStoreActions } from '../lib/store-context.js'
import { dispatchComposerInsert, type ComposerInsertPayload } from './conversation-stores.js'
import { formatPreviewSelectionPrompt, type PreviewLineRange, type PreviewSelectionSnapshot } from './preview-selection-model.js'

interface PreviewReference extends Pick<ComposerInsertPayload, 'attachments' | 'references'> {
  fallback?: string
  outsideCwd?: boolean
}

/** A selection replaces the plain-text fallback, but keeps any authorized structured reference. */
export function usePreviewComposer({ conversationId, onClose, reference, title, language, isCode, range }: {
  conversationId?: number
  onClose?: () => void
  reference: (start?: number, end?: number) => PreviewReference
  title: string
  language: string
  isCode: boolean
  range?: PreviewLineRange
}) {
  const { t } = useWebLocale()
  const { openTarget, pushNotice } = useStoreActions()
  const insert = useCallback((selection?: PreviewSelectionSnapshot) => {
    if (conversationId === undefined) return
    const startLine = selection?.startLine ?? range?.start
    const endLine = selection?.startLine !== undefined ? selection.endLine : range?.end
    const { fallback, outsideCwd, ...payload } = reference(startLine, endLine)
    const insertText = selection
      ? formatPreviewSelectionPrompt({ title, text: selection.text, startLine, endLine, language, isCode })
      : fallback
    const delivered = dispatchComposerInsert({ conversationId, ...payload, insertText, focus: true })
    if (!delivered) openTarget({ kind: 'conversation', conversationId })
    if (!selection) pushNotice({
      type: 'notification', level: 'success',
      title: t(outsideCwd ? 'conv.preview.outsideCwdTextRefNotice' : 'conv.preview.referencedNotice'),
    })
    onClose?.()
  }, [conversationId, onClose, reference, title, language, isCode, range, openTarget, pushNotice, t])
  const onReferenceToComposer = useCallback(() => insert(), [insert])
  return conversationId === undefined ? {} : { onReferenceToComposer, onAskSelection: insert }
}
