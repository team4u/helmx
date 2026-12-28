import { useState } from 'react'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { ModelProviderDetailSlotProps } from '@helmx/protocol/browser'
import { Field, ScreenSection, Select, Stack } from '@helmx/ui'
import { ConfigEditor, ConfigSave, type ConfigEditorState } from './ConfigEditor.js'
import { C, PROVIDER_LABEL } from './copy.js'
import { providerMode, skipsByDefault, withProviderMode, type ProviderMode } from './model.js'

const MODES = ['default', 'skip', 'mask'] as const

export function PrivacyProviderSection({ providerId, isNew }: ModelProviderDetailSlotProps) {
  const t = usePluginTranslator()
  if (isNew || !providerId) return null
  return (
    <ScreenSection title={t(C.providerPolicy)} rule>
      <ConfigEditor key={providerId}>{state => <ProviderForm {...state} providerId={providerId} />}</ConfigEditor>
    </ScreenSection>
  )
}

function ProviderForm({ config, status, save, providerId }: ConfigEditorState & { providerId: string }) {
  const t = usePluginTranslator()
  const [draftMode, setDraftMode] = useState<ProviderMode>()
  const savedMode = providerMode(config, providerId)
  const value = draftMode ?? savedMode
  const defaultHint = t(skipsByDefault(providerId) ? C.defaultSkipped : C.defaultProtected)

  async function saveMode() {
    if (value === savedMode) return
    if (await save(latest => withProviderMode(latest, providerId, value))) setDraftMode(undefined)
  }

  return (
    <Stack gap="sm">
      <Field label={t(C.providerPolicy)} hint={defaultHint}>
        <Select<ProviderMode>
          size="sm" options={MODES.map(mode => ({ value: mode, label: t(PROVIDER_LABEL[mode]) }))}
          value={value} disabled={status === 'saving'} onChange={event => setDraftMode(event.target.value)}
        />
      </Field>
      <ConfigSave label={t(C.saveProvider)} status={status} dirty={value !== savedMode} onClick={() => void saveMode()} />
    </Stack>
  )
}
