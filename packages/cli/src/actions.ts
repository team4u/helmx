/**
 * Dynamic plugin commands: GET /api/actions ActionManifest -> top-level `helmx <path...>` commands.
 * Built on the shared schema-to-CLI engine in `schema-flags.ts`.
 */
import {
  isCoreNamespace,
  isPlainObject,
  stripBuiltinNamespace,
  validateActionCliExtensions,
  type ActionManifest,
} from '@helmx/protocol'
import { resolveOutputDirectory, writeActionFiles } from './action-files.js'
import { booleanPositionalHint, flagValue, type FlagSpec } from './args.js'
import { CliError } from './errors.js'
import type { HubClient } from './hub-client.js'
import type { Io } from './options.js'
import { CommandRegistry } from './commands/registry.js'
import type { CommandSpec } from './commands/index.js'
import { resolveConversationTarget } from './commands/shared.js'
import { printValue } from './output.js'
import {
  compileInputFlags,
  applyPositionals,
  flagsFromSchema,
  formatPositionalSynopsis,
  kebabCase,
} from './schema-flags.js'

export { flagsFromSchema }

const SKIPPABLE_MANIFEST_CODES: ReadonlySet<string> = new Set(['invalid_manifest', 'invalid_action_manifest', 'invalid_command_path'])
const DYNAMIC_META_FLAGS: ReadonlySet<string> = new Set(['current', 'result-only'])

function extractResponsePath(value: unknown, segments: readonly string[]): unknown {
  let current: unknown = value
  for (const seg of segments) {
    if (current === null || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, seg)) return undefined
    current = (current as Record<string, unknown>)[seg]
  }
  return current
}

function summaryOf(result: unknown, fields: string[]): unknown {
  if (Array.isArray(result)) return result.map(item => summaryOf(item, fields))
  if (!isPlainObject(result)) throw new CliError('Expected an object for the declared CLI summary', 'invalid_response')
  return Object.fromEntries(Object.entries(result).flatMap(([key, value]) => {
    if (fields.includes(key)) return [[key, value]]
    const nested = fields.filter(path => path.startsWith(`${key}.`)).map(path => path.slice(key.length + 1))
    return nested.length ? [[key, summaryOf(value, nested)]] : []
  }))
}

const isValidCommandSegment = (seg: unknown): seg is string =>
  typeof seg === 'string' && seg.length > 0 && !seg.startsWith('-') && !seg.includes(' ') && !seg.includes('/') && !seg.includes(':')

export function actionPath(manifest: ActionManifest) {
  if (manifest.cli?.hidden === true || manifest.visibility === 'ui' || manifest.visibility === 'internal') return undefined
  if (isCoreNamespace(manifest.pluginId)) return manifest.cli?.command?.length ? manifest.cli.command : undefined
  return manifest.cli?.command ?? [stripBuiltinNamespace(manifest.pluginId), manifest.id]
}

export function dynamicCommandOf(manifest: ActionManifest): CommandSpec {
  if (!manifest || typeof manifest !== 'object' || typeof manifest.pluginId !== 'string' || !manifest.pluginId || typeof manifest.id !== 'string' || !manifest.id) {
    throw new CliError('action manifest must be an object with non-empty pluginId and id', 'invalid_manifest')
  }
  const { pluginId, id: actionId, visibility } = manifest
  const subject = `action ${pluginId}.${actionId}`
  if (visibility !== undefined && visibility !== 'public' && visibility !== 'ui' && visibility !== 'internal') {
    throw new CliError(`${subject} has invalid visibility "${String(visibility)}"`, 'invalid_manifest')
  }
  if (isCoreNamespace(pluginId)) {
    throw new CliError(`${subject} belongs to reserved core:* namespace and is served by static core CLI commands`, 'core_action')
  }
  const segments = actionPath(manifest)
  if (!segments) throw new CliError('hidden', 'hidden_action')
  if (segments.length === 0) throw new CliError(`${subject} has an empty cli.command path`, 'invalid_command_path')
  for (const seg of segments) {
    if (!isValidCommandSegment(seg)) {
      throw new CliError(
        `${subject} has invalid cli.command segment "${String(seg)}" (must be non-empty, without spaces/slashes/colons, and not start with '-')`,
        'invalid_command_path',
      )
    }
  }
  const { positionals, timeoutMs, defaultCwd, resultExtract, jsonFileFields, currentConversation, summaryFields } = validateActionCliExtensions(
    manifest.cli,
    manifest.inputSchema,
    {
      subject,
      fail: (message) => { throw new CliError(message, 'invalid_action_manifest') },
      requireSchemaObjectType: false,
      requirePropertiesForPositional: false,
      rejectReservedPositionalFields: true,
    },
  )
  const bindings = compileInputFlags(manifest.inputSchema, jsonFileFields.map(f => f.field))
  const { skipped, properties, fields } = bindings
  const inputFlags = [...bindings.flags, ...bindings.fileFlags]
  const fileSchema = extractResponsePath(manifest.outputSchema, ['properties', 'files'])
  const supportsFiles = !fields.has('write-files') && isPlainObject(fileSchema) && fileSchema.type === 'object' &&
    extractResponsePath(fileSchema, ['additionalProperties', 'type']) === 'string'
  const resultOnlyFlagSpecs: FlagSpec[] = resultExtract
    ? [{
        name: 'result-only',
        type: 'boolean',
        help: `print only ${resultExtract.path.join('.')} from the response${resultExtract.requiresFlag !== undefined ? ` (requires --${kebabCase(resultExtract.requiresFlag)})` : ''}`,
      }]
    : []
  const inputHelp = skipped.length > 0
    ? `full input JSON; properties ${skipped.map((s) => `"${s}"`).join(', ')} have no standalone flags (name collision) and must be passed via --input`
    : 'full input JSON (mutually exclusive with property flags and positionals)'
  return {
    path: segments,
    description: `${manifest.cli?.description ?? manifest.description} (plugin action ${pluginId}.${actionId})`,
    flags: [
      ...inputFlags,
      ...resultOnlyFlagSpecs,
      ...(supportsFiles ? [{ name: 'write-files', type: 'string' as const, help: 'write result.files into this local directory, replacing files atomically' }] : []),
      { name: 'input', type: 'json', help: inputHelp },
      { name: 'current', type: 'boolean', help: currentConversation ? 'set conversationId and caller context from HELMX_CONVERSATION_ID' : 'attach conversation context from HELMX_CONVERSATION_ID' },
    ],
    positional: formatPositionalSynopsis(positionals),
    async run(ctx) {
      const currentId = ctx.flags.get('current') === true ? resolveConversationTarget(ctx.flags, undefined, ctx.env) : undefined
      const bindCurrent = (value: unknown) => {
        if (!currentConversation || currentId === undefined) return value
        if (!isPlainObject(value)) throw new CliError('--current requires an object input', 'invalid_flag_value')
        if (Object.hasOwn(value, 'conversationId')) throw new CliError('--current conflicts with an explicit conversationId', 'conflicting_flags')
        value.conversationId = currentId
        return value
      }
      let input: unknown
      const raw = ctx.flags.has('input')
      if (ctx.positionals.length && (raw || !positionals.length)) {
        const reason = raw ? 'this command takes no positionals when using --input' : 'this action accepts no positionals; use --flag or --input'
        throw new CliError(`unexpected positional argument(s): ${ctx.positionals.join(' ')} (${reason})${booleanPositionalHint(ctx.positionals)}`, 'unexpected_positional')
      }
      if (raw) {
        const conflict = inputFlags.find(flag => ctx.flags.has(flag.name))
        if (conflict) throw new CliError(`--input and property flag --${conflict.name} are mutually exclusive`, 'conflicting_flags')
        input = bindCurrent(ctx.flags.get('input'))
      } else {
        const obj: Record<string, unknown> = Object.create(null)
        await bindings.apply(ctx, obj, DYNAMIC_META_FLAGS)
        await applyPositionals(ctx, obj, properties, positionals, { action: `${pluginId}.${actionId}` })
        if (defaultCwd !== undefined) {
          const nodeVal = defaultCwd.nodeIdField !== undefined ? obj[defaultCwd.nodeIdField] : undefined
          const suppressed =
            ctx.flags.get('current') === true ||
            (defaultCwd.unlessFields?.some((u) => obj[u] !== undefined) ?? false) ||
            (nodeVal !== undefined && nodeVal !== 'local')
          if (!suppressed && obj[defaultCwd.field] === undefined) obj[defaultCwd.field] = ctx.cwd
        }
        bindCurrent(obj)
        const required = (manifest.inputSchema as { required?: unknown }).required
        if (Array.isArray(required)) {
          for (const name of required as string[]) {
            if (obj[name] === undefined) {
              const flagName = [...fields.entries()].find(([, n]) => n === name)?.[0]
              throw new CliError(`missing required option --${flagName ?? name} (or positional <${name}>)`, 'missing_required_flag')
            }
          }
        }
        input = obj
      }
      const resultOnly = resultExtract !== undefined && ctx.flags.get('result-only') === true
      if (resultOnly && resultExtract.requiresFlag !== undefined) {
        if (extractResponsePath(input, [resultExtract.requiresFlag]) !== true) throw new CliError(`--result-only requires --${kebabCase(resultExtract.requiresFlag)}`, 'missing_required_flag')
      }
      const body: Record<string, unknown> = { input }
      if (currentId !== undefined) body.conversationId = currentId
      const output = supportsFiles ? flagValue<string>(ctx.flags, 'write-files') : undefined
      if (output !== undefined && resultOnly) throw new CliError('--write-files conflicts with --result-only', 'conflicting_flags')
      const target = output === undefined ? undefined : resolveOutputDirectory(ctx.cwd, output)
      const result = await (await ctx.hub()).request<unknown>(
        'POST',
        `/api/actions/${encodeURIComponent(pluginId)}/${encodeURIComponent(actionId)}`,
        { body, ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
      )
      if (resultOnly) {
        const extracted = extractResponsePath(result, resultExtract.path)
        if (extracted === undefined) { if (ctx.json) ctx.io.out('null\n') }
        else printValue(ctx.io, extracted, ctx.json)
        return
      }
      const value = target === undefined ? result : await writeActionFiles(target, result, manifest.outputSchema.required)
      printValue(ctx.io, !ctx.json && summaryFields && !target ? summaryOf(value, summaryFields) : value, ctx.json)
    },
  }
}

export interface SkippedAction {
  action: string
  path: readonly string[] | undefined
  error: CliError
}

export interface SkippedActionWarning {
  warning: { code: string; message: string; details: { action: string; command?: string } }
}

function intendedPathOf(manifest: Partial<ActionManifest>): readonly string[] | undefined {
  const command = manifest.cli?.command
  if (Array.isArray(command) && command.length > 0 && command.every(isValidCommandSegment)) return command
  if (typeof manifest.pluginId === 'string' && manifest.pluginId && typeof manifest.id === 'string' && manifest.id) {
    return [stripBuiltinNamespace(manifest.pluginId), manifest.id]
  }
  return undefined
}

function skippedActionOf(manifest: unknown, error: CliError): SkippedAction {
  const partial = manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest) ? (manifest as Partial<ActionManifest>) : {}
  const hasId = typeof partial.pluginId === 'string' && partial.pluginId.length > 0 && typeof partial.id === 'string' && partial.id.length > 0
  const preview = hasId ? '' : (JSON.stringify(manifest) ?? String(manifest))
  const action = hasId
    ? `${partial.pluginId}.${partial.id}`
    : `malformed manifest entry ${preview.length > 120 ? `${preview.slice(0, 117)}...` : preview}`
  return { action, path: intendedPathOf(partial), error }
}

export const describeSkippedAction = (skipped: SkippedAction): string =>
  `plugin action ${skipped.action} skipped [${skipped.error.code}]: ${skipped.error.message}`

export const warningEnvelope = (skipped: SkippedAction): SkippedActionWarning => ({
  warning: {
    code: skipped.error.code,
    message: skipped.error.message,
    details: { action: skipped.action, ...(skipped.path !== undefined ? { command: skipped.path.join(' ') } : {}) },
  },
})

export function warnSkippedActions(io: Pick<Io, 'err'>, json: boolean, skipped: readonly SkippedAction[]): void {
  for (const entry of skipped) {
    io.err(json ? `${JSON.stringify(warningEnvelope(entry))}\n` : `Warning: ${describeSkippedAction(entry)}\n`)
  }
}

export const findSkippedInvocation = (skipped: readonly SkippedAction[], tokens: readonly string[]): SkippedAction | undefined =>
  skipped.find((e) => e.path !== undefined && e.path.length > 0 && e.path.length <= tokens.length && e.path.every((seg, i) => tokens[i] === seg))

export interface DynamicRegistry {
  table: CommandRegistry
  skipped: SkippedAction[]
}

export async function loadDynamicCommands(hub: HubClient, core: CommandRegistry): Promise<DynamicRegistry> {
  const manifests = await hub.get<ActionManifest[]>('/api/actions')
  if (!Array.isArray(manifests)) throw new CliError('GET /api/actions response must be an array', 'invalid_response')
  const registry = new CommandRegistry()
  const skipped: SkippedAction[] = []
  for (const manifest of manifests) {
    let dyn: CommandSpec
    try {
      dyn = dynamicCommandOf(manifest)
    } catch (err) {
      if (err instanceof CliError && (err.code === 'hidden_action' || err.code === 'core_action')) continue
      if (err instanceof CliError && SKIPPABLE_MANIFEST_CODES.has(err.code)) {
        skipped.push(skippedActionOf(manifest, err))
        continue
      }
      throw err
    }
    registry.add(dyn, core)
  }
  return { table: registry, skipped }
}
