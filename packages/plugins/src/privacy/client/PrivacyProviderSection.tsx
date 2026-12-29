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
  const [draft, setDraft] = useState<{ original: ProviderMode; value: ProviderMode }>()
  const savedMode = providerMode(config, providerId)
  const value = draft?.value ?? savedMode
  const conflict = draft !== undefined && draft.original !== savedMode && value !== savedMode
  const defaultHint = t(skipsByDefault(providerId) ? C.defaultSkipped : C.defaultProtected)

  async function saveMode() {
    if (value === savedMode) return
    if (await save(latest => withProviderMode(latest, providerId, value))) setDraft(undefined)
  }

  return (
    <ConfigSection registerEditSection={registerEditSection} label={t(C.saveProvider)} status={status} conflict={conflict} dirty={value !== savedMode} onSave={() => void saveMode()}
      onCancel={() => { clearStatus(); setDraft(undefined) }}>
      <Field label={t(C.providerPolicy)} hint={defaultHint}>
        <Select<ProviderMode>
          options={MODES.map(mode => ({ value: mode, label: t(PROVIDER_LABEL[mode]) }))}
          value={value} disabled={status === 'saving'} onChange={event => {
            clearStatus()
            setDraft(event.target.value === savedMode ? undefined : { original: savedMode, value: event.target.value })
          }}
        />
      </Field>
    </ConfigSection>
  )
}
