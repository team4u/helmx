/**
 * Static core CLI command builder driven by `CoreOperationSpec[]` at compile time.
 * Zero network fetch and fault-isolated from dynamic plugin manifests (`actions.ts`).
 */
import {
  buildCoreHttpRequestTarget,
  compileValidator,
  CORE_HTTP_ROUTES,
  formatValidationIssues,
  type CoreHttpRequestTarget,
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
  kebabCase,
  schemaPropertiesOf,
  schemaPropertyNames,
} from '../schema-flags.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  CURRENT_CONVERSATION_FLAG,
  parsePositiveInt,
  printResult,
  readJsonFileOrStdin,
  requirePositional,
  resolveConversationTarget,
} from './shared.js'

export type CoreCliFormatHuman<TInput = Record<string, unknown>, TResult = unknown> = (
  ctx: CommandContext,
  result: TResult,
  input: TInput,
) => void

export type CoreCliFormatResult<TInput = Record<string, unknown>, TResult = unknown> = (
  ctx: CommandContext,
  result: TResult,
  input: TInput,
) => Promise<void | number> | void | number

export type CoreCliValidateInput<TInput = Record<string, unknown>> = (
  input: TInput,
  ctx: CommandContext,
) => Promise<TInput | void> | TInput | void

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

export type CoreCliParsePositionals = (input: Record<string, unknown>, ctx: CommandContext) => void

export interface CoreCliCustomCommandHandler {
  readonly description?: string
  readonly flags?: readonly FlagSpec[]
  readonly positional?: string
  readonly run: (ctx: CommandContext) => Promise<void | number>
}

export interface CommandsFromOperationsOptions<TOps extends readonly CoreOperationSpec[]> {
  readonly formatHuman?: Partial<Record<CoreOperationKey<TOps>, CoreCliFormatHuman>>
  readonly formatResult?: Partial<Record<CoreOperationKey<TOps>, CoreCliFormatResult>>
  readonly validateInput?: Partial<Record<CoreOperationKey<TOps>, CoreCliValidateInput>>
  readonly skipSchemaValidation?: ReadonlySet<CoreOperationKey<TOps>>
  readonly currentTarget?: ReadonlySet<CoreOperationKey<TOps>>
  readonly validateResponse?: Partial<Record<CoreOperationKey<TOps>, CoreCliValidateResponse>>
  readonly buildTarget?: Partial<
    Record<
      CoreOperationKey<TOps>,
      (input: Record<string, unknown>, ctx: CommandContext, target: CoreHttpRequestTarget) => CoreHttpRequestTarget
    >
  >
  readonly onError?: Partial<
    Record<CoreOperationKey<TOps>, (err: unknown, input: Record<string, unknown>, ctx: CommandContext) => unknown>
  >
  readonly timeoutMs?: Partial<
    Record<
      CoreOperationKey<TOps>,
      number | ((input: Record<string, unknown>, ctx: CommandContext) => number | undefined)
    >
  >
  readonly auth?: Partial<Record<CoreOperationKey<TOps>, false | 'optional'>>
  readonly description?: Partial<Record<CoreOperationKey<TOps>, string>>
  readonly positional?: Partial<Record<CoreOperationKey<TOps>, string>>
  readonly flagAliases?: Partial<Record<CoreOperationKey<TOps>, Readonly<Record<string, string>>>>
  readonly omitFlags?: Partial<Record<CoreOperationKey<TOps>, readonly string[]>>
  readonly extraFlags?: Partial<Record<CoreOperationKey<TOps>, readonly FlagSpec[]>>
  /** Empty string clears a schema-derived help hint on that flag; unknown flag names fail at build time. */
  readonly flagHelp?: Partial<Record<CoreOperationKey<TOps>, Readonly<Record<string, string>>>>
  readonly flagOrder?: Partial<Record<CoreOperationKey<TOps>, readonly string[]>>
  readonly coercePositionals?: Partial<
    Record<CoreOperationKey<TOps>, Readonly<Record<string, CoreCliCoercePositional>>>
  >
  readonly parsePositionals?: Partial<Record<CoreOperationKey<TOps>, CoreCliParsePositionals>>
  readonly customHandlers?: Readonly<Record<string, CoreCliCustomCommandHandler>>
  readonly extraCommands?: readonly CommandSpec[]
}

export function schemaFlagsForOperation(
  spec: CoreOperationSpec,
  extraOmitFields: readonly string[] = [],
): FlagSpec[] {
  const omitFields = new Set([...(spec.cli.positional ?? []).map((p) => p.field), ...extraOmitFields])
  return flagsFromSchema(spec.inputSchema, {
    ...(spec.cli.flagAliases !== undefined ? { aliases: spec.cli.flagAliases } : {}),
    omitFields,
  }).flags
}

function formatPositionalSynopsis(
  positionals: readonly CoreOperationPositionalSpec[] | undefined,
): string | undefined {
  if (!positionals?.length) return undefined
  return positionals
    .map((p) => (p.required === true ? `<${p.label ?? p.field}>` : `[${p.label ?? p.field}]`))
    .join(' ')
}

function missingCliPathParam(field: string): never {
  throw new CliError(`missing required path parameter ${field}`, 'missing_id')
}

export function requestCoreRoute<T = unknown>(
  hub: HubClient,
  key: CoreHttpRouteKey,
  input: Readonly<Record<string, unknown>> = {},
  opts?: { readonly timeoutMs?: number; readonly auth?: false | 'optional' },
): Promise<T> {
  const { method, path, body } = buildCoreHttpRequestTarget(CORE_HTTP_ROUTES[key], input, missingCliPathParam)
  return hub.request<T>(method, path, {
    ...(body !== undefined ? { body } : {}),
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts?.auth !== undefined ? { auth: opts.auth } : {}),
  })
}

function resolveFinalFlags(
  spec: CoreOperationSpec,
  schemaFlags: readonly FlagSpec[],
  extraFlags: readonly FlagSpec[],
  helpOverrides: Readonly<Record<string, string>> | undefined,
  order: readonly string[] | undefined,
): { flags: FlagSpec[]; overriddenNames: Set<string> } {
  const byExtra = new Map(extraFlags.map((f) => [f.name, f] as const))
  const overriddenNames = new Set<string>()
  let flags = schemaFlags.map((f) => {
    const ov = byExtra.get(f.name)
    if (ov === undefined) return f
    overriddenNames.add(f.name)
    byExtra.delete(f.name)
    return ov
  })
  flags.push(...byExtra.values())

  const byName = new Map(flags.map((f) => [f.name, f] as const))
  if (helpOverrides !== undefined) {
    for (const name of Object.keys(helpOverrides)) {
      if (!byName.has(name)) {
        const available = [...byName.keys()].join(', ') || '(none)'
        throw new CliError(
          `flagHelp["${spec.key}"].${name} does not match any generated flag (available: ${available})`,
          'command_table_conflict',
        )
      }
    }
    flags = flags.map((f) => {
      const help = helpOverrides[f.name]
      if (help === undefined) return f
      if (help === '') {
        const { help: _dropped, ...rest } = f
        return rest
      }
      return { ...f, help }
    })
  }
  if (order !== undefined) {
    const ordered: FlagSpec[] = []
    const seen = new Set<string>()
    const currentByName = new Map(flags.map((f) => [f.name, f] as const))
    for (const name of order) {
      const flag = currentByName.get(name)
      if (flag === undefined || seen.has(name)) {
        const available = [...currentByName.keys()].join(', ') || '(none)'
        throw new CliError(
          `flagOrder["${spec.key}"] contains unknown or duplicate flag "${name}" (available: ${available})`,
          'command_table_conflict',
        )
      }
      seen.add(name)
      ordered.push(flag)
    }
    for (const flag of flags) if (!seen.has(flag.name)) ordered.push(flag)
    flags = ordered
  }
  return { flags, overriddenNames }
}

function buildStandardCommand(
  spec: CoreOperationSpec,
  options: CommandsFromOperationsOptions<readonly CoreOperationSpec[]>,
): CommandSpec {
  const positionals = spec.cli.positional ?? []
  const isCurrentTarget = options.currentTarget?.has(spec.key) === true
  const omitFields = new Set([...positionals.map((p) => p.field), ...(options.omitFlags?.[spec.key] ?? [])])
  const mergedAliases =
    spec.cli.flagAliases !== undefined || options.flagAliases?.[spec.key] !== undefined
      ? { ...spec.cli.flagAliases, ...options.flagAliases?.[spec.key] }
      : undefined
  const flagOptions = { ...(mergedAliases !== undefined ? { aliases: mergedAliases } : {}), omitFields }
  const { flags: schemaFlags } = flagsFromSchema(spec.inputSchema, flagOptions)
  const propertyNames = schemaPropertyNames(spec.inputSchema, flagOptions)
  const properties = schemaPropertiesOf(spec.inputSchema) ?? {}
  const jsonFileFields = (spec.cli.jsonFileFields ?? []).map((field) => {
    const inlineFlag = spec.cli.flagAliases?.[field] ?? kebabCase(field)
    return { field, inlineFlag, fileFlag: `${inlineFlag}-file` }
  })
  const autoFlags: FlagSpec[] = [
    ...(isCurrentTarget ? [CURRENT_CONVERSATION_FLAG] : []),
    ...jsonFileFields.map(({ field, fileFlag }) => ({
      name: fileFlag,
      type: 'string' as const,
      help: `read JSON value for "${field}" from local file path or "-" for piped stdin`,
    })),
  ]
  const { flags: finalFlags, overriddenNames } = resolveFinalFlags(
    spec,
    schemaFlags,
    [...autoFlags, ...(options.extraFlags?.[spec.key] ?? [])],
    options.flagHelp?.[spec.key],
    options.flagOrder?.[spec.key],
  )
  const positionalSynopsis = options.positional?.[spec.key] ?? formatPositionalSynopsis(spec.cli.positional)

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
        if (overriddenNames.has(flagName)) continue
        const propName = propertyNames.get(flagName)
        if (propName !== undefined) input[propName] = value
      }
      for (const { field, inlineFlag, fileFlag } of jsonFileFields) {
        const fileRaw = ctx.flags.get(fileFlag)
        if (fileRaw === undefined) continue
        if (ctx.flags.has(inlineFlag)) {
          throw new CliError(`--${inlineFlag} and --${fileFlag} are mutually exclusive`, 'conflicting_flags')
        }
        input[field] = await readJsonFileOrStdin(fileFlag, String(fileRaw), ctx)
      }
      const customParse = options.parsePositionals?.[spec.key]
      if (customParse !== undefined) {
        customParse(input, ctx)
      } else {
        const coercers = options.coercePositionals?.[spec.key]
        for (const [index, pos] of positionals.entries()) {
          const raw = ctx.positionals[index]
          const label = pos.label ?? pos.field
          if (raw === undefined) {
            if (pos.required === true && input[pos.field] === undefined) {
              requirePositional(ctx.positionals, index, label, 'missing_id')
            }
            continue
          }
          let coerced: unknown
          if (coercers?.[pos.field] !== undefined) {
            coerced = coercers[pos.field]!(raw, pos, ctx)
          } else if (isCurrentTarget && pos.field === 'conversationId') {
            if (ctx.flags.get('current') === true) {
              throw new CliError('conversation ID and --current are mutually exclusive', 'conflicting_flags')
            }
            coerced = parsePositiveInt(raw, 'conversation ID')
          } else {
            coerced = coercePositionalValue(raw, label, properties[pos.field])
          }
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
      if (isCurrentTarget && input['conversationId'] === undefined) {
        input['conversationId'] = resolveConversationTarget(ctx.flags, undefined, ctx.env)
      }

      const validator = options.validateInput?.[spec.key]
      const validatedInput = validator ? ((await validator(input, ctx)) ?? input) : input
      if (!options.skipSchemaValidation?.has(spec.key)) {
        const schemaValidator = compileValidator(spec.inputSchema)
        if (!schemaValidator.check(validatedInput)) {
          throw new CliError(formatValidationIssues(schemaValidator.errors(validatedInput)), 'invalid_flag_value')
        }
      }
      const rawTarget = buildCoreHttpRequestTarget(spec.http, validatedInput, missingCliPathParam)
      const targetHook = options.buildTarget?.[spec.key]
      const { method, path, body } = targetHook !== undefined ? targetHook(validatedInput, ctx, rawTarget) : rawTarget
      const timeoutOpt = options.timeoutMs?.[spec.key]
      const resolvedTimeout =
        typeof timeoutOpt === 'function' ? timeoutOpt(validatedInput, ctx) : (timeoutOpt ?? spec.cli.timeoutMs)
      const authOpt = options.auth?.[spec.key]
      let result: unknown
      try {
        result = await (await ctx.hub()).request<unknown>(method, path, {
          ...(body !== undefined ? { body } : {}),
          ...(resolvedTimeout !== undefined ? { timeoutMs: resolvedTimeout } : {}),
          ...(authOpt !== undefined ? { auth: authOpt } : {}),
        })
      } catch (err) {
        const onError = options.onError?.[spec.key]
        throw onError !== undefined ? onError(err, validatedInput, ctx) : err
      }

      options.validateResponse?.[spec.key]?.(result, validatedInput, ctx)
      const formatResult = options.formatResult?.[spec.key]
      if (formatResult !== undefined) return await formatResult(ctx, result, validatedInput)
      if (ctx.json) {
        printResult(ctx, result)
        return
      }
      const human = options.formatHuman?.[spec.key]
      if (human !== undefined) human(ctx, result, validatedInput)
      else printResult(ctx, result)
    },
  }
}

export function commandsFromOperations<const TOps extends readonly CoreOperationSpec[]>(
  operations: TOps,
  options: CommandsFromOperationsOptions<TOps> = {},
): CommandSpec[] {
  const commands: CommandSpec[] = []
  const seenShared = new Set<string>()
  const opts = options as unknown as CommandsFromOperationsOptions<readonly CoreOperationSpec[]>
  for (const spec of operations) {
    const cmdPath = spec.cli.command.join(' ')
    const custom = opts.customHandlers?.[cmdPath]
    if (spec.cli.sharedCommand === true) {
      if (seenShared.has(cmdPath)) continue
      seenShared.add(cmdPath)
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
      const derivedPos = custom.positional ?? formatPositionalSynopsis(spec.cli.positional)
      commands.push({
        path: [...spec.cli.command],
        description: custom.description ?? spec.cli.description ?? spec.description,
        ...(derivedFlags.length > 0 ? { flags: derivedFlags } : {}),
        ...(derivedPos !== undefined ? { positional: derivedPos } : {}),
        run: custom.run,
      })
      continue
    }
    commands.push(buildStandardCommand(spec, opts))
  }
  if (options.extraCommands) commands.push(...options.extraCommands)
  return commands
}
