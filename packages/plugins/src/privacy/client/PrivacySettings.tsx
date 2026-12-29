import { useEffect, useMemo, useState } from 'react'
import { usePluginTranslator } from '@helmx/plugin-client'
import { Badge, Card, ErrorText, Field, HelperText, ScreenSection, Select, Stack, Textarea } from '@helmx/ui'
import { ConfigEditor, ConfigSection, type ConfigEditorState } from './ConfigEditor.js'
import { ACTION_LABEL, C, KIND_LABEL, LIST_LABEL } from './copy.js'
import { ACTIONS, applySettingsDraft, CONFIG_LISTS, DEFAULT_ACTION, KINDS, PROVIDER_LISTS, RULE_LISTS, sameEntries, type ConfigList } from './model.js'
import { PrivacyPreview } from './PrivacyPreview.js'
import type { Action, Config } from './types.js'

interface PrivacySettingsProps {
  onEditStateChange?: (state: 'idle' | 'dirty' | 'busy') => void
}

export function PrivacySettings({ onEditStateChange }: PrivacySettingsProps) {
  return <ConfigEditor>{state => <SettingsForm {...state} onEditStateChange={onEditStateChange} />}</ConfigEditor>
}

function SettingsForm({ config, status, save, clearStatus, onEditStateChange }: ConfigEditorState & PrivacySettingsProps) {
  const t = usePluginTranslator()
  const [baseline, setBaseline] = useState(config)
  const [actions, setActions] = useState<Config['actions']>()
  const [listText, setListText] = useState<Partial<Record<ConfigList, string>>>({})
  const draft = useMemo(() => {
    const next = { ...baseline, actions: actions ?? baseline.actions }
    for (const key of CONFIG_LISTS) {
      if (listText[key] === undefined) continue
      const lines = listText[key].split(/\r?\n/).filter(line => line.trim() !== '')
      next[key] = key === 'skipProviders' || key === 'maskProviders' ? [...new Set(lines.map(line => line.trim()))] : lines
    }
    return next
  }, [baseline, actions, listText])
  const providerConflict = draft.skipProviders.some(id => draft.maskProviders.includes(id))
  const actionsDirty = KINDS.some(kind => draft.actions[kind] !== baseline.actions[kind])
  const rulesDirty = RULE_LISTS.some(key => !sameEntries(draft[key], baseline[key]))
  const providersDirty = PROVIDER_LISTS.some(key => !sameEntries(draft[key], baseline[key]))
  const dirty = actionsDirty || rulesDirty || providersDirty
  const saving = status === 'saving'
  const state = saving ? 'busy' : dirty ? 'dirty' : 'idle'
  useEffect(() => { onEditStateChange?.(state) }, [onEditStateChange, state])
  useEffect(() => () => onEditStateChange?.('idle'), [onEditStateChange])

  if (baseline !== config) {
    const merged = applySettingsDraft(config, baseline, draft)
    const text = { ...listText }
    for (const key of RULE_LISTS) {
      if (sameEntries(draft[key], baseline[key])) delete text[key]
    }
    // An invalid pair of lists must remain editable until the user resolves the conflict.
    if (!providerConflict) {
      for (const key of PROVIDER_LISTS) {
        if (sameEntries(merged[key], config[key])) delete text[key]
        else if (!sameEntries(merged[key], draft[key])) text[key] = merged[key].join('\n')
      }
    }
    setBaseline(config)
    setActions(merged.actions)
    setListText(text)
  }

  const unsaved = <Badge tone="accent">{t(C.unsaved)}</Badge>
  const actionOptions = ACTIONS.map(value => ({ value, label: t(ACTION_LABEL[value]) }))
  const renderList = (key: ConfigList) => (
    <Field key={key} label={t(LIST_LABEL[key])}>
      <Textarea
        mono rows={2} value={listText[key] ?? config[key].join('\n')} disabled={saving}
        onChange={event => { clearStatus(); setListText({ ...listText, [key]: event.target.value }) }}
        autoComplete="off" autoCapitalize="off" spellCheck={false}
      />
    </Field>
  )

  function resetDraft() {
    setActions(undefined)
    setListText({})
  }

  async function saveDraft() {
    if (!dirty || providerConflict) return
    if (await save(latest => applySettingsDraft(latest, config, draft))) resetDraft()
  }

  return (
    <Stack gap="md">
      <ConfigSection status={status} dirty={dirty} disabled={providerConflict} onSave={() => void saveDraft()}
        onCancel={() => { clearStatus(); resetDraft() }}>
        <ScreenSection title={t(C.actions)} titleExtra={actionsDirty && unsaved} collapsible rule>
          <Stack gap="sm">
            <HelperText>{t(C.actionHint)}</HelperText>
            {KINDS.map(kind => (
              <Field key={kind} label={t(KIND_LABEL[kind])} layout="horizontal">
                <Select<Action | 'default'>
                  size="sm" value={draft.actions[kind] ?? 'default'} disabled={saving}
                  options={[{ value: 'default', label: t(C.defaultAction(t(ACTION_LABEL[DEFAULT_ACTION[kind]]))) }, ...actionOptions]}
                  onChange={({ target: { value } }) => {
                    clearStatus()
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
        <ScreenSection title={t(C.rules)} titleExtra={rulesDirty && unsaved} collapsible rule>
          <Stack gap="sm">
            <HelperText>{t(C.rulesHint)}</HelperText>
            {RULE_LISTS.map(renderList)}
          </Stack>
        </ScreenSection>
        <ScreenSection title={t(C.providers)} titleExtra={providersDirty && unsaved} collapsible rule defaultOpen={false}>
          <Stack gap="sm">
            <HelperText>{t(C.providersHint)}</HelperText>
            {PROVIDER_LISTS.map(renderList)}
          </Stack>
        </ScreenSection>
        {providerConflict && <ErrorText live>{t(C.providerConflict)}</ErrorText>}
      </ConfigSection>
      <Card variant="subtle" title={t(C.preview)}>
        <PrivacyPreview config={draft} />
      </Card>
    </Stack>
  )
}
