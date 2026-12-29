import { EditorActions } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ResourceEditor } from './use-resource-editor.js'

export interface ResourceEditorFooterProps<TDraft> {
  editor: ResourceEditor<TDraft>
  saveDisabled?: boolean
}

export function ResourceEditorFooter<TDraft>({ editor, saveDisabled }: ResourceEditorFooterProps<TDraft>) {
  const { t } = useWebLocale()
  return <EditorActions busy={editor.busy} saving={editor.saving} saveDisabled={saveDisabled}
    remove={editor.canDelete ? { label: t('common.delete'), onClick: editor.requestDelete, pending: editor.deleting } : undefined}
    onCancel={editor.requestClose} cancelLabel={t('common.cancel')}
    onSave={editor.save} saveLabel={editor.saving ? t('ui.editor.saving') : t('common.save')} />
}
