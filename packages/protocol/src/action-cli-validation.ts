/** Server/CLI boundary validator for `PluginActionCliSpec` extension metadata. */
import { FORBIDDEN_JSON_KEY_SET } from './json-safe.js'
import type {
  JsonSchema,
  PluginActionCliDefaultCwdSpec,
  PluginActionCliPositionalSpec,
  PluginActionCliResultExtractSpec,
  PluginActionCliSpec,
} from './plugin-contract-types.js'
import { isJsonObject, isPlainObject } from './utils.js'

/** CLI global/reserved flag names that cannot be shadowed by derived action flags or positionals. */
export const ACTION_CLI_RESERVED_FLAG_NAMES: ReadonlySet<string> = new Set(['json', 'help', 'input', 'current', 'h'])

const POSITIONAL_KEYS: ReadonlySet<string> = new Set(['field', 'required', 'readFileInto'])
const DEFAULT_CWD_KEYS: ReadonlySet<string> = new Set(['field', 'nodeIdField', 'unlessFields'])
const RESULT_EXTRACT_KEYS: ReadonlySet<string> = new Set(['path', 'requiresFlag'])

/** Canonical camelCase -> kebab-case flag name mapping shared across CLI flags and action validation. */
export const actionCliKebabCase = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()

export interface ValidatedActionCliJsonFileField {
  readonly field: string
  readonly flagName: string
}

export interface ValidatedActionCliExtensions {
  readonly positionals: PluginActionCliPositionalSpec[]
  readonly timeoutMs: number | undefined
  readonly currentConversation?: boolean
  readonly summaryFields?: string[]
  readonly defaultCwd: PluginActionCliDefaultCwdSpec | undefined
  readonly resultExtract: PluginActionCliResultExtractSpec | undefined
  readonly jsonFileFields: ValidatedActionCliJsonFileField[]
}

export interface ValidateActionCliOptions {
  readonly subject: string
  readonly fail: (message: string) => never
  readonly requireSchemaObjectType: boolean
  readonly requirePropertiesForPositional: boolean
  readonly rejectReservedPositionalFields: boolean
}

function fail(opts: ValidateActionCliOptions, detail: string): never {
  opts.fail(`${opts.subject} ${detail}`)
}

const extractProps = (schema: unknown, requireObj: boolean): Record<string, unknown> | undefined =>
  !isJsonObject(schema) || (requireObj && schema['type'] !== 'object')
    ? undefined
    : isJsonObject(schema['properties']) ? schema['properties'] : undefined

function requireProps(schema: unknown, feature: string, opts: ValidateActionCliOptions): Record<string, unknown> {
  const properties = extractProps(schema, opts.requireSchemaObjectType)
  if (!properties) fail(opts, `declared ${feature}, but inputSchema is not an object with properties`)
  return properties
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  opts: ValidateActionCliOptions,
  hint = '',
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(opts, `${label} contains unknown key "${key}"${hint}`)
  }
}

function assertSafeFieldRef(
  raw: unknown,
  label: string,
  properties: Record<string, unknown>,
  opts: ValidateActionCliOptions,
  expectedType?: 'string' | 'boolean' | 'integer',
): string {
  if (typeof raw !== 'string' || raw.length === 0) fail(opts, `${label} must be a non-empty string`)
  if (FORBIDDEN_JSON_KEY_SET.has(raw)) fail(opts, `${label} "${raw}" is forbidden (prototype-polluting key)`)
  if (!Object.hasOwn(properties, raw)) fail(opts, `${label} "${raw}" does not exist in inputSchema.properties`)
  if (expectedType !== undefined) {
    const prop = properties[raw]
    if (!isJsonObject(prop) || prop['type'] !== expectedType) {
      fail(opts, `${label} "${raw}" must be a type: ${expectedType} property`)
    }
  }
  return raw
}

function validatePositionals(raw: unknown, inputSchema: unknown, opts: ValidateActionCliOptions): PluginActionCliPositionalSpec[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) fail(opts, 'cli.positional must be an array')
  const properties = opts.requirePropertiesForPositional
    ? requireProps(inputSchema, 'cli.positional', opts)
    : (extractProps(inputSchema, opts.requireSchemaObjectType) ?? {})
  const targets = new Set<string>()
  const result: PluginActionCliPositionalSpec[] = []
  let seenOptional = false
  for (let i = 0; i < raw.length; i += 1) {
    const item: unknown = raw[i]
    if (!isPlainObject(item)) fail(opts, `cli.positional[${i}] must be an object`)
    assertAllowedKeys(item, POSITIONAL_KEYS, `cli.positional[${i}]`, opts, ' (only field/required/readFileInto are allowed)')
    const { field, required, readFileInto } = item
    if (typeof field !== 'string' || field.length === 0) fail(opts, `cli.positional[${i}].field must be a non-empty string`)
    if (required !== undefined && typeof required !== 'boolean') fail(opts, `cli.positional[${field}].required must be a boolean`)
    if (readFileInto !== undefined && (typeof readFileInto !== 'string' || readFileInto.length === 0)) {
      fail(opts, `cli.positional[${field}].readFileInto must be a non-empty string field name`)
    }
    for (const target of readFileInto !== undefined ? [field, readFileInto] : [field]) {
      if (FORBIDDEN_JSON_KEY_SET.has(target)) fail(opts, `cli.positional field name "${target}" is forbidden (prototype-polluting key)`)
      if (targets.has(target)) fail(opts, `cli.positional writes duplicate field "${target}" (field/readFileInto targets must not overlap)`)
      targets.add(target)
    }
    assertSafeFieldRef(field, 'cli.positional field', properties, opts)
    if (opts.rejectReservedPositionalFields && ACTION_CLI_RESERVED_FLAG_NAMES.has(actionCliKebabCase(field))) {
      fail(opts, `cli.positional field "${field}" collides with a reserved flag name (reserved properties must be passed via --input, not positionally)`)
    }
    if (readFileInto !== undefined) {
      assertSafeFieldRef(readFileInto, `cli.positional "${field}" readFileInto target`, properties, opts, 'string')
      if (opts.rejectReservedPositionalFields && ACTION_CLI_RESERVED_FLAG_NAMES.has(actionCliKebabCase(readFileInto))) {
        fail(opts, `cli.positional "${field}" readFileInto target "${readFileInto}" collides with a reserved flag name`)
      }
    }
    if (required === true) {
      if (seenOptional) {
        fail(opts, `cli.positional required field "${field}" cannot appear after an optional positional (required positionals must be contiguous)`)
      }
    } else {
      seenOptional = true
    }
    result.push({ field, ...(required !== undefined ? { required } : {}), ...(readFileInto !== undefined ? { readFileInto } : {}) })
  }
  return result
}

function validateDefaultCwd(raw: unknown, inputSchema: unknown, opts: ValidateActionCliOptions): PluginActionCliDefaultCwdSpec | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) fail(opts, 'cli.defaultCwd must be an object')
  assertAllowedKeys(raw, DEFAULT_CWD_KEYS, 'cli.defaultCwd', opts)
  const properties = requireProps(inputSchema, 'cli.defaultCwd', opts)
  const field = assertSafeFieldRef(raw['field'], 'cli.defaultCwd.field', properties, opts, 'string')
  const nodeIdField = raw['nodeIdField'] !== undefined
    ? assertSafeFieldRef(raw['nodeIdField'], 'cli.defaultCwd.nodeIdField', properties, opts, 'string')
    : undefined
  let unlessFields: string[] | undefined
  if (raw['unlessFields'] !== undefined) {
    if (!Array.isArray(raw['unlessFields']) || raw['unlessFields'].length === 0) {
      fail(opts, 'cli.defaultCwd.unlessFields must be a non-empty string array')
    }
    unlessFields = Array.from(raw['unlessFields'], (f) => assertSafeFieldRef(f, 'cli.defaultCwd.unlessFields[]', properties, opts))
  }
  return { field, ...(nodeIdField !== undefined ? { nodeIdField } : {}), ...(unlessFields !== undefined ? { unlessFields } : {}) }
}

function validateResultExtract(raw: unknown, inputSchema: unknown, opts: ValidateActionCliOptions): PluginActionCliResultExtractSpec | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) fail(opts, 'cli.resultExtract must be an object')
  assertAllowedKeys(raw, RESULT_EXTRACT_KEYS, 'cli.resultExtract', opts)
  const properties = requireProps(inputSchema, 'cli.resultExtract', opts)
  const rawPath = raw['path']
  if (!Array.isArray(rawPath) || rawPath.length === 0) fail(opts, 'cli.resultExtract.path must be a non-empty string array')
  const path = Array.from(rawPath, (seg: unknown) => {
    if (typeof seg !== 'string' || seg.length === 0 || FORBIDDEN_JSON_KEY_SET.has(seg)) {
      fail(opts, 'cli.resultExtract.path segments must be safe non-empty strings')
    }
    return seg
  })
  const requiresFlag = raw['requiresFlag'] !== undefined
    ? assertSafeFieldRef(raw['requiresFlag'], 'cli.resultExtract.requiresFlag', properties, opts, 'boolean')
    : undefined
  for (const propName of Object.keys(properties)) {
    if (actionCliKebabCase(propName) === 'result-only') {
      fail(opts, `cli.resultExtract "--result-only" collides with property "${propName}"`)
    }
  }
  return { path, ...(requiresFlag !== undefined ? { requiresFlag } : {}) }
}

function validateJsonFileFields(
  raw: unknown,
  inputSchema: unknown,
  hasResultExtract: boolean,
  opts: ValidateActionCliOptions,
): ValidatedActionCliJsonFileField[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length === 0) fail(opts, 'cli.jsonFileFields must be a non-empty string array')
  const properties = requireProps(inputSchema, 'cli.jsonFileFields', opts)
  const propFlags = new Set(Object.keys(properties).map(actionCliKebabCase))
  const seenFields = new Set<string>()
  const seenFlags = new Set<string>()
  return Array.from(raw, (item) => {
    const field = assertSafeFieldRef(item, 'cli.jsonFileFields[]', properties, opts)
    if (seenFields.has(field)) fail(opts, `cli.jsonFileFields duplicates field "${field}"`)
    seenFields.add(field)
    const flagName = `${actionCliKebabCase(field)}-file`
    if (
      ACTION_CLI_RESERVED_FLAG_NAMES.has(flagName) ||
      (hasResultExtract && flagName === 'result-only') ||
      propFlags.has(flagName) ||
      seenFlags.has(flagName)
    ) {
      fail(opts, `cli.jsonFileFields derived flag "--${flagName}" collides with an existing or reserved flag`)
    }
    seenFlags.add(flagName)
    return { field, flagName }
  })
}

/** Validate and normalize `PluginActionCliSpec` extensions against `inputSchema`. */
export function validateActionCliExtensions(
  cli: PluginActionCliSpec | undefined,
  inputSchema: JsonSchema,
  options: ValidateActionCliOptions,
): ValidatedActionCliExtensions {
  if (cli === undefined) {
    return { positionals: [], timeoutMs: undefined, defaultCwd: undefined, resultExtract: undefined, jsonFileFields: [] }
  }
  if (!isPlainObject(cli)) fail(options, 'cli must be an object')
  if (cli.currentConversation !== undefined) {
    if (typeof cli.currentConversation !== 'boolean') fail(options, 'cli.currentConversation must be a boolean')
    if (cli.currentConversation) {
      const props = requireProps(inputSchema, 'cli.currentConversation', options)
      assertSafeFieldRef('conversationId', 'cli.currentConversation target', props, options, 'integer')
    }
  }
  const summaryFields = cli.summaryFields
  if (summaryFields !== undefined && (!Array.isArray(summaryFields) || !summaryFields.length || summaryFields.some(path =>
    typeof path !== 'string' || path.length > 256 || path.split('.').some(key => !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key) || FORBIDDEN_JSON_KEY_SET.has(key))))) {
    fail(options, 'cli.summaryFields must be a non-empty array of safe field paths')
  }
  const rawTimeout = cli['timeoutMs']
  if (rawTimeout !== undefined && (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout < 0)) {
    const formatted =
      typeof rawTimeout === 'number' || typeof rawTimeout === 'boolean' || typeof rawTimeout === 'string' || rawTimeout === null
        ? JSON.stringify(rawTimeout)
        : typeof rawTimeout
    fail(options, `cli.timeoutMs must be a finite number >= 0 (0 means no timeout), got ${formatted}`)
  }
  const resultExtract = validateResultExtract(cli['resultExtract'], inputSchema, options)
  return {
    positionals: validatePositionals(cli['positional'], inputSchema, options),
    timeoutMs: rawTimeout,
    ...(summaryFields && { summaryFields }),
    ...(cli.currentConversation === true ? { currentConversation: true } : {}),
    defaultCwd: validateDefaultCwd(cli['defaultCwd'], inputSchema, options),
    resultExtract,
    jsonFileFields: validateJsonFileFields(cli['jsonFileFields'], inputSchema, resultExtract !== undefined, options),
  }
}
