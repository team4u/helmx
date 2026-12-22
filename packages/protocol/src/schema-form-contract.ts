import { FORBIDDEN_JSON_KEY_SET } from './json-safe.js'
import { parseNonEmptyLocalizedText } from './locale.js'
import type { JsonSchema } from './plugin-contract-types.js'
import { isSchemaDateRangeReversed, isSchemaTimezoneValue, schemaDateRangeFormat } from './schema-date-range.js'
import { isPlainObject } from './utils.js'

export const SCHEMA_FORM_WIDGETS = ['textarea', 'json', 'duration', 'month', 'date-range', 'time-range', 'date-time-range', 'timezone', 'tags', 'url'] as const
export const SCHEMA_FORM_UNITS = ['ms', 's', 'min', 'h'] as const
export type SchemaFormWidget = typeof SCHEMA_FORM_WIDGETS[number]
export type SchemaFormUnit = typeof SCHEMA_FORM_UNITS[number]
export type ConditionalValue = boolean | number | string

export interface SchemaFieldBranch {
  readonly required: ReadonlySet<string>
  readonly forbidden: ReadonlySet<string>
}

export interface SchemaFieldCondition {
  readonly field: string
  readonly value: ConditionalValue
  readonly matched: SchemaFieldBranch
  readonly otherwise: SchemaFieldBranch
}

const META_KEYS = new Set(['title', 'description', 'secret', 'widget', 'unit', 'placeholder', 'collapsed', 'nodeRef', 'recommended', 'thinkingLevelField'])

export function schemaFormMetadataIssue(schema: JsonSchema): string | undefined {
  const meta = schema['x-helmx']
  if (meta === undefined) return undefined
  if (!isPlainObject(meta) || Object.keys(meta).some((key) => !META_KEYS.has(key))) return 'x-helmx contains unsupported metadata'
  for (const key of ['title', 'description', 'placeholder']) {
    if (meta[key] !== undefined && parseNonEmptyLocalizedText(meta[key]) === undefined) return `x-helmx.${key} must be localized text`
  }
  const type = schema['type']
  const widget = meta['widget']
  if (widget !== undefined) {
    switch (widget) {
      case 'json': break
      case 'textarea': case 'timezone': case 'month': case 'url':
        if (type !== 'string') return `x-helmx.widget '${widget}' requires a string`
        break
      case 'duration':
        if (type !== 'integer' && type !== 'number') return 'x-helmx.widget duration requires a number'
        break
      case 'tags':
        if (type !== 'array' || !isPlainObject(schema['items']) || schema['items']['type'] !== 'string') return 'x-helmx.widget tags requires a string array'
        break
      case 'date-range': case 'time-range': case 'date-time-range': {
        const format = schemaDateRangeFormat(widget)
        const properties = schema['properties']
        if (type !== 'object' || !isPlainObject(properties) || !['start', 'end'].every((key) => {
          const child = properties[key]
          return isPlainObject(child) && child['type'] === 'string' && child['format'] === format
        })) return `x-helmx.widget '${widget}' requires start and end properties with format ${format}`
        break
      }
      default: return 'x-helmx.widget is unsupported'
    }
  }
  if (meta['unit'] !== undefined && (type !== 'integer' && type !== 'number' || !SCHEMA_FORM_UNITS.some((unit) => unit === meta['unit']))) return 'x-helmx.unit requires a supported unit on a number'
  if (meta['collapsed'] !== undefined && typeof meta['collapsed'] !== 'boolean') return 'x-helmx.collapsed must be boolean'
  if (meta['nodeRef'] !== undefined) {
    const ref = meta['nodeRef']
    if (type !== 'string' || !['file', 'directory'].some((format) => format === schema['format']) || typeof ref !== 'string' || !/^(?:\.)?(?:\/(?:[^~/]|~[01])+)+$/.test(ref)) {
      return 'x-helmx.nodeRef requires a valid JSON Pointer on a file or directory field'
    }
  }
  if (meta['recommended'] !== undefined && (typeof meta['recommended'] !== 'boolean' || !Object.hasOwn(schema, 'const'))) return 'x-helmx.recommended requires a labeled const option'
  if (meta['thinkingLevelField'] !== undefined && (schema['format'] !== 'model' || typeof meta['thinkingLevelField'] !== 'string' || meta['thinkingLevelField'].trim() === '' || FORBIDDEN_JSON_KEY_SET.has(meta['thinkingLevelField']))) return 'x-helmx.thinkingLevelField requires a sibling field name on a model'
  if (meta['secret'] !== undefined && (meta['secret'] !== true || type !== 'string' || widget !== undefined || meta['nodeRef'] !== undefined)) return 'x-helmx.secret requires a plain string field'
  return undefined
}

function branchFor(value: unknown, fields: JsonSchema, discriminator: string, baseRequired: readonly unknown[]): SchemaFieldBranch | undefined {
  if (value === undefined) return { required: new Set(), forbidden: new Set() }
  if (!isPlainObject(value) || Object.keys(value).some((key) => key !== 'required' && key !== 'properties')) return undefined
  const required = value['required'] ?? []
  const properties = value['properties'] ?? {}
  if (!Array.isArray(required) || !isPlainObject(properties)) return undefined
  const isField = (key: unknown): key is string => typeof key === 'string' && key !== discriminator && !FORBIDDEN_JSON_KEY_SET.has(key) && Object.hasOwn(fields, key)
  if (!required.every(isField) || Object.entries(properties).some(([key, rule]) => !isField(key) || rule !== false || required.includes(key) || baseRequired.includes(key))) return undefined
  return { required: new Set(required), forbidden: new Set(Object.keys(properties)) }
}

/** Recognizes one sibling boolean or enum discriminator and branches containing only required and forbidden fields. */
export function readSchemaFieldCondition(schema: JsonSchema): SchemaFieldCondition | undefined {
  const condition = schema['if'], fields = schema['properties']
  if (!isPlainObject(condition) || !isPlainObject(fields) || Object.keys(condition).some((key) => key !== 'properties' && key !== 'required')) return undefined
  if (['$ref', 'allOf', 'anyOf', 'oneOf', 'not', 'dependentSchemas', 'dependencies'].some((key) => Object.hasOwn(schema, key))) return undefined
  const comparison = condition['properties']
  if (!isPlainObject(comparison) || Object.keys(comparison).length !== 1) return undefined
  const [field, check] = Object.entries(comparison)[0]!
  const required = condition['required']
  if (!Array.isArray(required) || required.length !== 1 || required[0] !== field || FORBIDDEN_JSON_KEY_SET.has(field) || !Object.hasOwn(fields, field)) return undefined
  if (!isPlainObject(check) || Object.keys(check).length !== 1 || !Object.hasOwn(check, 'const')) return undefined
  const value = check['const'], selector = fields[field]
  if (!isPlainObject(selector)) return undefined
  const choices = selector['enum']
  const alternatives = selector['oneOf']
  const scalar = typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number' && Number.isFinite(value)
  if (!scalar || !(typeof value === 'boolean' && selector['type'] === 'boolean' ||
    Array.isArray(choices) && choices.includes(value) || Array.isArray(alternatives) && alternatives.every((entry) => isPlainObject(entry) && Object.hasOwn(entry, 'const')) &&
    alternatives.some((entry) => (entry as JsonSchema)['const'] === value))) return undefined
  if (schema['then'] === undefined && schema['else'] === undefined) return undefined
  const baseRequired = Array.isArray(schema['required']) ? schema['required'] : []
  const then = branchFor(schema['then'], fields, field, baseRequired)
  const otherwise = branchFor(schema['else'], fields, field, baseRequired)
  return then && otherwise ? { field, value, matched: then, otherwise } : undefined
}

export const activeSchemaFieldBranch = (condition: SchemaFieldCondition, value: unknown): SchemaFieldBranch =>
  value === condition.value ? condition.matched : condition.otherwise

export const schemaValuePath = (base: string, key: string | number): string =>
  `${base}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`

export function readSchemaValuePath(pointer: string): string[] | undefined {
  if (!pointer.startsWith('/') || /~(?![01])/.test(pointer)) return undefined
  const parts = pointer.slice(1).split('/').map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'))
  return parts.every((key) => key !== '' && !FORBIDDEN_JSON_KEY_SET.has(key)) ? parts : undefined
}

export function resolveLocalSchemaReference(root: JsonSchema, ref: string): JsonSchema | boolean | undefined {
  if (ref === '#') return root
  if (!ref.startsWith('#/')) return undefined
  let pointer: string
  try { pointer = decodeURIComponent(ref.slice(1)) } catch { return undefined }
  const parts = readSchemaValuePath(pointer)
  if (!parts) return undefined
  let node: unknown = root
  for (const part of parts) {
    if (!(isPlainObject(node) || Array.isArray(node)) || !Object.hasOwn(node, part)) return undefined
    node = (node as Record<string, unknown>)[part]
  }
  return isPlainObject(node) || typeof node === 'boolean' ? node : undefined
}

export interface SchemaFormInputIssue { instancePath: string; message: string }

/** Checks the form semantics that need exact field paths at the service boundary. */
export function schemaFormInputIssues(schema: JsonSchema, value: unknown, root = schema): SchemaFormInputIssue[] {
  const issues: SchemaFormInputIssue[] = []
  function visit(node: JsonSchema, data: unknown, path: string, references?: Set<JsonSchema>): void {
    if (issues.length >= 64 || references?.has(node)) return
    const ref = node['$ref']
    if (typeof ref === 'string') {
      const target = resolveLocalSchemaReference(root, ref)
      if (isPlainObject(target)) {
        const resolved = references ?? new Set<JsonSchema>()
        resolved.add(node)
        visit(target, data, path, resolved)
      }
    }
    const condition = readSchemaFieldCondition(node)
    if (condition && isPlainObject(data)) {
      const branch = activeSchemaFieldBranch(condition, Object.hasOwn(data, condition.field) ? data[condition.field] : undefined)
      for (const key of branch.required) {
        if (!Object.hasOwn(data, key)) issues.push({ instancePath: schemaValuePath(path, key), message: 'is required by the selected option' })
      }
      for (const key of branch.forbidden) {
        if (Object.hasOwn(data, key)) issues.push({ instancePath: schemaValuePath(path, key), message: 'is unavailable for the selected option' })
      }
    }
    const hints = node['x-helmx']
    const widget = isPlainObject(hints) ? hints['widget'] : undefined
    if (widget === 'timezone' && typeof data === 'string' && !isSchemaTimezoneValue(data)) issues.push({ instancePath: path, message: 'must be a valid IANA time zone' })
    if (isPlainObject(data) && isSchemaDateRangeReversed(widget, data['start'], data['end'])) {
      issues.push({ instancePath: schemaValuePath(path, 'end'), message: 'must be on or after start' })
    }
    const fields = node['properties'], items = node['items'], additional = node['additionalProperties']
    if (isPlainObject(data)) {
      for (const [key, value] of Object.entries(data)) {
        const field = isPlainObject(fields) && Object.hasOwn(fields, key) ? fields[key] : additional
        if (isPlainObject(field)) visit(field, value, schemaValuePath(path, key))
      }
    } else if (Array.isArray(data) && isPlainObject(items)) {
      for (const [index, value] of data.entries()) visit(items, value, schemaValuePath(path, index))
    }
  }
  visit(schema, value, '')
  return issues
}

/** Projects remote validation issues onto the shared form's root keys and nested JSON Pointers. */
export function schemaFormErrorsFrom(error: unknown): Record<string, string> {
  if (!(error instanceof Error) || !('details' in error) || !isPlainObject(error.details) || !Array.isArray(error.details['errors'])) return {}
  const messages: Record<string, string> = Object.create(null)
  for (const issue of error.details['errors']) {
    if (!isPlainObject(issue) || typeof issue['instancePath'] !== 'string' || typeof issue['message'] !== 'string') continue
    const path = readSchemaValuePath(issue['instancePath'])
    if (path === undefined) continue
    const first = path[0]!
    const key = path.length === 1 && !first.startsWith('/') ? first : issue['instancePath']
    if (!Object.hasOwn(messages, key)) messages[key] = issue['message']
  }
  return messages
}
