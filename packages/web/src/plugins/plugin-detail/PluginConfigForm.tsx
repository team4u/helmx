import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { SchemaFieldControl, type SchemaFieldControlCopy, type SchemaFieldDraftValue } from '@helmx/plugin-client'
import { Badge, Button, Field, HelperText, HelmxIcon, Stack } from '@helmx/ui'
import { StatusCallout } from '../../centers/CenterPrimitives.js'
import { notify } from '../../centers/center-hooks.js'
import { buildModelPickerControlCopy, useModelPickerControlAdapter } from '../../conversation/model-picker-adapter.js'
import { createWebTranslator } from '../../i18n/catalog.js'
import { pluginsApi, type PluginConfigResponse } from '../../lib/api.js'
import { errorText } from '../../lib/error-text.js'
import { useOptionalStoreActions } from '../../lib/store-context.js'
import {
  buildPluginConfigPayload,
  buildResetFieldPayload,
  pluginConfigFieldToSchemaSpec,
  secretConfigured,
  type ConfigValue,
} from '../../modals/plugin-config-form-model.js'
import {
  canResetPluginConfigField,
  initialPluginConfigValues,
  pluginConfigFieldId,
  resolveConfigFieldDescription,
  resolveConfigFieldTitle,
} from './plugin-config-form-model.js'

export interface PluginConfigFormProps {
  pluginId: string
  pluginName?: string
  config: PluginConfigResponse
  locale: HelmxLocale
  onSaved: () => void
  inline?: boolean
  submitRef?: React.MutableRefObject<(() => void) | null>
}

export function PluginConfigForm({
  pluginId,
  pluginName,
  config,
  locale,
  onSaved,
  inline = false,
  submitRef,
}: PluginConfigFormProps): React.JSX.Element {
  const t = useMemo(() => createWebTranslator(locale), [locale])
  const actions = useOptionalStoreActions()
  const { onNotice } = useModelPickerControlAdapter()
  const entries = Object.entries(config.schema ?? {})
  const [values, setValues] = useState<Record<string, ConfigValue>>(() => initialPluginConfigValues(config))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [resettingKey, setResettingKey] = useState<string | null>(null)
  const saveRef = useRef<() => void>(() => {})

  const controlCopy = useMemo<SchemaFieldControlCopy>(
    () => ({
      switchOn: t('plugins.config.switchOn'),
      switchOff: t('plugins.config.switchOff'),
      unsetOption: t('plugins.config.unsetOption'),
      modelUnset: t('plugins.config.modelUnset'),
      modelResetTitle: t('plugins.config.resetDefaultTitle'),
      nodeOffline: t('plugins.config.nodeOffline'),
      referenceNotFound: t('plugins.config.referenceNotFound'),
      modelPicker: buildModelPickerControlCopy(t),
    }),
    [t],
  )

  useEffect(() => { setValues(initialPluginConfigValues(config)) }, [config])

  useEffect(() => {
    if (submitRef === undefined) return
    submitRef.current = entries.length > 0 ? () => saveRef.current() : null
    return () => { submitRef.current = null }
  }, [submitRef, entries.length])

  if (entries.length === 0) return <HelperText>{t('plugins.config.empty')}</HelperText>

  const save = async () => {
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      await pluginsApi.setConfig(pluginId, buildPluginConfigPayload(config.schema ?? {}, values))
      notify(
        actions?.pushNotice,
        'info',
        t('plugins.config.savedNoticeTitle'),
        t('plugins.config.savedNoticeBody', { name: pluginName || pluginId }),
      )
      onSaved()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }
  saveRef.current = () => { void save() }

  const resetField = async (key: string) => {
    setResettingKey(key)
    setError(null)
    const fieldSchema = config.schema?.[key]
    const fieldTitle = fieldSchema === undefined ? key : resolveConfigFieldTitle(fieldSchema, key, locale)
    try {
      await pluginsApi.setConfig(pluginId, buildResetFieldPayload(key))
      notify(
        actions?.pushNotice,
        'info',
        t(fieldSchema?.secret ? 'plugins.config.clearedNoticeTitle' : 'plugins.config.resetNoticeTitle'),
        t(fieldSchema?.secret ? 'plugins.config.clearedNoticeBody' : 'plugins.config.resetNoticeBody', {
          field: fieldTitle,
        }),
      )
      onSaved()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setResettingKey(null)
    }
  }

  return (
    <Stack direction="vertical" gap="sm">
      <Stack direction="vertical" gap="sm" className="config-fields">
        {entries.map(([key, schema]) => {
          const fieldId = pluginConfigFieldId(pluginId, key)
          const source = config.sources?.[key]
          const savedValue = config.values?.[key]
          const fieldTitle = resolveConfigFieldTitle(schema, key, locale)
          const description = resolveConfigFieldDescription(schema, locale)
          const spec = pluginConfigFieldToSchemaSpec(schema)
          // Secret fields stay empty on load (server masks saved value); placeholder indicates configured state.
          const placeholder =
            schema.secret === true
              ? secretConfigured(savedValue)
                ? t('plugins.config.secretConfiguredPlaceholder')
                : (description ?? '') || t('plugins.config.secretUnconfiguredPlaceholder')
              : spec.kind === 'string-list' ||
                  spec.kind === 'text' ||
                  spec.kind === 'directory' ||
                  spec.kind === 'file'
                ? description
                : undefined
          const handleFieldChange = (next: SchemaFieldDraftValue): void => {
            if (schema.type === 'number') {
              if (schema.enum !== undefined) { setValues((p) => ({ ...p, [key]: Number(next) })); return }
              const raw = typeof next === 'string' ? next : String(next)
              const trimmed = raw.trim()
              const parsed = Number(trimmed)
              setValues((p) => ({ ...p, [key]: trimmed === '' ? '' : Number.isFinite(parsed) ? parsed : raw }))
              return
            }
            setValues((p) => ({ ...p, [key]: next as ConfigValue }))
          }

          return (
            <div key={key} className="plugin-config-field-anchor" data-search-anchor={`config:${pluginId}/${key}`}>
              <Field
                layout="horizontal"
                htmlFor={schema.type === 'boolean' ? false : fieldId}
                required={schema.required === true}
                className="plugin-config-row"
                label={
                  <span className="plugin-config-field-label">
                    {schema.secret === true && <HelmxIcon name="lock" size={11} />}
                    <span className="plugin-config-field-name">{fieldTitle}</span>
                    {source === 'configured' && (
                      <Badge
                        tone="neutral"
                        className="plugin-config-source-tag"
                        title={t('plugins.config.configuredTitle')}
                      >
                        {t('plugins.config.configured')}
                      </Badge>
                    )}
                    {source === 'default' && (
                      <span className="text-subtle plugin-config-source-tag" title={t('plugins.config.defaultTitle')}>
                        {t('common.default')}
                      </span>
                    )}
                  </span>
                }
              >
                <div className="plugin-config-field-value flex-row min-w-0">
                  <SchemaFieldControl
                    spec={spec}
                    value={values[key]}
                    onChange={handleFieldChange}
                    id={fieldId}
                    ariaLabel={fieldTitle}
                    placeholder={placeholder}
                    size="md"
                    disabled={saving}
                    inline={inline}
                    browseNodeId="local"
                    locale={locale}
                    copy={controlCopy}
                    onNotice={onNotice}
                  />
                  {canResetPluginConfigField(schema, source, savedValue) && (
                    <Button
                      variant="ghost"
                      size="xs"
                      icon="rotate-ccw"
                      disabled={saving || resettingKey !== null}
                      onClick={() => void resetField(key)}
                      title={t(schema.secret ? 'plugins.config.clearSecretTitle' : 'plugins.config.resetDefaultTitle')}
                    >
                      {t(schema.secret ? 'plugins.config.clear' : 'plugins.config.reset')}
                    </Button>
                  )}
                </div>
              </Field>
            </div>
          )
        })}
      </Stack>
      {error && <StatusCallout tone="err" selectable>{error}</StatusCallout>}
      <div>
        <Button variant="primary" size="sm" icon="check" pending={saving} onClick={() => void save()}>
          {t('plugins.config.save')}
        </Button>
      </div>
    </Stack>
  )
}
