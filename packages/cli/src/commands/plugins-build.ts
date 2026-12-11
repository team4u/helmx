/**
 * Local plugin builder command (`helmx plugins build`):
 * - default mode: precompiles plugin client modules into static `dist-client/` artifacts without contacting Hub;
 * - `--bundle <outDir>` mode: builds a zero-dependency standalone plugin artifact (`plugin.json` + `index.mjs` +
 *   optional plaintext `dist-client/`) and runs the full 4-stage `doctorPluginDir` verification
 *   (`@helmx/plugin-build` doctor over the kernel dry-run host) before swapping into place.
 */
import { nativeRealpathSync, resolveNearestRealpathSync } from '@helmx/env-io'
import {
  HelmxError,
  PREBUILT_CLIENT_DIR_NAME,
  type BuildPluginClientBundleDirOptions,
  type BuildPluginClientBundleDirResult,
  type BuildPluginStandaloneBundleOptions,
  type BuildPluginStandaloneBundleResult,
  type PluginBuildProvider,
  type PluginClientNpmRoot,
  type PluginDoctorHost,
  type PluginDoctorReport,
} from '@helmx/protocol'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CliError } from '../errors.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { printResult, repeatedValues, resolveDirArgument } from './shared.js'

async function readOptionalManifestObject(
  filePath: string,
  label: string,
): Promise<Record<string, unknown> | undefined> {
  let text: string
  try {
    text = await fsp.readFile(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new CliError(
      `failed to read ${label} (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
      'read_failed',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new CliError(
      `invalid JSON in ${label} (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
      'invalid_plugin_manifest',
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(`${label} (${filePath}) must be a JSON object`, 'invalid_plugin_manifest')
  }
  return parsed as Record<string, unknown>
}

function manifestString(
  pluginJson: Record<string, unknown> | undefined,
  helmxField: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  if (typeof pluginJson?.[field] === 'string') return pluginJson[field]
  if (typeof helmxField?.[field] === 'string') return helmxField[field]
  return undefined
}

interface HelmxErrorLike extends Error {
  readonly code: string
  readonly status: number
  readonly details?: unknown
}

/**
 * Matches `HelmxError` across bundle boundaries: the standalone `dist-cli` bundle inlines its own
 * `@helmx/protocol` copy while `@helmx/plugin-build` is dynamically loaded from a local release,
 * so `instanceof HelmxError` alone would miss cross-realm library errors.
 */
function asHelmxError(err: unknown): HelmxErrorLike | undefined {
  if (err instanceof HelmxError) return err
  if (
    err instanceof Error &&
    err.name === 'HelmxError' &&
    typeof (err as { code?: unknown }).code === 'string' &&
    typeof (err as { status?: unknown }).status === 'number'
  ) {
    return err as HelmxErrorLike
  }
  return undefined
}

function runBuildGuard<T>(ioFailurePrefix: string, fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    if (err instanceof CliError) throw err
    const helmxErr = asHelmxError(err)
    if (helmxErr !== undefined) {
      throw new CliError(helmxErr.message, helmxErr.code, 1, helmxErr.details)
    }
    throw new CliError(
      `${ioFailurePrefix}: ${err instanceof Error ? err.message : String(err)}`,
      'read_failed',
    )
  }
}

interface PluginBuildModuleExports {
  buildPluginClientBundleDir?: (
    options: BuildPluginClientBundleDirOptions,
  ) => Promise<BuildPluginClientBundleDirResult>
  assertContainedInPluginDir?: (
    dirLabel: string,
    dirAbs: string,
    dirReal: string,
    rawPath: string,
    resolvedPath: string,
    fieldLabel: string,
    options?: {
      readonly errorCode?: 'plugin_manifest_invalid' | 'invalid_plugin_definition'
      readonly accessErrorCode?: 'plugin_manifest_invalid' | 'invalid_plugin_definition' | 'read_failed'
      readonly subjectPrefix?: string
      readonly dirDetailKey?: 'dirPath' | 'pluginDir'
      readonly pathDetailKey?: string
      readonly caseAware?: boolean
    },
  ) => void
  resolveOutDirReal?: (pluginId: string, outDir: string) => string
  assertOutDirDoesNotEncloseRoot?: (
    pluginId: string,
    targetLabel: string,
    targetReal: string,
    outDir: string,
    outReal: string,
    options?: { readonly reason?: string; readonly details?: Record<string, unknown> },
  ) => void
  buildPluginStandaloneBundle?: (
    options: BuildPluginStandaloneBundleOptions,
  ) => Promise<BuildPluginStandaloneBundleResult>
  createPluginBuildProvider?: () => PluginBuildProvider
  /** Static 4-stage doctor; the registration dry-run needs a kernel dry-run host factory. */
  doctorPluginDir?: (
    dir: string,
    options: { buildProvider?: PluginBuildProvider; createDoctorHost: (dataDir: string) => PluginDoctorHost },
  ) => Promise<PluginDoctorReport>
}

type PluginClientBuildToolchain = Required<
  Pick<
    PluginBuildModuleExports,
    | 'buildPluginClientBundleDir'
    | 'assertContainedInPluginDir'
    | 'resolveOutDirReal'
    | 'assertOutDirDoesNotEncloseRoot'
  >
>

function assertPathInsidePluginRoot(
  compiler: PluginClientBuildToolchain,
  pluginDir: string,
  dirReal: string,
  rawSubpath: string,
  resolvedPath: string,
  field: string,
): void {
  runBuildGuard(`failed to resolve ${field} (${resolvedPath})`, () => {
    compiler.assertContainedInPluginDir(pluginDir, pluginDir, dirReal, rawSubpath, resolvedPath, field, {
      subjectPrefix: 'plugin',
      accessErrorCode: 'read_failed',
      dirDetailKey: 'pluginDir',
    })
  })
}

function assertBuildOutDirSafe(
  compiler: PluginClientBuildToolchain,
  pluginDir: string,
  dirReal: string,
  clientRoot: string,
  outDir: string,
): void {
  const outReal = runBuildGuard(`failed to resolve outDir (${outDir})`, () =>
    compiler.resolveOutDirReal(pluginDir, outDir),
  )
  runBuildGuard(`failed to validate outDir (${outDir})`, () => {
    compiler.assertOutDirDoesNotEncloseRoot(pluginDir, 'plugin directory', dirReal, outDir, outReal, {
      reason: 'refusing build to prevent erasing plugin files',
    })
  })
  const nearestRoot = runBuildGuard(`failed to resolve clientRoot (${clientRoot})`, () =>
    resolveNearestRealpathSync(clientRoot),
  )
  if (nearestRoot.kind !== 'ok') return
  runBuildGuard(`failed to validate outDir (${outDir})`, () => {
    compiler.assertOutDirDoesNotEncloseRoot(pluginDir, `clientRoot (${clientRoot})`, nearestRoot.real, outDir, outReal)
  })
}

/** Kernel exports the only dry-run host factory (`createPluginDoctorHost`); the CLI never bundles kernel statically. */
interface KernelDoctorHostModuleExports {
  createPluginDoctorHost?: (dataDir: string, buildProvider?: PluginBuildProvider) => PluginDoctorHost
}

async function importRuntimePackage<T>(
  env: NodeJS.ProcessEnv,
  pkgName: string,
  capabilityLabel: string,
): Promise<T> {
  // Dynamically load runtime workspace/payload packages without creating static @helmx/cli dependency edges.
  try {
    let entry: string
    try {
      entry = import.meta.resolve(pkgName)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error
      const { readCurrentEntry, resolveInstallRoot } = await import('../launcher/index.js')
      const current = await readCurrentEntry(resolveInstallRoot(env))
      entry = pathToFileURL(createRequire(current.entryPath).resolve(pkgName)).href
    }
    return (await import(entry)) as T
  } catch (err) {
    throw new CliError(
      `${capabilityLabel} unavailable (${pkgName} failed to load: ${err instanceof Error ? err.message : String(err)})`,
      'plugin_build_unavailable',
    )
  }
}

async function loadPluginBuildModule(env: NodeJS.ProcessEnv): Promise<PluginBuildModuleExports> {
  const pluginBuildPkg = ['@helmx', 'plugin-build'].join('/')
  return importRuntimePackage<PluginBuildModuleExports>(env, pluginBuildPkg, 'plugin compiler')
}

async function loadPluginBuildCompiler(env: NodeJS.ProcessEnv): Promise<PluginClientBuildToolchain> {
  const pluginBuildPkg = ['@helmx', 'plugin-build'].join('/')
  const buildMod = await loadPluginBuildModule(env)
  if (
    typeof buildMod.buildPluginClientBundleDir !== 'function' ||
    typeof buildMod.assertContainedInPluginDir !== 'function' ||
    typeof buildMod.resolveOutDirReal !== 'function' ||
    typeof buildMod.assertOutDirDoesNotEncloseRoot !== 'function'
  ) {
    throw new CliError(
      `plugin client compiler unavailable (${pluginBuildPkg} does not export buildPluginClientBundleDir/assertContainedInPluginDir/resolveOutDirReal/assertOutDirDoesNotEncloseRoot)`,
      'plugin_build_unavailable',
    )
  }
  return {
    buildPluginClientBundleDir: buildMod.buildPluginClientBundleDir,
    assertContainedInPluginDir: buildMod.assertContainedInPluginDir,
    resolveOutDirReal: buildMod.resolveOutDirReal,
    assertOutDirDoesNotEncloseRoot: buildMod.assertOutDirDoesNotEncloseRoot,
  }
}

async function loadStandaloneBundleToolchain(env: NodeJS.ProcessEnv): Promise<{
  buildPluginStandaloneBundle: (
    options: BuildPluginStandaloneBundleOptions,
  ) => Promise<BuildPluginStandaloneBundleResult>
  createPluginBuildProvider: () => PluginBuildProvider
  doctorPluginDir: (dir: string, options?: { buildProvider?: PluginBuildProvider }) => Promise<PluginDoctorReport>
}> {
  const pluginBuildPkg = ['@helmx', 'plugin-build'].join('/')
  const kernelPkg = ['@helmx', 'kernel'].join('/')
  const [buildMod, kernelMod] = await Promise.all([
    loadPluginBuildModule(env),
    importRuntimePackage<KernelDoctorHostModuleExports>(env, kernelPkg, 'plugin doctor dry-run host'),
  ])
  if (
    typeof buildMod.buildPluginStandaloneBundle !== 'function' ||
    typeof buildMod.createPluginBuildProvider !== 'function' ||
    typeof buildMod.doctorPluginDir !== 'function'
  ) {
    throw new CliError(
      `standalone plugin bundler unavailable (${pluginBuildPkg} does not export buildPluginStandaloneBundle/createPluginBuildProvider/doctorPluginDir)`,
      'plugin_build_unavailable',
    )
  }
  if (typeof kernelMod.createPluginDoctorHost !== 'function') {
    throw new CliError(
      `plugin doctor dry-run host unavailable (${kernelPkg} does not export createPluginDoctorHost)`,
      'plugin_build_unavailable',
    )
  }
  const createDoctorHost = kernelMod.createPluginDoctorHost
  return {
    buildPluginStandaloneBundle: buildMod.buildPluginStandaloneBundle,
    createPluginBuildProvider: buildMod.createPluginBuildProvider,
    doctorPluginDir: (dir, options = {}) =>
      buildMod.doctorPluginDir!(dir, {
        ...(options.buildProvider !== undefined ? { buildProvider: options.buildProvider } : {}),
        createDoctorHost: (dataDir) => createDoctorHost(dataDir, options.buildProvider),
      }),
  }
}

async function runPluginsBuildStandalone(
  ctx: CommandContext,
  pluginDir: string,
  bundleFlag: string,
): Promise<void> {
  const outDir = path.resolve(ctx.cwd, bundleFlag)
  const { buildPluginStandaloneBundle, createPluginBuildProvider, doctorPluginDir } =
    await loadStandaloneBundleToolchain(ctx.env)
  const buildProvider = createPluginBuildProvider()

  let result: BuildPluginStandaloneBundleResult
  try {
    result = await buildPluginStandaloneBundle({
      pluginDir,
      outDir,
      verifyDir: async (stagedDir) => {
        const report = await doctorPluginDir(stagedDir, { buildProvider })
        if (!report.ok) {
          const failedChecks = report.checks.filter((c) => c.error !== undefined)
          const detail = failedChecks
            .map((c) => `${c.id} (${c.label}): ${c.error!.code}: ${c.error!.message}`)
            .join('; ')
          throw new HelmxError(
            'plugin_bundle_doctor_failed',
            `Standalone plugin bundle failed 4-stage doctor verification (${detail || 'unknown check failed'})`,
            422,
            { pluginId: report.pluginId, dir: stagedDir, report },
          )
        }
      },
    })
  } catch (err) {
    const helmxErr = asHelmxError(err)
    if (helmxErr !== undefined) {
      throw new CliError(helmxErr.message, helmxErr.code, 1, helmxErr.details)
    }
    throw err
  }

  if (ctx.json) {
    printResult(ctx, result)
    return
  }
  ctx.io.out(
    `Bundled standalone plugin ${result.pluginId} -> ${result.outDir} (${result.files.length} file(s), ${(result.totalBytes / 1024).toFixed(1)} KiB${result.hasClient ? ', with plaintext dist-client' : ', backend only'}; 4-stage doctor passed)\n`,
  )
  for (const file of result.files) {
    ctx.io.out(`  - ${file}\n`)
  }
  if (result.sizeWarning !== undefined) {
    ctx.io.err(`Warning: ${result.sizeWarning}\n`)
  }
}

async function runPluginsBuild(ctx: CommandContext): Promise<void> {
  const hasBundleFlag = ctx.flags.has('bundle')
  const hasOutFlag = ctx.flags.has('out')
  if (hasBundleFlag && hasOutFlag) {
    throw new CliError('--bundle and --out are mutually exclusive', 'conflicting_flags')
  }
  const explicitModules = repeatedValues(ctx.flags, 'module')
  if (hasBundleFlag && explicitModules.length > 0) {
    throw new CliError('--bundle and --module are mutually exclusive', 'conflicting_flags')
  }
  const bundleFlagRaw = ctx.flags.get('bundle')
  if (hasBundleFlag && (typeof bundleFlagRaw !== 'string' || bundleFlagRaw.trim().length === 0)) {
    throw new CliError('--bundle requires a non-empty output directory path', 'invalid_flag_value')
  }

  const pluginDir = resolveDirArgument(ctx)

  let dirStat
  try {
    dirStat = await fsp.stat(pluginDir)
  } catch (err) {
    throw new CliError(
      `plugin directory not accessible (${pluginDir}): ${err instanceof Error ? err.message : String(err)}`,
      'client_root_invalid',
    )
  }
  if (!dirStat.isDirectory()) {
    throw new CliError(`plugin target is not a directory: ${pluginDir}`, 'client_root_invalid')
  }

  if (hasBundleFlag) {
    await runPluginsBuildStandalone(ctx, pluginDir, bundleFlagRaw as string)
    return
  }

  const pluginJson = await readOptionalManifestObject(path.join(pluginDir, 'plugin.json'), 'plugin.json')
  const packageJson = await readOptionalManifestObject(path.join(pluginDir, 'package.json'), 'package.json')
  const helmxFieldRaw = packageJson?.['helmx']
  if (
    helmxFieldRaw !== undefined &&
    (helmxFieldRaw === null || typeof helmxFieldRaw !== 'object' || Array.isArray(helmxFieldRaw))
  ) {
    throw new CliError(`package.json helmx field in ${pluginDir} must be an object`, 'invalid_plugin_manifest')
  }
  const helmxField = helmxFieldRaw as Record<string, unknown> | undefined

  const rawId = pluginJson?.['id'] ?? helmxField?.['id'] ?? packageJson?.['name']
  const pluginId = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : path.basename(pluginDir)

  const compiler = await loadPluginBuildCompiler(ctx.env)
  const dirReal = runBuildGuard(`failed to resolve plugin directory (${pluginDir})`, () =>
    nativeRealpathSync(pluginDir),
  )

  const manifestClientRoot = manifestString(pluginJson, helmxField, 'clientRoot')
  let clientRoot: string
  if (manifestClientRoot !== undefined && manifestClientRoot.length > 0) {
    clientRoot = path.resolve(pluginDir, manifestClientRoot)
    assertPathInsidePluginRoot(compiler, pluginDir, dirReal, manifestClientRoot, clientRoot, 'clientRoot')
  } else {
    const defaultClientDir = path.join(pluginDir, 'client')
    let defaultClientExists = true
    try {
      await fsp.lstat(defaultClientDir)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        defaultClientExists = false
      } else {
        throw new CliError(
          `failed to inspect default client directory (${defaultClientDir}): ${err instanceof Error ? err.message : String(err)}`,
          'read_failed',
        )
      }
    }
    if (defaultClientExists) {
      assertPathInsidePluginRoot(compiler, pluginDir, dirReal, 'client', defaultClientDir, 'clientRoot')
      let isClientDir = false
      try {
        isClientDir = (await fsp.stat(defaultClientDir)).isDirectory()
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          throw new CliError(
            `failed to inspect default client directory (${defaultClientDir}): ${err instanceof Error ? err.message : String(err)}`,
            'read_failed',
          )
        }
      }
      clientRoot = isClientDir ? defaultClientDir : pluginDir
    } else {
      clientRoot = pluginDir
    }
  }

  const outFlag = ctx.flags.get('out')
  let outDir: string
  if (typeof outFlag === 'string' && outFlag.length > 0) {
    outDir = path.resolve(ctx.cwd, outFlag)
  } else {
    const manifestDist = manifestString(pluginJson, helmxField, 'clientDist')
    if (manifestDist !== undefined && manifestDist.length > 0) {
      outDir = path.resolve(pluginDir, manifestDist)
      assertPathInsidePluginRoot(compiler, pluginDir, dirReal, manifestDist, outDir, 'clientDist')
    } else {
      outDir = path.join(pluginDir, PREBUILT_CLIENT_DIR_NAME)
      assertPathInsidePluginRoot(compiler, pluginDir, dirReal, PREBUILT_CLIENT_DIR_NAME, outDir, PREBUILT_CLIENT_DIR_NAME)
    }
  }
  assertBuildOutDirSafe(compiler, pluginDir, dirReal, clientRoot, outDir)

  const specSet = new Set<string>()
  for (const list of [pluginJson?.['clientDependencies'], helmxField?.['clientDependencies']]) {
    if (list === undefined) continue
    if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || x.trim().length === 0)) {
      throw new CliError(`clientDependencies in ${pluginDir} must be an array of non-empty strings`, 'invalid_plugin_manifest')
    }
    for (const spec of list as string[]) specSet.add(spec.trim())
  }
  const npmRoots: PluginClientNpmRoot[] =
    specSet.size > 0 ? [{ specifiers: [...specSet], packageRoot: pluginDir }] : []

  let result: BuildPluginClientBundleDirResult
  try {
    result = await compiler.buildPluginClientBundleDir({
      pluginId,
      clientRoot,
      outDir,
      ...(explicitModules.length > 0 ? { modules: explicitModules } : {}),
      ...(npmRoots.length > 0 ? { npmRoots } : {}),
    })
  } catch (err) {
    const helmxErr = asHelmxError(err)
    if (helmxErr !== undefined) {
      throw new CliError(helmxErr.message, helmxErr.code, 1, helmxErr.details)
    }
    throw err
  }

  if (ctx.json) {
    printResult(ctx, result)
    return
  }
  const moduleKeys = Object.keys(result.manifest.modules).sort()
  ctx.io.out(
    `Built ${moduleKeys.length} client module(s) for ${result.pluginId} -> ${result.outDir} (${(result.totalBytes / 1024).toFixed(1)} KiB)\n`,
  )
  for (const modRef of moduleKeys) {
    const entry = result.manifest.modules[modRef]!
    const chunkSuffix = entry.chunks && entry.chunks.length > 0 ? ` + ${entry.chunks.length} chunk(s)` : ''
    ctx.io.out(`  - ${modRef} -> ${entry.entryFile} (${entry.contentHash.slice(0, 12)}${chunkSuffix})\n`)
  }
}

export const pluginsBuildCommand: CommandSpec = {
  path: ['plugins', 'build'],
  description:
    'Local build: precompile plugin client modules into dist-client/, or pass --bundle <outDir> to build and doctor-verify a standalone zero-dependency plugin artifact',
  flags: [
    { name: 'dir', type: 'string', help: 'plugin directory path (defaults to current working directory)' },
    { name: 'out', type: 'string', help: 'output prebuilt client directory (defaults to manifest clientDist or <dir>/dist-client; mutually exclusive with --bundle)' },
    {
      name: 'bundle',
      type: 'string',
      help: 'output directory for a standalone zero-dependency plugin bundle (index.mjs + plugin.json + plaintext dist-client/, verified by 4-stage doctor; mutually exclusive with --out and --module)',
    },
    {
      name: 'module',
      type: 'string',
      repeated: true,
      help: 'explicit relative .ts/.tsx entry module(s) inside clientRoot (repeatable; auto-scans clientRoot when omitted; mutually exclusive with --bundle)',
    },
  ],
  positional: '[dir]',
  run: runPluginsBuild,
}
