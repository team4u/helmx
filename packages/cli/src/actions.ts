/**
 * Dynamic plugin commands: GET /api/actions ActionManifest -> top-level `helmx <path...>` commands.
 * Built on the shared schema-to-CLI engine in `schema-flags.ts`.
 */
import {
  isAbsoluteTargetPath,
  isCoreNamespace,
  stripBuiltinNamespace,
  validateActionCliExtensions,
  type ActionManifest,
  type PluginActionCliPositionalSpec,
} from '@helmx/protocol'
import path from 'node:path'
import { booleanPositionalHint, parseFlags, type FlagSpec } from './args.js'
import { CliError } from './errors.js'
import type { HubClient } from './hub-client.js'
import type { Io } from './options.js'
import type { CommandSpec } from './commands/index.js'
import { expandHome, readJsonFileOrStdin, resolveConversationTarget } from './commands/shared.js'
import { printValue } from './output.js'
import {
  applyFlagProperties,
  applyJsonFileFlags,
  coercePositionalValue,
  flagsFromSchema,
  formatPositionalSynopsis,
  jsonFileFlagSpecsOf,
  kebabCase,
  schemaPropertiesOf,
  schemaPropertyNames,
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

const isPathLike = (raw: string): boolean =>
  raw.startsWith('./') || raw.startsWith('../') || raw.startsWith('.\\') || raw.startsWith('..\\') ||
  raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') || isAbsoluteTargetPath(raw)

async function resolveReadFilePositional(
  pos: PluginActionCliPositionalSpec,
  raw: string,
  properties: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ field: string; value: unknown }> {
  const fsp = await import('node:fs/promises')
  const target = path.resolve(cwd, expandHome(raw, env))
  let stat: Awaited<ReturnType<typeof fsp.stat>>
  try {
    stat = await fsp.stat(target)
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (isPathLike(raw)) throw new CliError(`positional argument <${pos.field}> points to a missing path: ${raw}`, 'positional_file_not_found')
      return { field: pos.field, value: coercePositionalValue(raw, pos.field, properties[pos.field]) }
    }
    throw new CliError(`positional argument <${pos.field}> failed to read ${raw}: ${err instanceof Error ? err.message : String(err)}`, 'positional_file_unreadable')
  }
  if (!stat.isFile()) {
    throw new CliError(
      `positional argument <${pos.field}> does not point to a regular file (${raw}${stat.isDirectory() ? ', is a directory' : ''})`,
      'positional_not_a_file',
    )
  }
  try {
    return { field: pos.readFileInto!, value: await fsp.readFile(target, 'utf-8') }
  } catch (err) {
    throw new CliError(`positional argument <${pos.field}> failed to read file ${raw}: ${err instanceof Error ? err.message : String(err)}`, 'positional_file_unreadable')
  }
}

async function applyPositionals(
  manifest: ActionManifest,
  positionals: readonly string[],
  input: Record<string, unknown>,
  properties: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const specs = manifest.cli?.positional ?? []
  for (const [index, pos] of specs.entries()) {
    const raw = positionals[index]
    if (raw === undefined) {
      if (pos.required === true && input[pos.field] === undefined) {
        throw new CliError(`missing positional argument <${pos.field}> (required by action ${manifest.pluginId}.${manifest.id})`, 'missing_positional')
      }
      continue
    }
    const resolved =
      pos.readFileInto !== undefined
        ? await resolveReadFilePositional(pos, raw, properties, cwd, env)
        : { field: pos.field, value: coercePositionalValue(raw, pos.field, properties[pos.field]) }
    if (input[resolved.field] !== undefined) {
      throw new CliError(
        `field "${resolved.field}" specified by both --${kebabCase(resolved.field)} and positional <${pos.field}>: provide only one`,
        'conflicting_positional',
      )
    }
    input[resolved.field] = resolved.value
  }
  if (positionals.length > specs.length) {
    const extra = positionals.slice(specs.length)
    throw new CliError(
      `unexpected positional argument(s): ${extra.join(' ')} (action ${manifest.pluginId}.${manifest.id} accepts at most ${specs.length})${booleanPositionalHint(extra)}`,
      'unexpected_positional',
    )
  }
}

interface DynamicCommand {
  spec: CommandSpec
  manifest: ActionManifest
}

const isValidCommandSegment = (seg: unknown): seg is string =>
  typeof seg === 'string' && seg.length > 0 && !seg.startsWith('-') && !seg.includes(' ') && !seg.includes('/') && !seg.includes(':')

export function dynamicCommandOf(manifest: ActionManifest): DynamicCommand {
  if (!manifest || typeof manifest !== 'object' || typeof manifest.pluginId !== 'string' || !manifest.pluginId || typeof manifest.id !== 'string' || !manifest.id) {
    throw new CliError('action manifest must be an object with non-empty pluginId and id', 'invalid_manifest')
  }
  if (manifest.visibility !== undefined && manifest.visibility !== 'public' && manifest.visibility !== 'ui' && manifest.visibility !== 'internal') {
    throw new CliError(`action ${manifest.pluginId}.${manifest.id} has invalid visibility "${String(manifest.visibility)}"`, 'invalid_manifest')
  }
  if (isCoreNamespace(manifest.pluginId)) {
    throw new CliError(`action ${manifest.pluginId}.${manifest.id} belongs to reserved core:* namespace and is served by static core CLI commands`, 'core_action')
  }
  if (manifest.cli?.hidden === true || manifest.visibility === 'ui' || manifest.visibility === 'internal') {
    throw new CliError('hidden', 'hidden_action')
  }
  const segments = manifest.cli?.command ?? [stripBuiltinNamespace(manifest.pluginId), manifest.id]
  if (segments.length === 0) throw new CliError(`action ${manifest.pluginId}.${manifest.id} has an empty cli.command path`, 'invalid_command_path')
  for (const seg of segments) {
    if (!isValidCommandSegment(seg)) {
      throw new CliError(
        `action ${manifest.pluginId}.${manifest.id} has invalid cli.command segment "${String(seg)}" (must be non-empty, without spaces/slashes/colons, and not start with '-')`,
        'invalid_command_path',
      )
    }
  }
  const { positionals, timeoutMs, defaultCwd, resultExtract, jsonFileFields } = validateActionCliExtensions(
    manifest.cli,
    manifest.inputSchema,
    {
      subject: `action ${manifest.pluginId}.${manifest.id}`,
      fail: (message) => { throw new CliError(message, 'invalid_action_manifest') },
      requireSchemaObjectType: false,
      requirePropertiesForPositional: false,
      rejectReservedPositionalFields: true,
    },
  )
  const { flags, skipped } = flagsFromSchema(manifest.inputSchema)
  const propertyNames = schemaPropertyNames(manifest.inputSchema)
  const jsonFileBindings = jsonFileFields.map(({ field, flagName }) => ({ field, inlineFlag: kebabCase(field), fileFlag: flagName }))
  const jsonFileFlagSpecs = jsonFileFlagSpecsOf(jsonFileBindings)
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
  const { pluginId, id: actionId } = manifest
  const spec: CommandSpec = {
    path: segments,
    description: `${manifest.cli?.description ?? manifest.description} (plugin action ${pluginId}.${actionId})`,
    flags: [
      ...flags,
      ...jsonFileFlagSpecs,
      ...resultOnlyFlagSpecs,
      { name: 'input', type: 'json', help: inputHelp },
      { name: 'current', type: 'boolean', help: 'attach conversation context from HELMX_CONVERSATION_ID' },
    ],
    positional: formatPositionalSynopsis(positionals),
    async run(ctx) {
      const parsed = parseFlags(
        [
          ...flags.map((f) => ({ ...f, required: false })),
          ...jsonFileFlagSpecs,
          ...resultOnlyFlagSpecs,
          { name: 'input', type: 'json' as const },
          { name: 'current', type: 'boolean' as const },
        ],
        ctx.args,
      )
      let input: unknown
      if (parsed.flags.has('input')) {
        if (parsed.positionals.length > 0) {
          throw new CliError(
            `unexpected positional argument(s): ${parsed.positionals.join(' ')} (this command takes no positionals when using --input)${booleanPositionalHint(parsed.positionals)}`,
            'unexpected_positional',
          )
        }
        for (const flag of [...flags, ...jsonFileFlagSpecs]) {
          if (parsed.flags.has(flag.name)) throw new CliError(`--input and property flag --${flag.name} are mutually exclusive`, 'conflicting_flags')
        }
        input = parsed.flags.get('input')
      } else {
        if (positionals.length === 0 && parsed.positionals.length > 0) {
          throw new CliError(
            `unexpected positional argument(s): ${parsed.positionals.join(' ')} (this action accepts no positionals; use --flag or --input)${booleanPositionalHint(parsed.positionals)}`,
            'unexpected_positional',
          )
        }
        const obj: Record<string, unknown> = Object.create(null)
        applyFlagProperties(parsed.flags, propertyNames, obj, DYNAMIC_META_FLAGS)
        await applyJsonFileFlags(parsed.flags, obj, jsonFileBindings, (flagName, rawPath) => readJsonFileOrStdin(flagName, rawPath, ctx))
        await applyPositionals(manifest, parsed.positionals, obj, schemaPropertiesOf(manifest.inputSchema) ?? {}, ctx.cwd, ctx.env)
        if (defaultCwd !== undefined) {
          const nodeVal = defaultCwd.nodeIdField !== undefined ? obj[defaultCwd.nodeIdField] : undefined
          const suppressed =
            parsed.flags.get('current') === true ||
            (defaultCwd.unlessFields?.some((u) => obj[u] !== undefined) ?? false) ||
            (nodeVal !== undefined && nodeVal !== 'local')
          if (!suppressed && obj[defaultCwd.field] === undefined) obj[defaultCwd.field] = ctx.cwd
        }
        const required = (manifest.inputSchema as { required?: unknown }).required
        if (Array.isArray(required)) {
          for (const name of required as string[]) {
            if (obj[name] === undefined) {
              const flagName = [...propertyNames.entries()].find(([, n]) => n === name)?.[0]
              throw new CliError(`missing required option --${flagName ?? name} (or positional <${name}>)`, 'missing_required_flag')
            }
          }
        }
        input = obj
      }
      const resultOnly = resultExtract !== undefined && parsed.flags.get('result-only') === true
      if (resultOnly && resultExtract.requiresFlag !== undefined) {
        const reqVal = input && typeof input === 'object' && !Array.isArray(input) && Object.hasOwn(input, resultExtract.requiresFlag)
          ? (input as Record<string, unknown>)[resultExtract.requiresFlag]
          : undefined
        if (reqVal !== true) throw new CliError(`--result-only requires --${kebabCase(resultExtract.requiresFlag)}`, 'missing_required_flag')
      }
      const body: Record<string, unknown> = { input }
      if (parsed.flags.get('current') === true) body.conversationId = resolveConversationTarget(parsed.flags, undefined, ctx.env)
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
      printValue(ctx.io, result, ctx.json)
    },
  }
  return { spec, manifest }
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

export function assertNoConflict(existingPaths: readonly (readonly string[])[], candidate: readonly string[]): void {
  const joined = candidate.join(' ')
  for (const existing of existingPaths) {
    const other = existing.join(' ')
    if (other === joined) throw new CliError(`plugin action command "helmx ${joined}" conflicts with existing command`, 'command_conflict')
    const minLen = Math.min(existing.length, candidate.length)
    if (minLen > 0 && existing.slice(0, minLen).join(' ') === candidate.slice(0, minLen).join(' ')) {
      throw new CliError(`plugin action command "helmx ${joined}" has a path prefix conflict with existing command "helmx ${other}"`, 'command_conflict')
    }
  }
}

export interface DynamicRegistry {
  commands: DynamicCommand[]
  skipped: SkippedAction[]
}

export async function loadDynamicCommands(hub: HubClient, corePaths: readonly (readonly string[])[]): Promise<DynamicRegistry> {
  const manifests = await hub.get<ActionManifest[]>('/api/actions')
  if (!Array.isArray(manifests)) throw new CliError('GET /api/actions response must be an array', 'invalid_response')
  const taken: (readonly string[])[] = [...corePaths]
  const commands: DynamicCommand[] = []
  const skipped: SkippedAction[] = []
  const seen = new Map<string, string>()
  for (const manifest of manifests) {
    let dyn: DynamicCommand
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
    assertNoConflict(taken, dyn.spec.path)
    const key = dyn.spec.path.join(' ')
    const prev = seen.get(key)
    if (prev) {
      throw new CliError(`duplicate plugin action command "helmx ${key}": registered by both ${prev} and ${manifest.pluginId}.${manifest.id}`, 'command_conflict')
    }
    seen.set(key, `${manifest.pluginId}.${manifest.id}`)
    taken.push(dyn.spec.path)
    commands.push(dyn)
  }
  return { commands, skipped }
}
