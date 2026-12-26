/**
 * Unified JSON Schema <-> CLI flag / positional / --*-file / mutual-exclusion engine.
 * Shared by both dynamic plugin actions (`actions.ts`) and static core operations (`commands/from-operations.ts`).
 */
import { ACTION_CLI_RESERVED_FLAG_NAMES, actionCliKebabCase, isJsonObject, type CoreOperationPositionalSpec, type JsonSchema } from '@helmx/protocol'
import { booleanPositionalHint, parseStrictDecimalNumber, type FlagSpec } from './args.js'
import { CliError } from './errors.js'
import { assertNoExtraPositionals, readJsonFileOrStdin, readLocalTextFile, requirePositional, resolveConversationTarget, type CommandContext } from './commands/shared.js'

export const RESERVED_FLAG_NAMES = ACTION_CLI_RESERVED_FLAG_NAMES
export const kebabCase = actionCliKebabCase

export interface SchemaFlagsOptions {
  readonly aliases?: Readonly<Record<string, string>>
  readonly omitFields?: ReadonlySet<string>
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

export type PositionalCoercers = Readonly<Record<string, (raw: string, pos: CoreOperationPositionalSpec, ctx: CommandContext) => unknown>>

export async function applyPositionals(
  ctx: CommandContext, input: Record<string, unknown>, properties: Record<string, unknown>,
  specs: readonly CoreOperationPositionalSpec[],
  options: { action: string } | { current: boolean; coerce?: PositionalCoercers },
): Promise<void> {
  const action = 'action' in options ? options.action : undefined
  for (const [index, pos] of specs.entries()) {
    const raw = ctx.positionals[index]
    const label = action ? pos.field : pos.label ?? pos.field
    if (raw === undefined) {
      if (pos.required === true && input[pos.field] === undefined) {
        if (action) throw new CliError(`missing positional argument <${label}> (required by action ${action})`, 'missing_positional')
        requirePositional(ctx.positionals, index, label)
      }
      continue
    }
    const file = action && pos.readFileInto !== undefined ? await readLocalTextFile(ctx, label, raw, true) : undefined
    const field = file === undefined ? pos.field : pos.readFileInto!
    const coerce = 'coerce' in options ? options.coerce?.[field] : undefined
    let value: unknown
    if (file !== undefined) value = file
    else if (coerce) value = coerce(raw, pos, ctx)
    else if ('current' in options && options.current) value = resolveConversationTarget(ctx.flags, raw, ctx.env)
    else value = coercePositionalValue(raw, label, properties[field])
    if (input[field] !== undefined) {
      const flag = action ? `--${kebabCase(field)}` : 'flag'
      throw new CliError(`field "${field}" specified by both ${flag} and positional <${label}>: provide only one`, 'conflicting_positional')
    }
    input[field] = value
  }
  if (action && ctx.positionals.length > specs.length) {
    const extra = ctx.positionals.slice(specs.length)
    throw new CliError(
      `unexpected positional argument(s): ${extra.join(' ')} (action ${action} accepts at most ${specs.length})${booleanPositionalHint(extra)}`,
      'unexpected_positional',
    )
  }
  assertNoExtraPositionals(ctx.positionals, specs.length)
}

/** Compile help and the inverse input mapping together so collisions are resolved once. */
export function flagsFromSchema(schema: JsonSchema, options?: SchemaFlagsOptions) {
  const { properties = {}, required } = isJsonObject(schema) ? schema : {}
  if (!isJsonObject(properties)) {
    throw new CliError('invalid action inputSchema.properties: must be an object', 'invalid_action_manifest')
  }
  const requiredNames = new Set(Array.isArray(required) && required.every((r) => typeof r === 'string') ? required : [])
  const fields = new Map<string, string | undefined>()
  const bindings = Object.keys(properties).filter(field => !options?.omitFields?.has(field)).map(field => {
    const name = options?.aliases?.[field] ?? kebabCase(field)
    fields.set(name, fields.has(name) ? undefined : field)
    return { field, name }
  })
  const flags: FlagSpec[] = []
  const skipped: string[] = []
  for (const { name, field } of bindings) {
    const prop = properties[field]
    const type = RESERVED_FLAG_NAMES.has(name) || fields.get(name) === undefined ? undefined : flagTypeOf(prop)
    if (type === undefined) {
      skipped.push(field)
      continue
    }
    const help: string[] = []
    if (isJsonObject(prop)) {
      if (typeof prop.description === 'string' && prop.description.trim()) help.push(prop.description.trim())
      if (Array.isArray(prop.enum) && prop.enum.length && prop.enum.every(v => primitiveFlagType(v) !== undefined)) {
        help.push(`(${prop.enum.map(String).join('|')})`)
      }
    }
    flags.push({ name, type, required: requiredNames.has(field), ...(help.length ? { help: help.join(' ') } : {}) })
  }
  return { flags, skipped, fields, properties }
}

export function compileInputFlags(schema: JsonSchema, fileFields: readonly string[] = [], options?: SchemaFlagsOptions) {
  const compiled = flagsFromSchema(schema, options)
  const files = fileFields.map(field => {
    const inline = options?.aliases?.[field] ?? kebabCase(field)
    return { field, inline, name: `${inline}-file` }
  })
  const fileFlags: FlagSpec[] = files.map(({ name, field }) => ({
    name, type: 'string', help: `read JSON value for "${field}" from local file path or "-" for piped stdin`,
  }))
  async function apply(ctx: CommandContext, input: Record<string, unknown>, skip: ReadonlySet<string>) {
    for (const [name, value] of ctx.flags) {
      const field = compiled.fields.get(name)
      if (field !== undefined && !skip.has(name)) input[field] = value
    }
    for (const { field, inline, name } of files) {
      const path = ctx.flags.get(name)
      if (path === undefined) continue
      if (ctx.flags.has(inline) || input[field] !== undefined) {
        throw new CliError(`--${inline} and --${name} are mutually exclusive`, 'conflicting_flags')
      }
      input[field] = await readJsonFileOrStdin(name, String(path), ctx)
    }
  }
  return { ...compiled, fileFlags, apply }
}

export function formatPositionalSynopsis(
  positionals: readonly { readonly field: string; readonly label?: string; readonly required?: boolean }[] | undefined,
): string | undefined {
  if (!positionals?.length) return undefined
  return positionals.map((p) => (p.required === true ? `<${p.label ?? p.field}>` : `[${p.label ?? p.field}]`)).join(' ')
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
