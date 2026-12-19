/**
 * Static core CLI command builder driven by `CoreOperationSpec[]` at compile time.
 * Reuses the shared schema-to-CLI engine in `schema-flags.ts`.
 */
import {
  buildCoreHttpRequestTarget,
  compileValidator,
  CORE_OPERATIONS,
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
  applyFlagProperties,
  applyJsonFileFlags,
  assertMutuallyExclusive,
  coercePositionalValue,
  flagsFromSchema,
  formatPositionalSynopsis,
  jsonFileFlagSpecsOf,
  kebabCase,
  schemaPropertiesOf,
  schemaPropertyNames,
} from '../schema-flags.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  assertResponseSchema,
  CURRENT_CONVERSATION_FLAG,
  parsePositiveInt,
  printResult,
  readJsonFileOrStdin,
  requirePositional,
  resolveConversationTarget,
} from './shared.js'

export type CoreCliFormatHuman<TInput = Record<string, unknown>, TResult = unknown> = (ctx: CommandContext, result: TResult, input: TInput) => void
export type CoreCliFormatResult<TInput = Record<string, unknown>, TResult = unknown> = (ctx: CommandContext, result: TResult, input: TInput) => Promise<void | number> | void | number
export type CoreCliValidateInput<TInput = Record<string, unknown>> = (input: TInput, ctx: CommandContext) => Promise<TInput | void> | TInput | void
export type CoreCliValidateResponse<TResult = unknown, TInput = Record<string, unknown>> = (result: TResult, input: TInput, ctx: CommandContext) => void
export type CoreCliCoercePositional = (raw: string, pos: CoreOperationPositionalSpec, ctx: CommandContext) => unknown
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
  readonly mutuallyExclusive?: Partial<Record<CoreOperationKey<TOps>, readonly (readonly [string, string])[]>>
  readonly skipSchemaValidation?: ReadonlySet<CoreOperationKey<TOps>>
  readonly currentTarget?: ReadonlySet<CoreOperationKey<TOps>>
  readonly validateResponse?: Partial<Record<CoreOperationKey<TOps>, CoreCliValidateResponse | string>>
  readonly onError?: Partial<Record<CoreOperationKey<TOps>, (err: unknown, input: Record<string, unknown>, ctx: CommandContext) => unknown>>
  readonly auth?: Partial<Record<CoreOperationKey<TOps>, false | 'optional'>>
  readonly description?: Partial<Record<CoreOperationKey<TOps>, string>>
  readonly positional?: Partial<Record<CoreOperationKey<TOps>, string>>
  readonly flagAliases?: Partial<Record<CoreOperationKey<TOps>, Readonly<Record<string, string>>>>
  readonly omitFlags?: Partial<Record<CoreOperationKey<TOps>, readonly string[]>>
  readonly extraFlags?: Partial<Record<CoreOperationKey<TOps>, readonly FlagSpec[]>>
  readonly flagHelp?: Partial<Record<CoreOperationKey<TOps>, Readonly<Record<string, string>>>>
  readonly flagOrder?: Partial<Record<CoreOperationKey<TOps>, readonly string[]>>
  readonly coercePositionals?: Partial<Record<CoreOperationKey<TOps>, Readonly<Record<string, CoreCliCoercePositional>>>>
  readonly parsePositionals?: Partial<Record<CoreOperationKey<TOps>, CoreCliParsePositionals>>
  readonly customHandlers?: Readonly<Record<string, CoreCliCustomCommandHandler>>
  readonly extraCommands?: readonly CommandSpec[]
}

export function schemaFlagsForOperation(spec: CoreOperationSpec, extraOmitFields: readonly string[] = []): FlagSpec[] {
  const omitFields = new Set([...(spec.cli.positional ?? []).map((p) => p.field), ...extraOmitFields])
  return flagsFromSchema(spec.inputSchema, { ...(spec.cli.flagAliases ? { aliases: spec.cli.flagAliases } : {}), omitFields }).flags
}

const missingCliPathParam = (field: string): never => {
  throw new CliError(`missing required path parameter ${field}`, 'missing_id')
}

function shouldWait(spec: CoreOperationSpec, input: Readonly<Record<string, unknown>>): boolean {
  return spec.cli.waitForReply === true && input.wait === true
}

function requestTarget(spec: CoreOperationSpec, input: Readonly<Record<string, unknown>>): CoreHttpRequestTarget {
  return buildCoreHttpRequestTarget(
    { ...spec.http, ...spec.cli.http },
    spec.cli.waitForReply ? { ...input, wait: shouldWait(spec, input) ? 1 : undefined } : input,
    missingCliPathParam,
  )
}

export function requestCoreRoute<T = unknown>(
  hub: HubClient,
  key: CoreHttpRouteKey,
  input: Readonly<Record<string, unknown>> = {},
  opts?: { readonly timeoutMs?: number; readonly auth?: false | 'optional' },
): Promise<T> {
  const spec = CORE_OPERATIONS.find((operation) => operation.key === key)!
  const { method, path, body } = requestTarget(spec, input)
  return hub.request<T>(method, path, { body, ...opts })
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
    if (!ov) return f
    overriddenNames.add(f.name)
    byExtra.delete(f.name)
    return ov
  })
  flags.push(...byExtra.values())

  if (helpOverrides !== undefined) {
    const byName = new Map(flags.map((f) => [f.name, f] as const))
    for (const name of Object.keys(helpOverrides)) {
      if (!byName.has(name)) {
        throw new CliError(`flagHelp["${spec.key}"].${name} does not match any generated flag (available: ${[...byName.keys()].join(', ') || '(none)'})`, 'command_table_conflict')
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
    const byName = new Map(flags.map((f) => [f.name, f] as const))
    const seen = new Set<string>()
    const ordered: FlagSpec[] = []
    for (const name of order) {
      const flag = byName.get(name)
      if (!flag || seen.has(name)) {
        throw new CliError(`flagOrder["${spec.key}"] contains unknown or duplicate flag "${name}" (available: ${[...byName.keys()].join(', ') || '(none)'})`, 'command_table_conflict')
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
  const mergedAliases = spec.cli.flagAliases || options.flagAliases?.[spec.key]
    ? { ...spec.cli.flagAliases, ...options.flagAliases?.[spec.key] }
    : undefined
  const flagOptions = { ...(mergedAliases ? { aliases: mergedAliases } : {}), omitFields }
  const { flags: schemaFlags } = flagsFromSchema(spec.inputSchema, flagOptions)
  const propertyNames = schemaPropertyNames(spec.inputSchema, flagOptions)
  const properties = schemaPropertiesOf(spec.inputSchema) ?? {}
  const jsonFileBindings = (spec.cli.jsonFileFields ?? []).map((field) => {
    const inlineFlag = spec.cli.flagAliases?.[field] ?? kebabCase(field)
    return { field, inlineFlag, fileFlag: `${inlineFlag}-file` }
  })
  const autoFlags: FlagSpec[] = [
    ...(isCurrentTarget ? [CURRENT_CONVERSATION_FLAG] : []),
    ...jsonFileFlagSpecsOf(jsonFileBindings),
  ]
  const { flags: finalFlags, overriddenNames } = resolveFinalFlags(
    spec,
    schemaFlags,
    [...autoFlags, ...(options.extraFlags?.[spec.key] ?? [])],
    options.flagHelp?.[spec.key],
    options.flagOrder?.[spec.key],
  )
  const positionalSynopsis = options.positional?.[spec.key] ?? formatPositionalSynopsis(spec.cli.positional)
  const exclusivePairs = options.mutuallyExclusive?.[spec.key]
  const schemaValidator = options.skipSchemaValidation?.has(spec.key) ? undefined : compileValidator(spec.inputSchema)

  return {
    path: [...spec.cli.command],
    description: options.description?.[spec.key] ?? `${spec.cli.description ?? spec.description} (${spec.http.method} ${spec.http.path})`,
    ...(finalFlags.length > 0 ? { flags: finalFlags } : {}),
    ...(positionalSynopsis !== undefined ? { positional: positionalSynopsis } : {}),
    async run(ctx: CommandContext) {
      if (exclusivePairs) assertMutuallyExclusive(ctx.flags, exclusivePairs)
      const input: Record<string, unknown> = {}
      applyFlagProperties(ctx.flags, propertyNames, input, overriddenNames)
      await applyJsonFileFlags(ctx.flags, input, jsonFileBindings, (flagName, rawPath) => readJsonFileOrStdin(flagName, rawPath, ctx))
      const customParse = options.parsePositionals?.[spec.key]
      if (customParse) {
        customParse(input, ctx)
      } else {
        const coercers = options.coercePositionals?.[spec.key]
        for (const [index, pos] of positionals.entries()) {
          const raw = ctx.positionals[index]
          const label = pos.label ?? pos.field
          if (raw === undefined) {
            if (pos.required === true && input[pos.field] === undefined) requirePositional(ctx.positionals, index, label, 'missing_id')
            continue
          }
          let coerced: unknown
          const coerce = coercers?.[pos.field]
          if (coerce !== undefined) coerced = coerce(raw, pos, ctx)
          else if (isCurrentTarget && pos.field === 'conversationId') {
            if (ctx.flags.get('current') === true) throw new CliError('conversation ID and --current are mutually exclusive', 'conflicting_flags')
            coerced = parsePositiveInt(raw, 'conversation ID')
          } else {
            coerced = coercePositionalValue(raw, label, properties[pos.field])
          }
          if (input[pos.field] !== undefined) {
            throw new CliError(`field "${pos.field}" specified by both flag and positional <${label}>: provide only one`, 'conflicting_positional')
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
      if (schemaValidator !== undefined && !schemaValidator.check(validatedInput)) {
        throw new CliError(formatValidationIssues(schemaValidator.errors(validatedInput)), 'invalid_flag_value')
      }
      const { method, path, body } = requestTarget(spec, validatedInput)
      let result: unknown
      try {
        result = await (await ctx.hub()).request(method, path, {
          body,
          timeoutMs: shouldWait(spec, validatedInput) ? 0 : spec.cli.timeoutMs,
          auth: options.auth?.[spec.key],
        })
      } catch (err) {
        const onError = options.onError?.[spec.key]
        throw onError ? onError(err, validatedInput, ctx) : err
      }

      const respCheck = options.validateResponse?.[spec.key]
      if (typeof respCheck === 'string') assertResponseSchema(spec.outputSchema, result, respCheck)
      else respCheck?.(result, validatedInput, ctx)

      const formatResult = options.formatResult?.[spec.key]
      if (formatResult) return await formatResult(ctx, result, validatedInput)
      if (ctx.json) return printResult(ctx, result)
      const human = options.formatHuman?.[spec.key]
      if (human) human(ctx, result, validatedInput)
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
    const shared = spec.cli.sharedCommand === true
    if (shared) {
      if (seenShared.has(cmdPath)) continue
      seenShared.add(cmdPath)
      if (!custom) throw new CliError(`shared core CLI command "helmx ${cmdPath}" requires an entry in customHandlers`, 'command_table_conflict')
    }
    if (!custom) {
      commands.push(buildStandardCommand(spec, opts))
      continue
    }
    const flags = custom.flags ?? (shared ? undefined : schemaFlagsForOperation(spec))
    const positional = custom.positional ?? (shared ? undefined : formatPositionalSynopsis(spec.cli.positional))
    commands.push({
      path: [...spec.cli.command],
      description: custom.description ?? spec.cli.description ?? spec.description,
      ...(flags !== undefined && (shared || flags.length > 0) ? { flags } : {}),
      ...(positional !== undefined ? { positional } : {}),
      run: custom.run,
    })
  }
  if (options.extraCommands) commands.push(...options.extraCommands)
  return commands
}
