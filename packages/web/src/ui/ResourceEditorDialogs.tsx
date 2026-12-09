/**
 * The two confirmations attached to a resource edit drawer: deleting the entity
 * (running `editor.confirmDelete`) and discarding unsaved edits on close, both
 * rendered in the drawer's `aux` slot so they share its overlay stack.
 *
 * Exports only the component and its props type (Fast Refresh compliant).
 */
import React from 'react'
import { ConfirmDialog } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ResourceEditor } from './use-resource-editor.js'

export interface ResourceEditorDialogsProps<TItem, TDraft> {
  editor: ResourceEditor<TItem, TDraft>
  inline: boolean
  deleteTitle: string
  /** Confirmation body; the page interpolates the entity name it wants shown. */
  deleteDescription: string
}

export function ResourceEditorDialogs<TItem, TDraft>({
  editor,
  inline,
  deleteTitle,
  deleteDescription,
}: ResourceEditorDialogsProps<TItem, TDraft>): React.JSX.Element {
  const { t } = useWebLocale()
  return (
    <>
      <ConfirmDialog
        open={editor.showDeleteConfirm}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) editor.cancelDelete()
        }}
        title={deleteTitle}
        description={deleteDescription}
        confirmText={editor.deleting ? t('ui.editor.deleting') : t('ui.editor.deleteConfirm.confirm')}
        cancelText={t('common.cancel')}
        danger
        pending={editor.deleting}
        inline={inline}
        onConfirm={() => void editor.confirmDelete()}
      />

      <ConfirmDialog
        open={editor.showDiscardConfirm}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) editor.cancelDiscard()
        }}
        title={t('ui.editor.discardConfirm.title')}
        description={t('ui.editor.discardConfirm.body')}
        confirmText={t('ui.editor.discardConfirm.confirm')}
        cancelText={t('ui.editor.discardConfirm.cancel')}
        danger
        inline={inline}
        onConfirm={editor.discard}
      />
    </>
  )
}
