/** Web host adapter over @helmx/plugin-client TemplateSlotComposer. */
import { useMemo } from 'react'
import type * as React from 'react'
import {
  TemplateSlotComposer as SharedTemplateSlotComposer,
  type TemplateSlotComposerCopyOverride,
  type TemplateSlotComposerHandle,
  type TemplateSlotComposerProps as SharedTemplateSlotComposerProps,
  type TemplateSlotSubmitEvent,
} from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useModelPickerControlAdapter } from './model-picker-adapter.js'

export type { TemplateSlotComposerHandle, TemplateSlotSubmitEvent }
export type TemplateSlotComposerProps = Omit<SharedTemplateSlotComposerProps, 'locale' | 'copy' | 'onNotice'>

export function TemplateSlotComposer(props: TemplateSlotComposerProps): React.JSX.Element {
  const { locale, t } = useWebLocale()
  const pickerAdapter = useModelPickerControlAdapter()
  const copy = useMemo<TemplateSlotComposerCopyOverride>(() => ({
    editAsTextTitle: t('composer.template.editAsTextTitle'),
    schemaField: { modelPicker: pickerAdapter.copy },
  }), [t, pickerAdapter.copy])
  return <SharedTemplateSlotComposer {...props} locale={locale} copy={copy} onNotice={pickerAdapter.onNotice} />
}
