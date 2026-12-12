/**
 * Shared foundation for static core commands: CommandSpec/CommandContext contracts and cross-domain helpers.
 * Depends only on base layers (hub-client / args / output / errors / options / credentials).
 */
import { checkSchema, type JsonSchema } from '@helmx/protocol'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { booleanPositionalHint, flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import type { HubClient } from '../hub-client.js'
import type { Io } from '../options.js'
import { printText, printValue } from '../output.js'

export interface CommandContext {
  io: Io
  env: NodeJS.ProcessEnv
  json: boolean
  args: string[]
  flags: Map<string, unknown>
  positionals: string[]
  doubleDashIndex?: number
  dataDir: string
  /** CLI process working directory: sole base for resolving local relative paths (never silently switched by HELMX_CWD). */
  cwd: string
  hub(): Promise<HubClient>
}

export interface CommandSpec {
  path: readonly string[]
  description: string
  flags?: readonly FlagSpec[]
  positional?: string
  run(ctx: CommandContext): Promise<void | number>
}

export const CURRENT_CONVERSATION_FLAG: FlagSpec = {
  name: 'current',
  type: 'boolean',
  help: 'use HELMX_CONVERSATION_ID from environment',
}

export const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function parsePositiveInt(raw: string, what: string, code = 'invalid_id'): number {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed)) || Number(trimmed) <= 0) {
    throw new CliError(`${what} must be a positive integer, got "${raw}"`, code)
  }
  return Number(trimmed)
}

export function requirePositional(
  positionals: readonly string[],
  index: number,
  what: string,
  code = 'missing_id',
): string {
  const value = positionals[index]
  if (value === undefined) throw new CliError(`missing <${what}> positional argument`, code)
  return value
}

/** Ensure no extra positional arguments appear starting at fromIndex (never silently drop excess arguments). */
export function assertNoExtraPositionals(
  positionals: readonly string[],
  fromIndex: number,
  what = 'positional argument(s)',
): void {
  if (positionals.length > fromIndex) {
    const extra = positionals.slice(fromIndex)
    throw new CliError(
      `unexpected ${what}: ${extra.join(' ')}${booleanPositionalHint(extra)}`,
      'unexpected_positional',
    )
  }
}

export function resolveDirArgument(ctx: CommandContext): string {
  const rawDir = ctx.flags.get('dir')
  const dirFlag = typeof rawDir === 'string' && rawDir.length > 0 ? rawDir : undefined
  const positionalDir = ctx.positionals[0]
  if (dirFlag !== undefined && positionalDir !== undefined) {
    throw new CliError('--dir and positional <dir> are mutually exclusive', 'conflicting_flags')
  }
  assertNoExtraPositionals(ctx.positionals, positionalDir !== undefined ? 1 : 0)
  return path.resolve(ctx.cwd, dirFlag ?? positionalDir ?? ctx.cwd)
}

function readCurrentConversationId(env: NodeJS.ProcessEnv): number {
  const raw = env['HELMX_CONVERSATION_ID']
  if (!raw?.trim()) {
    throw new CliError('--current requires HELMX_CONVERSATION_ID to be set', 'current_conversation_missing')
  }
  return parsePositiveInt(raw, 'HELMX_CONVERSATION_ID')
}

export function resolveConversationTarget(
  flags: Map<string, unknown>,
  positionalId: string | undefined,
  env: NodeJS.ProcessEnv,
): number {
  const current = flags.get('current') === true
  if (positionalId !== undefined && current) {
    throw new CliError('conversation ID and --current are mutually exclusive', 'conflicting_flags')
  }
  if (positionalId !== undefined) return parsePositiveInt(positionalId, 'conversation ID')
  if (current) return readCurrentConversationId(env)
  throw new CliError(
    'missing conversation target: pass an explicit <id> or --current (reads HELMX_CONVERSATION_ID)',
    'missing_conversation_target',
  )
}

export function resolveConversationTargets(
  flags: Map<string, unknown>,
  positionalIds: readonly string[],
  env: NodeJS.ProcessEnv,
): number[] {
  const current = flags.get('current') === true
  if (positionalIds.length > 0 && current) {
    throw new CliError('conversation IDs and --current are mutually exclusive', 'conflicting_flags')
  }
  if (positionalIds.length > 0) {
    return [...new Set(positionalIds.map((raw) => parsePositiveInt(raw, 'conversation ID')))]
  }
  if (current) return [readCurrentConversationId(env)]
  throw new CliError(
    'missing conversation target: pass one or more <id> arguments or --current (reads HELMX_CONVERSATION_ID)',
    'missing_conversation_target',
  )
}

export function resolveConversationFlag(
  flags: Map<string, unknown>,
  env: NodeJS.ProcessEnv,
  validateExplicit = true,
): number | undefined {
  const hasConv = flags.has('conversation')
  const useCurrent = flags.get('current') === true
  if (hasConv && useCurrent) {
    throw new CliError('--conversation and --current are mutually exclusive', 'conflicting_flags')
  }
  if (hasConv) {
    const val = flags.get('conversation')
    if (validateExplicit && (typeof val !== 'number' || !Number.isSafeInteger(val) || val <= 0)) {
      throw new CliError('--conversation must be a positive integer conversation ID', 'invalid_flag_value')
    }
    return val as number
  }
  return useCurrent ? resolveConversationTarget(flags, undefined, env) : undefined
}

export function assertNotSelfTarget(
  env: NodeJS.ProcessEnv,
  targetIds: readonly number[],
  code: 'self_delete_forbidden' | 'self_watch_forbidden',
  messageFor: (selfId: number) => string,
): void {
  if (env['HELMX_ENV'] !== '1') return
  const selfId = Number(env['HELMX_CONVERSATION_ID'])
  if (Number.isSafeInteger(selfId) && selfId > 0 && targetIds.includes(selfId)) {
    throw new CliError(messageFor(selfId), code)
  }
}

export function assertResponseSchema<T>(schema: JsonSchema, value: unknown, message: string): T {
  if (!checkSchema<T>(schema, value)) throw new CliError(message, 'invalid_response')
  return value
}

export function assertArrayResponse(value: unknown, message: string): void {
  if (!Array.isArray(value)) throw new CliError(message, 'invalid_response')
}

export function defineSafeProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

export function parseStringListFlag(
  raw: unknown,
  flagName: string,
  options?: { readonly strictNonEmpty?: boolean; readonly allowJson?: boolean },
): string[] {
  const strict = options?.strictNonEmpty === true
  if (typeof raw !== 'string') {
    throw new CliError(`--${flagName} must be a JSON array or comma-separated string`, 'invalid_flag_value')
  }
  const trimmed = raw.trim()
  if (strict && trimmed === '') {
    throw new CliError(
      `--${flagName} must be a non-empty comma-separated list or JSON string array`,
      'invalid_flag_value',
    )
  }
  if (options?.allowJson !== false && trimmed.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (err) {
      throw new CliError(`--${flagName} invalid JSON: ${errMessage(err)}`, 'invalid_flag_value')
    }
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) {
      throw new CliError(`--${flagName} JSON must be a string array`, 'invalid_flag_value')
    }
    if (strict && (parsed.length === 0 || parsed.some((x) => x.trim() === ''))) {
      throw new CliError(
        `--${flagName} JSON array must be non-empty and contain only non-empty strings`,
        'invalid_flag_value',
      )
    }
    return strict ? parsed.map((x) => x.trim()) : (parsed as string[])
  }
  if (!strict && trimmed === '') return []
  const items = raw.split(',').map((s) => s.trim())
  if (strict) {
    if (items.some((s) => s.length === 0)) {
      throw new CliError(`--${flagName} must not contain empty items`, 'invalid_flag_value')
    }
    return items
  }
  return items.filter((s) => s.length > 0)
}

export const coerceTags = (raw: unknown): string[] => parseStringListFlag(raw, 'tags')

export function coerceMetaFlag(raw: unknown, flagName: string): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError(`--${flagName} must be a JSON object`, 'invalid_flag_value')
  }
  return raw as Record<string, unknown>
}

export const readInputBaseObject = (flags: Map<string, unknown>): Record<string, unknown> =>
  flags.has('input') ? { ...coerceMetaFlag(flags.get('input'), 'input') } : {}

export function requireJsonInput(flags: Map<string, unknown>): unknown {
  const value = flags.get('input')
  if (value === undefined) throw new CliError('missing required option --input <json>', 'missing_required_flag')
  return value
}

export function repeatedValues(flags: Map<string, unknown>, name: string): string[] {
  const v = flags.get(name)
  return Array.isArray(v) ? (v as string[]) : []
}

export function parseKeyValues(rawItems: readonly string[], flagName: string): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null)
  for (const item of rawItems) {
    const eq = item.indexOf('=')
    if (eq <= 0) {
      throw new CliError(`--${flagName} must be in key=value format, got "${item}"`, 'invalid_flag_value')
    }
    const raw = item.slice(eq + 1)
    let val: string | number | boolean = raw
    if (raw === 'true') val = true
    else if (raw === 'false') val = false
    else if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw) && Number.isFinite(Number(raw))) {
      val = Number(raw)
    }
    defineSafeProperty(out, item.slice(0, eq), val)
  }
  return out
}

export function expandHome(raw: string, env: NodeJS.ProcessEnv): string {
  const home = env['HOME'] ?? env['USERPROFILE']
  if (raw === '~') return home ?? raw
  if ((raw.startsWith('~/') || raw.startsWith('~\\')) && home !== undefined) {
    return path.join(home, raw.slice(2))
  }
  return raw
}

export async function readLocalTextFile(
  flagName: string,
  rawPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const fsp = await import('node:fs/promises')
  const target = path.resolve(cwd, expandHome(rawPath, env))
  let stat: Awaited<ReturnType<typeof fsp.stat>>
  try {
    stat = await fsp.stat(target)
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new CliError(`--${flagName} file not found: ${rawPath}`, 'flag_file_not_found')
    }
    throw new CliError(`--${flagName} failed to stat ${rawPath}: ${errMessage(err)}`, 'flag_file_unreadable')
  }
  if (!stat.isFile()) {
    throw new CliError(
      `--${flagName} does not point to a regular file (${rawPath}${stat.isDirectory() ? ', is a directory' : ''})`,
      'flag_not_a_file',
    )
  }
  try {
    return await fsp.readFile(target, 'utf-8')
  } catch (err) {
    throw new CliError(`--${flagName} failed to read file ${rawPath}: ${errMessage(err)}`, 'flag_file_unreadable')
  }
}

export async function readJsonFileOrStdin(
  flagName: string,
  rawPath: string,
  ctx: CommandContext,
): Promise<unknown> {
  let rawText: string
  if (rawPath === '-') {
    if (ctx.io.stdin.isTTY) {
      throw new CliError(`--${flagName} - requires piped stdin (stdin is a TTY)`, 'missing_stdin')
    }
    rawText = await ctx.io.stdin.readAll()
  } else {
    rawText = await readLocalTextFile(flagName, rawPath, ctx.cwd, ctx.env)
  }
  try {
    return JSON.parse(rawText) as unknown
  } catch (err) {
    throw new CliError(`--${flagName} contains invalid JSON: ${errMessage(err)}`, 'invalid_json')
  }
}

/**
 * Resolve a secret value without requiring it in argv (avoiding `ps` / shell-history leaks):
 * explicit flag > masked TTY prompt > first line of piped stdin.
 * Do not trim whitespace since secrets/passwords may contain intentional spaces.
 */
export async function resolveSecretValue(
  ctx: CommandContext,
  explicit: string | undefined,
  options: { flagName: string; prompt: string; missingCode: string },
): Promise<string> {
  if (explicit !== undefined) {
    if (explicit.length === 0) throw new CliError(`--${options.flagName} cannot be empty`, options.missingCode)
    return explicit
  }
  const value = ctx.io.stdin.isTTY
    ? ctx.io.stdin.readSecret !== undefined
      ? await ctx.io.stdin.readSecret(options.prompt)
      : undefined
    : (await ctx.io.stdin.readAll()).split(/\r?\n/, 1)[0]
  if (!value) {
    throw new CliError(
      `missing ${options.flagName}: enter interactively in a TTY, pipe via stdin, or pass --${options.flagName} <value>`,
      options.missingCode,
    )
  }
  return value
}

export const printResult = (ctx: CommandContext, value: unknown): void => printValue(ctx.io, value, ctx.json)
export const printPlainText = (ctx: CommandContext, text: string): void => printText(ctx.io, text)

export function validateEnum(raw: unknown, values: readonly string[], flagName: string): string {
  if (typeof raw !== 'string' || !values.includes(raw)) {
    throw new CliError(`--${flagName} must be ${values.join('|')}, got "${String(raw)}"`, 'invalid_flag_value')
  }
  return raw
}

/** Resolve a path against the CLI caller's cwd (never silently switched to HELMX_CWD). */
export function resolveCallerPath(
  ctx: CommandContext,
  requested: string,
): { resolvedPath: string; sessionCwd?: string } {
  const resolvedPath = path.resolve(ctx.cwd, requested)
  const managed = ctx.env['HELMX_ENV'] === '1' ? ctx.env['HELMX_CWD'] : undefined
  return { resolvedPath, sessionCwd: managed && managed !== ctx.cwd ? managed : undefined }
}

export const pathDetails = (
  requested: string,
  resolvedPath: string,
  ctx: CommandContext,
  sessionCwd?: string,
): Record<string, string> => ({
  requestedPath: requested,
  resolvedPath,
  cliCwd: ctx.cwd,
  ...(sessionCwd !== undefined ? { sessionCwd } : {}),
})

export function pathDiagLines(
  requested: string,
  resolvedPath: string,
  ctx: CommandContext,
  sessionCwd?: string,
): string {
  const hint =
    sessionCwd !== undefined
      ? `\n  conversation cwd (HELMX_CWD)=${sessionCwd} (directory difference is normal when cd'ing; relative paths still resolve against CLI cwd)`
      : ''
  return `\n  requested path=${requested}\n  resolved path=${resolvedPath}\n  CLI cwd=${ctx.cwd}${hint}`
}

const WRITE_ERRNO_HINTS: Readonly<Record<string, string>> = {
  EEXIST: ' (parent path exists and is not a directory)',
  ENOTDIR: ' (parent path contains a non-directory component)',
  EISDIR: ' (target path is an existing directory; pass a file path instead)',
  EACCES: ' (permission denied creating directory or writing target file)',
  EPERM: ' (permission denied creating directory or writing target file)',
  EROFS: ' (target filesystem is read-only)',
  ENOENT: ' (target parent directory does not exist)',
}

async function writeDownloadedOutput(
  ctx: CommandContext,
  response: Response,
  output: string,
  what: string,
): Promise<void> {
  const fsp = await import('node:fs/promises')
  const { randomUUID } = await import('node:crypto')
  const { resolvedPath, sessionCwd } = resolveCallerPath(ctx, output)
  const diag = pathDiagLines(output, resolvedPath, ctx, sessionCwd)
  const details = pathDetails(output, resolvedPath, ctx, sessionCwd)
  const writeFailure = (err: unknown): CliError => {
    const code = err !== null && typeof err === 'object' ? (err as NodeJS.ErrnoException).code : undefined
    const hint = code ? (WRITE_ERRNO_HINTS[code] ?? '') : ''
    return new CliError(`failed to write ${what} file (${errMessage(err)})${hint}${diag}`, 'write_failed', 1, details)
  }
  const tmpPath = path.join(path.dirname(resolvedPath), `.helmx-dl-${process.pid}-${randomUUID().slice(0, 8)}.tmp`)
  let handle: FileHandle | undefined
  try {
    await fsp.mkdir(path.dirname(resolvedPath), { recursive: true })
    const existing = await fsp.stat(resolvedPath).catch((e: unknown) =>
      (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? undefined : Promise.reject(e),
    )
    if (existing?.isDirectory()) {
      throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${resolvedPath}'`), {
        code: 'EISDIR',
      })
    }
    handle = await fsp.open(tmpPath, 'w')
  } catch (err) {
    await response.body?.cancel().catch(() => {})
    throw writeFailure(err)
  }
  let phase: 'download' | 'write' = 'download'
  let totalBytes = 0
  try {
    if (response.body !== null) {
      const reader = response.body.getReader()
      try {
        for (;;) {
          phase = 'download'
          const { done, value } = await reader.read()
          if (done) break
          if (value.byteLength === 0) continue
          phase = 'write'
          for (let written = 0; written < value.byteLength; ) {
            written += (await handle.write(value, written, value.byteLength - written)).bytesWritten
          }
          totalBytes += value.byteLength
        }
      } finally {
        reader.releaseLock()
      }
    }
    phase = 'write'
    await handle.close()
    handle = undefined
    await fsp.rename(tmpPath, resolvedPath)
  } catch (err) {
    if (handle !== undefined) await handle.close().catch(() => {})
    await fsp.rm(tmpPath, { force: true }).catch(() => {})
    throw phase === 'download'
      ? new CliError(`failed to download ${what} content (${errMessage(err)})${diag}`, 'download_failed', 1, details)
      : writeFailure(err)
  }
  if (ctx.json) printValue(ctx.io, { written: resolvedPath, bytes: totalBytes }, true)
  else ctx.io.out(`wrote ${resolvedPath} (${totalBytes} bytes)\n`)
}

export async function downloadOrReadText(
  ctx: CommandContext,
  reqPath: string,
  opts: {
    what: string
    isText: (contentType: string) => boolean
    formatJson: (text: string, contentType: string) => unknown
  },
): Promise<void> {
  const output = flagValue<string>(ctx.flags, 'output')
  if (output !== undefined) {
    if (output.trim() === '') throw new CliError('--output path cannot be empty', 'invalid_flag_value')
    if (output.endsWith('/') || output.endsWith('\\')) {
      throw new CliError(`--output must be a file path, not a directory: "${output}"`, 'invalid_flag_value')
    }
  }
  const response = await (await ctx.hub()).raw(reqPath)
  if (output !== undefined) {
    await writeDownloadedOutput(ctx, response, output, opts.what)
    return
  }
  const contentType = response.headers.get('content-type') ?? ''
  if (!opts.isText(contentType)) {
    await response.body?.cancel().catch(() => {})
    throw new CliError(
      `${opts.what} is binary (${contentType || 'unknown type'}): use --output <path>`,
      'binary_content_requires_output',
    )
  }
  const text = await response.text()
  if (ctx.json) printValue(ctx.io, opts.formatJson(text, contentType), true)
  else printPlainText(ctx, text)
}
