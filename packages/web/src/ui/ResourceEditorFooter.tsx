/**
 * Sticky footer of a resource edit drawer: left `danger` delete (deletable items
 * only), ghost cancel and the rightmost primary save, all bound to a
 * `useResourceEditor` controller. Pure presentation; lifecycle stays in the hook.
 *
 * Exports only the component and its props type (Fast Refresh compliant).
 */
import React from 'react'
import { Button, Stack } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ResourceEditor } from './use-resource-editor.js'

export interface ResourceEditorFooterProps<TItem, TDraft> {
  editor: ResourceEditor<TItem, TDraft>
  /** Extra save gate beyond the editor's own deleting state (e.g. an invalid new-item ID). */
  saveDisabled?: boolean
  deleteLabel: string
  saveLabel: string
}

export function ResourceEditorFooter<TItem, TDraft>({
  editor,
  saveDisabled = false,
  deleteLabel,
  saveLabel,
}: ResourceEditorFooterProps<TItem, TDraft>): React.JSX.Element {
  const { t } = useWebLocale()
  return (
    <Stack direction="horizontal" gap="sm" align="center" justify="between" className="flex-1">
      <div>
        {editor.canDelete && (
          <Button
            variant="danger"
            size="sm"
            icon="trash-2"
            disabled={editor.busy}
            onClick={editor.requestDelete}
          >
            {deleteLabel}
          </Button>
        )}
      </div>

      <Stack direction="horizontal" gap="sm" align="center">
        <Button variant="ghost" size="sm" disabled={editor.busy} onClick={editor.requestClose}>
          {t('common.cancel')}
        </Button>

        <Button
          variant="primary"
          size="sm"
          icon="check"
          pending={editor.saving}
          disabled={editor.deleting || saveDisabled}
          onClick={() => void editor.save()}
        >
          {editor.saving ? t('ui.editor.saving') : saveLabel}
        </Button>
      </Stack>
    </Stack>
  )
}
