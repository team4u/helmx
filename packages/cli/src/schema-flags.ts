/**
 * Unified JSON Schema <-> CLI flag / positional / --*-file / mutual-exclusion engine.
 * Shared by both dynamic plugin actions (`actions.ts`) and static core operations (`commands/from-operations.ts`).
 */
import { ACTION_CLI_RESERVED_FLAG_NAMES, actionCliKebabCase, type JsonSchema } from '@helmx/protocol'
import { parseStrictDecimalNumber, type FlagSpec } from './args.js'
import { CliError } from './errors.js'

export const RESERVED_FLAG_NAMES = ACTION_CLI_RESERVED_FLAG_NAMES
export const kebabCase = actionCliKebabCase

export interface SchemaFlagsOptions {
  readonly aliases?: Readonly<Record<string, string>>
  readonly omitFields?: ReadonlySet<string>
}

export interface JsonFileFieldBinding {
  readonly field: string
  readonly inlineFlag: string
  readonly fileFlag: string
}

const primitiveFlagType = (v: unknown): 'string' | 'number' | 'boolean' | undefined =>
  typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string' ? (typeof v as 'string' | 'number' | 'boolean') : undefined

export function flagTypeOf(schema: unknown): FlagSpec['type'] | undefined {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return undefined
  const s = schema as { type?: unknown; enum?: unknown; const?: unknown }
  if (s.type === 'number' || s.type === 'integer') return 'number'
  if (s.type === 'boolean') return 'boolean'
  if (s.type === 'string') return 'string'
  if (s.type === 'object' || s.type === 'array') return 'json'
  if ('const' in s) return primitiveFlagType(s.const) ?? 'json'
  if (Array.isArray(s.enum) && s.enum.length > 0) {
    const first = primitiveFlagType(s.enum[0])
    return first !== undefined && s.enum.every((v) => primitiveFlagType(v) === first) ? first : 'json'
  }
  return 'json'
}

export function coercePositionalValue(raw: string, field: string, schema: unknown): unknown {
  const type = flagTypeOf(schema)
  if (type === 'number') return parseStrictDecimalNumber(raw, `positional argument <${field}> (schema type number/integer)`)
  if (type === 'boolean') {
    if (raw === 'true') return true
    if (raw === 'false') return false
    throw new CliError(`positional argument <${field}> requires true/false (schema type boolean), got "${raw}"`, 'invalid_flag_value')
  }
  if (type === 'json') {
    try {
      return JSON.parse(raw)
    } catch (err) {
      throw new CliError(
        `positional argument <${field}> requires valid JSON (schema type object/array/untyped): ${err instanceof Error ? err.message : String(err)}`,
        'invalid_flag_value',
      )
    }
  }
  return raw
}

export function schemaPropertiesOf(schema: JsonSchema): Record<string, unknown> | undefined {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return undefined
  const props = (schema as { properties?: unknown }).properties
  return props !== null && typeof props === 'object' && !Array.isArray(props) ? (props as Record<string, unknown>) : undefined
}

const resolveFlagName = (rawName: string, options?: SchemaFlagsOptions): string => options?.aliases?.[rawName] ?? kebabCase(rawName)

export function flagsFromSchema(schema: JsonSchema, options?: SchemaFlagsOptions): { flags: FlagSpec[]; skipped: string[] } {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return { flags: [], skipped: [] }
  const properties = (schema as { properties?: unknown }).properties
  if (properties === undefined) return { flags: [], skipped: [] }
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
    throw new CliError('invalid action inputSchema.properties: must be an object', 'invalid_action_manifest')
  }
  const req = (schema as { required?: unknown }).required
  const requiredNames = new Set(Array.isArray(req) && req.every((r) => typeof r === 'string') ? (req as string[]) : [])
  const rawNames = Object.keys(properties as Record<string, unknown>).filter((n) => !options?.omitFields?.has(n))
  const flagCounts = new Map<string, number>()
  for (const rawName of rawNames) {
    const key = resolveFlagName(rawName, options)
    flagCounts.set(key, (flagCounts.get(key) ?? 0) + 1)
  }
  const flags: FlagSpec[] = []
  const skipped: string[] = []
  for (const rawName of rawNames) {
    const name = resolveFlagName(rawName, options)
    const propSchema = (properties as Record<string, unknown>)[rawName]
    const type = RESERVED_FLAG_NAMES.has(name) || (flagCounts.get(name) ?? 0) > 1 ? undefined : flagTypeOf(propSchema)
    if (type === undefined) {
      skipped.push(rawName)
      continue
    }
    const helpParts: string[] = []
    if (propSchema !== null && typeof propSchema === 'object' && !Array.isArray(propSchema)) {
      const ps = propSchema as { description?: unknown; enum?: unknown }
      if (typeof ps.description === 'string' && ps.description.trim() !== '') helpParts.push(ps.description.trim())
      if (Array.isArray(ps.enum) && ps.enum.length > 0 && ps.enum.every((v) => primitiveFlagType(v) !== undefined)) {
        helpParts.push(`(${ps.enum.map(String).join('|')})`)
      }
    }
    flags.push({ name, type, required: requiredNames.has(rawName), ...(helpParts.length > 0 ? { help: helpParts.join(' ') } : {}) })
  }
  return { flags, skipped }
}

export function schemaPropertyNames(schema: JsonSchema, options?: SchemaFlagsOptions): Map<string, string | undefined> {
  const map = new Map<string, string | undefined>()
  const properties = schemaPropertiesOf(schema)
  if (!properties) return map
  for (const rawName of Object.keys(properties)) {
    if (options?.omitFields?.has(rawName)) continue
    const key = resolveFlagName(rawName, options)
    map.set(key, map.has(key) ? undefined : rawName)
  }
  return map
}

export function formatPositionalSynopsis(
  positionals: readonly { readonly field: string; readonly label?: string; readonly required?: boolean }[] | undefined,
): string | undefined {
  if (!positionals?.length) return undefined
  return positionals.map((p) => (p.required === true ? `<${p.label ?? p.field}>` : `[${p.label ?? p.field}]`)).join(' ')
}

export function jsonFileFlagSpecsOf(bindings: readonly JsonFileFieldBinding[]): FlagSpec[] {
  return bindings.map(({ field, fileFlag }) => ({
    name: fileFlag,
    type: 'string',
    help: `read JSON value for "${field}" from local file path or "-" for piped stdin`,
  }))
}

export function applyFlagProperties(
  flags: ReadonlyMap<string, unknown>,
  propertyNames: ReadonlyMap<string, string | undefined>,
  input: Record<string, unknown>,
  skipFlags?: ReadonlySet<string>,
): void {
  for (const [flagName, value] of flags) {
    if (skipFlags?.has(flagName)) continue
    const propName = propertyNames.get(flagName)
    if (propName !== undefined) input[propName] = value
  }
}

export async function applyJsonFileFlags(
  flags: ReadonlyMap<string, unknown>,
  input: Record<string, unknown>,
  bindings: readonly JsonFileFieldBinding[],
  readJson: (flagName: string, rawPath: string) => Promise<unknown>,
): Promise<void> {
  for (const { field, inlineFlag, fileFlag } of bindings) {
    const fileRaw = flags.get(fileFlag)
    if (fileRaw === undefined) continue
    if (flags.has(inlineFlag) || input[field] !== undefined) {
      throw new CliError(`--${inlineFlag} and --${fileFlag} are mutually exclusive`, 'conflicting_flags')
    }
    input[field] = await readJson(fileFlag, String(fileRaw))
  }
}

export function assertMutuallyExclusive(
  flags: ReadonlyMap<string, unknown>,
  pairs: readonly (readonly [string, string])[],
  code = 'conflicting_flags',
): void {
  for (const [a, b] of pairs) {
    const hasA = flags.has(a) && flags.get(a) !== false
    const hasB = flags.has(b) && flags.get(b) !== false
    if (hasA && hasB) throw new CliError(`--${a} and --${b} are mutually exclusive`, code)
  }
}
