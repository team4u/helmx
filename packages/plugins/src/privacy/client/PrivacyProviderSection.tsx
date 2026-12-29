import { useState } from 'react'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { ModelProviderDetailSlotProps } from '@helmx/protocol/browser'
import { Field, Select } from '@helmx/ui'
import { ConfigEditor, ConfigSection, type ConfigEditorState } from './ConfigEditor.js'
import { C, PROVIDER_LABEL } from './copy.js'
import { providerMode, skipsByDefault, withProviderMode, type ProviderMode } from './model.js'

const MODES = ['default', 'skip', 'mask'] as const

export function PrivacyProviderSection({ providerId, isNew, registerEditSection }: ModelProviderDetailSlotProps) {
  if (isNew || !providerId) return null
  return <ConfigEditor key={providerId}>{state => <ProviderForm {...state} providerId={providerId} registerEditSection={registerEditSection} />}</ConfigEditor>
}

function ProviderForm({ config, status, save, clearStatus, providerId, registerEditSection }: ConfigEditorState & Pick<ModelProviderDetailSlotProps, 'providerId' | 'registerEditSection'>) {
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
    <ConfigSection registerEditSection={registerEditSection} label={t(C.saveProvider)} status={status} dirty={value !== savedMode} onSave={() => void saveMode()}
      onCancel={() => { clearStatus(); setDraftMode(undefined) }}>
      <Field label={t(C.providerPolicy)} hint={defaultHint}>
        <Select<ProviderMode>
          options={MODES.map(mode => ({ value: mode, label: t(PROVIDER_LABEL[mode]) }))}
          value={value} disabled={status === 'saving'} onChange={event => {
            clearStatus()
            setDraftMode(event.target.value === savedMode ? undefined : event.target.value)
          }}
        />
      </Field>
    </ConfigSection>
  )
}
