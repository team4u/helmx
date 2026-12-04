/** Command-level argument parser: strictly driven by a flag spec table; rejects unknown flags. */
import { CliError } from './errors.js'

export type FlagType = 'string' | 'number' | 'boolean' | 'json'

export interface FlagSpec {
  /** Flag name in kebab-case, e.g. 'expected-state-seq'. */
  name: string
  /** Optional single-character short alias (e.g. 'd' for `-d`). */
  short?: string
  type: FlagType
  required?: boolean
  /** Repeatable flag: collects each occurrence as a string into a final string[] (e.g. --set/--field). */
  repeated?: boolean
  help?: string
}

export interface ParsedArgs {
  positionals: string[]
  /** Index in `positionals` where an explicit `--` option terminator appeared (`undefined` if no `--` was present). */
  doubleDashIndex?: number
  /** Flag name (without `--`) -> value coerced per spec; bare boolean flags default to true; repeated flags produce string[]. */
  flags: Map<string, unknown>
}

/**
 * Strict decimal number literal shared by numeric flags and schema-typed positionals: plain integers/decimals only
 * (no hex, exponent, `Infinity`, or empty string). An empty or non-decimal token must fail explicitly — `''` is never `0`.
 */
const STRICT_DECIMAL_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
const LONG_FLAG_TOKEN_RE = /^--[A-Za-z0-9][A-Za-z0-9_-]*(?:=.*)?$/

/** True when a token is the `--` option terminator or a single-line `--flag[=val]` token (not Markdown `---` frontmatter). */
function isFlagLikeToken(token: string): boolean {
  return token === '--' || LONG_FLAG_TOKEN_RE.test(token)
}

/** Parse `raw` as a strict decimal number for `label` (a flag or positional); anything else is an explicit `invalid_flag_value`. */
export function parseStrictDecimalNumber(raw: string, label: string): number {
  const trimmed = raw.trim()
  if (!STRICT_DECIMAL_NUMBER_RE.test(trimmed)) {
    throw new CliError(`${label} requires a number, got "${raw}"`, 'invalid_flag_value')
  }
  const n = Number(trimmed)
  if (!Number.isFinite(n)) {
    throw new CliError(`${label} requires a number, got "${raw}"`, 'invalid_flag_value')
  }
  return n
}

function coerce(spec: FlagSpec, raw: string): unknown {
  switch (spec.type) {
    case 'string':
      return raw
    case 'number':
      return parseStrictDecimalNumber(raw, `--${spec.name}`)
    case 'json':
      try {
        return JSON.parse(raw)
      } catch (err) {
        throw new CliError(
          `--${spec.name} requires valid JSON: ${err instanceof Error ? err.message : String(err)}`,
          'invalid_flag_value',
        )
      }
  }
}

/**
 * Parse a command's argv (excluding global --json/--help already stripped by the dispatcher).
 * Supports `--flag value`, `--flag=value`, and treating everything after `--` as positional arguments.
 */
export function parseFlags(specs: readonly FlagSpec[], argv: readonly string[]): ParsedArgs {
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
      if (next === undefined || isFlagLikeToken(next)) {
        throw new CliError(`${label} is missing a value`, 'missing_value')
      }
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
    if (spec.required && !flags.has(spec.name)) {
      throw new CliError(`missing required option --${spec.name}`, 'missing_required_flag')
    }
  }
  return { positionals, flags, ...(doubleDashIndex !== undefined ? { doubleDashIndex } : {}) }
}

/** Diagnostic hint appended when unexpected positionals contain bare `true`/`false` (likely mistaken for `--flag true`). */
export function booleanPositionalHint(tokens: readonly string[]): string {
  return tokens.some((t) => t === 'true' || t === 'false')
    ? ' (boolean flags take no separate value; pass --flag or --flag=true|false)'
    : ''
}

/** Read a typed flag value (type safety guaranteed by the flag spec table). */
export function flagValue<T>(flags: Map<string, unknown>, name: string): T | undefined {
  return flags.get(name) as T | undefined
}
