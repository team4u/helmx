import type { ReactNode } from 'react'
import { uiCopy } from '../ui-copy.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { Button } from './Button.js'

export interface EditorActionsProps {
  onSave?: (() => void) | 'submit'
  saveLabel?: string
  saveDisabled?: boolean
  saving?: boolean
  busy?: boolean
  onCancel?: () => void
  cancelLabel?: string
  remove?: { label: string; onClick: () => void; pending?: boolean }
  leading?: ReactNode
  sticky?: boolean
}

/** The editor owns validation, confirmation and persistence. */
export function EditorActions({ onSave, saveLabel, saveDisabled, saving, busy, onCancel, cancelLabel, remove, leading, sticky }: EditorActionsProps) {
  const t = useUiTranslator()
  const locked = busy || saving || remove?.pending
  return <div className="helmx-editor-actions" data-sticky={sticky || undefined}>
    {remove && <Button variant="danger" size="sm" icon="trash-2" disabled={locked} pending={remove.pending} onClick={remove.onClick}>{remove.label}</Button>}
    {leading}
    {(onSave || onCancel) && <div className="helmx-editor-submit">
      {onCancel && <Button variant="ghost" size="sm" disabled={locked} onClick={onCancel}>{cancelLabel ?? t(uiCopy.cancel)}</Button>}
      {onSave && <Button variant="primary" size="sm" icon="check" disabled={locked || saveDisabled} pending={saving}
        type={onSave === 'submit' ? 'submit' : 'button'} onClick={onSave === 'submit' ? undefined : onSave}>{saveLabel ?? t(uiCopy.save)}</Button>}
    </div>}
  </div>
}
