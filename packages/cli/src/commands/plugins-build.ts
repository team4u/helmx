/**
 * Local plugin builder command (`helmx plugins build`):
 * - default mode: precompiles plugin client modules into static `dist-client/` artifacts without contacting Hub;
 * - `--bundle <outDir>` mode: builds a zero-dependency standalone plugin artifact and verifies it via 4-stage doctor.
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
import { errMessage, printResult, repeatedValues, resolveDirArgument } from './shared.js'

const PLUGIN_BUILD_PKG = ['@helmx', 'plugin-build'].join('/')
const KERNEL_PKG = ['@helmx', 'kernel'].join('/')

function toCliHelmxError(err: unknown): CliError | undefined {
  if (err instanceof HelmxError) return new CliError(err.message, err.code, 1, err.details)
  if (
    err instanceof Error &&
    err.name === 'HelmxError' &&
    typeof (err as { code?: unknown }).code === 'string' &&
    typeof (err as { status?: unknown }).status === 'number'
  ) {
    const e = err as Error & { code: string; details?: unknown }
    return new CliError(e.message, e.code, 1, e.details)
  }
  return undefined
}

function runBuildGuard<T>(ioFailurePrefix: string, fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    if (err instanceof CliError) throw err
    const mapped = toCliHelmxError(err)
    if (mapped !== undefined) throw mapped
    throw new CliError(`${ioFailurePrefix}: ${errMessage(err)}`, 'read_failed')
  }
}

async function runAsyncBuildStep<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    const mapped = toCliHelmxError(err)
    if (mapped !== undefined) throw mapped
    throw err
  }
}

interface PluginBuildExports {
  buildPluginClientBundleDir: (
    options: BuildPluginClientBundleDirOptions,
  ) => Promise<BuildPluginClientBundleDirResult>
  resolvePluginClientBuildPlan: (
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
  resolveOutDirReal: (pluginId: string, outDir: string) => string
  assertOutDirDoesNotEncloseRoot: (
    pluginId: string,
    targetLabel: string,
    targetReal: string,
    outDir: string,
    outReal: string,
    options?: { readonly reason?: string; readonly details?: Record<string, unknown> },
  ) => void
  buildPluginStandaloneBundle: (
    options: BuildPluginStandaloneBundleOptions,
  ) => Promise<BuildPluginStandaloneBundleResult>
  createPluginBuildProvider: () => PluginBuildProvider
  doctorPluginDir: (
    dir: string,
    options: { buildProvider?: PluginBuildProvider; createDoctorHost: (dataDir: string) => PluginDoctorHost },
  ) => Promise<PluginDoctorReport>
}

/** Kernel exports the only dry-run host factory (`createPluginDoctorHost`); the CLI never bundles kernel statically. */
interface KernelDoctorHostExports {
  createPluginDoctorHost: (dataDir: string, buildProvider?: PluginBuildProvider) => PluginDoctorHost
}

async function loadRuntimeFunctions<T extends object>(
  env: NodeJS.ProcessEnv,
  pkgName: string,
  loadLabel: string,
  exportLabel: string,
  requiredKeys: ReadonlyArray<keyof T & string>,
): Promise<T> {
  let mod: Record<string, unknown>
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
    mod = (await import(entry)) as Record<string, unknown>
  } catch (err) {
    throw new CliError(
      `${loadLabel} unavailable (${pkgName} failed to load: ${errMessage(err)})`,
      'plugin_build_unavailable',
    )
  }
  if (requiredKeys.some((k) => typeof mod[k] !== 'function')) {
    throw new CliError(
      `${exportLabel} unavailable (${pkgName} does not export ${requiredKeys.join('/')})`,
      'plugin_build_unavailable',
    )
  }
  return mod as unknown as T
}

function assertBuildOutDirSafe(
  compiler: PluginBuildExports,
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

async function runPluginsBuildStandalone(
  ctx: CommandContext,
  pluginDir: string,
  bundleFlag: string,
): Promise<void> {
  const outDir = path.resolve(ctx.cwd, bundleFlag)
  const [buildMod, kernelMod] = await Promise.all([
    loadRuntimeFunctions<PluginBuildExports>(
      ctx.env,
      PLUGIN_BUILD_PKG,
      'plugin compiler',
      'standalone plugin bundler',
      ['buildPluginStandaloneBundle', 'createPluginBuildProvider', 'doctorPluginDir'],
    ),
    loadRuntimeFunctions<KernelDoctorHostExports>(
      ctx.env,
      KERNEL_PKG,
      'plugin doctor dry-run host',
      'plugin doctor dry-run host',
      ['createPluginDoctorHost'],
    ),
  ])
  const buildProvider = buildMod.createPluginBuildProvider()
  const result = await runAsyncBuildStep(() =>
    buildMod.buildPluginStandaloneBundle({
      pluginDir,
      outDir,
      verifyDir: async (stagedDir) => {
        const report = await buildMod.doctorPluginDir(stagedDir, {
          buildProvider,
          createDoctorHost: (dataDir) => kernelMod.createPluginDoctorHost(dataDir, buildProvider),
        })
        if (!report.ok) {
          const detail = report.checks
            .filter((c) => c.error !== undefined)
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
  const clientTag = result.hasClient ? ', with plaintext dist-client' : ', backend only'
  ctx.io.out(
    `Bundled standalone plugin ${result.pluginId} -> ${result.outDir} (${result.files.length} file(s), ${(result.totalBytes / 1024).toFixed(1)} KiB${clientTag}; 4-stage doctor passed)\n`,
  )
  for (const file of result.files) ctx.io.out(`  - ${file}\n`)
  if (result.sizeWarning !== undefined) ctx.io.err(`Warning: ${result.sizeWarning}\n`)
}

async function runPluginsBuild(ctx: CommandContext): Promise<void> {
  const hasBundle = ctx.flags.has('bundle')
  if (hasBundle && ctx.flags.has('out')) {
    throw new CliError('--bundle and --out are mutually exclusive', 'conflicting_flags')
  }
  const explicitModules = repeatedValues(ctx.flags, 'module')
  if (hasBundle && explicitModules.length > 0) {
    throw new CliError('--bundle and --module are mutually exclusive', 'conflicting_flags')
  }
  const bundleFlagRaw = ctx.flags.get('bundle')
  if (hasBundle && (typeof bundleFlagRaw !== 'string' || bundleFlagRaw.trim().length === 0)) {
    throw new CliError('--bundle requires a non-empty output directory path', 'invalid_flag_value')
  }

  const pluginDir = resolveDirArgument(ctx)
  let dirStat
  try {
    dirStat = await fsp.stat(pluginDir)
  } catch (err) {
    throw new CliError(`plugin directory not accessible (${pluginDir}): ${errMessage(err)}`, 'client_root_invalid')
  }
  if (!dirStat.isDirectory()) {
    throw new CliError(`plugin target is not a directory: ${pluginDir}`, 'client_root_invalid')
  }

  if (hasBundle) {
    await runPluginsBuildStandalone(ctx, pluginDir, bundleFlagRaw as string)
    return
  }

  const compiler = await loadRuntimeFunctions<PluginBuildExports>(
    ctx.env,
    PLUGIN_BUILD_PKG,
    'plugin compiler',
    'plugin client compiler',
    [
      'buildPluginClientBundleDir',
      'resolvePluginClientBuildPlan',
      'resolveOutDirReal',
      'assertOutDirDoesNotEncloseRoot',
    ],
  )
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
    const chunkSuffix = entry.chunks?.length ? ` + ${entry.chunks.length} chunk(s)` : ''
    ctx.io.out(`  - ${modRef} -> ${entry.entryFile} (${entry.contentHash.slice(0, 12)}${chunkSuffix})\n`)
  }
}

export const pluginsBuildCommand: CommandSpec = {
  path: ['plugins', 'build'],
  description:
    'Local build: precompile plugin client modules into dist-client/, or pass --bundle <outDir> to build and doctor-verify a standalone zero-dependency plugin artifact',
  flags: [
    { name: 'dir', type: 'string', help: 'plugin directory path (defaults to current working directory)' },
    {
      name: 'out',
      type: 'string',
      help: 'output prebuilt client directory (defaults to manifest clientDist or <dir>/dist-client; mutually exclusive with --bundle)',
    },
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
