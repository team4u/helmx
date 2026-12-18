/** The supported JSON Schema subset for plugin configuration. */
import { HelmxError } from './error.js'
import { FORBIDDEN_JSON_KEY_SET } from './json-safe.js'
import { parseNonEmptyLocalizedText } from './locale.js'
import type { JsonSchema, PluginConfigMetadata } from './plugin-contract-types.js'
import { compileValidator } from './schema.js'
import { readSchemaFieldCondition, schemaFormInputIssues, schemaFormMetadataIssue } from './schema-form-contract.js'
import { isPlainObject } from './utils.js'

const MAX_SCHEMA_DEPTH = 8
const MAX_DATA_DEPTH = 24
const MAX_ENTRIES = 8_192
const MAX_STRING_UNITS = 256 * 1024
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean'])
const STRING_FORMATS = new Set(['date', 'date-time', 'time', 'uri', 'email', 'model', 'node', 'profile', 'directory', 'file'])
const COMMON_KEYS = ['type', 'title', 'description', 'default', 'x-helmx']
const TYPE_KEYS: Record<string, readonly string[]> = {
  string: ['minLength', 'maxLength', 'pattern', 'format', 'enum', 'const'],
  number: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'enum', 'const'],
  boolean: ['enum', 'const'],
  array: ['items', 'minItems', 'maxItems', 'uniqueItems'],
  object: ['properties', 'additionalProperties', 'patternProperties', 'required', 'minProperties', 'maxProperties', 'if', 'then', 'else'],
}

function isSafePluginConfigKey(key: string): boolean {
  return key.length > 0 && key.length <= 256 && !FORBIDDEN_JSON_KEY_SET.has(key) && !/[\x00-\x1f\x7f]/.test(key)
}

export function pluginConfigProperties(schema: JsonSchema): Record<string, JsonSchema> | undefined {
  return schema['type'] === 'object' && schema['additionalProperties'] === false && schema['patternProperties'] === undefined
    ? (schema['properties'] as Record<string, JsonSchema> | undefined) ?? {}
    : undefined
}

export function pluginConfigMetadata(schema: JsonSchema): PluginConfigMetadata | undefined {
  return schema['x-helmx'] as PluginConfigMetadata | undefined
}

/** Bounds untrusted data before schema validation or recursive merging. */
export function assertPluginConfigData(value: unknown, fail: (reason: string) => never): void {
  let entries = 0
  let stringUnits = 0
  function countText(text: string): void {
    stringUnits += text.length
    if (stringUnits > MAX_STRING_UNITS) fail('config exceeds the text size limit')
  }
  function visit(node: unknown, depth: number, path: string): void {
    if (++entries > MAX_ENTRIES || depth > MAX_DATA_DEPTH) fail('config exceeds the size or depth limit')
    if (typeof node === 'string') return countText(node)
    if (node === null || typeof node === 'boolean' || (typeof node === 'number' && Number.isFinite(node))) return
    if (Array.isArray(node)) {
      if (node.length > MAX_ENTRIES) fail('config array exceeds the size limit')
      for (let index = 0; index < node.length; index++) {
        if (!Object.hasOwn(node, index)) fail('config must be dense JSON data')
        visit(node[index], depth + 1, `${path}/${index}`)
      }
      return
    }
    if (!isPlainObject(node)) return fail(`config field '${path || '/'}' must be JSON data`)
    for (const key in node) {
      if (!Object.hasOwn(node, key)) continue
      if (!isSafePluginConfigKey(key)) fail('config contains an invalid key')
      countText(key)
      visit(node[key], depth + 1, `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`)
    }
  }
  visit(value, 0, '')
}

/** Apply defaults only within fixed objects that exist in the stored config or have an explicit default. */
export function resolvePluginConfig(schema: JsonSchema, stored: unknown, inheritedDefault?: unknown): unknown {
  const fallback = inheritedDefault === undefined ? schema['default'] : inheritedDefault
  const properties = pluginConfigProperties(schema)
  if (properties && (isPlainObject(stored) || (stored === undefined && isPlainObject(fallback)))) {
    const result: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(properties)) {
      const value = resolvePluginConfig(field, ownValue(stored, key), ownValue(fallback, key))
      if (value !== undefined) result[key] = value
    }
    return result
  }
  const value = stored === undefined ? fallback : stored
  return typeof value === 'object' ? structuredClone(value) : value
}

export function ownValue(object: unknown, key: string): unknown {
  return isPlainObject(object) && Object.hasOwn(object, key) ? object[key] : undefined
}

function assertDefaultProperties(schema: JsonSchema, value: unknown, fail: (reason: string) => never): void {
  const properties = pluginConfigProperties(schema)
  if (!properties || !isPlainObject(value)) return
  for (const [key, child] of Object.entries(value)) {
    if (!Object.hasOwn(properties, key)) fail('default contains an undeclared field')
    const field = properties[key]!
    if (pluginConfigMetadata(field)?.secret === true) fail('default must not contain a secret')
    assertDefaultProperties(field, child, fail)
  }
}

export function normalizePluginConfigSchema(pluginId: string, input: unknown): JsonSchema {
  const fail = (reason: string): never => {
    throw new HelmxError('invalid_config_schema', `Plugin '${pluginId}' config schema ${reason}`, 400, { pluginId })
  }
  assertPluginConfigData(input, fail)
  if (!isPlainObject(input) || !pluginConfigProperties(input)) fail('must be a closed root object')

  function normalize(node: unknown, depth: number, path: string, collectionItem = false): JsonSchema {
    const invalid = (reason: string): never => fail(`${path} ${reason}`)
    if (!isPlainObject(node)) return invalid('must be a schema object')
    const type = node['type']
    if (typeof type !== 'string' || !Object.hasOwn(TYPE_KEYS, type === 'integer' ? 'number' : type)) return invalid('has an unsupported type')
    if (depth > MAX_SCHEMA_DEPTH) invalid('exceeds the schema depth limit')
    const allowed = new Set([...COMMON_KEYS, ...TYPE_KEYS[type === 'integer' ? 'number' : type]!, ...(type === 'integer' ? ['format'] : []), ...(SCALAR_TYPES.has(type) ? ['oneOf'] : [])])
    if (Object.keys(node).some((key) => !allowed.has(key))) invalid('contains an unsupported keyword')
    for (const key of ['title', 'description']) {
      if (node[key] !== undefined && typeof node[key] !== 'string') invalid(`${key} must be a string`)
    }
    const metadataIssue = schemaFormMetadataIssue(node)
    if (metadataIssue !== undefined) invalid(metadataIssue)
    const meta = pluginConfigMetadata(node)
    if (meta?.secret === true && (depth !== 1 || collectionItem ||
        ['default', 'format', 'enum', 'const', 'oneOf'].some((key) => Object.hasOwn(node, key)))) {
      invalid('x-helmx.secret must be true on a top-level string without default, format, enum or const')
    }
    if (['if', 'then', 'else'].some((key) => Object.hasOwn(node, key))) {
      const condition = readSchemaFieldCondition(node)
      if (!pluginConfigProperties(node) || !condition || condition.matched.forbidden.size > 0 || condition.otherwise.forbidden.size > 0) {
        invalid('conditional plugin config may require declared settings without forbidding stored values')
      }
    }

    for (const [min, max] of [['minLength', 'maxLength'], ['minItems', 'maxItems'], ['minProperties', 'maxProperties'], ['minimum', 'maximum']] as const) {
      const lower = node[min]
      const upper = node[max]
      if (min !== 'minimum' && [lower, upper].some((bound) => bound !== undefined && !Number.isSafeInteger(bound))) {
        invalid(`${min} and ${max} must be integers`)
      }
      if (typeof lower === 'number' && typeof upper === 'number' && lower > upper) invalid(`${min} must be at most ${max}`)
    }
    if (typeof node['pattern'] === 'string' && node['pattern'].length > 512) invalid('pattern exceeds the size limit')
    if (node['format'] !== undefined) {
      const format = node['format']
      if (type === 'integer' ? format !== 'conversation' : typeof format !== 'string' || !STRING_FORMATS.has(format)) invalid('has an unsupported format')
    }
    const out = { ...node }
    if (type === 'object') {
      const properties = Object.hasOwn(node, 'properties') ? node['properties'] : {}
      if (!isPlainObject(properties)) return invalid('properties must be an object')
      const additional = node['additionalProperties']
      const patterns = node['patternProperties']
      if (additional === false && patterns === undefined) {
        const required = Object.hasOwn(node, 'required') ? node['required'] : []
        if (!Array.isArray(required) || new Set(required).size !== required.length ||
            !required.every((key) => typeof key === 'string' && Object.hasOwn(properties, key))) {
          invalid('required must list distinct declared properties')
        }
        out['properties'] = Object.fromEntries(Object.entries(properties).map(([key, field]) => {
          if (Object.hasOwn(Object.prototype, key)) invalid('contains a reserved property name')
          return [key, normalize(field, depth + 1, `${path}/${key}`, collectionItem)]
        }))
      } else {
        // TypeBox emits this pattern for an unrestricted string-keyed Record.
        const recordItem = isPlainObject(patterns) && Object.keys(patterns).length === 1 && (additional === undefined || additional === false)
          ? patterns['^.*$'] : undefined
        const item = recordItem ?? additional
        if (Object.keys(properties).length > 0 || (patterns !== undefined && recordItem === undefined) || node['required'] !== undefined ||
            !isPlainObject(item) || !SCALAR_TYPES.has(String(item['type']))) invalid('must be closed or a dictionary of scalar values')
        out['additionalProperties'] = normalize(item, depth + 1, `${path}/*`, true)
        delete out['patternProperties']
      }
    } else if (type === 'array') {
      out['items'] = normalize(node['items'], depth + 1, `${path}/*`, true)
    }

    // Reuse the shared JSON Schema validator, without including values in diagnostics.
    try {
      if (Object.hasOwn(node, 'oneOf')) {
        const choices = node['oneOf']
        if (!Array.isArray(choices) || choices.length === 0 || Object.hasOwn(node, 'enum') || Object.hasOwn(node, 'const')) invalid('oneOf must declare labeled choices without enum or const on the field')
        const baseSchema = { ...out }
        delete baseSchema['oneOf']
        const base = compileValidator(baseSchema)
        const seen = new Set<unknown>()
        out['oneOf'] = (choices as unknown[]).map((choice) => {
          if (!isPlainObject(choice) || !Object.hasOwn(choice, 'const') || !base.check(choice['const']) || seen.has(choice['const']) ||
            Object.keys(choice).some((key) => !['type', 'const', 'title', 'description', 'x-helmx'].includes(key)) ||
            (choice['type'] !== undefined && choice['type'] !== type && !(type === 'integer' && choice['type'] === 'number'))) return invalid('oneOf choices must have distinct matching const values')
          for (const key of ['title', 'description']) {
            if (choice[key] !== undefined && typeof choice[key] !== 'string') invalid(`oneOf choice ${key} must be a string`)
          }
          const hints = choice['x-helmx']
          if (hints !== undefined && (!isPlainObject(hints) || Object.keys(hints).some((key) => !['title', 'description'].includes(key) || parseNonEmptyLocalizedText(hints[key]) === undefined))) {
            invalid('oneOf choice metadata supports localized title and description')
          }
          seen.add(choice['const'])
          return choice
        })
      }

      const validator = compileValidator(out)
      const enumValues = node['enum']
      if (enumValues !== undefined && (!Array.isArray(enumValues) || new Set(enumValues).size !== enumValues.length ||
          !enumValues.every((entry) => validator.check(entry)))) return invalid('has invalid enum values')
      if (node['const'] !== undefined && !validator.check(node['const'])) return invalid('has an invalid const')
      if (Object.hasOwn(node, 'default')) {
        assertDefaultProperties(out, node['default'], invalid)
        const effective = resolvePluginConfig(out, node['default'])
        if (!validator.check(effective)) return invalid('has an invalid default')
        const formIssue = schemaFormInputIssues(out, effective)[0]
        if (formIssue) return invalid(`default${formIssue.instancePath} ${formIssue.message}`)
      }
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'invalid_config_schema') throw error
      return invalid('contains an invalid constraint')
    }
    return out
  }

  return structuredClone(normalize(input, 0, '#'))
}
