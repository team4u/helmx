/**
 * Static core CLI command builder driven by `CoreOperationSpec[]` at compile time.
 * Reuses the shared schema-to-CLI engine in `schema-flags.ts`.
 */
import {
  buildCoreHttpRequestTarget,
  compileValidator,
  CORE_OPERATIONS,
  formatValidationIssues,
  pickDefinedFields,
  type CoreHttpRouteKey,
  type CoreRpcInput,
  type CoreRpcOutput,
  type CoreOperationKey,
  type CoreOperationSpec,
} from '@helmx/protocol'
import type { FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import type { HubClient } from '../hub-client.js'
import {
  compileInputFlags,
  assertMutuallyExclusive,
  applyPositionals,
  type PositionalCoercers,
  formatPositionalSynopsis,
} from '../schema-flags.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertResponseSchema,
  CURRENT_CONVERSATION_FLAG,
  printResult,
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
  readonly coercePositionals?: PositionalCoercers
  readonly parsePositionals?: (input: Input, ctx: CommandContext) => void
  readonly validateInput?: InputHook
  readonly validateResponse?: string | ((result: unknown, input: Input, ctx: CommandContext) => void)
  readonly onError?: (err: unknown, input: Input, ctx: CommandContext) => unknown
  readonly formatHuman?: (ctx: CommandContext, result: Result, input: Input) => void
  readonly formatResult?: (ctx: CommandContext, result: Result, input: Input) => Promise<void | number> | void | number
}

type CustomCommand = Omit<CommandSpec, 'path'>
type Overrides<TOps extends readonly CoreOperationSpec[]> = {
  [K in CoreOperationKey<TOps>]?: CustomCommand | CommandOptions<K extends CoreHttpRouteKey ? CoreRpcOutput<K> : unknown>
}
export type OperationCommands = Overrides<typeof CORE_OPERATIONS>

function operationFlags(spec: CoreOperationSpec, options: Pick<CommandOptions<unknown>, 'flagAliases' | 'omitFlags'> = {}) {
  return compileInputFlags(spec.inputSchema, spec.cli.jsonFileFields, {
    aliases: { ...spec.cli.flagAliases, ...options.flagAliases },
    omitFields: new Set([...(spec.cli.positional ?? []).map(p => p.field), ...(options.omitFlags ?? [])]),
  })
}

export const schemaFlagsForOperation = (spec: CoreOperationSpec) => operationFlags(spec).flags

export function schemaFlag(spec: CoreOperationSpec, name: string, overrides: Pick<FlagSpec, 'help' | 'required'> = {}): FlagSpec {
  const base = schemaFlagsForOperation(spec).find(f => f.name === name)
  if (!base) {
    throw new CliError(
      `static command table internal error: core operation "${spec.key}" (helmx ${spec.cli.command.join(' ')}) does not expose flag --${name}; declare a CLI-local flag explicitly instead of a hand-typed fallback`,
      'command_table_conflict',
    )
  }
  return { ...base, ...pickDefinedFields(overrides, 'help', 'required') }
}

type RequestOptions = { readonly timeoutMs?: number; readonly auth?: false | 'optional' }

function requestTarget(spec: CoreOperationSpec, input: Input) {
  const wait = spec.cli.waitForReply && input.wait === true
  const { method, path, body } = buildCoreHttpRequestTarget(
    { ...spec.http, ...spec.cli.http },
    spec.cli.waitForReply ? { ...input, wait: wait ? 1 : undefined } : input,
    field => { throw new CliError(`missing required path parameter ${field}`, 'missing_id') },
  )
  return { method, path, body, timeoutMs: wait ? 0 : spec.cli.timeoutMs }
}

export function operation<K extends CoreHttpRouteKey>(key: K) {
  return CORE_OPERATIONS.find((op): op is Extract<typeof op, { key: K }> => op.key === key)!
}

export function requestCoreRoute<K extends CoreHttpRouteKey>(
  hub: HubClient,
  key: K,
  ...[input, opts]: Record<string, never> extends CoreRpcInput<K>
    ? [input?: CoreRpcInput<K>, opts?: RequestOptions]
    : [input: CoreRpcInput<K>, opts?: RequestOptions]
): Promise<CoreRpcOutput<K>> {
  const { method, path, body } = requestTarget(operation(key), { ...input })
  return hub.request<CoreRpcOutput<K>>(method, path, { body, ...opts })
}

function buildStandardCommand<Result>(spec: CoreOperationSpec, options: CommandOptions<Result> = {}): CommandSpec {
  const positionals = spec.cli.positional ?? []
  const current = positionals.length === 1 && positionals[0]?.field === 'conversationId' && !positionals[0].required
  const bindings = operationFlags(spec, options)
  const flags = new Map(bindings.flags.map(flag => [flag.name, flag]))
  const overriddenNames = new Set<string>()
  const extra = [...(current ? [CURRENT_CONVERSATION_FLAG] : []), ...bindings.fileFlags, ...(options.extraFlags ?? [])]
  for (const flag of extra) {
    if (flags.has(flag.name)) overriddenNames.add(flag.name)
    flags.set(flag.name, flag)
  }
  const available = () => [...flags.keys()].join(', ') || '(none)'
  for (const [name, help] of Object.entries(options.flagHelp ?? {})) {
    const flag = flags.get(name)
    if (!flag) throw new CliError(`flagHelp["${spec.key}"].${name} does not match any generated flag (available: ${available()})`, 'command_table_conflict')
    const { help: _previous, ...rest } = flag
    if (help !== undefined) flags.set(name, help === '' ? rest : { ...rest, help })
  }
  const ordered = new Map<string, FlagSpec>()
  for (const name of options.flagOrder ?? []) {
    const flag = flags.get(name)
    if (!flag || ordered.has(name)) {
      throw new CliError(`flagOrder["${spec.key}"] contains unknown or duplicate flag "${name}" (available: ${available()})`, 'command_table_conflict')
    }
    ordered.set(name, flag)
  }
  for (const [name, flag] of flags) ordered.set(name, flag)
  const positionalSynopsis = options.positional ?? formatPositionalSynopsis(spec.cli.positional)
  const exclusivePairs = options.mutuallyExclusive
  const schemaValidator = options.skipSchemaValidation ? undefined : compileValidator(spec.inputSchema)

  return {
    path: [...spec.cli.command],
    description: options.description ?? `${spec.cli.description ?? spec.description} (${spec.http.method} ${spec.http.path})`,
    ...(ordered.size ? { flags: [...ordered.values()] } : {}),
    ...(positionalSynopsis !== undefined ? { positional: positionalSynopsis } : {}),
    async run(ctx: CommandContext) {
      if (exclusivePairs) assertMutuallyExclusive(ctx.flags, exclusivePairs)
      const input: Record<string, unknown> = {}
      await bindings.apply(ctx, input, overriddenNames)
      if (options.parsePositionals) options.parsePositionals(input, ctx)
      else await applyPositionals(ctx, input, bindings.properties, positionals, { current, coerce: options.coercePositionals })
      if (current && input['conversationId'] === undefined) {
        input['conversationId'] = resolveConversationTarget(ctx.flags, undefined, ctx.env)
      }

      const validatedInput = (await options.validateInput?.(input, ctx)) ?? input
      if (schemaValidator !== undefined && !schemaValidator.check(validatedInput)) {
        throw new CliError(formatValidationIssues(schemaValidator.errors(validatedInput)), 'invalid_flag_value')
      }
      const { method, path, body, timeoutMs } = requestTarget(spec, validatedInput)
      let result: Result
      try {
        result = await (await ctx.hub()).request<Result>(method, path, { body, timeoutMs, auth: options.auth })
      } catch (err) {
        throw options.onError ? options.onError(err, validatedInput, ctx) : err
      }

      const respCheck = options.validateResponse
      if (typeof respCheck === 'string') assertResponseSchema(spec.outputSchema, result, respCheck)
      else respCheck?.(result, validatedInput, ctx)

      if (options.formatResult) return options.formatResult(ctx, result, validatedInput)
      if (!ctx.json && options.formatHuman) options.formatHuman(ctx, result, validatedInput)
      else printResult(ctx, result)
    },
  }
}

export function commandsFromOperations<const TOps extends readonly CoreOperationSpec[]>(
  operations: TOps,
  options: Overrides<TOps> = {},
): CommandSpec[] {
  const commands = new Map<string, CommandSpec>()
  const shared = new Set<string>()
  for (const spec of operations) {
    const path = spec.cli.command
    const key = path.join(' ')
    const override = options[spec.key as CoreOperationKey<TOps>]
    if (spec.cli.sharedCommand) {
      shared.add(key)
      if (!override) continue
    }
    if (commands.has(key)) throw new CliError(`duplicate command handler for "helmx ${key}"`, 'command_table_conflict')
    commands.set(key, override && 'run' in override ? { path, ...override } : buildStandardCommand(spec, override))
  }
  for (const key of shared) {
    if (!commands.has(key)) throw new CliError(`shared core CLI command "helmx ${key}" requires a handler`, 'command_table_conflict')
  }
  return [...commands.values()]
}
