/**
 * Web host adapter over the shared `@helmx/plugin-client` `<TemplateSlotComposer />`:
 * injects web i18n copy and the host ModelPickerControl adapter (localized copy + notice channel).
 * Exports only the component and TS types (Fast Refresh compliant).
 */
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

export type TemplateSlotComposerProps = Omit<
  SharedTemplateSlotComposerProps,
  'locale' | 'copy' | 'onNotice'
>

export function TemplateSlotComposer(props: TemplateSlotComposerProps): React.JSX.Element {
  const { locale, t } = useWebLocale()
  const pickerAdapter = useModelPickerControlAdapter()
  const copy = useMemo<TemplateSlotComposerCopyOverride>(
    () => ({
      regionAria: t('composer.template.regionAria'),
      badge: t('composer.template.badge'),
      editAsText: t('composer.template.editAsText'),
      editAsTextTitle: t('composer.template.editAsTextTitle'),
      clear: t('composer.template.clear'),
      optionalTag: t('composer.template.optionalTag'),
      requiredMissing: t('composer.template.requiredMissing', { name: '{name}' }),
      schemaField: { modelPicker: pickerAdapter.copy },
    }),
    [t, pickerAdapter.copy],
  )

  return (
    <SharedTemplateSlotComposer
      {...props}
      locale={locale}
      copy={copy}
      onNotice={pickerAdapter.onNotice}
    />
  )
}
