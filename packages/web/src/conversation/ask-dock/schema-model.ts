import { buildSchemaFormInitialState, extractSchemaFormFields, validateAndBuildSchemaFormPayload, type SchemaFormFieldSpec } from '@helmx/plugin-client/pure'
import { isPlainObject, parseNonEmptyLocalizedText, readSchemaFieldCondition, type AskSpec, type HelmxLocale, type JsonSchema, type LocalizedText } from '@helmx/protocol/browser'

interface DisplayOption { value: string; label: LocalizedText; description?: LocalizedText; recommended?: boolean }
export interface AskDisplayField {
  name: string
  label: LocalizedText
  type: 'choice' | 'select' | 'confirm' | 'text' | 'model'
  options?: DisplayOption[]
  required?: boolean
  multiple?: boolean
  allowCustom?: boolean
  allowEmpty?: boolean
  multiline?: boolean
  placeholder?: LocalizedText
  thinkingLevelField?: string
}
export type AskDisplaySpec = AskSpec & { fields: AskDisplayField[] }

function copy(schema: JsonSchema, key: 'title' | 'description' | 'placeholder'): LocalizedText | undefined {
  const metadata = schema['x-helmx']
  return parseNonEmptyLocalizedText(isPlainObject(metadata) ? metadata[key] : undefined) ?? parseNonEmptyLocalizedText(schema[key])
}

function choices(schema: JsonSchema): { options: DisplayOption[]; allowCustom: boolean } | undefined {
  const values = schema['enum']
  if (Array.isArray(values) && values.length > 0 && values.every((value) => typeof value === 'string' && value !== '')) {
    return { options: values.map((value) => ({ value, label: value })), allowCustom: false }
  }
  const alternatives = schema['oneOf'] ?? schema['anyOf']
  if (!Array.isArray(alternatives)) return undefined
  const options: DisplayOption[] = []
  let allowCustom = false
  for (const item of alternatives) {
    if (!isPlainObject(item)) return undefined
    if (item['type'] === 'string' && item['pattern'] === '\\S' && Object.keys(item).length === 2 && schema['anyOf'] === alternatives) {
      allowCustom = true
      continue
    }
    if (typeof item['const'] !== 'string' || item['const'] === '' || Object.keys(item).some((key) => !['type', 'const', 'title', 'description', 'x-helmx'].includes(key)) ||
        (item['type'] !== undefined && item['type'] !== 'string')) return undefined
    options.push({ value: item['const'], label: copy(item, 'title') ?? item['const'], description: copy(item, 'description'), recommended: isPlainObject(item['x-helmx']) && item['x-helmx']['recommended'] === true })
  }
  return options.length > 0 && new Set(options.map(({ value }) => value)).size === options.length ? { options, allowCustom } : undefined
}

function simpleFields(ask: AskSpec): AskDisplayField[] | undefined {
  const schema = ask.inputSchema
  const properties = schema['properties']
  if (schema['additionalProperties'] !== false || !isPlainObject(properties) || Object.keys(schema).some((key) => !['type', 'properties', 'additionalProperties', 'required', 'title', 'description'].includes(key))) return undefined
  const required = Array.isArray(schema['required']) ? schema['required'] : []
  const fields: AskDisplayField[] = []
  const linkedThinking = new Set<string>()
  for (const field of Object.values(properties)) {
    if (!isPlainObject(field) || Object.keys(field).some((key) => ['$ref', 'if', 'allOf', 'not', 'const'].includes(key))) return undefined
    const metadata = isPlainObject(field['x-helmx']) ? field['x-helmx'] : {}
    const thinkingLevelField = metadata['thinkingLevelField']
    if (typeof thinkingLevelField === 'string' && field['format'] === 'model' && isPlainObject(properties[thinkingLevelField]) && properties[thinkingLevelField]['type'] === 'string') linkedThinking.add(thinkingLevelField)
  }
  for (const [name, raw] of Object.entries(properties)) {
    if (linkedThinking.has(name)) continue
    const field = raw as JsonSchema
    const base = { name, label: copy(field, 'title') ?? name, required: required.includes(name), placeholder: copy(field, 'placeholder') }
    const metadata = isPlainObject(field['x-helmx']) ? field['x-helmx'] : {}
    if (metadata['collapsed'] === true || metadata['widget'] !== undefined && metadata['widget'] !== 'textarea') return undefined
    const items = field['items']
    const multiple = field['type'] === 'array'
    const choice = choices(multiple && isPlainObject(items) ? items : field)
    const initial = ask.initialValues[name]
    if (choice && (multiple || field['type'] === 'string' || field['type'] === undefined)) {
      const accepts = (value: unknown) => typeof value === 'string' && (choice.allowCustom || choice.options.some((option) => option.value === value))
      if (initial !== undefined && !(multiple ? Array.isArray(initial) && initial.every(accepts) && initial.filter((value) => !choice.options.some((option) => option.value === value)).length <= 1 : accepts(initial))) return undefined
      const useSelect = ask.kind === 'approval' && !multiple && !choice.allowCustom && (ask.decisions !== undefined || field['enum'] !== undefined)
      fields.push({ ...base, type: useSelect ? 'select' : 'choice', multiple, ...choice })
    } else if (field['type'] === 'boolean' && field['enum'] === undefined && (initial === undefined || typeof initial === 'boolean')) {
      fields.push({ ...base, type: 'confirm' })
    } else if (field['type'] === 'string' && !['enum', 'oneOf', 'anyOf'].some((key) => Object.hasOwn(field, key)) && (initial === undefined || typeof initial === 'string')) {
      if (field['format'] !== undefined && field['format'] !== 'model') return undefined
      const level = metadata['thinkingLevelField']
      const allowEmpty = field['format'] === undefined && field['pattern'] === undefined && (field['minLength'] ?? 0) === 0
      fields.push({ ...base, type: field['format'] === 'model' ? 'model' : 'text', allowEmpty, multiline: metadata['widget'] === 'textarea', thinkingLevelField: typeof level === 'string' && linkedThinking.has(level) ? level : undefined })
    } else return undefined
  }
  if (Object.keys(ask.initialValues).some((key) => !fields.some((field) => field.name === key) && !linkedThinking.has(key))) return undefined
  return fields
}

function formCanRepresent(schema: JsonSchema, root = true): boolean {
  if (['$ref', 'allOf', 'anyOf', 'not', 'dependentSchemas', 'dependencies', 'patternProperties', 'prefixItems'].some((key) => Object.hasOwn(schema, key))) return !root && schema['x-helmx'] !== undefined && isPlainObject(schema['x-helmx']) && schema['x-helmx']['widget'] === 'json'
  if (['if', 'then', 'else'].some((key) => Object.hasOwn(schema, key)) && !readSchemaFieldCondition(schema)) return false
  if (schema['type'] === 'object') {
    const fields = schema['properties']
    if (schema['additionalProperties'] === false) {
      if (Array.isArray(schema['required']) && schema['required'].some((key) => typeof key !== 'string' || !isPlainObject(fields) || !Object.hasOwn(fields, key))) return false
      return fields === undefined || isPlainObject(fields) && Object.values(fields).every((field) => isPlainObject(field) && formCanRepresent(field, false))
    }
    return !root && fields === undefined && isPlainObject(schema['additionalProperties'])
  }
  return schema['type'] !== 'array' || !isPlainObject(schema['items']) || formCanRepresent(schema['items'], false)
}

function explicitBooleans(fields: SchemaFormFieldSpec[], locale: HelmxLocale): SchemaFormFieldSpec[] {
  const options = [
    { value: 'true', raw: true, label: locale === 'zh-CN' ? '是' : 'Yes' },
    { value: 'false', raw: false, label: locale === 'zh-CN' ? '否' : 'No' },
  ]
  return fields.map((field) => {
    const condition = field.condition?.selector.kind === 'boolean'
      ? { ...field.condition, selector: { ...field.condition.selector, kind: 'enum' as const, options } }
      : field.condition
    return {
      ...field, condition,
      ...(field.kind === 'boolean' ? { kind: 'enum' as const, options } : {}),
      fields: field.fields && explicitBooleans(field.fields, locale),
      item: field.item && explicitBooleans([field.item], locale)[0],
    }
  })
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((value, index) => sameJson(value, right[index]))
  return isPlainObject(left) && isPlainObject(right) && Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([key, value]) => Object.hasOwn(right, key) && sameJson(value, right[key]))
}

export function askInputLayout(ask: AskSpec, locale: HelmxLocale) {
  const simple = simpleFields(ask)
  if (simple && simple.length > 0) return { kind: 'simple' as const, fields: simple }
  const metadata = ask.inputSchema['x-helmx']
  if (isPlainObject(metadata) && metadata['widget'] === 'json' || !formCanRepresent(ask.inputSchema)) return { kind: 'json' as const }
  const extracted = extractSchemaFormFields(ask.inputSchema, { locale })
  if (extracted.issue !== undefined) return { kind: 'json' as const }
  if (extracted.fields.length === 0) {
    return Object.keys(ask.initialValues).length === 0 ? { kind: 'empty' as const } : { kind: 'json' as const }
  }
  const fields = explicitBooleans(extracted.fields, locale)
  const initial = buildSchemaFormInitialState(fields, ask.initialValues)
  const projected = validateAndBuildSchemaFormPayload(fields, initial.values, locale, { touched: initial.touched, partial: true })
  if (initial.invalidFields.length > 0 || !projected.ok || !sameJson(projected.payload, ask.initialValues)) return { kind: 'json' as const }
  return { kind: 'form' as const, fields, initial }
}
