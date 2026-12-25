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
  type CoreRpcOutput,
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

type Input = Record<string, unknown>
type InputHook = (input: Input, ctx: CommandContext) => Input | void | Promise<Input | void>

interface CommandOptions<Result> {
  readonly description?: string
  readonly positional?: string
  readonly flagAliases?: Readonly<Record<string, string>>
  readonly omitFlags?: readonly string[]
  readonly extraFlags?: readonly FlagSpec[]
  readonly flagHelp?: Readonly<Record<string, string>>
  readonly flagOrder?: readonly string[]
  readonly mutuallyExclusive?: readonly (readonly [string, string])[]
  readonly skipSchemaValidation?: boolean
  readonly auth?: false | 'optional'
  readonly coercePositionals?: Readonly<Record<string, (raw: string, pos: CoreOperationPositionalSpec, ctx: CommandContext) => unknown>>
  readonly parsePositionals?: (input: Input, ctx: CommandContext) => void
  readonly validateInput?: InputHook
  readonly validateResponse?: string | ((result: unknown, input: Input, ctx: CommandContext) => void)
  readonly onError?: (err: unknown, input: Input, ctx: CommandContext) => unknown
  readonly formatHuman?: (ctx: CommandContext, result: Result, input: Input) => void
  readonly formatResult?: (ctx: CommandContext, result: Result, input: Input) => Promise<void | number> | void | number
}

type CustomCommand = Pick<CommandSpec, 'run'> & Partial<Omit<CommandSpec, 'path' | 'run'>>
export type CommandsFromOperationsOptions<TOps extends readonly CoreOperationSpec[]> =
  { [K in CoreOperationKey<TOps>]?: CommandOptions<K extends CoreHttpRouteKey ? CoreRpcOutput<K> : unknown> } & {
    readonly customHandlers?: Readonly<Record<string, CustomCommand>>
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

function buildStandardCommand<Result>(
  spec: CoreOperationSpec,
  options: CommandOptions<Result> = {},
): CommandSpec {
  const positionals = spec.cli.positional ?? []
  const isCurrentTarget = positionals.length === 1 && positionals[0]?.field === 'conversationId' && !positionals[0].required
  const omitFields = new Set([...positionals.map((p) => p.field), ...(options.omitFlags ?? [])])
  const bindings = compileInputFlags(spec.inputSchema, spec.cli.jsonFileFields, {
    aliases: { ...spec.cli.flagAliases, ...options.flagAliases }, omitFields,
  })
  const { flags: finalFlags, overriddenNames } = resolveFinalFlags(
    spec, bindings.flags,
    [...(isCurrentTarget ? [CURRENT_CONVERSATION_FLAG] : []), ...bindings.fileFlags, ...(options.extraFlags ?? [])],
    options.flagHelp, options.flagOrder,
  )
  const positionalSynopsis = options.positional ?? formatPositionalSynopsis(spec.cli.positional)
  const exclusivePairs = options.mutuallyExclusive
  const schemaValidator = options.skipSchemaValidation ? undefined : compileValidator(spec.inputSchema)

  return {
    path: [...spec.cli.command],
    description: options.description ?? `${spec.cli.description ?? spec.description} (${spec.http.method} ${spec.http.path})`,
    ...(finalFlags.length > 0 ? { flags: finalFlags } : {}),
    ...(positionalSynopsis !== undefined ? { positional: positionalSynopsis } : {}),
    async run(ctx: CommandContext) {
      if (exclusivePairs) assertMutuallyExclusive(ctx.flags, exclusivePairs)
      const input: Record<string, unknown> = {}
      await bindings.apply(ctx, input, overriddenNames)
      const customParse = options.parsePositionals
      if (customParse) {
        customParse(input, ctx)
      } else {
        const coercers = options.coercePositionals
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

      const validatedInput = (await options.validateInput?.(input, ctx)) ?? input
      if (schemaValidator !== undefined && !schemaValidator.check(validatedInput)) {
        throw new CliError(formatValidationIssues(schemaValidator.errors(validatedInput)), 'invalid_flag_value')
      }
      const { method, path, body } = requestTarget(spec, validatedInput)
      let result: Result
      try {
        result = await (await ctx.hub()).request<Result>(method, path, {
          body,
          timeoutMs: shouldWait(spec, validatedInput) ? 0 : spec.cli.timeoutMs,
          auth: options.auth,
        })
      } catch (err) {
        const onError = options.onError
        throw onError ? onError(err, validatedInput, ctx) : err
      }

      const respCheck = options.validateResponse
      if (typeof respCheck === 'string') assertResponseSchema(spec.outputSchema, result, respCheck)
      else respCheck?.(result, validatedInput, ctx)

      const formatResult = options.formatResult
      if (formatResult) return await formatResult(ctx, result, validatedInput)
      if (ctx.json) return printResult(ctx, result)
      const human = options.formatHuman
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
  for (const spec of operations) {
    const cmdPath = spec.cli.command.join(' ')
    const custom = options.customHandlers?.[cmdPath]
    const shared = spec.cli.sharedCommand === true
    if (shared) {
      if (seenShared.has(cmdPath)) continue
      seenShared.add(cmdPath)
      if (!custom) throw new CliError(`shared core CLI command "helmx ${cmdPath}" requires an entry in customHandlers`, 'command_table_conflict')
    }
    if (!custom) {
      commands.push(buildStandardCommand(spec, options[spec.key as CoreOperationKey<TOps>]))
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
