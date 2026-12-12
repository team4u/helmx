/**
 * Local offline SDK type snapshot sync (`helmx plugins types [dir]`):
 * writes `.helmx/types/` declarations into an external plugin directory without contacting Hub
 * and without destructively modifying existing `tsconfig.json`.
 */
import { isOutsideBase, swapDirectoryAtomically } from '@helmx/env-io'
import { isPlainObject } from '@helmx/protocol'
import { randomUUID } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { CliError } from '../errors.js'
import { HELMX_SDK_TSCONFIG_PATHS } from './scaffold-templates.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { errMessage, printResult, resolveDirArgument } from './shared.js'

export const SDK_TYPES_SUBDIR = '.helmx/types'

export interface SdkTypesBundle {
  readonly formatVersion: number
  readonly sdkVersion: string
  readonly files: Readonly<Record<string, string>>
}

export type TsconfigTypesStatus = 'configured' | 'missing' | 'needs_paths' | 'unreadable'

export interface SyncPluginTypesResult {
  readonly dir: string
  readonly typesDir: string
  readonly sdkVersion: string
  readonly filesWritten: number
  readonly files: readonly string[]
  readonly tsconfigPath: string
  readonly tsconfigStatus: TsconfigTypesStatus
  readonly recommendedCompilerOptions: {
    readonly baseUrl: '.'
    readonly paths: Readonly<Record<string, readonly string[]>>
  }
}

let cachedBundle: SdkTypesBundle | undefined
const REQUIRED_DECLARATIONS = [
  'protocol/index.d.ts',
  'protocol/browser.d.ts',
  'ui/index.d.ts',
  'plugin-client/index.d.ts',
] as const
const isNotFoundErrno = (err: unknown): boolean => err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT'

function isSafeRelativePosixPath(rel: string): boolean {
  return (
    rel.length > 0 &&
    !rel.startsWith('/') &&
    !rel.includes('\\') &&
    !rel.includes('\0') &&
    rel.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
  )
}

function validateSdkTypesBundle(raw: unknown): SdkTypesBundle {
  if (!isPlainObject(raw)) {
    throw new CliError('embedded SDK types bundle is corrupt (expected object)', 'sdk_types_corrupt')
  }
  if (raw['formatVersion'] !== 2 || typeof raw['sdkVersion'] !== 'string') {
    throw new CliError('embedded SDK types bundle has unsupported format or version', 'sdk_types_corrupt')
  }
  const filesRaw = raw['files']
  if (!isPlainObject(filesRaw)) {
    throw new CliError('embedded SDK types bundle is missing files map', 'sdk_types_corrupt')
  }
  const files: Record<string, string> = {}
  for (const [rel, content] of Object.entries(filesRaw)) {
    if (!isSafeRelativePosixPath(rel) || typeof content !== 'string') {
      throw new CliError(`embedded SDK types bundle contains invalid entry: ${rel}`, 'sdk_types_corrupt')
    }
    files[rel] = content
  }
  for (const required of REQUIRED_DECLARATIONS) {
    if (!(required in files)) {
      throw new CliError(`embedded SDK types bundle is missing required declaration: ${required}`, 'sdk_types_corrupt')
    }
  }
  return { formatVersion: 2, sdkVersion: raw['sdkVersion'], files }
}

function decodeSdkTypesPayload(payload: string, source: 'embedded' | 'built'): SdkTypesBundle {
  try {
    return validateSdkTypesBundle(JSON.parse(inflateRawSync(Buffer.from(payload, 'base64')).toString('utf8')))
  } catch (err) {
    if (err instanceof CliError) throw err
    throw new CliError(`failed to decode ${source} SDK types snapshot: ${errMessage(err)}`, 'sdk_types_corrupt')
  }
}

/**
 * Load the SDK declaration bundle: built CLI decodes the inlined payload; source-execution mode
 * delegates to the workspace generator via a computed dynamic URL so esbuild never pulls
 * `typescript` into the single-file CLI artifact.
 */
export async function loadSdkTypesBundle(): Promise<SdkTypesBundle> {
  if (cachedBundle !== undefined) return cachedBundle
  const { EMBEDDED_SDK_TYPES_PAYLOAD } = await import('../sdk-types-snapshot.js')
  if (typeof EMBEDDED_SDK_TYPES_PAYLOAD === 'string' && EMBEDDED_SDK_TYPES_PAYLOAD.length > 0) {
    cachedBundle = decodeSdkTypesPayload(EMBEDDED_SDK_TYPES_PAYLOAD, 'embedded')
    return cachedBundle
  }
  const generatorUrl = new URL(['..', '..', 'scripts', 'generate-sdk-types.mjs'].join('/'), import.meta.url).href
  try {
    const gen = (await import(generatorUrl)) as {
      verifyBuiltSdkTypesSnapshot?: () => { outFile: string } | null
      buildSdkTypesBundle?: () => unknown
    }
    if (typeof gen.verifyBuiltSdkTypesSnapshot !== 'function' || typeof gen.buildSdkTypesBundle !== 'function') {
      throw new CliError(
        'workspace SDK types generator does not export verifyBuiltSdkTypesSnapshot/buildSdkTypesBundle',
        'sdk_types_unavailable',
      )
    }
    const verified = gen.verifyBuiltSdkTypesSnapshot()
    if (verified === null) {
      cachedBundle = validateSdkTypesBundle(gen.buildSdkTypesBundle())
      return cachedBundle
    }
    try {
      const mod = (await import(pathToFileURL(verified.outFile).href)) as { EMBEDDED_SDK_TYPES_PAYLOAD?: unknown }
      if (typeof mod.EMBEDDED_SDK_TYPES_PAYLOAD !== 'string' || mod.EMBEDDED_SDK_TYPES_PAYLOAD.length === 0) {
        throw new CliError(`built SDK types snapshot (${verified.outFile}) carries no payload`, 'sdk_types_corrupt')
      }
      cachedBundle = decodeSdkTypesPayload(mod.EMBEDDED_SDK_TYPES_PAYLOAD, 'built')
      return cachedBundle
    } catch (err) {
      if (err instanceof CliError) throw err
      throw new CliError(
        `built SDK types snapshot (${verified.outFile}) is unreadable or corrupt: ${errMessage(err)}`,
        'sdk_types_corrupt',
      )
    }
  } catch (err) {
    if (err instanceof CliError) throw err
    throw new CliError(`SDK types snapshot unavailable (${errMessage(err)})`, 'sdk_types_unavailable')
  }
}

function stripJsonCommentsAndTrailingCommas(text: string): string {
  // Single pass for comments (leaving string literals untouched); unclosed /* returns raw text to fail JSON.parse.
  let unclosedBlock = false
  const noComments = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (match) => {
    if (match[0] === '"') return match
    if (match.startsWith('/*') && !match.endsWith('*/')) {
      unclosedBlock = true
      return match
    }
    return ''
  })
  if (unclosedBlock) return text
  return noComments.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, closer: string | undefined) =>
    closer !== undefined ? closer : match,
  )
}

async function assertSafeManagedSubdir(dirReal: string, subPath: string, label: string): Promise<void> {
  try {
    const st = await fsp.lstat(subPath)
    if (st.isSymbolicLink()) {
      throw new CliError(`refusing to write through symlink at ${label}: ${subPath}`, 'invalid_target_dir')
    }
    if (!st.isDirectory()) {
      throw new CliError(`expected directory at ${label}, found non-directory: ${subPath}`, 'invalid_target_dir')
    }
    if (isOutsideBase(dirReal, await fsp.realpath(subPath))) {
      throw new CliError(`${label} resolves outside target directory: ${subPath}`, 'invalid_target_dir')
    }
  } catch (err) {
    if (err instanceof CliError) throw err
    if (!isNotFoundErrno(err)) {
      throw new CliError(`failed to inspect ${label} (${subPath}): ${errMessage(err)}`, 'read_failed')
    }
  }
}

const normalizeTsconfigTarget = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '')

async function inspectTsconfigStatus(pluginDir: string): Promise<TsconfigTypesStatus> {
  let text: string
  try {
    text = await fsp.readFile(path.join(pluginDir, 'tsconfig.json'), 'utf8')
  } catch (err) {
    return isNotFoundErrno(err) ? 'missing' : 'unreadable'
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(text))
  } catch {
    return 'unreadable'
  }
  if (!isPlainObject(parsed)) return 'unreadable'
  const compilerOptions = parsed['compilerOptions']
  if (!isPlainObject(compilerOptions) || !isPlainObject(compilerOptions['paths'])) return 'needs_paths'
  const pathsMap = compilerOptions['paths']
  for (const [specifier, targets] of Object.entries(HELMX_SDK_TSCONFIG_PATHS)) {
    const entries = pathsMap[specifier]
    if (!Array.isArray(entries)) return 'needs_paths'
    const expected = new Set(targets.map(normalizeTsconfigTarget))
    const matched = entries.some((item) => typeof item === 'string' && expected.has(normalizeTsconfigTarget(item)))
    if (!matched) return 'needs_paths'
  }
  return 'configured'
}

/**
 * Write or refresh `.helmx/types/` inside `pluginDir` from the embedded SDK declaration bundle.
 * Never modifies existing `tsconfig.json`; inspects it read-only and reports status + snippet.
 */
export async function writeSdkTypesToDir(
  pluginDir: string,
  ops?: { rename?: (src: string, dest: string) => Promise<void> },
): Promise<SyncPluginTypesResult> {
  const resolvedDir = path.resolve(pluginDir)
  let dirStat
  try {
    dirStat = await fsp.stat(resolvedDir)
  } catch (err) {
    throw new CliError(`target directory not accessible (${resolvedDir}): ${errMessage(err)}`, 'invalid_target_dir')
  }
  if (!dirStat.isDirectory()) throw new CliError(`target path is not a directory: ${resolvedDir}`, 'invalid_target_dir')
  const dirReal = await fsp.realpath(resolvedDir)

  const helmxDir = path.join(resolvedDir, '.helmx')
  const typesDir = path.join(helmxDir, 'types')
  await assertSafeManagedSubdir(dirReal, helmxDir, '.helmx')
  await assertSafeManagedSubdir(dirReal, typesDir, SDK_TYPES_SUBDIR)

  const bundle = await loadSdkTypesBundle()
  const sortedRelPaths = Object.keys(bundle.files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  await fsp.mkdir(helmxDir, { recursive: true })
  const runSuffix = `${process.pid}-${randomUUID().slice(0, 8)}`
  const stagingDir = path.join(helmxDir, `.types-staging-${runSuffix}`)
  const backupDir = path.join(helmxDir, `.types-backup-${runSuffix}`)
  await fsp.mkdir(stagingDir, { recursive: true })
  try {
    const createdDirs = new Set<string>([stagingDir])
    for (const rel of sortedRelPaths) {
      const dest = path.join(stagingDir, ...rel.split('/'))
      const parent = path.dirname(dest)
      if (!createdDirs.has(parent)) {
        await fsp.mkdir(parent, { recursive: true })
        createdDirs.add(parent)
      }
      await fsp.writeFile(dest, bundle.files[rel]!, 'utf8')
    }
    await swapDirectoryAtomically(stagingDir, typesDir, backupDir, {
      ...(ops?.rename !== undefined ? { rename: ops.rename } : {}),
      formatRestoreError: ({ swapError, restoreError }) =>
        new CliError(
          `failed to replace SDK types in ${typesDir} (${errMessage(swapError)}) and failed to restore backup at ${backupDir} (${errMessage(restoreError)})`,
          'write_failed',
        ),
    })
  } catch (err) {
    let cleanupDiagnostic = ''
    try {
      await fsp.rm(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch (cleanupErr) {
      cleanupDiagnostic = ` (staging cleanup also failed: ${errMessage(cleanupErr)})`
    }
    if (err instanceof CliError) throw err
    throw new CliError(`failed to write SDK types into ${typesDir}: ${errMessage(err)}${cleanupDiagnostic}`, 'write_failed')
  }

  return {
    dir: resolvedDir,
    typesDir,
    sdkVersion: bundle.sdkVersion,
    filesWritten: sortedRelPaths.length,
    files: sortedRelPaths,
    tsconfigPath: path.join(resolvedDir, 'tsconfig.json'),
    tsconfigStatus: await inspectTsconfigStatus(resolvedDir),
    recommendedCompilerOptions: { baseUrl: '.', paths: HELMX_SDK_TSCONFIG_PATHS },
  }
}

export const pluginsTypesCommand: CommandSpec = {
  path: ['plugins', 'types'],
  description:
    'Local types: write or refresh offline .helmx/types/ TypeScript declarations (@helmx/protocol, @helmx/ui, @helmx/plugin-client, and standalone shims) without contacting Hub',
  flags: [{ name: 'dir', type: 'string', help: 'target plugin directory (defaults to current working directory)' }],
  positional: '[dir]',
  async run(ctx: CommandContext) {
    const result = await writeSdkTypesToDir(resolveDirArgument(ctx))
    if (ctx.json) {
      printResult(ctx, result)
      return
    }
    const tsconfigNote =
      result.tsconfigStatus === 'configured'
        ? 'tsconfig.json already configures Helmx SDK paths.'
        : `tsconfig.json was not modified (status: ${result.tsconfigStatus}). Add to tsconfig.json if needed:\n${JSON.stringify({ compilerOptions: result.recommendedCompilerOptions }, null, 2)}`
    ctx.io.out(
      [
        `Synced Helmx SDK types (v${result.sdkVersion}, ${result.filesWritten} file(s)) -> ${result.typesDir}`,
        '  - @helmx/protocol -> ./.helmx/types/protocol/index.d.ts',
        '  - @helmx/protocol/browser -> ./.helmx/types/protocol/browser.d.ts',
        '  - @helmx/ui -> ./.helmx/types/ui/index.d.ts',
        '  - @helmx/plugin-client -> ./.helmx/types/plugin-client/index.d.ts',
        tsconfigNote,
      ].join('\n') + '\n',
    )
  },
}
