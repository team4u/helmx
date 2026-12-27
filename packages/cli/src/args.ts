/** Command-level argument parser driven by a flag spec table; rejects unknown flags. */
import { errorMessageOf } from '@helmx/protocol'
import { CliError } from './errors.js'

export type FlagType = 'string' | 'number' | 'boolean' | 'json'

export interface FlagSpec {
  name: string
  short?: string
  type: FlagType
  required?: boolean
  repeated?: boolean
  help?: string
}

export interface ParsedArgs {
  positionals: string[]
  doubleDashIndex?: number
  flags: Map<string, unknown>
}

const STRICT_DECIMAL_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
const LONG_FLAG_TOKEN_RE = /^--[A-Za-z0-9][A-Za-z0-9_-]*(?:=.*)?$/
const isFlagLikeToken = (token: string): boolean => token === '--' || LONG_FLAG_TOKEN_RE.test(token)

/** Named and positional values share a grammar, but positional diagnostics describe the schema. */
export function parseValue(raw: string, type: FlagType, label: string, positional = false): unknown {
  if (type === 'string') return raw
  if (type === 'number') {
    const trimmed = raw.trim()
    const n = STRICT_DECIMAL_NUMBER_RE.test(trimmed) ? Number(trimmed) : Number.NaN
    if (Number.isFinite(n)) return n
    const hint = positional ? ' (schema type number/integer)' : ''
    throw new CliError(`${label}${hint} requires a number, got "${raw}"`, 'invalid_flag_value')
  }
  if (type === 'boolean') {
    if (raw === 'true' || raw === 'false') return raw === 'true'
    const hint = positional ? ' (schema type boolean)' : ''
    throw new CliError(`${label} requires true/false${hint}, got "${raw}"`, 'invalid_flag_value')
  }
  try {
    return JSON.parse(raw)
  } catch (err) {
    const hint = positional ? ' (schema type object/array/untyped)' : ''
    throw new CliError(`${label} requires valid JSON${hint}: ${errorMessageOf(err)}`, 'invalid_flag_value')
  }
}

/** Discover globals before reporting option errors: help wins, and a trailing --json formats errors.
 * Reserve a value slot even when its contents will later cause missing_value (e.g. --title --help).
 */
export function scanArgs(argv: readonly string[], specs: readonly FlagSpec[] | 'leading' | 'fallback') {
  const declared = typeof specs === 'string' ? [] : specs
  const byToken = new Map<string, FlagSpec>()
  for (const spec of declared) {
    byToken.set(`--${spec.name}`, spec)
    if (spec.short?.length === 1) byToken.set(`-${spec.short}`, spec)
  }
  let json = false
  let help = false
  let doubleDashIndex: number | undefined
  const rest: string[] = []
  const options: { label: string; spec?: FlagSpec; value?: string }[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === '--json') { json = true; continue }
    if (token === '--help' || token === '-h') { help = true; continue }
    if (specs === 'leading') return { rest: argv.slice(i), json, help, parse }
    if (token === '--') {
      doubleDashIndex = rest.length
      rest.push(...argv.slice(specs === 'fallback' ? i : i + 1))
      break
    }
    const long = token.startsWith('--')
    const eq = long ? token.indexOf('=') : -1
    const label = eq < 0 ? token : token.slice(0, eq)
    const spec = byToken.get(label)
    if (specs === 'fallback' || (!spec && !long)) { rest.push(token); continue }
    let value = eq < 0 ? undefined : token.slice(eq + 1)
    if (spec && spec.type !== 'boolean' && value === undefined && argv[i + 1] !== '--') {
      const next = argv[++i]
      if (next !== undefined && !isFlagLikeToken(next)) value = next
    }
    options.push({ spec, label, value })
  }
  return { rest, json, help, parse }

  function parse(checkRequired = true): ParsedArgs {
    const flags = new Map<string, unknown>()
    for (const { label, spec, value } of options) {
      if (!spec) {
        const known = declared.map(s => `--${s.name}`).join(' ') || '(none)'
        throw new CliError(`unknown option ${label} (available: ${known})`, 'unknown_flag')
      }
      if (value === undefined) {
        if (spec.type !== 'boolean') throw new CliError(`${label} is missing a value`, 'missing_value')
        flags.set(spec.name, true)
      } else if (spec.repeated && spec.type !== 'boolean') {
        const list = (flags.get(spec.name) as string[] | undefined) ?? []
        list.push(value)
        flags.set(spec.name, list)
      } else flags.set(spec.name, parseValue(value, spec.type, `--${spec.name}`))
    }
    if (checkRequired) for (const spec of declared) {
      if (spec.required && !flags.has(spec.name)) throw new CliError(`missing required option --${spec.name}`, 'missing_required_flag')
    }
    return { positionals: rest, flags, ...(doubleDashIndex !== undefined ? { doubleDashIndex } : {}) }
  }
}

export const booleanPositionalHint = (tokens: readonly string[]): string =>
  tokens.some((t) => t === 'true' || t === 'false')
    ? ' (boolean flags take no separate value; pass --flag or --flag=true|false)'
    : ''

export const flagValue = <T>(flags: Map<string, unknown>, name: string): T | undefined => flags.get(name) as T | undefined
