import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { SchemaFieldControl, type SchemaFieldControlCopy, type SchemaFieldDraftValue } from '@helmx/plugin-client'
import { Badge, Button, EmptyState, Field, HelperText, HelmxIcon, SearchBox, Stack } from '@helmx/ui'
import { CollapsibleSettingsGroup, StatusCallout } from '../../centers/CenterPrimitives.js'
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
  isPluginConfigFieldModified,
  matchesPluginConfigSearch,
  pluginConfigFieldId,
  resolveConfigFieldDescription,
  resolveConfigFieldTitle,
  validatePluginConfigValues,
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
  const baselineValues = useMemo(() => initialPluginConfigValues(config), [config])
  const [values, setValues] = useState<Record<string, ConfigValue>>(() => baselineValues)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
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

  const syncedSnapshotRef = useRef<string>('')
  const prevPluginIdRef = useRef<string>(pluginId)
  const savedPendingReloadRef = useRef<boolean>(false)
  const pendingResetKeysRef = useRef<Set<string>>(new Set())
  const valuesRef = useRef(values)
  valuesRef.current = values
  const baselineRef = useRef(baselineValues)
  baselineRef.current = baselineValues

  useEffect(() => {
    const nextSnapshot = JSON.stringify({ pluginId, config })
    const pluginChanged = prevPluginIdRef.current !== pluginId
    const forceSync = pluginChanged || savedPendingReloadRef.current
    const wasDirty = entries.some(([key, schema]) =>
      isPluginConfigFieldModified(schema, valuesRef.current[key], baselineRef.current[key]),
    )
    if (!forceSync && (nextSnapshot === syncedSnapshotRef.current || wasDirty)) {
      if (!pluginChanged && pendingResetKeysRef.current.size > 0 && nextSnapshot !== syncedSnapshotRef.current) {
        syncedSnapshotRef.current = nextSnapshot
        const fresh = initialPluginConfigValues(config)
        const resetKeys = [...pendingResetKeysRef.current]
        pendingResetKeysRef.current.clear()
        setValues((prev) => {
          const next = { ...prev }
          for (const k of resetKeys) {
            const v = fresh[k]
            if (v !== undefined) next[k] = v
          }
          return next
        })
      }
      return
    }
    prevPluginIdRef.current = pluginId
    savedPendingReloadRef.current = false
    pendingResetKeysRef.current.clear()
    syncedSnapshotRef.current = nextSnapshot
    setValues(initialPluginConfigValues(config))
    setSubmitAttempted(false)
    setError(null)
    if (pluginChanged) setSearchQuery('')
  }, [pluginId, config, entries])

  useEffect(() => {
    if (submitRef === undefined) return
    submitRef.current = entries.length > 0 ? () => saveRef.current() : null
    return () => { submitRef.current = null }
  }, [submitRef, entries.length])

  const validation = useMemo(
    () => validatePluginConfigValues(config, values, locale, t),
    [config, values, locale, t],
  )

  if (entries.length === 0) return <HelperText>{t('plugins.config.empty')}</HelperText>

  const showConfigSearch = entries.length >= 4
  const trimmedSearch = searchQuery.trim()
  const isSearching = trimmedSearch !== ''
  const filteredEntries = entries.filter(([key, schema]) => matchesPluginConfigSearch(searchQuery, key, schema, locale))
  const shouldGroupOptional = entries.length > 5
  const primaryEntries = shouldGroupOptional
    ? filteredEntries.filter(([key, schema]) => {
        const src = config.sources?.[key]
        return (
          schema.required === true ||
          schema.secret === true ||
          src === 'configured' ||
          isPluginConfigFieldModified(schema, values[key], baselineValues[key])
        )
      })
    : filteredEntries
  const optionalEntries = shouldGroupOptional
    ? filteredEntries.filter(([key]) => !primaryEntries.some(([pk]) => pk === key))
    : []
  const hasOptionalError = submitAttempted && optionalEntries.some(([key]) => validation.fieldErrors[key] !== undefined)

  const save = async () => {
    if (saving) return
    setSubmitAttempted(true)
    if (validation.firstError !== null) {
      setError(validation.firstError)
      return
    }
    setSaving(true)
    setError(null)
    try {
      await pluginsApi.setConfig(pluginId, buildPluginConfigPayload(config.schema ?? {}, values))
      savedPendingReloadRef.current = true
      setSubmitAttempted(false)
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
      const otherDirty = entries.some(
        ([k, s]) => k !== key && isPluginConfigFieldModified(s, valuesRef.current[k], baselineRef.current[k]),
      )
      if (otherDirty) {
        pendingResetKeysRef.current.add(key)
      } else {
        savedPendingReloadRef.current = true
      }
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

  const renderConfigRow = ([key, schema]: [string, (typeof entries)[number][1]]) => {
    const fieldId = pluginConfigFieldId(pluginId, key)
    const source = config.sources?.[key]
    const savedValue = config.values?.[key]
    const fieldTitle = resolveConfigFieldTitle(schema, key, locale)
    const description = resolveConfigFieldDescription(schema, locale)
    const spec = pluginConfigFieldToSchemaSpec(schema)
    const fieldError = submitAttempted ? validation.fieldErrors[key] : undefined
    const isModified = isPluginConfigFieldModified(schema, values[key], baselineValues[key])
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
      <div
        key={key}
        className={`plugin-config-field-anchor${isSearching ? ' center-setting-match' : ''}`}
        data-search-anchor={`config:${pluginId}/${key}`}
      >
        <Field
          layout="horizontal"
          htmlFor={schema.type === 'boolean' ? false : fieldId}
          required={schema.required === true}
          error={fieldError}
          className="plugin-config-row"
          label={
            <span className="plugin-config-field-label">
              {schema.secret === true && <HelmxIcon name="lock" size={11} />}
              <span className="plugin-config-field-name">{fieldTitle}</span>
              {isModified && (
                <Badge tone="accent" className="plugin-config-source-tag" title={t('plugins.config.unsavedTitle')}>
                  {t('plugins.config.unsaved')}
                </Badge>
              )}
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
              {source === 'unset' && (
                <span className="text-subtle plugin-config-source-tag" title={t('plugins.config.unsetTitle')}>
                  {t('plugins.config.unsetOption')}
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
              invalid={fieldError !== undefined}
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
  }

  return (
    <Stack direction="vertical" gap="sm">
      {showConfigSearch && (
        <SearchBox
          size="sm"
          surface="subtle"
          value={searchQuery}
          onChange={setSearchQuery}
          placeholder={t('plugins.config.searchPlaceholder')}
          ariaLabel={t('plugins.config.searchAria')}
          clearLabel={t('plugins.center.clearSearch')}
        />
      )}
      {isSearching && filteredEntries.length === 0 ? (
        <EmptyState
          compact
          icon="search"
          title={t('plugins.config.searchEmpty')}
          action={
            <Button size="xs" icon="rotate-ccw" onClick={() => setSearchQuery('')}>
              {t('plugins.center.resetSearch')}
            </Button>
          }
        />
      ) : (
        <Stack direction="vertical" gap="sm" className="config-fields">
          {primaryEntries.map(renderConfigRow)}
          {optionalEntries.length > 0 && (
            <CollapsibleSettingsGroup
              title={t('plugins.config.optionalGroupTitle')}
              summary={<Badge tone="neutral" className="tabular-nums">{optionalEntries.length}</Badge>}
              icon="sliders"
              persistKey={`plugin-config-optional-${pluginId}`}
              defaultOpen={false}
              forceOpen={isSearching || hasOptionalError}
              keepMounted
            >
              {optionalEntries.map(renderConfigRow)}
            </CollapsibleSettingsGroup>
          )}
        </Stack>
      )}
      {error && (
        <StatusCallout
          tone="err"
          selectable
          action={
            validation.firstError === null ? (
              <Button size="xs" variant="secondary" icon="rotate-ccw" onClick={() => void save()} disabled={saving}>
                {t('plugins.config.retry')}
              </Button>
            ) : undefined
          }
        >
          {error}
        </StatusCallout>
      )}
      <div>
        <Button variant="primary" size="sm" icon="check" pending={saving} onClick={() => void save()}>
          {t('plugins.config.save')}
        </Button>
      </div>
    </Stack>
  )
}
