import { useState, type ReactNode } from 'react'
import { ConfirmDialog, EditorActions, ModalDialog } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { shellTr } from '../shell-copy.ts'

export function PinnedEditorDialog({ title, description, dirty, canSave, onClose, onSave, children }: {
  title: string
  description?: string
  dirty: boolean
  canSave: boolean
  onClose: () => void
  onSave: () => boolean
  children: ReactNode
}) {
  const locale = usePluginLocale()
  const [discard, setDiscard] = useState(false)
  const dismiss = () => dirty ? setDiscard(true) : onClose()
  const save = () => { if (canSave && onSave()) onClose() }
  return <>
    <ModalDialog open title={title} description={description} size="sm" initialFocus="first-field"
      dirty={dirty} onClose={dismiss} onSubmit={save}
      footer={<EditorActions onCancel={dismiss} onSave={save} saveDisabled={!canSave} />}>
      {children}
    </ModalDialog>
    <ConfirmDialog danger open={discard} onOpenChange={setDiscard} onConfirm={onClose}
      title={shellTr(locale, 'discardTitle')} confirmText={shellTr(locale, 'discard')} cancelText={shellTr(locale, 'keepEditing')} />
  </>
}
