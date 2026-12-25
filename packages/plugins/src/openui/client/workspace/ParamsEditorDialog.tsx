/**
 * Modal editor for a pinned card's saved `$state` parameters. Edits values of keys already bound by
 * the card's controls (scalars only); secrets are filtered by the pinned model on save.
 */
import { useEffect, useId, useState, type ReactNode } from 'react'
import { Button, Field, Input, ModalDialog, Stack, Switch } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { shellTr } from '../shell-copy.ts'
import { pickPinnableParams } from './pinned-model.ts'

type ParamValue = string | number | boolean

export function ParamsEditorDialog({ open, onOpenChange, initialParams, onSave }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialParams: Readonly<Record<string, unknown>>
  onSave: (next: Readonly<Record<string, unknown>>) => void
}): ReactNode {
  const locale = usePluginLocale()
  const formId = useId()
  const [draft, setDraft] = useState<Readonly<Record<string, ParamValue>>>({})
  const [draftKey, setDraftKey] = useState('')
  const initialSnapshot = JSON.stringify(pickPinnableParams(initialParams))

  // Reset the draft when the dialog opens for a (possibly different) parameter set.
  useEffect(() => {
    if (open && draftKey !== initialSnapshot) {
      setDraftKey(initialSnapshot)
      setDraft(pickPinnableParams(initialParams))
    }
  }, [open, initialSnapshot, draftKey])

  if (!open) return null
  const keys = Object.keys(draft)
  const close = (): void => onOpenChange(false)

  return (
    <ModalDialog
      open={open} onClose={close} title={shellTr(locale, 'pinnedParamsTitle')} size="sm"
      description={shellTr(locale, 'pinnedParamsHint')}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={close}>{shellTr(locale, 'pinnedClose')}</Button>
          <Button variant="secondary" size="sm" onClick={() => { onSave(draft); close() }}>{shellTr(locale, 'pinnedSaveParams')}</Button>
        </>
      }
    >
      <Stack direction="vertical" gap="md">
        {keys.length === 0 ? <p className="text-subtle">{shellTr(locale, 'pinnedNoParams')}</p> : null}
        {keys.map((key) => {
          const value = draft[key]
          const id = `${formId}-${key}`
          if (typeof value === 'boolean') {
            return (
              <Field key={key} label={key} htmlFor={false}>
                <Switch checked={value} onChange={(next) => setDraft((prev) => ({ ...prev, [key]: next }))} />
              </Field>
            )
          }
          const numeric = typeof value === 'number'
          return (
            <Field key={key} label={key} htmlFor={id}>
              <Input
                id={id} size="md" mono={numeric}
                type={numeric ? 'number' : 'text'} value={String(value)}
                onChange={(e) => {
                  const raw = e.target.value
                  setDraft((prev) => ({ ...prev, [key]: numeric ? (raw.trim() === '' ? 0 : Number(raw)) : raw }))
                }}
              />
            </Field>
          )
        })}
      </Stack>
    </ModalDialog>
  )
}
