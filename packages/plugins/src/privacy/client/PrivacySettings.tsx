import { useMemo, useState } from 'react'
import { usePluginTranslator } from '@helmx/plugin-client'
import { Card, ErrorText, Field, HelperText, ScreenSection, Select, Stack, Textarea } from '@helmx/ui'
import { ConfigEditor, ConfigSave, type ConfigEditorState } from './ConfigEditor.js'
import { ACTION_LABEL, C, KIND_LABEL, LIST_LABEL } from './copy.js'
import { ACTIONS, applySettingsDraft, CONFIG_LISTS, DEFAULT_ACTION, KINDS, PROVIDER_LISTS, RULE_LISTS, sameEntries, type ConfigList } from './model.js'
import { PrivacyPreview } from './PrivacyPreview.js'
import type { Action, Config } from './types.js'


export function PrivacySettings() {
  return <ConfigEditor>{state => <SettingsForm {...state} />}</ConfigEditor>
}

function SettingsForm({ config, status, save }: ConfigEditorState) {
  const t = usePluginTranslator()
  const [actions, setActions] = useState<Config['actions']>()
  const [listText, setListText] = useState<Partial<Record<ConfigList, string>>>({})
  const draft = useMemo(() => {
    const next = { ...config, actions: actions ?? config.actions }
    for (const key of CONFIG_LISTS) {
      if (listText[key] === undefined) continue
      const lines = listText[key].split(/\r?\n/).filter(line => line.trim() !== '')
      next[key] = key === 'skipProviders' || key === 'maskProviders' ? [...new Set(lines.map(line => line.trim()))] : lines
    }
    return next
  }, [config, actions, listText])
  const providerConflict = draft.skipProviders.some(id => draft.maskProviders.includes(id))
  const dirty = KINDS.some(kind => draft.actions[kind] !== config.actions[kind])
    || CONFIG_LISTS.some(key => !sameEntries(draft[key], config[key]))
  const saving = status === 'saving'
  const actionOptions = ACTIONS.map(value => ({ value, label: t(ACTION_LABEL[value]) }))
  const renderList = (key: ConfigList) => (
    <Field key={key} label={t(LIST_LABEL[key])}>
      <Textarea
        mono rows={2} value={listText[key] ?? config[key].join('\n')} disabled={saving}
        onChange={event => setListText({ ...listText, [key]: event.target.value })}
        autoComplete="off" autoCapitalize="off" spellCheck={false}
      />
    </Field>
  )

  async function saveDraft() {
    if (!dirty || providerConflict) return
    if (await save(latest => applySettingsDraft(latest, config, draft))) {
      setActions(undefined)
      setListText({})
    }
  }

  return (
    <Stack gap="md">
      <ScreenSection title={t(C.actions)} collapsible>
        <Stack gap="sm">
          <HelperText>{t(C.actionHint)}</HelperText>
          {KINDS.map(kind => (
            <Field key={kind} label={t(KIND_LABEL[kind])} layout="horizontal">
              <Select<Action | 'default'>
                size="sm" value={draft.actions[kind] ?? 'default'} disabled={saving}
                options={[{ value: 'default', label: t(C.defaultAction(t(ACTION_LABEL[DEFAULT_ACTION[kind]]))) }, ...actionOptions]}
                onChange={({ target: { value } }) => {
                  const next = { ...draft.actions }
                  if (value === 'default') delete next[kind]
                  else next[kind] = value
                  setActions(next)
                }}
              />
            </Field>
          ))}
        </Stack>
      </ScreenSection>
      <ScreenSection title={t(C.rules)} collapsible>
        <Stack gap="sm">
          <HelperText>{t(C.rulesHint)}</HelperText>
          {RULE_LISTS.map(renderList)}
        </Stack>
      </ScreenSection>
      <ScreenSection title={t(C.providers)} collapsible defaultOpen={false}>
        <Stack gap="sm">
          <HelperText>{t(C.providersHint)}</HelperText>
          {PROVIDER_LISTS.map(renderList)}
        </Stack>
      </ScreenSection>
      {providerConflict && <ErrorText live>{t(C.providerConflict)}</ErrorText>}
      <ConfigSave label={t(C.save)} status={status} dirty={dirty} disabled={providerConflict} onClick={() => void saveDraft()} />
      <Card variant="subtle" title={t(C.preview)}>
        <PrivacyPreview config={draft} />
      </Card>
    </Stack>
  )
}
