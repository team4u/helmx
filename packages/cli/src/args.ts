/** Command-level argument parser driven by a flag spec table; rejects unknown flags. */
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

export function parseStrictDecimalNumber(raw: string, label: string): number {
  const trimmed = raw.trim()
  const n = STRICT_DECIMAL_NUMBER_RE.test(trimmed) ? Number(trimmed) : Number.NaN
  if (!Number.isFinite(n)) throw new CliError(`${label} requires a number, got "${raw}"`, 'invalid_flag_value')
  return n
}

function coerce(spec: FlagSpec, raw: string): unknown {
  if (spec.type === 'string') return raw
  if (spec.type === 'number') return parseStrictDecimalNumber(raw, `--${spec.name}`)
  try {
    return JSON.parse(raw)
  } catch (err) {
    throw new CliError(`--${spec.name} requires valid JSON: ${err instanceof Error ? err.message : String(err)}`, 'invalid_flag_value')
  }
}

export function parseFlags(specs: readonly FlagSpec[], argv: readonly string[], checkRequired = true): ParsedArgs {
  const byName = new Map(specs.map((s) => [s.name, s] as const))
  const byShort = new Map(specs.filter((s) => s.short !== undefined).map((s) => [s.short!, s] as const))
  const flags = new Map<string, unknown>()
  const positionals: string[] = []
  let doubleDashIndex: number | undefined
  let i = 0
  const assignValue = (spec: FlagSpec, label: string, inline: string | undefined): void => {
    let raw = inline
    if (raw === undefined) {
      const next = argv[i + 1]
      if (next === undefined || isFlagLikeToken(next)) throw new CliError(`${label} is missing a value`, 'missing_value')
      raw = next
      i += 1
    }
    if (spec.repeated) {
      const list = (flags.get(spec.name) as string[] | undefined) ?? []
      list.push(raw)
      flags.set(spec.name, list)
    } else {
      flags.set(spec.name, coerce(spec, raw))
    }
  }
  while (i < argv.length) {
    const token = argv[i]!
    if (token === '--') {
      doubleDashIndex = positionals.length
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (token.startsWith('--') && token.length > 2) {
      const eq = token.indexOf('=')
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq)
      const inline = eq === -1 ? undefined : token.slice(eq + 1)
      const spec = byName.get(name)
      if (!spec) {
        const known = specs.length > 0 ? specs.map((s) => `--${s.name}`).join(' ') : '(none)'
        throw new CliError(`unknown option --${name} (available: ${known})`, 'unknown_flag')
      }
      if (spec.type === 'boolean') {
        if (inline === undefined || inline === 'true') flags.set(name, true)
        else if (inline === 'false') flags.set(name, false)
        else throw new CliError(`--${name} requires true/false, got "${inline}"`, 'invalid_flag_value')
      } else {
        assignValue(spec, `--${name}`, inline)
      }
    } else if (token.startsWith('-') && !token.startsWith('--') && token.length === 2 && byShort.has(token.slice(1))) {
      const spec = byShort.get(token.slice(1))!
      if (spec.type === 'boolean') flags.set(spec.name, true)
      else assignValue(spec, `-${spec.short}`, undefined)
    } else {
      positionals.push(token)
    }
    i += 1
  }
  for (const spec of specs) {
    if (checkRequired && spec.required && !flags.has(spec.name)) throw new CliError(`missing required option --${spec.name}`, 'missing_required_flag')
  }
  return { positionals, flags, ...(doubleDashIndex !== undefined ? { doubleDashIndex } : {}) }
}

export const booleanPositionalHint = (tokens: readonly string[]): string =>
  tokens.some((t) => t === 'true' || t === 'false')
    ? ' (boolean flags take no separate value; pass --flag or --flag=true|false)'
    : ''

export const flagValue = <T>(flags: Map<string, unknown>, name: string): T | undefined => flags.get(name) as T | undefined
