import { useState, type ReactNode } from 'react'
import { Field, Input, Stack, Switch } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { shellTr } from '../shell-copy.ts'
import { containsCredential, PINNED_PARAM_VALUE_MAX_CHARS, type CardParams } from './pinned-model.ts'
import { PinnedEditorDialog } from './PinnedEditorDialog.tsx'

export function ParamsEditorDialog({ initialParams, savedParams, onClose, onSave }: {
  savedParams: CardParams
  initialParams: CardParams
  onClose: () => void
  onSave: (next: CardParams) => boolean
}): ReactNode {
  const locale = usePluginLocale()
  const [draft, setDraft] = useState(initialParams)
  const fields = Object.entries(initialParams)
  const update = (key: string, value: boolean | string): void => setDraft((prev) => ({ ...prev, [key]: value }))
  const params: Record<string, string | number | boolean> = {}
  const invalid = new Set<string>()
  for (const [key, initial] of fields) {
    const value = draft[key]!
    if (typeof initial === 'number') {
      const number = value === '' ? NaN : Number(value)
      if (!Number.isFinite(number)) invalid.add(key)
      params[key] = number
    } else {
      if (typeof value === 'string' && (value.length > PINNED_PARAM_VALUE_MAX_CHARS || containsCredential(value))) invalid.add(key)
      params[key] = value
    }
  }
  // Edits made on the card can be saved immediately and survive closing this dialog.
  const dirty = fields.some(([key, initial]) => params[key] !== initial)
  const canSave = !invalid.size && fields.some(([key]) => params[key] !== savedParams[key])
  return (
    <PinnedEditorDialog title={shellTr(locale, 'pinnedEditParams')} description={shellTr(locale, 'pinnedParamsHint')}
      dirty={dirty} canSave={canSave} onClose={onClose} onSave={() => onSave(params)}>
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
                value={String(value)} invalid={invalid.has(key)}
                onChange={(e) => update(key, e.target.value)} />
            </Field>
          )
        })}
      </Stack>
    </PinnedEditorDialog>
  )
}
