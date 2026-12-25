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
  compileInputFlags,
  assertMutuallyExclusive,
  coercePositionalValue,
  flagsFromSchema,
  formatPositionalSynopsis,
} from '../schema-flags.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  assertResponseSchema,
  CURRENT_CONVERSATION_FLAG,
  parsePositiveInt,
  printResult,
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
  return flagsFromSchema(spec.inputSchema, { aliases: spec.cli.flagAliases, omitFields }).flags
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
  const flags = new Map(schemaFlags.map(flag => [flag.name, flag]))
  const overriddenNames = new Set<string>()
  for (const flag of extraFlags) {
    if (flags.has(flag.name)) overriddenNames.add(flag.name)
    flags.set(flag.name, flag)
  }
  const available = () => [...flags.keys()].join(', ') || '(none)'
  for (const [name, help] of Object.entries(helpOverrides ?? {})) {
    const flag = flags.get(name)
    if (!flag) throw new CliError(`flagHelp["${spec.key}"].${name} does not match any generated flag (available: ${available()})`, 'command_table_conflict')
    const { help: _previous, ...rest } = flag
    if (help !== undefined) flags.set(name, help === '' ? rest : { ...rest, help })
  }
  const ordered = new Map<string, FlagSpec>()
  for (const name of order ?? []) {
    const flag = flags.get(name)
    if (!flag || ordered.has(name)) {
      throw new CliError(`flagOrder["${spec.key}"] contains unknown or duplicate flag "${name}" (available: ${available()})`, 'command_table_conflict')
    }
    ordered.set(name, flag)
  }
  for (const [name, flag] of flags) ordered.set(name, flag)
  return { flags: [...ordered.values()], overriddenNames }
}

function buildStandardCommand(
  spec: CoreOperationSpec,
  options: CommandsFromOperationsOptions<readonly CoreOperationSpec[]>,
): CommandSpec {
  const positionals = spec.cli.positional ?? []
  const isCurrentTarget = options.currentTarget?.has(spec.key) === true
  const omitFields = new Set([...positionals.map((p) => p.field), ...(options.omitFlags?.[spec.key] ?? [])])
  const bindings = compileInputFlags(spec.inputSchema, spec.cli.jsonFileFields, {
    aliases: { ...spec.cli.flagAliases, ...options.flagAliases?.[spec.key] }, omitFields,
  })
  const { flags: finalFlags, overriddenNames } = resolveFinalFlags(
    spec, bindings.flags,
    [...(isCurrentTarget ? [CURRENT_CONVERSATION_FLAG] : []), ...bindings.fileFlags, ...(options.extraFlags?.[spec.key] ?? [])],
    options.flagHelp?.[spec.key], options.flagOrder?.[spec.key],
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
      await bindings.apply(ctx, input, overriddenNames)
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
            coerced = coercePositionalValue(raw, label, bindings.properties[pos.field])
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
