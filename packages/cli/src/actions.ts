/**
 * Dynamic plugin commands: GET /api/actions ActionManifest -> top-level `helmx <path...>` commands.
 * - Default path: [stripBuiltin(pluginId), actionId]; cli.command can override it completely.
 * - inputSchema.properties -> --kebab-case flags, coerced per JSON Schema type
 *   (kebab-case maps automatically back to camelCase property names; object/array/untyped fields parse as JSON;
 *   positional args are coerced per schema type too, e.g. runId stays string while numeric fields become numbers).
 * - cli.positional: consumes CLI positional arguments into input fields in order; readFileInto reads
 *   an existing local file's UTF-8 contents into the target field (e.g. `workflows run <file>` -> script).
 * - cli.timeoutMs forwards per-action request timeout (0 = no timeout, for long-running actions like workflow run --wait).
 * - Manifests are external inputs: positional/timeoutMs are validated independently on the CLI side
 *   (fields must exist in inputSchema.properties, readFileInto targets must be string,
 *   required positionals must be contiguous, field/target names must not duplicate); invalid entries fail
 *   explicitly without relying on server-side fallbacks.
 * - cli.resultFiles: the first positional names a local directory; the response file map (`field`) is
 *   written there atomically (path / symlink guards, never sent to the Hub) and `warningsField` is echoed.
 * - Properties colliding with reserved names or duplicate kebab-case flags skip dedicated flags (still
 *   passable via whole --input) without disabling the action.
 * - Command path conflicts and core command shadowing fail explicitly — never silently dropped.
 * - Fault isolation: a manifest rejected by the boundary checks above (including empty/invalid command paths) is
 *   skipped (reported as a SkippedAction diagnostic) and never blocks the other dynamic commands; invoking that
 *   action re-raises its original error instead of degrading to unknown_command. Path conflicts remain global
 *   failures (an ambiguous command tree cannot be resolved locally), so they still abort the whole dynamic load.
 * - Output is rendered via printValue with zero business-field hardcoding; --json preserves raw output.
 */
import {
  isAbsoluteTargetPath,
  isCoreNamespace,
  stripBuiltinNamespace,
  type ActionManifest,
  type PluginActionCliDefaultCwdSpec,
  type PluginActionCliPositionalSpec,
  type PluginActionCliResultExtractSpec,
  type PluginActionCliResultFilesSpec,
} from '@helmx/protocol'
import path from 'node:path'
import { booleanPositionalHint, type FlagSpec } from './args.js'
import {
  assertSafeLocalOutDir,
  parseResultFileMap,
  parseResultWarnings,
  writeResultFilesAtomically,
} from './commands/result-files.js'
import { CliError } from './errors.js'
import type { HubClient } from './hub-client.js'
import type { Io } from './options.js'
import type { CommandContext, CommandSpec } from './commands/index.js'
import { resolveConversationTarget } from './commands/index.js'
import { printValue } from './output.js'
import {
  RESERVED_FLAG_NAMES,
  coercePositionalValue,
  flagsFromSchema,
  kebabCase,
  schemaPropertiesOf,
  schemaPropertyNames,
} from './schema-flags.js'

export { flagsFromSchema }

const FORBIDDEN_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function manifestLabel(manifest: ActionManifest): string {
  return `${manifest.pluginId}.${manifest.id}`
}

/**
 * Validate manifest positional specs at the CLI boundary (independent of server-side checks):
 * - field must exist in inputSchema.properties (otherwise CLI cannot enforce required checks on a broken manifest).
 * - readFileInto target must exist and have type 'string' (file contents are UTF-8 text).
 * - required positionals must be contiguous: no required positional may follow an optional one.
 * - field and readFileInto targets must not duplicate across positionals (prevents silent overwrites).
 * - reserved flag names cannot be used as field/readFileInto targets (reserved properties are only set via --input).
 */
function validatePositionals(manifest: ActionManifest): PluginActionCliPositionalSpec[] {
  const raw = manifest.cli?.positional
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    throw new CliError(`action ${manifestLabel(manifest)} cli.positional must be an array`, 'invalid_action_manifest')
  }
  const properties = schemaPropertiesOf(manifest.inputSchema) ?? {}
  const allWriteTargets = new Set<string>()
  let seenOptional = false
  for (const [index, item] of raw.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new CliError(`action ${manifestLabel(manifest)} cli.positional[${index}] must be an object`, 'invalid_action_manifest')
    }
    const pos = item as Partial<PluginActionCliPositionalSpec>
    // Reject unknown keys: manifests are external inputs, and typos like `dest` must fail explicitly rather than be silently ignored
    const allowedKeys = new Set(['field', 'required', 'readFileInto'])
    for (const key of Object.keys(pos)) {
      if (!allowedKeys.has(key)) {
        throw new CliError(
          `action ${manifestLabel(manifest)} cli.positional[${index}] contains unknown key "${key}" (only field/required/readFileInto are allowed)`,
          'invalid_action_manifest',
        )
      }
    }
    if (typeof pos.field !== 'string' || pos.field.length === 0) {
      throw new CliError(`action ${manifestLabel(manifest)} cli.positional[${index}].field must be a non-empty string`, 'invalid_action_manifest')
    }
    if (pos.required !== undefined && typeof pos.required !== 'boolean') {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.positional[${pos.field}].required must be a boolean`,
        'invalid_action_manifest',
      )
    }
    if (pos.readFileInto !== undefined && (typeof pos.readFileInto !== 'string' || pos.readFileInto.length === 0)) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.positional[${pos.field}].readFileInto must be a non-empty string field name`,
        'invalid_action_manifest',
      )
    }
    // Reject prototype-polluting keys: assigning __proto__ on plain objects silently alters the prototype (JSON can contain own __proto__ keys)
    for (const dangerous of [pos.field, pos.readFileInto]) {
      if (dangerous !== undefined && (dangerous === '__proto__' || dangerous === 'constructor' || dangerous === 'prototype')) {
        throw new CliError(
          `action ${manifestLabel(manifest)} cli.positional field name "${dangerous}" is forbidden (prototype-polluting key)`,
          'invalid_action_manifest',
        )
      }
    }
    // Register all write targets for this positional to reject any overlap across positionals
    const writeTargets: string[] = pos.readFileInto !== undefined ? [pos.field, pos.readFileInto] : [pos.field]
    for (const t of writeTargets) {
      if (allWriteTargets.has(t)) {
        throw new CliError(
          `action ${manifestLabel(manifest)} cli.positional writes duplicate field "${t}" (field/readFileInto targets must not overlap)`,
          'invalid_action_manifest',
        )
      }
      allWriteTargets.add(t)
    }
    if (!Object.hasOwn(properties, pos.field)) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.positional field "${pos.field}" does not exist in inputSchema.properties`,
        'invalid_action_manifest',
      )
    }
    if (RESERVED_FLAG_NAMES.has(kebabCase(pos.field))) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.positional field "${pos.field}" collides with a reserved flag name (reserved properties must be passed via --input, not positionally)`,
        'invalid_action_manifest',
      )
    }
    if (pos.readFileInto !== undefined) {
      const targetSchema = properties[pos.readFileInto]
      if (!Object.hasOwn(properties, pos.readFileInto)) {
        throw new CliError(
          `action ${manifestLabel(manifest)} cli.positional "${pos.field}" readFileInto target "${pos.readFileInto}" does not exist in inputSchema.properties`,
          'invalid_action_manifest',
        )
      }
      // Target must explicitly declare type: 'string' (enums/const/other types cannot receive file content)
      const targetDecl = targetSchema as { type?: unknown }
      if (targetDecl === null || typeof targetDecl !== 'object' || targetDecl.type !== 'string') {
        throw new CliError(
          `action ${manifestLabel(manifest)} cli.positional "${pos.field}" readFileInto target "${pos.readFileInto}" must be a type: string property`,
          'invalid_action_manifest',
        )
      }
      if (RESERVED_FLAG_NAMES.has(kebabCase(pos.readFileInto))) {
        throw new CliError(
          `action ${manifestLabel(manifest)} cli.positional "${pos.field}" readFileInto target "${pos.readFileInto}" collides with a reserved flag name`,
          'invalid_action_manifest',
        )
      }
    }
    if (pos.required === true) {
      if (seenOptional) {
        throw new CliError(
          `action ${manifestLabel(manifest)} cli.positional required field "${pos.field}" cannot appear after an optional positional (required positionals must be contiguous)`,
          'invalid_action_manifest',
        )
      }
    } else {
      seenOptional = true
    }
  }
  return raw as PluginActionCliPositionalSpec[]
}

/** Validate manifest cli.timeoutMs: finite number >= 0 (0 means no timeout). */
function validateTimeoutMs(manifest: ActionManifest): number | undefined {
  const raw = manifest.cli?.timeoutMs
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new CliError(
      `action ${manifestLabel(manifest)} cli.timeoutMs must be a finite number >= 0 (0 means no timeout), got ${JSON.stringify(raw)}`,
      'invalid_action_manifest',
    )
  }
  return raw
}

function requireSchemaProperties(manifest: ActionManifest, feature: string): Record<string, unknown> {
  const properties = schemaPropertiesOf(manifest.inputSchema)
  if (properties === undefined) {
    throw new CliError(
      `action ${manifestLabel(manifest)} declared ${feature}, but inputSchema is not an object with properties`,
      'invalid_action_manifest',
    )
  }
  return properties
}

function assertManifestFieldRef(
  manifest: ActionManifest,
  raw: unknown,
  label: string,
  properties: Record<string, unknown>,
  expectedType?: 'string' | 'boolean',
): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new CliError(`action ${manifestLabel(manifest)} ${label} must be a non-empty string`, 'invalid_action_manifest')
  }
  if (FORBIDDEN_FIELD_KEYS.has(raw)) {
    throw new CliError(
      `action ${manifestLabel(manifest)} ${label} "${raw}" is forbidden (prototype-polluting key)`,
      'invalid_action_manifest',
    )
  }
  if (!Object.hasOwn(properties, raw)) {
    throw new CliError(
      `action ${manifestLabel(manifest)} ${label} "${raw}" does not exist in inputSchema.properties`,
      'invalid_action_manifest',
    )
  }
  if (expectedType !== undefined) {
    const prop = properties[raw] as { type?: unknown } | null | undefined
    if (prop === null || typeof prop !== 'object' || prop.type !== expectedType) {
      throw new CliError(
        `action ${manifestLabel(manifest)} ${label} "${raw}" must be a type: ${expectedType} property`,
        'invalid_action_manifest',
      )
    }
  }
  return raw
}

function validateDefaultCwd(manifest: ActionManifest): PluginActionCliDefaultCwdSpec | undefined {
  const raw = manifest.cli?.defaultCwd
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError(`action ${manifestLabel(manifest)} cli.defaultCwd must be an object`, 'invalid_action_manifest')
  }
  const allowed = new Set(['field', 'nodeIdField', 'unlessFields'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.defaultCwd contains unknown key "${key}"`,
        'invalid_action_manifest',
      )
    }
  }
  const properties = requireSchemaProperties(manifest, 'cli.defaultCwd')
  const spec = raw as Partial<PluginActionCliDefaultCwdSpec>
  const field = assertManifestFieldRef(manifest, spec.field, 'cli.defaultCwd.field', properties, 'string')
  let nodeIdField: string | undefined
  if (spec.nodeIdField !== undefined) {
    nodeIdField = assertManifestFieldRef(manifest, spec.nodeIdField, 'cli.defaultCwd.nodeIdField', properties, 'string')
  }
  let unlessFields: string[] | undefined
  if (spec.unlessFields !== undefined) {
    if (!Array.isArray(spec.unlessFields) || spec.unlessFields.length === 0) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.defaultCwd.unlessFields must be a non-empty string array`,
        'invalid_action_manifest',
      )
    }
    unlessFields = spec.unlessFields.map((item) =>
      assertManifestFieldRef(manifest, item, 'cli.defaultCwd.unlessFields[]', properties),
    )
  }
  return {
    field,
    ...(nodeIdField !== undefined ? { nodeIdField } : {}),
    ...(unlessFields !== undefined ? { unlessFields } : {}),
  }
}

function validateResultExtract(manifest: ActionManifest): PluginActionCliResultExtractSpec | undefined {
  const raw = manifest.cli?.resultExtract
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError(`action ${manifestLabel(manifest)} cli.resultExtract must be an object`, 'invalid_action_manifest')
  }
  const allowed = new Set(['path', 'requiresFlag'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.resultExtract contains unknown key "${key}"`,
        'invalid_action_manifest',
      )
    }
  }
  const properties = requireSchemaProperties(manifest, 'cli.resultExtract')
  const spec = raw as Partial<PluginActionCliResultExtractSpec>
  if (!Array.isArray(spec.path) || spec.path.length === 0) {
    throw new CliError(
      `action ${manifestLabel(manifest)} cli.resultExtract.path must be a non-empty string array`,
      'invalid_action_manifest',
    )
  }
  for (const seg of spec.path) {
    if (typeof seg !== 'string' || seg.length === 0 || FORBIDDEN_FIELD_KEYS.has(seg)) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.resultExtract.path segments must be safe non-empty strings`,
        'invalid_action_manifest',
      )
    }
  }
  let requiresFlag: string | undefined
  if (spec.requiresFlag !== undefined) {
    requiresFlag = assertManifestFieldRef(
      manifest,
      spec.requiresFlag,
      'cli.resultExtract.requiresFlag',
      properties,
      'boolean',
    )
  }
  for (const propName of Object.keys(properties)) {
    if (kebabCase(propName) === 'result-only') {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.resultExtract "--result-only" collides with property "${propName}"`,
        'invalid_action_manifest',
      )
    }
  }
  return {
    path: [...spec.path],
    ...(requiresFlag !== undefined ? { requiresFlag } : {}),
  }
}

/**
 * Validate `cli.resultFiles` at the CLI boundary: `{ field, outDirPositional, warningsField? }` only, exclusive
 * with `resultExtract`, and the local-directory positional must never name an input property or another
 * positional (it is consumed before `cli.positional` and never sent to the Hub).
 */
function validateResultFiles(manifest: ActionManifest): PluginActionCliResultFilesSpec | undefined {
  const raw = manifest.cli?.resultFiles
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError(`action ${manifestLabel(manifest)} cli.resultFiles must be an object`, 'invalid_action_manifest')
  }
  const allowed = new Set(['field', 'outDirPositional', 'warningsField'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.resultFiles contains unknown key "${key}"`,
        'invalid_action_manifest',
      )
    }
  }
  if (manifest.cli?.resultExtract !== undefined) {
    throw new CliError(
      `action ${manifestLabel(manifest)} cli.resultFiles cannot be combined with cli.resultExtract`,
      'invalid_action_manifest',
    )
  }
  const spec = raw as Partial<PluginActionCliResultFilesSpec>
  for (const [label, value] of [
    ['cli.resultFiles.field', spec.field],
    ['cli.resultFiles.outDirPositional', spec.outDirPositional],
    ['cli.resultFiles.warningsField', spec.warningsField],
  ] as const) {
    if (value === undefined) continue
    if (typeof value !== 'string' || value.length === 0 || FORBIDDEN_FIELD_KEYS.has(value)) {
      throw new CliError(`action ${manifestLabel(manifest)} ${label} must be a safe non-empty string`, 'invalid_action_manifest')
    }
  }
  if (spec.field === undefined || spec.outDirPositional === undefined) {
    throw new CliError(
      `action ${manifestLabel(manifest)} cli.resultFiles must declare field and outDirPositional`,
      'invalid_action_manifest',
    )
  }
  const inputProperties = schemaPropertiesOf(manifest.inputSchema) ?? {}
  if (Object.hasOwn(inputProperties, spec.outDirPositional)) {
    throw new CliError(
      `action ${manifestLabel(manifest)} cli.resultFiles.outDirPositional "${spec.outDirPositional}" must not name an inputSchema property (the local directory never reaches the Hub)`,
      'invalid_action_manifest',
    )
  }
  if ((manifest.cli?.positional ?? []).some((positional) => positional?.field === spec.outDirPositional)) {
    throw new CliError(
      `action ${manifestLabel(manifest)} cli.resultFiles.outDirPositional "${spec.outDirPositional}" duplicates a cli.positional field`,
      'invalid_action_manifest',
    )
  }
  for (const propName of Object.keys(inputProperties)) {
    if (kebabCase(propName) === spec.outDirPositional) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.resultFiles positional <${spec.outDirPositional}> collides with property "${propName}"`,
        'invalid_action_manifest',
      )
    }
  }
  return {
    field: spec.field,
    outDirPositional: spec.outDirPositional,
    ...(spec.warningsField !== undefined ? { warningsField: spec.warningsField } : {}),
  }
}

function validateJsonFileFields(
  manifest: ActionManifest,
  hasResultExtract: boolean,
): Array<{ field: string; flagName: string }> {
  const raw = manifest.cli?.jsonFileFields
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CliError(
      `action ${manifestLabel(manifest)} cli.jsonFileFields must be a non-empty string array`,
      'invalid_action_manifest',
    )
  }
  const properties = requireSchemaProperties(manifest, 'cli.jsonFileFields')
  const propFlags = new Set(Object.keys(properties).map(kebabCase))
  const seenFields = new Set<string>()
  const seenFlags = new Set<string>()
  const result: Array<{ field: string; flagName: string }> = []
  for (const item of raw) {
    const field = assertManifestFieldRef(manifest, item, 'cli.jsonFileFields[]', properties)
    if (seenFields.has(field)) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.jsonFileFields duplicates field "${field}"`,
        'invalid_action_manifest',
      )
    }
    seenFields.add(field)
    const flagName = `${kebabCase(field)}-file`
    if (
      RESERVED_FLAG_NAMES.has(flagName) ||
      (hasResultExtract && flagName === 'result-only') ||
      propFlags.has(flagName) ||
      seenFlags.has(flagName)
    ) {
      throw new CliError(
        `action ${manifestLabel(manifest)} cli.jsonFileFields derived flag "--${flagName}" collides with an existing or reserved flag`,
        'invalid_action_manifest',
      )
    }
    seenFlags.add(flagName)
    result.push({ field, flagName })
  }
  return result
}

async function readJsonFileOrStdin(flagName: string, rawPath: string, ctx: CommandContext): Promise<unknown> {
  let rawText: string
  if (rawPath === '-') {
    if (ctx.io.stdin.isTTY) {
      throw new CliError(`--${flagName} - requires piped stdin (stdin is a TTY)`, 'missing_stdin')
    }
    rawText = await ctx.io.stdin.readAll()
  } else {
    const fsp = await import('node:fs/promises')
    const target = path.resolve(ctx.cwd, expandHome(rawPath, ctx.env))
    let stat: Awaited<ReturnType<typeof fsp.stat>>
    try {
      stat = await fsp.stat(target)
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new CliError(`--${flagName} file not found: ${rawPath}`, 'flag_file_not_found')
      }
      throw new CliError(
        `--${flagName} failed to stat ${rawPath}: ${err instanceof Error ? err.message : String(err)}`,
        'flag_file_unreadable',
      )
    }
    if (!stat.isFile()) {
      throw new CliError(
        `--${flagName} does not point to a regular file (${rawPath}${stat.isDirectory() ? ', is a directory' : ''})`,
        'flag_not_a_file',
      )
    }
    try {
      rawText = await fsp.readFile(target, 'utf-8')
    } catch (err) {
      throw new CliError(
        `--${flagName} failed to read file ${rawPath}: ${err instanceof Error ? err.message : String(err)}`,
        'flag_file_unreadable',
      )
    }
  }
  try {
    return JSON.parse(rawText) as unknown
  } catch (err) {
    throw new CliError(
      `--${flagName} contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      'invalid_json',
    )
  }
}

function extractResponsePath(value: unknown, segments: readonly string[]): unknown {
  let current: unknown = value
  for (const seg of segments) {
    if (current === null || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, seg)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[seg]
  }
  return current
}

/**
 * Cross-platform path shape check (without regex platform fragility):
 * explicit relative prefixes (./ ../), leading ~ or ~/, or absolute paths on any platform
 * (POSIX /, Windows drive C:\ / C:/ and UNC \\server\share; leading \x on Windows also counts).
 * Everything else (e.g. demo, demo.js) is treated as a plain value (such as a saved workflow name).
 */
function isPathLike(raw: string): boolean {
  if (
    raw.startsWith('./') || raw.startsWith('../') ||
    raw.startsWith('.\\') || raw.startsWith('..\\') ||
    raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
  ) return true
  return isAbsoluteTargetPath(raw)
}

/** Expand leading ~ to the user's home directory; leave everything else untouched (Windows separators handled by fs). */
function expandHome(raw: string, env: NodeJS.ProcessEnv): string {
  if (raw === '~') return env['HOME'] ?? env['USERPROFILE'] ?? raw
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    const home = env['HOME'] ?? env['USERPROFILE']
    if (home === undefined) return raw
    return path.join(home, raw.slice(2))
  }
  return raw
}

/**
 * Resolve a readFileInto positional argument:
 * - Existing regular file -> read UTF-8 contents into the readFileInto target field.
 * - Path-like string that is not a regular file (missing, directory, etc.) -> fail explicitly (never guess or treat as a name).
 * - Non-path string -> coerce per schema type and write to the positional's own field.
 * Non-ENOENT stat/readFile I/O errors (permissions, invalid path, etc.) always propagate explicitly.
 */
async function resolveReadFilePositional(
  manifest: ActionManifest,
  pos: PluginActionCliPositionalSpec,
  raw: string,
  properties: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ field: string; value: unknown }> {
  const fsp = await import('node:fs/promises')
  const expanded = expandHome(raw, env)
  const target = path.resolve(cwd, expanded)
  let stat: Awaited<ReturnType<typeof fsp.stat>>
  try {
    stat = await fsp.stat(target)
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (isPathLike(raw)) {
        throw new CliError(
          `positional argument <${pos.field}> points to a missing path: ${raw}`,
          'positional_file_not_found',
        )
      }
      // Non-path form (e.g. saved workflow name): write to the positional's own field.
      return { field: pos.field, value: coercePositionalValue(raw, pos.field, properties[pos.field]) }
    }
    throw new CliError(
      `positional argument <${pos.field}> failed to read ${raw}: ${err instanceof Error ? err.message : String(err)}`,
      'positional_file_unreadable',
    )
  }
  if (!stat.isFile()) {
    throw new CliError(
      `positional argument <${pos.field}> does not point to a regular file (${raw}${stat.isDirectory() ? ', is a directory' : ''})`,
      'positional_not_a_file',
    )
  }
  let content: string
  try {
    content = await fsp.readFile(target, 'utf-8')
  } catch (err) {
    throw new CliError(
      `positional argument <${pos.field}> failed to read file ${raw}: ${err instanceof Error ? err.message : String(err)}`,
      'positional_file_unreadable',
    )
  }
  return { field: pos.readFileInto!, value: content }
}

/** Everything needed to bind CLI positional arguments onto the action input object. */
interface PositionalBinding {
  manifest: ActionManifest
  /** Raw CLI positional arguments in declaration order. */
  positionals: readonly string[]
  /** Input object under construction (receives the bound values). */
  input: Record<string, unknown>
  /** Whole `--input` JSON was passed: required positionals are no longer enforced locally. */
  hasWholeInput: boolean
  /** `inputSchema.properties`, for per-field type coercion. */
  properties: Record<string, unknown>
  cwd: string
  env: NodeJS.ProcessEnv
}

/**
 * Map positional arguments in declaration order into the input object:
 * - readFileInto: see resolveReadFilePositional.
 * - Field already supplied via property flag -> explicit conflict error (never silently overwrite).
 * - Required positional omitted without --input -> explicit missing_positional error.
 */
async function applyPositionals(binding: PositionalBinding): Promise<void> {
  const { manifest, positionals, input, hasWholeInput, properties, cwd, env } = binding
  const specs: PluginActionCliPositionalSpec[] = manifest.cli?.positional ?? []
  for (const [index, pos] of specs.entries()) {
    const raw = positionals[index]
    if (raw === undefined) {
      if (pos.required === true && !hasWholeInput && input[pos.field] === undefined) {
        throw new CliError(
          `missing positional argument <${pos.field}> (required by action ${manifest.pluginId}.${manifest.id})`,
          'missing_positional',
        )
      }
      continue
    }
    const resolved =
      pos.readFileInto !== undefined
        ? await resolveReadFilePositional(manifest, pos, raw, properties, cwd, env)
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

/** Command path segment rule shared by validation and the best-effort path of a rejected manifest. */
function isValidCommandSegment(seg: unknown): seg is string {
  return typeof seg === 'string' && seg.length > 0 && !seg.startsWith('-') && !seg.includes(' ') && !seg.includes('/') && !seg.includes(':')
}

/** Convert an ActionManifest into a dynamic CLI CommandSpec (validating path and cli extensions). */
export function dynamicCommandOf(manifest: ActionManifest): DynamicCommand {
  if (
    manifest === null ||
    typeof manifest !== 'object' ||
    typeof manifest.pluginId !== 'string' ||
    manifest.pluginId.length === 0 ||
    typeof manifest.id !== 'string' ||
    manifest.id.length === 0
  ) {
    throw new CliError('action manifest must be an object with non-empty pluginId and id', 'invalid_manifest')
  }
  if (
    manifest.visibility !== undefined &&
    manifest.visibility !== 'public' &&
    manifest.visibility !== 'ui' &&
    manifest.visibility !== 'internal'
  ) {
    throw new CliError(
      `action ${manifest.pluginId}.${manifest.id} has invalid visibility "${String(manifest.visibility)}"`,
      'invalid_manifest',
    )
  }
  if (isCoreNamespace(manifest.pluginId)) {
    throw new CliError(
      `action ${manifest.pluginId}.${manifest.id} belongs to reserved core:* namespace and is served by static core CLI commands`,
      'core_action',
    )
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
  const positionals = validatePositionals(manifest)
  const timeoutMs = validateTimeoutMs(manifest)
  const defaultCwd = validateDefaultCwd(manifest)
  const resultExtract = validateResultExtract(manifest)
  const resultFiles = validateResultFiles(manifest)
  const jsonFileFields = validateJsonFileFields(manifest, resultExtract !== undefined)
  const { flags, skipped } = flagsFromSchema(manifest.inputSchema)
  const propertyNames = schemaPropertyNames(manifest.inputSchema)
  const jsonFileFlagSpecs: FlagSpec[] = jsonFileFields.map(({ field, flagName }) => ({
    name: flagName,
    type: 'string',
    help: `read JSON value for "${field}" from local file path or "-" for piped stdin`,
  }))
  const resultOnlyFlagSpecs: FlagSpec[] =
    resultExtract !== undefined
      ? [
          {
            name: 'result-only',
            type: 'boolean',
            help:
              `print only ${resultExtract.path.join('.')} from the response` +
              (resultExtract.requiresFlag !== undefined ? ` (requires --${kebabCase(resultExtract.requiresFlag)})` : ''),
          },
        ]
      : []
  const inputHelp = skipped.length > 0
    ? `full input JSON; properties ${skipped.map((s) => `"${s}"`).join(', ')} have no standalone flags (name collision) and must be passed via --input`
    : 'full input JSON (mutually exclusive with property flags and positionals)'
  const description = manifest.cli?.description ?? manifest.description
  const pluginId = manifest.pluginId
  const actionId = manifest.id
  const declaredPositionals = positionals.length > 0
    ? positionals.map((p) => (p.required === true ? `<${p.field}>` : `[${p.field}]`)).join(' ')
    : undefined
  const spec: CommandSpec = {
    path: segments,
    description: `${description} (plugin action ${pluginId}.${actionId})`,
    flags: [
      ...flags,
      ...jsonFileFlagSpecs,
      ...resultOnlyFlagSpecs,
      { name: 'input', type: 'json', help: inputHelp },
      { name: 'current', type: 'boolean', help: 'attach conversation context from HELMX_CONVERSATION_ID' },
    ],
    positional: [
      ...(resultFiles !== undefined ? [`<${resultFiles.outDirPositional}>`] : []),
      ...(declaredPositionals !== undefined ? [declaredPositionals] : []),
    ].join(' ') || undefined,
    async run(ctx) {
      const { parseFlags } = await import('./args.js')
      // Enforce required checks below rather than in parseFlags (since whole --input satisfies required fields)
      const parseSpecs = [
        ...flags.map((f) => ({ ...f, required: false })),
        ...jsonFileFlagSpecs,
        ...resultOnlyFlagSpecs,
        { name: 'input', type: 'json' as const },
        { name: 'current', type: 'boolean' as const },
      ]
      const parsed = parseFlags(parseSpecs, ctx.args)
      // The local result directory (`cli.resultFiles`) is the first positional; it is validated here and
      // stripped before `cli.positional` mapping (it is a CLI-only argument and never reaches the Hub).
      let outDir: string | undefined
      let inputPositionals: readonly string[] = parsed.positionals
      if (resultFiles !== undefined) {
        const rawOutDir = parsed.positionals[0]
        if (rawOutDir === undefined) {
          throw new CliError(
            `missing positional argument <${resultFiles.outDirPositional}> (local directory receiving the response files)`,
            'missing_positional',
          )
        }
        outDir = path.resolve(ctx.cwd, rawOutDir)
        // Refuse filesystem root / symlinked / non-directory targets before contacting the Hub.
        assertSafeLocalOutDir(outDir)
        inputPositionals = parsed.positionals.slice(1)
      }
      if (parsed.flags.has('input')) {
        // When using --input, reject any extra positionals (including tokens after `--`) instead of silently dropping them
        if (inputPositionals.length > 0) {
          throw new CliError(
            `unexpected positional argument(s): ${inputPositionals.join(' ')} (this command takes no positionals when using --input)${booleanPositionalHint(inputPositionals)}`,
            'unexpected_positional',
          )
        }
        for (const flag of [...flags, ...jsonFileFlagSpecs]) {
          if (parsed.flags.has(flag.name)) {
            throw new CliError(`--input and property flag --${flag.name} are mutually exclusive`, 'conflicting_flags')
          }
        }
      } else {
        // When no positionals are declared, reject any positional arguments instead of silently dropping them
        if (positionals.length === 0 && inputPositionals.length > 0) {
          throw new CliError(
            `unexpected positional argument(s): ${inputPositionals.join(' ')} (this action accepts no positionals; use --flag or --input)${booleanPositionalHint(inputPositionals)}`,
            'unexpected_positional',
          )
        }
      }
      let input: unknown
      if (parsed.flags.has('input')) {
        input = parsed.flags.get('input')
      } else {
        // Null-prototype object prevents __proto__ property assignment from mutating the prototype chain (defense in depth alongside manifest validation)
        const obj: Record<string, unknown> = Object.create(null)
        for (const [flagName, value] of parsed.flags) {
          if (flagName === 'current' || flagName === 'result-only') continue
          const propName = propertyNames.get(flagName)
          if (propName === undefined) continue
          obj[propName] = value
        }
        for (const { field, flagName } of jsonFileFields) {
          const fileArg = parsed.flags.get(flagName)
          if (fileArg === undefined) continue
          if (obj[field] !== undefined) {
            throw new CliError(
              `--${kebabCase(field)} and --${flagName} are mutually exclusive`,
              'conflicting_flags',
            )
          }
          obj[field] = await readJsonFileOrStdin(flagName, String(fileArg), ctx)
        }
        // Apply positionals last: conflicts with same-named property flags fail explicitly (never silently overwritten)
        await applyPositionals({
          manifest,
          positionals: inputPositionals,
          input: obj,
          hasWholeInput: false,
          properties: schemaPropertiesOf(manifest.inputSchema) ?? {},
          cwd: ctx.cwd,
          env: ctx.env,
        })
        if (defaultCwd !== undefined) {
          const nodeVal = defaultCwd.nodeIdField !== undefined ? obj[defaultCwd.nodeIdField] : undefined
          const suppressed =
            parsed.flags.get('current') === true ||
            (defaultCwd.unlessFields?.some((u) => obj[u] !== undefined) ?? false) ||
            (nodeVal !== undefined && nodeVal !== 'local')
          if (!suppressed && obj[defaultCwd.field] === undefined) {
            obj[defaultCwd.field] = ctx.cwd
          }
        }
        input = obj
      }
      // Final required-field check (covers both schema.required and positional.required; skipped when --input is passed, leaving validation to the server)
      if (!parsed.flags.has('input')) {
        const required = (manifest.inputSchema as { required?: unknown }).required
        if (Array.isArray(required)) {
          for (const name of required as string[]) {
            if ((input as Record<string, unknown>)[name] === undefined) {
              const flagName = [...propertyNames.entries()].find(([, n]) => n === name)?.[0]
              throw new CliError(
                `missing required option --${flagName ?? name} (or positional <${name}>)`,
                'missing_required_flag',
              )
            }
          }
        }
      }
      const resultOnly = resultExtract !== undefined && parsed.flags.get('result-only') === true
      if (resultOnly && resultExtract.requiresFlag !== undefined) {
        const reqVal =
          input !== null && typeof input === 'object' && !Array.isArray(input) && Object.hasOwn(input, resultExtract.requiresFlag)
            ? (input as Record<string, unknown>)[resultExtract.requiresFlag]
            : undefined
        if (reqVal !== true) {
          throw new CliError(
            `--result-only requires --${kebabCase(resultExtract.requiresFlag)}`,
            'missing_required_flag',
          )
        }
      }
      const body: Record<string, unknown> = { input }
      if (parsed.flags.get('current') === true) {
        body.conversationId = resolveConversationTarget(parsed.flags, undefined, ctx.env)
      }
      const hub = await ctx.hub()
      const result = await hub.request<unknown>(
        'POST',
        `/api/actions/${encodeURIComponent(pluginId)}/${encodeURIComponent(actionId)}`,
        { body, ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
      )
      if (resultOnly) {
        const extracted = extractResponsePath(result, resultExtract.path)
        if (extracted === undefined) {
          if (ctx.json) ctx.io.out('null\n')
        } else {
          printValue(ctx.io, extracted, ctx.json)
        }
        return
      }
      if (resultFiles !== undefined && outDir !== undefined) {
        const record =
          result !== null && typeof result === 'object' && !Array.isArray(result)
            ? (result as Record<string, unknown>)
            : undefined
        if (record === undefined || !Object.hasOwn(record, resultFiles.field)) {
          throw new CliError(
            `Hub response is missing the "${resultFiles.field}" file map expected by cli.resultFiles`,
            'invalid_response',
          )
        }
        const files = parseResultFileMap(record[resultFiles.field], `"${resultFiles.field}" file map`)
        const warnings =
          resultFiles.warningsField !== undefined && Object.hasOwn(record, resultFiles.warningsField)
            ? parseResultWarnings(record[resultFiles.warningsField], `"${resultFiles.warningsField}" warnings`)
            : []
        const written = await writeResultFilesAtomically(outDir, files)
        if (ctx.json) {
          printValue(ctx.io, { outDir, fileCount: written.length, files: written, warnings }, true)
          return
        }
        printValue(
          ctx.io,
          `wrote ${written.length} file${written.length === 1 ? '' : 's'} to ${outDir}`,
          false,
        )
        for (const warning of warnings) {
          printValue(ctx.io, `warning: ${warning}`, false)
        }
        return
      }
      printValue(ctx.io, result, ctx.json)
    },
  }
  return { spec, manifest }
}

/** A manifest rejected by CLI boundary validation; kept so callers can report it instead of silently dropping it. */
export interface SkippedAction {
  /** `pluginId.id` when both are non-empty strings, otherwise a short JSON preview of the malformed entry. */
  action: string
  /** Best-effort intended command path (well-formed cli.command, else the default path); undefined when neither derives. */
  path: readonly string[] | undefined
  /** The boundary error, preserved verbatim so invoking this action reproduces the original code and message. */
  error: CliError
}

/** Manifest boundary codes that are isolated per entry; any other failure (unexpected CliError, internal error) still aborts the load. */
const SKIPPABLE_MANIFEST_CODES: ReadonlySet<string> = new Set(['invalid_manifest', 'invalid_action_manifest', 'invalid_command_path'])

function intendedPathOf(manifest: Partial<ActionManifest>): readonly string[] | undefined {
  const command = manifest.cli?.command
  if (Array.isArray(command) && command.length > 0 && command.every(isValidCommandSegment)) return command
  if (typeof manifest.pluginId === 'string' && manifest.pluginId.length > 0 && typeof manifest.id === 'string' && manifest.id.length > 0) {
    return [stripBuiltinNamespace(manifest.pluginId), manifest.id]
  }
  return undefined
}

/** Identity + intended path of a rejected manifest (never trusts its shape: used for diagnostics only). */
function skippedActionOf(manifest: unknown, error: CliError): SkippedAction {
  const partial = manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest) ? (manifest as Partial<ActionManifest>) : {}
  let action: string
  if (
    typeof partial.pluginId === 'string' && partial.pluginId.length > 0 &&
    typeof partial.id === 'string' && partial.id.length > 0
  ) {
    action = `${partial.pluginId}.${partial.id}`
  } else {
    // No identity to report: fall back to a bounded preview of the raw entry so the offending payload is still findable
    const preview = JSON.stringify(manifest) ?? String(manifest)
    action = `malformed manifest entry ${preview.length > 120 ? `${preview.slice(0, 117)}...` : preview}`
  }
  return { action, path: intendedPathOf(partial), error }
}

/** Human-readable one-liner for a skipped manifest (help diagnostics and stderr warnings share this text). */
export function describeSkippedAction(skipped: SkippedAction): string {
  return `plugin action ${skipped.action} skipped [${skipped.error.code}]: ${skipped.error.message}`
}

/** `--json` warning envelope, shaped like the error envelope so stderr stays machine-readable line by line. */
export interface SkippedActionWarning {
  warning: { code: string; message: string; details: { action: string; command?: string } }
}

export function warningEnvelope(skipped: SkippedAction): SkippedActionWarning {
  const details: { action: string; command?: string } = { action: skipped.action }
  if (skipped.path !== undefined) details.command = skipped.path.join(' ')
  return { warning: { code: skipped.error.code, message: skipped.error.message, details } }
}

/**
 * Report skipped manifests as non-fatal warnings on stderr (exit code and stdout payload untouched):
 * `Warning: ...` lines for humans, one `{ warning: {...} }` JSON line each under --json.
 */
export function warnSkippedActions(io: Pick<Io, 'err'>, json: boolean, skipped: readonly SkippedAction[]): void {
  for (const entry of skipped) {
    io.err(json ? `${JSON.stringify(warningEnvelope(entry))}\n` : `Warning: ${describeSkippedAction(entry)}\n`)
  }
}

/** The skipped manifest whose intended path is a prefix of the invoked non-option tokens, if any. */
export function findSkippedInvocation(skipped: readonly SkippedAction[], tokens: readonly string[]): SkippedAction | undefined {
  return skipped.find(
    (entry) => entry.path !== undefined && entry.path.length > 0 && entry.path.length <= tokens.length && entry.path.every((seg, i) => tokens[i] === seg),
  )
}

/** Verify a dynamic command does not collide with or shadow an existing command path prefix. */
export function assertNoConflict(existingPaths: readonly (readonly string[])[], candidate: readonly string[]): void {
  const joined = candidate.join(' ')
  for (const existing of existingPaths) {
    const other = existing.join(' ')
    if (other === joined) {
      throw new CliError(`plugin action command "helmx ${joined}" conflicts with existing command`, 'command_conflict')
    }
    // Prefix overlap also counts as a conflict to avoid shadowing parent commands (e.g. ["tasks"] intercepting `tasks list`)
    const minLen = Math.min(existing.length, candidate.length)
    if (minLen > 0 && existing.slice(0, minLen).join(' ') === candidate.slice(0, minLen).join(' ')) {
      throw new CliError(
        `plugin action command "helmx ${joined}" has a path prefix conflict with existing command "helmx ${other}"`,
        'command_conflict',
      )
    }
  }
}

export interface DynamicRegistry {
  /** All non-hidden dynamic commands (with their manifest references). */
  commands: DynamicCommand[]
  /** Manifests rejected by boundary validation (fault-isolated: never block `commands`). */
  skipped: SkippedAction[]
}

/**
 * Fetch /api/actions and build dynamic commands. Invalid manifests are skipped and reported in
 * `skipped` (hidden / core:* entries are legitimately not CLI commands and are dropped silently),
 * while command path conflicts still fail explicitly: an ambiguous command tree is a global
 * consistency failure that cannot be isolated to one entry.
 */
export async function loadDynamicCommands(hub: HubClient, corePaths: readonly (readonly string[])[]): Promise<DynamicRegistry> {
  const manifests = await hub.get<ActionManifest[]>('/api/actions')
  if (!Array.isArray(manifests)) {
    throw new CliError('GET /api/actions response must be an array', 'invalid_response')
  }
  const taken: (readonly string[])[] = [...corePaths]
  const commands: DynamicCommand[] = []
  const skipped: SkippedAction[] = []
  const seen = new Map<string, string>() // path -> pluginId.actionId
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
      throw new CliError(
        `duplicate plugin action command "helmx ${key}": registered by both ${prev} and ${manifest.pluginId}.${manifest.id}`,
        'command_conflict',
      )
    }
    seen.set(key, `${manifest.pluginId}.${manifest.id}`)
    taken.push(dyn.spec.path)
    commands.push(dyn)
  }
  return { commands, skipped }
}
