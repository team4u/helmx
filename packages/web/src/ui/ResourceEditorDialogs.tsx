import React from 'react'
import { ConfirmDialog } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ResourceEditor } from './use-resource-editor.js'

export interface ResourceEditorDialogsProps<TDraft> {
  editor: ResourceEditor<TDraft>
  inline: boolean
  deleteTitle: string
  deleteDescription: string
}

export function ResourceEditorDialogs<TDraft>({
  editor, inline, deleteTitle, deleteDescription,
}: ResourceEditorDialogsProps<TDraft>): React.JSX.Element {
  const { t } = useWebLocale()
  return (
    <>
      <ConfirmDialog
        open={editor.showDeleteConfirm}
        onOpenChange={(next) => { if (!next) editor.cancelDelete() }}
        title={deleteTitle} description={deleteDescription}
        confirmText={editor.deleting ? t('ui.editor.deleting') : t('common.confirmDeletion')}
        cancelText={t('common.cancel')} danger pending={editor.deleting} inline={inline}
        onConfirm={() => void editor.confirmDelete()}
      />
      <DiscardChangesDialog open={editor.showDiscardConfirm} onCancel={editor.cancelDiscard} onDiscard={editor.discard} inline={inline} />
    </>
  )
}

export function DiscardChangesDialog({ open, inline, onCancel, onDiscard }: {
  open: boolean; inline: boolean; onCancel: () => void; onDiscard: () => void
}) {
  const { t } = useWebLocale()
  return <ConfirmDialog open={open} onOpenChange={next => { if (!next) onCancel() }}
    title={t('ui.editor.discardConfirm.title')} description={t('ui.editor.discardConfirm.body')}
    confirmText={t('ui.editor.discardConfirm.confirm')} cancelText={t('ui.editor.discardConfirm.cancel')}
    danger inline={inline} onConfirm={onDiscard} />
}
