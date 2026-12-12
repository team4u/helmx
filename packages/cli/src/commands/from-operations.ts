/**
 * Generic static core CLI command builder driven by `CoreOperationSpec[]` at compile time.
 *
 * Zero network fetch and 100% fault-isolated from dynamic plugin manifests (`actions.ts`):
 * supports `flagAliases`, `positional` (with optional custom coercion hooks), `timeoutMs`,
 * REST `:param` + query (with alias mapping) interpolation, `--json` raw passthrough,
 * optional `formatHuman` hooks, deduplicated `extraFlags` overrides, help-only `flagHelp`
 * overrides, and `customHandlers` for composite commands (e.g. `nodes upgrade`).
 */
import {
  buildCoreHttpRequestTarget,
  compileValidator,
  CORE_HTTP_ROUTES,
  formatValidationIssues,
  type CoreHttpRouteKey,
  type CoreOperationKey,
  type CoreOperationPositionalSpec,
  type CoreOperationSpec,
} from '@helmx/protocol'
import type { FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import type { HubClient } from '../hub-client.js'
import {
  coercePositionalValue,
  flagsFromSchema,
  schemaPropertiesOf,
  schemaPropertyNames,
} from '../schema-flags.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { assertNoExtraPositionals, printResult, requirePositional } from './shared.js'

export type CoreCliFormatHuman<TInput = Record<string, unknown>, TResult = unknown> = (
  ctx: CommandContext,
  result: TResult,
  input: TInput,
) => void

export type CoreCliValidateInput<TInput = Record<string, unknown>> = (
  input: TInput,
  ctx: CommandContext,
) => TInput | void

export type CoreCliValidateResponse<TResult = unknown, TInput = Record<string, unknown>> = (
  result: TResult,
  input: TInput,
  ctx: CommandContext,
) => void

export type CoreCliCoercePositional = (
  raw: string,
  pos: CoreOperationPositionalSpec,
  ctx: CommandContext,
) => unknown

export type CoreCliParsePositionals = (
  input: Record<string, unknown>,
  ctx: CommandContext,
) => void

export interface CoreCliCustomCommandHandler {
  readonly description?: string
  readonly flags?: readonly FlagSpec[]
  readonly positional?: string
  readonly run: (ctx: CommandContext) => Promise<void | number>
}

export interface CommandsFromOperationsOptions<TOps extends readonly CoreOperationSpec[]> {
  /** Optional human-mode renderers keyed by `spec.key` (defaults to `printResult`). */
  readonly formatHuman?: Partial<Record<CoreOperationKey<TOps>, CoreCliFormatHuman>>
  /** Optional client-side validation/normalization before HTTP request, keyed by `spec.key`. */
  readonly validateInput?: Partial<Record<CoreOperationKey<TOps>, CoreCliValidateInput>>
  /** Operations that opt out of automatic `spec.inputSchema` pre-validation before HTTP requests. */
  readonly skipSchemaValidation?: ReadonlySet<CoreOperationKey<TOps>>
  /** Optional HTTP response shape check after request, keyed by `spec.key`. */
  readonly validateResponse?: Partial<Record<CoreOperationKey<TOps>, CoreCliValidateResponse>>
  /** Optional CLI-local help description override keyed by `spec.key` (replaces default protocol description + HTTP suffix). */
  readonly description?: Partial<Record<CoreOperationKey<TOps>, string>>
  /** Optional extra CLI flags appended to or overriding schema-derived flags, keyed by `spec.key`. */
  readonly extraFlags?: Partial<Record<CoreOperationKey<TOps>, readonly FlagSpec[]>>
  /**
   * Optional help-text overrides for generated flags keyed by `spec.key` -> flag name. Unlike `extraFlags`, the
   * flag stays schema-derived (type, auto-collection and alias mapping untouched); unknown flag names fail at build time.
   */
  readonly flagHelp?: Partial<Record<CoreOperationKey<TOps>, Readonly<Record<string, string>>>>
  /**
   * Optional flag display order keyed by `spec.key` (flag names without leading `--`).
   * Listed flags appear first in the given order; unknown or duplicate names fail at build time.
   */
  readonly flagOrder?: Partial<Record<CoreOperationKey<TOps>, readonly string[]>>
  /** Optional per-operation positional coercion overrides keyed by `spec.key` -> `pos.field`. */
  readonly coercePositionals?: Partial<
    Record<CoreOperationKey<TOps>, Readonly<Record<string, CoreCliCoercePositional>>>
  >
  /** Optional custom positional collector (e.g. joining multi-token `<query>`), replacing default positional binding. */
  readonly parsePositionals?: Partial<Record<CoreOperationKey<TOps>, CoreCliParsePositionals>>
  /** Custom composite command handlers keyed by joined CLI command path (e.g. `'nodes upgrade'`). */
  readonly customHandlers?: Readonly<Record<string, CoreCliCustomCommandHandler>>
  /** Non-JSON / standalone domain commands appended cleanly alongside generated operations. */
  readonly extraCommands?: readonly CommandSpec[]
}

/**
 * Derive non-positional CLI flags for a single `CoreOperationSpec` using shared `schema-flags.ts` rules
 * (`flagAliases` + omitting positional-bound fields). Useful when composite `customHandlers`
 * extend schema-derived flags with CLI-only options like `--check` or `--current`.
 */
export function schemaFlagsForOperation(
  spec: CoreOperationSpec,
  extraOmitFields: readonly string[] = [],
): FlagSpec[] {
  const omitFields = new Set<string>([
    ...(spec.cli.positional ?? []).map((p) => p.field),
    ...extraOmitFields,
  ])
  return flagsFromSchema(spec.inputSchema, {
    ...(spec.cli.flagAliases !== undefined ? { aliases: spec.cli.flagAliases } : {}),
    omitFields,
  }).flags
}

function formatPositionalSynopsis(
  positionals: readonly CoreOperationPositionalSpec[] | undefined,
): string | undefined {
  if (!positionals || positionals.length === 0) return undefined
  return positionals
    .map((p) => {
      const label = p.label ?? p.field
      return p.required === true ? `<${label}>` : `[${label}]`
    })
    .join(' ')
}

function missingCliPathParam(field: string): never {
  throw new CliError(`missing required path parameter ${field}`, 'missing_id')
}

/**
 * Send a Core HTTP route request built from `CORE_HTTP_ROUTES[key]` (shared protocol target builder),
 * eliminating hand-coded `/api/...` paths and `URLSearchParams` in composite `customHandlers`.
 */
export function requestCoreRoute<T = unknown>(
  hub: HubClient,
  key: CoreHttpRouteKey,
  input: Readonly<Record<string, unknown>> = {},
  opts?: { readonly timeoutMs?: number },
): Promise<T> {
  const { method, path, body } = buildCoreHttpRequestTarget(CORE_HTTP_ROUTES[key], input, missingCliPathParam)
  return hub.request<T>(method, path, {
    ...(body !== undefined ? { body } : {}),
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  })
}

function mergeFlagsWithOverrides(
  schemaFlags: readonly FlagSpec[],
  extraFlags: readonly FlagSpec[],
): { flags: FlagSpec[]; overriddenNames: Set<string> } {
  if (extraFlags.length === 0) {
    return { flags: [...schemaFlags], overriddenNames: new Set() }
  }
  const byName = new Map(extraFlags.map((f) => [f.name, f] as const))
  const overriddenNames = new Set<string>()
  const merged: FlagSpec[] = schemaFlags.map((flag) => {
    const override = byName.get(flag.name)
    if (override !== undefined) {
      overriddenNames.add(flag.name)
      byName.delete(flag.name)
      return override
    }
    return flag
  })
  for (const flag of byName.values()) {
    merged.push(flag)
  }
  return { flags: merged, overriddenNames }
}

/** Replace help text on merged flags by name; a help override for a non-existent flag is a build-time contract error. */
function applyFlagHelpOverrides(
  spec: CoreOperationSpec,
  flags: FlagSpec[],
  helpOverrides: Readonly<Record<string, string>> | undefined,
): FlagSpec[] {
  if (helpOverrides === undefined) return flags
  const byName = new Set(flags.map((flag) => flag.name))
  for (const name of Object.keys(helpOverrides)) {
    if (!byName.has(name)) {
      throw new CliError(
        `flagHelp["${spec.key}"].${name} does not match any generated flag (available: ${[...byName].join(', ') || '(none)'})`,
        'command_table_conflict',
      )
    }
  }
  return flags.map((flag) => {
    const help = helpOverrides[flag.name]
    return help === undefined ? flag : { ...flag, help }
  })
}

/** Reorder merged flags into a stable CLI help order; unknown or duplicate names are a build-time contract error. */
function applyFlagOrder(
  spec: CoreOperationSpec,
  flags: FlagSpec[],
  order: readonly string[] | undefined,
): FlagSpec[] {
  if (order === undefined) return flags
  const byName = new Map(flags.map((flag) => [flag.name, flag] as const))
  const ordered: FlagSpec[] = []
  const seen = new Set<string>()
  for (const name of order) {
    const flag = byName.get(name)
    if (flag === undefined || seen.has(name)) {
      throw new CliError(
        `flagOrder["${spec.key}"] contains unknown or duplicate flag "${name}" (available: ${[...byName.keys()].join(', ') || '(none)'})`,
        'command_table_conflict',
      )
    }
    seen.add(name)
    ordered.push(flag)
  }
  for (const flag of flags) {
    if (!seen.has(flag.name)) ordered.push(flag)
  }
  return ordered
}

function buildStandardCommand(
  spec: CoreOperationSpec,
  options: CommandsFromOperationsOptions<readonly CoreOperationSpec[]>,
): CommandSpec {
  const positionals = spec.cli.positional ?? []
  const omitFields = new Set(positionals.map((p) => p.field))
  const flagOptions = {
    ...(spec.cli.flagAliases !== undefined ? { aliases: spec.cli.flagAliases } : {}),
    omitFields,
  }
  const { flags: schemaFlags } = flagsFromSchema(spec.inputSchema, flagOptions)
  const propertyNames = schemaPropertyNames(spec.inputSchema, flagOptions)
  const properties = schemaPropertiesOf(spec.inputSchema) ?? {}
  const extraFlags = options.extraFlags?.[spec.key] ?? []
  const { flags, overriddenNames } = mergeFlagsWithOverrides(schemaFlags, extraFlags)
  const finalFlags = applyFlagOrder(
    spec,
    applyFlagHelpOverrides(spec, flags, options.flagHelp?.[spec.key]),
    options.flagOrder?.[spec.key],
  )
  const positionalSynopsis = formatPositionalSynopsis(spec.cli.positional)

  return {
    path: [...spec.cli.command],
    description:
      options.description?.[spec.key] ??
      `${spec.cli.description ?? spec.description} (${spec.http.method} ${spec.http.path})`,
    ...(finalFlags.length > 0 ? { flags: finalFlags } : {}),
    ...(positionalSynopsis !== undefined ? { positional: positionalSynopsis } : {}),
    async run(ctx: CommandContext) {
      const input: Record<string, unknown> = {}
      for (const [flagName, value] of ctx.flags) {
        // Overridden flags (e.g. changing array flag from JSON to CSV string) are converted explicitly by validateInput.
        if (overriddenNames.has(flagName)) continue
        const propName = propertyNames.get(flagName)
        if (propName !== undefined) {
          input[propName] = value
        }
      }
      const customParsePositionals = options.parsePositionals?.[spec.key]
      if (customParsePositionals !== undefined) {
        customParsePositionals(input, ctx)
      } else {
        const positionalCoercers = options.coercePositionals?.[spec.key]
        for (const [index, pos] of positionals.entries()) {
          const raw = ctx.positionals[index]
          const label = pos.label ?? pos.field
          if (raw === undefined) {
            if (pos.required === true && input[pos.field] === undefined) {
              requirePositional(ctx.positionals, index, label, 'missing_id')
            }
            continue
          }
          const customCoerce = positionalCoercers?.[pos.field]
          const coerced = customCoerce
            ? customCoerce(raw, pos, ctx)
            : coercePositionalValue(raw, label, properties[pos.field])
          if (input[pos.field] !== undefined) {
            throw new CliError(
              `field "${pos.field}" specified by both flag and positional <${label}>: provide only one`,
              'conflicting_positional',
            )
          }
          input[pos.field] = coerced
        }
        assertNoExtraPositionals(ctx.positionals, positionals.length)
      }

      const validator = options.validateInput?.[spec.key]
      const validatedInput = validator ? (validator(input, ctx) ?? input) : input
      if (!options.skipSchemaValidation?.has(spec.key)) {
        const schemaValidator = compileValidator(spec.inputSchema)
        if (!schemaValidator.check(validatedInput)) {
          throw new CliError(
            formatValidationIssues(schemaValidator.errors(validatedInput)),
            'invalid_flag_value',
          )
        }
      }
      const { method, path, body } = buildCoreHttpRequestTarget(spec.http, validatedInput, missingCliPathParam)
      const hub = await ctx.hub()
      const result = await hub.request<unknown>(method, path, {
        ...(body !== undefined ? { body } : {}),
        ...(spec.cli.timeoutMs !== undefined ? { timeoutMs: spec.cli.timeoutMs } : {}),
      })

      options.validateResponse?.[spec.key]?.(result, validatedInput, ctx)
      if (ctx.json) {
        printResult(ctx, result)
        return
      }
      const human = options.formatHuman?.[spec.key]
      if (human !== undefined) {
        human(ctx, result, validatedInput)
      } else {
        printResult(ctx, result)
      }
    },
  }
}

/**
 * Compile static CLI `CommandSpec[]` directly from `CoreOperationSpec[]`.
 * Operations marking `cli.sharedCommand: true` coalesce onto a single entry from `customHandlers`.
 */
export function commandsFromOperations<const TOps extends readonly CoreOperationSpec[]>(
  operations: TOps,
  options: CommandsFromOperationsOptions<TOps> = {},
): CommandSpec[] {
  const commands: CommandSpec[] = []
  const seenSharedCommands = new Set<string>()
  const opts = options as unknown as CommandsFromOperationsOptions<readonly CoreOperationSpec[]>

  for (const spec of operations) {
    const cmdPath = spec.cli.command.join(' ')
    const custom = opts.customHandlers?.[cmdPath]

    if (spec.cli.sharedCommand === true) {
      if (seenSharedCommands.has(cmdPath)) continue
      seenSharedCommands.add(cmdPath)
      if (custom === undefined) {
        throw new CliError(
          `shared core CLI command "helmx ${cmdPath}" requires an entry in customHandlers`,
          'command_table_conflict',
        )
      }
      commands.push({
        path: [...spec.cli.command],
        description: custom.description ?? spec.cli.description ?? spec.description,
        ...(custom.flags !== undefined ? { flags: custom.flags } : {}),
        ...(custom.positional !== undefined ? { positional: custom.positional } : {}),
        run: custom.run,
      })
      continue
    }

    if (custom !== undefined) {
      const derivedFlags = custom.flags ?? schemaFlagsForOperation(spec)
      const derivedPositional = custom.positional ?? formatPositionalSynopsis(spec.cli.positional)
      commands.push({
        path: [...spec.cli.command],
        description: custom.description ?? spec.cli.description ?? spec.description,
        ...(derivedFlags.length > 0 ? { flags: derivedFlags } : {}),
        ...(derivedPositional !== undefined ? { positional: derivedPositional } : {}),
        run: custom.run,
      })
      continue
    }

    commands.push(buildStandardCommand(spec, opts))
  }

  if (options.extraCommands) {
    commands.push(...options.extraCommands)
  }

  return commands
}
