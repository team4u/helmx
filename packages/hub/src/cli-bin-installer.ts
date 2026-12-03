/**
 * `<dataDir>/bin` CLI wrapper installation for managed child processes (Hub product policy).
 *
 * The composition root owns how the `helmx` CLI wrapper is laid out and resolved: the explicit packaged
 * payload entry (`HELMX_CLI_ENTRY`) vs the repository compiled/source layout, the per-platform shim formats
 * (pure formatting lives in `./cli-shim.ts`) and the idempotent file installation. The kernel carries none
 * of this: it only consumes the resulting directory through `CliBinDirectoryPort` (prepended to `PATH` for
 * local exec by the EnvFabric scoped env and the managed tool env).
 */
import { access, chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CliBinDirectoryHost } from '@helmx/kernel'
import {
  buildPosixHostShim,
  buildWindowsCmdWrapper,
  buildWindowsPosixShim,
  type CliShimPlan,
} from './cli-shim.js'

/** Directory of this module (`packages/hub/{src|dist}`): anchors the repository layout resolution. */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

export interface InstallCliBinDirOptions extends CliBinDirectoryHost {
  /** Host platform override (defaults to `process.platform`; tests inject it to lock every shim dialect). */
  readonly platform?: NodeJS.Platform
  /** Node executable override (defaults to `process.execPath`). */
  readonly execPath?: string
}

/** Infer repository root from this module's directory (`packages/hub/{src|dist}` -> up 3 levels). */
function resolveRepoRoot(moduleDir: string): string {
  return dirname(dirname(dirname(moduleDir)))
}

/**
 * Generate `<dataDir>/bin` wrapper scripts so managed child processes can run `helmx` directly via PATH
 * with `--current` semantics working out of the box.
 *
 * Idempotent: overwrites only when contents change, always chmods 0o755. Returns the installed
 * bin directory path on success, or `undefined` if installation failed (after emitting a warning).
 */
export async function installCliBinDir(options: InstallCliBinDirOptions): Promise<string | undefined> {
  const platform = options.platform ?? process.platform
  const execPath = options.execPath ?? process.execPath
  const binDir = join(options.dataDir, 'bin')
  const helmxPath = join(binDir, 'helmx')
  let plan: CliShimPlan
  // Explicit CLI entry (packaged payload layouts have no packages/cli directory, so upward lookup would find nothing).
  // Accepts only a single entry file path.
  const explicitEntry = process.env.HELMX_CLI_ENTRY
  if (explicitEntry) {
    plan = { execPath, entryArgs: [explicitEntry] }
  } else {
    // Dev tsx CLI and repo CLI entry: inferred from this module's location (works identically in src and dist runs).
    const repoRoot = resolveRepoRoot(MODULE_DIR)
    const compiledCli = join(repoRoot, 'packages', 'cli', 'dist', 'index.js')
    const sourceCli = join(repoRoot, 'packages', 'cli', 'src', 'index.ts')
    const compiled = await access(compiledCli).then(() => true, () => false)
    // A source-tree Hub run (tsx) must pair with the source CLI so stale dist command tables never mix with
    // newer protocol contracts.
    const useCompiled = basename(MODULE_DIR) !== 'src' && compiled
    plan = {
      execPath,
      entryArgs: useCompiled
        ? [compiledCli]
        : [join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'), sourceCli],
    }
  }
  const script =
    platform === 'win32' ? buildWindowsPosixShim(plan) : buildPosixHostShim(plan)
  try {
    await mkdir(binDir, { recursive: true })
    const existing = await readFile(helmxPath, 'utf8').catch(() => undefined)
    if (existing !== script) {
      await writeFile(helmxPath, script, 'utf8')
    }
    await chmod(helmxPath, 0o755)
    if (platform === 'win32') {
      await writeFile(join(binDir, 'helmx.cmd'), buildWindowsCmdWrapper(plan), 'utf8')
    }
    return binDir
  } catch (error) {
    // Wrapper generation failure must not block kernel startup (managed child processes can still invoke by absolute path),
    // but always notify explicitly rather than swallowing silently.
    options.onWarning(
      'Failed to generate helmx CLI wrapper script',
      String(error instanceof Error ? error.message : error),
    )
    return undefined
  }
}
