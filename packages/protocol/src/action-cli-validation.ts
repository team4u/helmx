/**
 * Shared pure boundary validator for `PluginActionCliSpec` extension metadata
 * (`positional`, `timeoutMs`, `defaultCwd`, `resultExtract`, `jsonFileFields`).
 *
 * Consumed independently by `@helmx/kernel` (`HelmxError('invalid_action_spec')`) and `@helmx/cli`
 * (`CliError('invalid_action_manifest')`). Server/CLI-only: exported ONLY from `@helmx/protocol`
 * (never `@helmx/protocol/browser`).
 */
import { FORBIDDEN_JSON_KEY_SET } from './json-safe.js'
import type {
  JsonSchema,
  PluginActionCliDefaultCwdSpec,
  PluginActionCliPositionalSpec,
  PluginActionCliResultExtractSpec,
  PluginActionCliSpec,
} from './plugin-contract-types.js'
import { isJsonObject, isPlainObject } from './utils.js'

/** CLI global/reserved flag names that cannot be shadowed by derived action flags or (on CLI) positionals. */
export const ACTION_CLI_RESERVED_FLAG_NAMES: ReadonlySet<string> = new Set(['json', 'help', 'input', 'current', 'h'])

const POSITIONAL_ALLOWED_KEYS: ReadonlySet<string> = new Set(['field', 'required', 'readFileInto'])
const DEFAULT_CWD_ALLOWED_KEYS: ReadonlySet<string> = new Set(['field', 'nodeIdField', 'unlessFields'])
const RESULT_EXTRACT_ALLOWED_KEYS: ReadonlySet<string> = new Set(['path', 'requiresFlag'])

/** Canonical camelCase -> kebab-case flag name mapping shared across CLI flags and action validation. */
export function actionCliKebabCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

export interface ValidatedActionCliJsonFileField {
  readonly field: string
  readonly flagName: string
}

export interface ValidatedActionCliExtensions {
  readonly positionals: PluginActionCliPositionalSpec[]
  readonly timeoutMs: number | undefined
  readonly defaultCwd: PluginActionCliDefaultCwdSpec | undefined
  readonly resultExtract: PluginActionCliResultExtractSpec | undefined
  readonly jsonFileFields: ValidatedActionCliJsonFileField[]
}

export interface ValidateActionCliOptions {
  /** Subject prefix prepended to validation diagnostics (e.g. `action p.a` or `Plugin p action a`). */
  readonly subject: string
  /** Consumer-provided error sink; must throw the consumer's boundary error type. */
  readonly fail: (message: string) => never
  /** Require `inputSchema.type === 'object'` when resolving `inputSchema.properties`. */
  readonly requireSchemaObjectType: boolean
  /** Require `inputSchema.properties` whenever `cli.positional` is declared (even if empty). */
  readonly requirePropertiesForPositional: boolean
  /** Reject `cli.positional` `field` / `readFileInto` colliding with `ACTION_CLI_RESERVED_FLAG_NAMES`. */
  readonly rejectReservedPositionalFields: boolean
}

function fail(opts: ValidateActionCliOptions, detail: string): never {
  opts.fail(`${opts.subject} ${detail}`)
}

function extractSchemaProperties(schema: unknown, requireObjectType: boolean): Record<string, unknown> | undefined {
  if (!isJsonObject(schema)) return undefined
  if (requireObjectType && schema['type'] !== 'object') return undefined
  return isJsonObject(schema['properties']) ? schema['properties'] : undefined
}

function requireSchemaProperties(
  schema: unknown,
  feature: string,
  opts: ValidateActionCliOptions,
): Record<string, unknown> {
  const properties = extractSchemaProperties(schema, opts.requireSchemaObjectType)
  if (properties === undefined) {
    fail(opts, `declared ${feature}, but inputSchema is not an object with properties`)
  }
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
  expectedType?: 'string' | 'boolean',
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

function formatTimeoutValue(raw: unknown): string {
  if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'string' || raw === null) {
    return JSON.stringify(raw)
  }
  return typeof raw
}

function validatePositionals(
  raw: unknown,
  inputSchema: unknown,
  opts: ValidateActionCliOptions,
): PluginActionCliPositionalSpec[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) fail(opts, 'cli.positional must be an array')
  const properties = opts.requirePropertiesForPositional
    ? requireSchemaProperties(inputSchema, 'cli.positional', opts)
    : (extractSchemaProperties(inputSchema, opts.requireSchemaObjectType) ?? {})
  const allWriteTargets = new Set<string>()
  const result: PluginActionCliPositionalSpec[] = []
  let seenOptional = false
  for (let index = 0; index < raw.length; index += 1) {
    const item: unknown = raw[index]
    if (!isPlainObject(item)) fail(opts, `cli.positional[${index}] must be an object`)
    assertAllowedKeys(item, POSITIONAL_ALLOWED_KEYS, `cli.positional[${index}]`, opts, ' (only field/required/readFileInto are allowed)')
    const field = item['field']
    const required = item['required']
    const readFileInto = item['readFileInto']
    if (typeof field !== 'string' || field.length === 0) {
      fail(opts, `cli.positional[${index}].field must be a non-empty string`)
    }
    if (required !== undefined && typeof required !== 'boolean') {
      fail(opts, `cli.positional[${field}].required must be a boolean`)
    }
    if (readFileInto !== undefined && (typeof readFileInto !== 'string' || readFileInto.length === 0)) {
      fail(opts, `cli.positional[${field}].readFileInto must be a non-empty string field name`)
    }
    for (const dangerous of [field, readFileInto]) {
      if (dangerous !== undefined && FORBIDDEN_JSON_KEY_SET.has(dangerous)) {
        fail(opts, `cli.positional field name "${dangerous}" is forbidden (prototype-polluting key)`)
      }
    }
    const writeTargets = readFileInto !== undefined ? [field, readFileInto] : [field]
    for (const target of writeTargets) {
      if (allWriteTargets.has(target)) {
        fail(opts, `cli.positional writes duplicate field "${target}" (field/readFileInto targets must not overlap)`)
      }
      allWriteTargets.add(target)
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
    result.push({
      field,
      ...(required !== undefined ? { required } : {}),
      ...(readFileInto !== undefined ? { readFileInto } : {}),
    })
  }
  return result
}

function validateTimeoutMs(raw: unknown, opts: ValidateActionCliOptions): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    fail(opts, `cli.timeoutMs must be a finite number >= 0 (0 means no timeout), got ${formatTimeoutValue(raw)}`)
  }
  return raw
}

function validateDefaultCwd(
  raw: unknown,
  inputSchema: unknown,
  opts: ValidateActionCliOptions,
): PluginActionCliDefaultCwdSpec | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) fail(opts, 'cli.defaultCwd must be an object')
  assertAllowedKeys(raw, DEFAULT_CWD_ALLOWED_KEYS, 'cli.defaultCwd', opts)
  const properties = requireSchemaProperties(inputSchema, 'cli.defaultCwd', opts)
  const field = assertSafeFieldRef(raw['field'], 'cli.defaultCwd.field', properties, opts, 'string')
  const rawNodeIdField = raw['nodeIdField']
  const nodeIdField =
    rawNodeIdField !== undefined
      ? assertSafeFieldRef(rawNodeIdField, 'cli.defaultCwd.nodeIdField', properties, opts, 'string')
      : undefined
  const rawUnless = raw['unlessFields']
  let unlessFields: string[] | undefined
  if (rawUnless !== undefined) {
    if (!Array.isArray(rawUnless) || rawUnless.length === 0) {
      fail(opts, 'cli.defaultCwd.unlessFields must be a non-empty string array')
    }
    unlessFields = []
    for (let i = 0; i < rawUnless.length; i += 1) {
      unlessFields.push(assertSafeFieldRef(rawUnless[i], 'cli.defaultCwd.unlessFields[]', properties, opts))
    }
  }
  return {
    field,
    ...(nodeIdField !== undefined ? { nodeIdField } : {}),
    ...(unlessFields !== undefined ? { unlessFields } : {}),
  }
}

function validateResultExtract(
  raw: unknown,
  inputSchema: unknown,
  opts: ValidateActionCliOptions,
): PluginActionCliResultExtractSpec | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) fail(opts, 'cli.resultExtract must be an object')
  assertAllowedKeys(raw, RESULT_EXTRACT_ALLOWED_KEYS, 'cli.resultExtract', opts)
  const properties = requireSchemaProperties(inputSchema, 'cli.resultExtract', opts)
  const rawPath = raw['path']
  if (!Array.isArray(rawPath) || rawPath.length === 0) {
    fail(opts, 'cli.resultExtract.path must be a non-empty string array')
  }
  const path: string[] = []
  for (let i = 0; i < rawPath.length; i += 1) {
    const seg: unknown = rawPath[i]
    if (typeof seg !== 'string' || seg.length === 0 || FORBIDDEN_JSON_KEY_SET.has(seg)) {
      fail(opts, 'cli.resultExtract.path segments must be safe non-empty strings')
    }
    path.push(seg)
  }
  const rawRequiresFlag = raw['requiresFlag']
  const requiresFlag =
    rawRequiresFlag !== undefined
      ? assertSafeFieldRef(rawRequiresFlag, 'cli.resultExtract.requiresFlag', properties, opts, 'boolean')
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
  if (!Array.isArray(raw) || raw.length === 0) {
    fail(opts, 'cli.jsonFileFields must be a non-empty string array')
  }
  const properties = requireSchemaProperties(inputSchema, 'cli.jsonFileFields', opts)
  const propFlags = new Set(Object.keys(properties).map(actionCliKebabCase))
  const seenFields = new Set<string>()
  const seenFlags = new Set<string>()
  const result: ValidatedActionCliJsonFileField[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const field = assertSafeFieldRef(raw[i], 'cli.jsonFileFields[]', properties, opts)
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
    result.push({ field, flagName })
  }
  return result
}

/**
 * Validate and normalize `cli.positional`, `cli.timeoutMs`, `cli.defaultCwd`, `cli.resultExtract`,
 * and `cli.jsonFileFields` against `inputSchema`. Caller controls error wrapping and boundary policy.
 */
export function validateActionCliExtensions(
  cli: PluginActionCliSpec | undefined,
  inputSchema: JsonSchema,
  options: ValidateActionCliOptions,
): ValidatedActionCliExtensions {
  if (cli === undefined) {
    return { positionals: [], timeoutMs: undefined, defaultCwd: undefined, resultExtract: undefined, jsonFileFields: [] }
  }
  if (!isPlainObject(cli)) fail(options, 'cli must be an object')
  const positionals = validatePositionals(cli['positional'], inputSchema, options)
  const timeoutMs = validateTimeoutMs(cli['timeoutMs'], options)
  const defaultCwd = validateDefaultCwd(cli['defaultCwd'], inputSchema, options)
  const resultExtract = validateResultExtract(cli['resultExtract'], inputSchema, options)
  const jsonFileFields = validateJsonFileFields(cli['jsonFileFields'], inputSchema, resultExtract !== undefined, options)
  return { positionals, timeoutMs, defaultCwd, resultExtract, jsonFileFields }
}
