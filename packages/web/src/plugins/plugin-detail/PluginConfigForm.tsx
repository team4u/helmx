import React, { useEffect, useMemo, useRef, useState } from 'react'
import { schemaFormErrorsFrom, type HelmxLocale, type UiNoticeLevel } from '@helmx/protocol/browser'
import {
  buildSchemaFormInitialState, extractSchemaFormFields, SchemaForm, schemaFormThinkingLevelFields,
  type SchemaFieldControlCopy, type SchemaFormDraftValue, type SchemaFormFieldSpec,
} from '@helmx/plugin-client'
import { Badge, Button, EmptyState, HelperText, HelmxIcon, SearchBox, Stack } from '@helmx/ui'
import { usePendingActions } from '../../centers/center-hooks.js'
import { CollapsibleSettingsGroup, StatusCallout } from '../../centers/CenterPrimitives.js'
import { buildModelPickerControlCopy } from '../../conversation/model-picker-adapter.js'
import { createWebTranslator } from '../../i18n/catalog.js'
import { pluginsApi, type PluginConfigResponse } from '../../lib/api.js'
import { errorText } from '../../lib/error-text.js'
import { useOptionalSearchFocusAnchor } from '../../lib/store-context.js'
import {
  buildPluginConfigPatch, buildResetFieldPayload, canResetPluginConfigField, configPathValue, isPluginConfigFieldModified,
  matchesPluginConfigSearch, pluginConfigAnchor, pluginConfigDraftAt, pluginConfigErrorKey, pluginConfigFieldMatches,
  pluginConfigPointer, pluginConfigSource, rebasePluginConfigDraft, secretConfigured, updatePluginConfigDraft,
} from './plugin-config-form-model.js'

export interface PluginConfigFormProps {
  pluginId: string; pluginName?: string; config: PluginConfigResponse; locale: HelmxLocale
  onSaved: () => void | Promise<void>; inline?: boolean; submitRef?: React.MutableRefObject<(() => void) | null>
}

function findField(fields: readonly SchemaFormFieldSpec[], path: readonly string[]): SchemaFormFieldSpec | undefined {
  let children = fields
  let field: SchemaFormFieldSpec | undefined
  for (const key of path) {
    field = children.find((entry) => entry.key === key)
    if (field === undefined) return undefined
    children = field.fields ?? []
  }
  return field
}

function countFields(fields: readonly SchemaFormFieldSpec[]): number {
  return fields.reduce((count, field) => count + 1 + countFields(field.fields ?? []), 0)
}

export function PluginConfigForm({ pluginId, pluginName, config, locale, onSaved, inline = false, submitRef }: PluginConfigFormProps): React.JSX.Element {
  const t = useMemo(() => createWebTranslator(locale), [locale])
  const focusRequest = useOptionalSearchFocusAnchor()
  const [feedback, setFeedback] = useState<{ message: string; tone: UiNoticeLevel; body?: string } | null>(null)
  const onNotice = (message: string, tone: UiNoticeLevel, body?: string) => setFeedback({ message, tone, body })
  const { fields, issue } = useMemo(() => extractSchemaFormFields(config.schema, { locale, allowSecrets: true }), [config.schema, locale])
  const baseline = useMemo(() => buildSchemaFormInitialState(fields, config.values).values, [fields, config.values])
  const previousBaseline = useRef(baseline)
  const [values, setValues] = useState(baseline)
  const writes = usePendingActions<'save' | 'reset'>(pluginId)
  const writing = writes.pending.has(pluginId)
  const savePending = writes.pending.get(pluginId) === 'save'
  const [requestError, setRequestError] = useState<{ message: string; retry: () => void; fields: Record<string, string> } | null>(null)
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [revealedAnchor, setRevealedAnchor] = useState<typeof focusRequest>(null)
  const saveRef = useRef<() => void>(() => {})

  const fieldCopy = useMemo<SchemaFieldControlCopy>(() => ({
    switchOn: t('plugins.config.switchOn'), switchOff: t('plugins.config.switchOff'),
    unsetOption: t('plugins.config.unsetOption'), modelUnset: t('plugins.config.modelUnset'),
    modelResetTitle: t('plugins.config.resetDefaultTitle'), nodeOffline: t('plugins.config.nodeOffline'),
    referenceNotFound: t('plugins.config.referenceNotFound'), modelPicker: buildModelPickerControlCopy(t, locale),
  }), [t, locale])

  useEffect(() => {
    const previous = previousBaseline.current
    previousBaseline.current = baseline
    if (previous !== baseline) setValues((draft) => rebasePluginConfigDraft(fields, draft, previous, baseline))
  }, [fields, baseline])

  useEffect(() => {
    if (submitRef === undefined) return
    submitRef.current = fields.length > 0 ? () => saveRef.current() : null
    return () => { submitRef.current = null }
  }, [submitRef, fields.length])

  useEffect(() => {
    if (focusRequest?.anchorId.startsWith(`config:${pluginId}/`)) {
      setRevealedAnchor(focusRequest)
      setSearchQuery('')
    }
  }, [focusRequest, pluginId])

  const validation = useMemo(() => buildPluginConfigPatch(fields, values, baseline, config, locale, t), [fields, values, baseline, config, locale, t])
  const hasChanges = validation.firstError !== undefined || Object.keys(validation.payload).length > 0
  const fieldErrors = requestError?.fields ?? (submitAttempted ? validation.fieldErrors : undefined)
  const configTouched = useMemo(() => Object.fromEntries(Object.keys(config.values).map((key) => [key, true])), [config.values])
  const isSearching = searchQuery.trim() !== ''

  const describedFields = useMemo(() => {
    function describeFields(specs: readonly SchemaFormFieldSpec[], parent: readonly string[]): SchemaFormFieldSpec[] {
      return specs.map((field) => {
        const path = [...parent, field.key]
        if (field.secret) {
          const configured = secretConfigured(configPathValue(config.values, path)) || pluginConfigSource(configPathValue(config.sources, path)) === 'configured'
          return { ...field, placeholder: configured ? t('plugins.config.secretConfiguredPlaceholder') : field.placeholder ?? field.description ?? t('status.notConfigured') }
        }
        if (field.fields !== undefined) {
          const reveal = isSearching || revealedAnchor?.anchorId.startsWith(`${pluginConfigAnchor(pluginId, path)}/`)
          return { ...field, collapsed: reveal ? false : field.collapsed, fields: describeFields(field.fields, path) }
        }
        if (field.placeholder === undefined && field.description !== undefined && ['string', 'string-list', 'directory', 'file'].includes(field.kind)) {
          return { ...field, placeholder: field.description }
        }
        return field
      })
    }
    return describeFields(fields, [])
  }, [config, fields, isSearching, pluginId, revealedAnchor, t])

  const writePatch = (payload: Record<string, unknown>, reset?: { field: SchemaFormFieldSpec; paths: readonly (readonly string[])[] }): Promise<void> =>
    writes.run(pluginId, reset ? 'reset' : 'save', async (current) => {
      setRequestError(null)
      setFeedback(null)
      try {
        await pluginsApi.setConfig(pluginId, payload)
        if (!current()) return
        if (reset === undefined) {
          setValues(previousBaseline.current)
          onNotice(t('plugins.config.savedNotice', { name: pluginName || pluginId }), 'success')
        } else {
          setValues((prev) => reset.paths.reduce((draft, path) => updatePluginConfigDraft(draft, path, pluginConfigDraftAt(previousBaseline.current, path)), prev))
          onNotice(t(reset.field.secret ? 'plugins.config.clearedNotice' : 'plugins.config.resetNotice', { field: reset.field.label }), 'success')
        }
        setSubmitAttempted(false)
        await onSaved()
      } catch (err) {
        if (!current()) return
        setFeedback(null)
        const fields = schemaFormErrorsFrom(err)
        if (Object.keys(fields).length > 0) setSearchQuery('')
        setRequestError({ message: errorText(err), fields, retry: reset === undefined ? () => saveRef.current() : () => void writePatch(payload, reset) })
      }
    })

  const save = () => {
    if (writes.isBusy() || !hasChanges) return
    setRequestError(null)
    setSubmitAttempted(true)
    if (validation.firstError !== undefined) {
      setSearchQuery('')
      return
    }
    void writePatch(validation.payload)
  }
  saveRef.current = save

  if (issue !== undefined) return <StatusCallout tone="err">{t('plugins.config.unsupportedSchema')}</StatusCallout>
  if (fields.length === 0) return <HelperText>{t('plugins.config.empty')}</HelperText>
  const linkedThinking = schemaFormThinkingLevelFields(describedFields)
  const controls = describedFields.filter(field => !linkedThinking.has(field.key))
  const visibleFields = isSearching ? controls.filter((field) => pluginConfigFieldMatches(searchQuery, field, [field.key], describedFields)) : controls
  const optionalFields = controls.length > 5 ? visibleFields.filter((field) =>
    !field.required && !field.secret && pluginConfigSource(configPathValue(config.sources, [field.key])) !== 'configured',
  ) : []
  const primaryFields = visibleFields.filter((field) => !optionalFields.includes(field))
  const openOptionalFields = isSearching || optionalFields.some((field) => {
    const path = [field.key]
    const anchor = pluginConfigAnchor(pluginId, path)
    const pointer = pluginConfigPointer(path)
    return revealedAnchor?.anchorId === anchor || revealedAnchor?.anchorId.startsWith(`${anchor}/`) ||
      Object.keys(fieldErrors ?? {}).some((key) => key === field.key || key.startsWith(`${pointer}/`))
  })

  const renderSchema = (specs: readonly SchemaFormFieldSpec[]) => (
    <SchemaForm
      key={`${isSearching}/${revealedAnchor?.seq ?? ''}`}
      fields={specs} values={values} touched={configTouched} fieldErrors={fieldErrors} disabled={writing} inline={inline}
      browseNodeId="local" locale={locale} fieldCopy={fieldCopy} copy={{ unsetLabel: t('plugins.config.unsetOption') }} onNotice={onNotice}
      onFieldChange={(key: string, value: SchemaFormDraftValue | undefined) => { setRequestError(null); setFeedback(null); setValues((prev) => updatePluginConfigDraft(prev, [key], value)) }}
      presentField={(field, path) => {
        if (findField(fields, path) === undefined) return {}
        const parentPath = path.slice(0, -1)
        const siblings = parentPath.length === 0 ? fields : findField(fields, parentPath)?.fields
        const ownMatch = !isSearching || matchesPluginConfigSearch(searchQuery, field, path, siblings)
        const ancestorMatch = isSearching && path.slice(1).some((_, index) => {
          const parent = path.slice(0, index + 1)
          const spec = findField(fields, parent)
          return spec !== undefined && matchesPluginConfigSearch(searchQuery, spec, parent)
        })
        if (isSearching && !ancestorMatch && !pluginConfigFieldMatches(searchQuery, field, path, siblings)) return { hidden: true }
        const saved = configPathValue(config.values, path)
        const sources = configPathValue(config.sources, path)
        const source = pluginConfigSource(sources)
        const levelPath = field.thinkingLevelField === undefined ? undefined : [...parentPath, field.thinkingLevelField]
        const levelField = levelPath && findField(fields, levelPath)
        const resetLevel = levelPath !== undefined && levelField !== undefined &&
          canResetPluginConfigField(levelField, configPathValue(config.sources, levelPath), configPathValue(config.values, levelPath))
        const resetModel = canResetPluginConfigField(field, sources, saved)
        const resetPath = resetModel ? path : resetLevel ? levelPath : undefined
        const modified = isPluginConfigFieldModified(field, pluginConfigDraftAt(values, path), pluginConfigDraftAt(baseline, path)) ||
          (levelPath !== undefined && levelField !== undefined && isPluginConfigFieldModified(levelField, pluginConfigDraftAt(values, levelPath), pluginConfigDraftAt(baseline, levelPath)))
        return {
          id: `helmx-plugin-config-${pluginId}${pluginConfigPointer(path)}`,
          error: fieldErrors?.[pluginConfigErrorKey(path)],
          label: (
            <span className={`plugin-config-field-label${isSearching && ownMatch ? ' center-setting-match' : ''}`} data-search-anchor={pluginConfigAnchor(pluginId, path)}>
              {field.secret && <HelmxIcon name="lock" size={11} />}
              <span className="plugin-config-field-name">{field.label}</span>
              {modified && <Badge tone="accent" className="plugin-config-source-tag" title={t('plugins.config.unsavedTitle')}>{t('plugins.config.unsaved')}</Badge>}
              {source === 'configured' && <Badge tone="neutral" className="plugin-config-source-tag" title={t('plugins.config.configuredTitle')}>{t('status.configured')}</Badge>}
              {source === 'default' && <span className="text-subtle plugin-config-source-tag" title={t('plugins.config.defaultTitle')}>{t('common.default')}</span>}
              {source === 'unset' && <span className="text-subtle plugin-config-source-tag" title={t('plugins.config.unsetTitle')}>{t('plugins.config.unsetOption')}</span>}
            </span>
          ),
          actions: resetPath ? (
            <Button variant="ghost" size="xs" icon="rotate-ccw" disabled={writing} onClick={() => {
              const resetBoth = resetModel && resetLevel
              const paths = resetBoth ? [resetPath, levelPath] : [resetPath]
              void writePatch(buildResetFieldPayload(resetPath, resetBoth ? field.thinkingLevelField : undefined), { field, paths })
            }} title={t(field.secret ? 'plugins.config.clearSecretTitle' : 'plugins.config.resetDefaultTitle')}>
              {t(field.secret ? 'plugins.config.clear' : 'common.reset')}
            </Button>
          ) : undefined,
        }
      }}
    />
  )

  return (
    <Stack direction="vertical" gap="sm">
      {countFields(controls) >= 4 && <SearchBox size="sm" surface="subtle" value={searchQuery} onChange={setSearchQuery} placeholder={t('plugins.config.searchPlaceholder')} ariaLabel={t('plugins.config.searchAria')} clearLabel={t('common.clearSearch')} />}
      {visibleFields.length === 0 ? (
        <EmptyState compact icon="search" title={t('plugins.config.searchEmpty')} action={<Button size="xs" icon="rotate-ccw" onClick={() => setSearchQuery('')}>{t('plugins.center.resetSearch')}</Button>} />
      ) : (
        <Stack direction="vertical" gap="sm">
          {primaryFields.length > 0 && renderSchema(primaryFields)}
          {optionalFields.length > 0 && (
            <CollapsibleSettingsGroup title={t('plugins.config.optionalGroupTitle')} summary={<Badge tone="neutral" className="tabular-nums">{optionalFields.length}</Badge>} icon="sliders" persistKey={`plugin-config-optional-${pluginId}`} defaultOpen={false} forceOpen={openOptionalFields}>
              {renderSchema(optionalFields)}
            </CollapsibleSettingsGroup>
          )}
        </Stack>
      )}
      {requestError ? (
        <StatusCallout tone="err" selectable onRetry={requestError.retry} retryLabel={t('common.retry')} retryDisabled={writing}>{requestError.message}</StatusCallout>
      ) : submitAttempted && validation.firstError !== undefined && <StatusCallout tone="err" selectable>{validation.firstError}</StatusCallout>}
      {feedback && <StatusCallout tone={feedback.tone === 'success' ? 'ok' : feedback.tone === 'error' ? 'err' : feedback.tone === 'warning' ? 'warn' : 'info'} role={feedback.tone === 'error' ? 'alert' : 'status'} breakWord>{feedback.message}{feedback.body ? ` ${feedback.body}` : ''}</StatusCallout>}
      <div><Button variant="primary" size="sm" icon="check" disabled={writing || !hasChanges} pending={savePending} onClick={save}>{t('common.saveConfiguration')}</Button></div>
    </Stack>
  )
}
