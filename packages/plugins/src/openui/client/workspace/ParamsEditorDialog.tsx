import { useState, type ReactNode } from 'react'
import { Button, Field, Input, ModalDialog, Stack, Switch } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { shellTr } from '../shell-copy.ts'
import { containsCredential, PINNED_PARAM_VALUE_MAX_CHARS, type CardParams } from './pinned-model.ts'

export function ParamsEditorDialog({ initialParams, onClose, onSave }: {
  initialParams: CardParams
  onClose: () => void
  onSave: (next: CardParams) => boolean
}): ReactNode {
  const locale = usePluginLocale()
  const [draft, setDraft] = useState(initialParams)
  const fields = Object.entries(initialParams)
  const update = (key: string, value: boolean | string): void => setDraft((prev) => ({ ...prev, [key]: value }))
  const params: Record<string, string | number | boolean> = {}
  let valid = fields.length > 0
  for (const [key, initial] of fields) {
    const value = draft[key]!
    if (typeof initial === 'number') {
      if (value === '' || !Number.isFinite(Number(value))) valid = false
      params[key] = Number(value)
    } else {
      if (typeof value === 'string' && containsCredential(value)) valid = false
      params[key] = value
    }
  }
  const save = (): void => { if (valid && onSave(params)) onClose() }
  return (
    <ModalDialog open onClose={onClose} title={shellTr(locale, 'pinnedEditParams')} size="sm" initialFocus="first-field"
      description={shellTr(locale, 'pinnedParamsHint')} onSubmit={save}
      footer={<>
        <Button variant="ghost" size="sm" onClick={onClose}>{shellTr(locale, 'cancel')}</Button>
        <Button variant="primary" size="sm" disabled={!valid} onClick={save}>{shellTr(locale, 'pinnedSaveParams')}</Button>
      </>}>
      <Stack direction="vertical" gap="md">
        {fields.length === 0 && <span className="text-subtle">{shellTr(locale, 'pinnedNoEdits')}</span>}
        {fields.map(([key, initial]) => {
          const value = draft[key]!
          if (typeof initial === 'boolean') return (
            <Field key={key} label={key} htmlFor={false}>
              <Switch aria-label={key} checked={value === true} onChange={(next) => update(key, next)} />
            </Field>
          )
          const numeric = typeof initial === 'number'
          return (
            <Field key={key} label={key}>
              <Input type={numeric ? 'number' : 'text'} mono={numeric} aria-label={key} maxLength={PINNED_PARAM_VALUE_MAX_CHARS}
                value={String(value)} invalid={numeric ? value === '' : containsCredential(String(value))}
                onChange={(e) => update(key, e.target.value)} />
            </Field>
          )
        })}
      </Stack>
    </ModalDialog>
  )
}
