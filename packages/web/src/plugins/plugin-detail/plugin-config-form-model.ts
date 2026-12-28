import { isJsonObject, sameJsonValue, type HelmxLocale } from '@helmx/protocol/browser'
import {
  buildSchemaFormInitialState, cleanStringListValues, validateAndBuildSchemaFormPayload,
  type SchemaFormDraftValue, type SchemaFormFieldSpec, type SchemaFormValues,
} from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { PluginConfigResponse } from '../../lib/api.js'
import { matchesNormalizedQuery } from '../../ui/resource-center-model.js'

const SECRET_MASK = '******'
type ConfigSource = 'configured' | 'default' | 'unset'

export const pluginConfigPointer = (path: readonly string[]): string =>
  path.map((key) => `/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`).join('')

export const pluginConfigErrorKey = (path: readonly string[]): string =>
  path.length === 1 ? path[0]! : pluginConfigPointer(path)

export const pluginConfigAnchor = (pluginId: string, path: readonly string[]): string =>
  `config:${pluginId}${pluginConfigPointer(path)}`

export function configPathValue(root: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((value, key) => isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined, root)
}

export function pluginConfigSource(value: unknown): ConfigSource | undefined {
  if (value === 'configured' || value === 'default' || value === 'unset') return value
  if (!isJsonObject(value)) return undefined
  const children = Object.values(value).map(pluginConfigSource)
  if (children.includes('configured')) return 'configured'
  if (children.includes('default')) return 'default'
  return children.includes('unset') ? 'unset' : undefined
}

export const secretConfigured = (value: unknown): boolean => typeof value === 'string' && value.length > 0

export function canResetPluginConfigField(field: SchemaFormFieldSpec, sources: unknown, savedValue: unknown): boolean {
  if (field.required && !field.hasDefault) return false
  const source = pluginConfigSource(sources)
  return source === 'configured' || (source === undefined && field.secret === true && secretConfigured(savedValue))
}

export function buildResetFieldPayload(path: readonly string[], sibling?: string): Record<string, unknown> {
  const key = path.at(-1)
  if (key === undefined) return {}
  const reset = { [key]: null, ...(sibling !== undefined && { [sibling]: null }) }
  return path.slice(0, -1).reduceRight<Record<string, unknown>>((patch, parent) => ({ [parent]: patch }), reset)
}

export function matchesPluginConfigSearch(query: string, field: SchemaFormFieldSpec, path: readonly string[], siblings: readonly SchemaFormFieldSpec[] = []): boolean {
  const level = siblings.find(sibling => sibling.key === field.thinkingLevelField)
  return matchesNormalizedQuery(query, [field.key, path.join('.'), field.label, field.description, level?.key, level?.label, level?.description])
}

export function pluginConfigFieldMatches(query: string, field: SchemaFormFieldSpec, path: readonly string[], siblings?: readonly SchemaFormFieldSpec[]): boolean {
  return matchesPluginConfigSearch(query, field, path, siblings) ||
    (field.fields?.some((child) => pluginConfigFieldMatches(query, child, [...path, child.key], field.fields)) ?? false) ||
    (field.item !== undefined && pluginConfigFieldMatches(query, field.item, path))
}

function objectDraft(value: SchemaFormDraftValue | undefined) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && value.kind === 'object' ? value : undefined
}

function collectionDraft(value: SchemaFormDraftValue | undefined) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && (value.kind === 'array' || value.kind === 'dictionary') ? value : undefined
}

function sameDraft(left: SchemaFormDraftValue | undefined, right: SchemaFormDraftValue | undefined): boolean {
  if (left === right) return true
  const leftObject = objectDraft(left)
  const rightObject = objectDraft(right)
  if (leftObject !== undefined && rightObject !== undefined) {
    const keys = Object.keys(leftObject.values)
    return keys.length === Object.keys(rightObject.values).length && keys.every((key) => sameDraft(leftObject.values[key], rightObject.values[key]))
  }
  const leftCollection = collectionDraft(left)
  const rightCollection = collectionDraft(right)
  if (leftCollection !== undefined && rightCollection !== undefined) {
    if (leftCollection.kind !== rightCollection.kind || leftCollection.rows.length !== rightCollection.rows.length) return false
    return leftCollection.rows.every((row, index) => {
      const other = rightCollection.rows[index]!
      return row.name === other.name && sameDraft(row.value, other.value)
    })
  }
  return sameJsonValue(left, right)
}

export function pluginConfigDraftAt(values: SchemaFormValues, path: readonly string[]): SchemaFormDraftValue | undefined {
  let draft: SchemaFormDraftValue | undefined = values[path[0]!]
  for (const key of path.slice(1)) draft = objectDraft(draft)?.values[key]
  return draft
}

function objectBaseline(fields: readonly SchemaFormFieldSpec[], value: SchemaFormDraftValue | undefined): SchemaFormValues {
  return objectDraft(value)?.values ?? buildSchemaFormInitialState(fields).values
}

export function rebasePluginConfigDraft(fields: readonly SchemaFormFieldSpec[], draft: SchemaFormValues, previous: SchemaFormValues, next: SchemaFormValues): SchemaFormValues {
  const values: SchemaFormValues = {}
  for (const field of fields) {
    const key = field.key
    const current = draft[key]
    let value = current
    if (sameDraft(current, previous[key])) value = next[key]
    else {
      const currentObject = objectDraft(current)
      const nextObject = objectDraft(next[key])
      if (currentObject !== undefined && nextObject !== undefined) {
        const children = field.fields ?? []
        value = {
          ...currentObject,
          values: rebasePluginConfigDraft(children, currentObject.values, objectBaseline(children, previous[key]), nextObject.values),
        }
      }
    }
    if (value !== undefined) values[key] = value
  }
  return values
}

export function updatePluginConfigDraft(values: SchemaFormValues, path: readonly string[], value: SchemaFormDraftValue | undefined): SchemaFormValues {
  const [key, ...rest] = path
  const next = { ...values }
  if (key === undefined) return next
  if (rest.length > 0) {
    const object = objectDraft(next[key])
    if (object !== undefined) next[key] = { ...object, values: updatePluginConfigDraft(object.values, rest, value) }
  } else if (value === undefined) delete next[key]
  else next[key] = value
  return next
}

function secretDraft(value: SchemaFormDraftValue | undefined): string | undefined {
  const text = typeof value === 'string' ? value.trim() : ''
  return text !== '' && text !== SECRET_MASK ? text : undefined
}

export function isPluginConfigFieldModified(field: SchemaFormFieldSpec, value: SchemaFormDraftValue | undefined, baseline: SchemaFormDraftValue | undefined): boolean {
  return field.secret ? secretDraft(value) !== undefined : !sameDraft(value, baseline)
}

export function buildPluginConfigPatch(
  fields: readonly SchemaFormFieldSpec[], values: SchemaFormValues, baseline: SchemaFormValues,
  config: PluginConfigResponse, locale: HelmxLocale, t: WebMessageTranslator,
) {
  const fieldErrors: Record<string, string> = {}
  function visit(specs: readonly SchemaFormFieldSpec[], draft: SchemaFormValues, initial: SchemaFormValues, parent: readonly string[]): Record<string, unknown> {
    const patch: Record<string, unknown> = {}
    for (const field of specs) {
      const key = field.key
      const value = draft[key]
      if (!isPluginConfigFieldModified(field, value, initial[key])) continue
      const path = [...parent, key]
      const saved = configPathValue(config.values, path)
      const sources = configPathValue(config.sources, path)
      const canReset = canResetPluginConfigField(field, sources, saved)
      if (value === undefined) {
        if (canReset) patch[key] = null
        continue
      }
      const object = objectDraft(value)
      if (field.kind === 'object' && object !== undefined) {
        const childFields = field.fields ?? []
        const children = visit(childFields, object.values, objectBaseline(childFields, initial[key]), path)
        if (Object.keys(children).length > 0 || initial[key] === undefined) patch[key] = children
        continue
      }
      if ((field.kind === 'number' || field.kind === 'integer' || field.kind === 'conversation') && value === '') {
        fieldErrors[pluginConfigErrorKey(path)] = t(field.required ? 'plugins.config.error.required' : 'plugins.config.error.numberInvalid', { field: field.label })
        continue
      }
      // Validate replacements as complete values so array and dictionary rows keep their required fields.
      let normalized = value
      if (field.secret) normalized = secretDraft(value) ?? ''
      else if (field.kind === 'string-list' && (typeof value === 'string' || Array.isArray(value))) normalized = cleanStringListValues(value)
      const checked = validateAndBuildSchemaFormPayload([field], { [key]: normalized }, locale, { touched: { [key]: true } })
      if (!checked.ok) {
        for (const [errorKey, message] of Object.entries(checked.fieldErrors)) {
          fieldErrors[errorKey === key ? pluginConfigErrorKey(path) : `${pluginConfigPointer(parent)}${errorKey}`] = message
        }
        continue
      }
      const next = checked.payload[key]
      if (next === undefined) {
        if (canReset) patch[key] = null
      } else if (field.secret || !sameJsonValue(next, saved ?? field.defaultValue)) patch[key] = next
    }
    return patch
  }
  const payload = visit(fields, values, baseline, [])
  return { payload, fieldErrors, firstError: Object.values(fieldErrors)[0] }
}
