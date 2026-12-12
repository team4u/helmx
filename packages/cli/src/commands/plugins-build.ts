/**
 * Local plugin builder command (`helmx plugins build`):
 * - default mode: precompiles plugin client modules into static `dist-client/` artifacts without contacting Hub;
 * - `--bundle <outDir>` mode: builds a zero-dependency standalone plugin artifact (`plugin.json` + `index.mjs` +
 *   optional plaintext `dist-client/`) and runs the full 4-stage `doctorPluginDir` verification
 *   (`@helmx/plugin-build` doctor over the kernel dry-run host) before swapping into place.
 */
import { resolveNearestRealpathSync } from '@helmx/env-io'
import {
  HelmxError,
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

async function runAsyncBuildStep<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    const helmxErr = asHelmxError(err)
    if (helmxErr !== undefined) {
      throw new CliError(helmxErr.message, helmxErr.code, 1, helmxErr.details)
    }
    throw err
  }
}

interface PluginBuildModuleExports {
  buildPluginClientBundleDir?: (
    options: BuildPluginClientBundleDirOptions,
  ) => Promise<BuildPluginClientBundleDirResult>
  resolvePluginClientBuildPlan?: (
    pluginDir: string,
    options?: {
      readonly outDir?: string
      readonly validateOutDir?: (plan: {
        readonly pluginId: string
        readonly dirReal: string
        readonly clientRoot: string
        readonly outDir: string
      }) => void
    },
  ) => {
    readonly pluginId: string
    readonly dirReal: string
    readonly clientRoot: string
    readonly outDir: string
    readonly npmRoots: PluginClientNpmRoot[]
  }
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
    | 'resolvePluginClientBuildPlan'
    | 'resolveOutDirReal'
    | 'assertOutDirDoesNotEncloseRoot'
  >
>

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
    typeof buildMod.resolvePluginClientBuildPlan !== 'function' ||
    typeof buildMod.resolveOutDirReal !== 'function' ||
    typeof buildMod.assertOutDirDoesNotEncloseRoot !== 'function'
  ) {
    throw new CliError(
      `plugin client compiler unavailable (${pluginBuildPkg} does not export buildPluginClientBundleDir/resolvePluginClientBuildPlan/resolveOutDirReal/assertOutDirDoesNotEncloseRoot)`,
      'plugin_build_unavailable',
    )
  }
  return {
    buildPluginClientBundleDir: buildMod.buildPluginClientBundleDir,
    resolvePluginClientBuildPlan: buildMod.resolvePluginClientBuildPlan,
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

  const result = await runAsyncBuildStep(() =>
    buildPluginStandaloneBundle({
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
    }),
  )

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

  const compiler = await loadPluginBuildCompiler(ctx.env)
  const outFlag = ctx.flags.get('out')
  const explicitOutDir = typeof outFlag === 'string' && outFlag.length > 0 ? path.resolve(ctx.cwd, outFlag) : undefined
  const { pluginId, clientRoot, outDir, npmRoots } = runBuildGuard(
    `failed to resolve plugin build plan (${pluginDir})`,
    () =>
      compiler.resolvePluginClientBuildPlan(pluginDir, {
        ...(explicitOutDir !== undefined ? { outDir: explicitOutDir } : {}),
        validateOutDir: ({ dirReal, clientRoot: resolvedClientRoot, outDir: resolvedOutDir }) =>
          assertBuildOutDirSafe(compiler, pluginDir, dirReal, resolvedClientRoot, resolvedOutDir),
      }),
  )

  const result = await runAsyncBuildStep(() =>
    compiler.buildPluginClientBundleDir({
      pluginId,
      clientRoot,
      outDir,
      ...(explicitModules.length > 0 ? { modules: explicitModules } : {}),
      ...(npmRoots.length > 0 ? { npmRoots } : {}),
    }),
  )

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
