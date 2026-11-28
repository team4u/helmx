/**
 * `<dataDir>/bin` CLI wrapper installation for managed child processes.
 *
 * Pure shim formatting lives in `../cli-shim.ts`; this module resolves the host CLI entrypoint
 * (explicit payload env vs repo compiled/source layout) and performs idempotent file installation.
 */
import { access, chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  buildPosixHostShim,
  buildWindowsCmdWrapper,
  buildWindowsPosixShim,
  type CliShimPlan,
} from '../cli-shim.js'

export interface InstallCliBinDirOptions {
  readonly dataDir: string
  /** Absolute directory of `packages/kernel/{src|dist}/runtime`. */
  readonly runtimeDir: string
  readonly platform?: NodeJS.Platform
  readonly execPath?: string
  readonly onWarning: (title: string, body: string) => void
}

/** Infer repository root from kernel runtime directory (`packages/kernel/{src|dist}/runtime` -> up 4 levels). */
function resolveRepoRoot(runtimeDir: string): string {
  return dirname(dirname(dirname(dirname(runtimeDir))))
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
    // Dev tsx CLI and repo CLI entry: inferred from current module location (works identically in src and dist runs).
    const repoRoot = resolveRepoRoot(options.runtimeDir)
    const compiledCli = join(repoRoot, 'packages', 'cli', 'dist', 'index.js')
    const sourceCli = join(repoRoot, 'packages', 'cli', 'src', 'index.ts')
    const compiled = await access(compiledCli).then(() => true, () => false)
    // Source kernel must pair with source CLI so stale dist command tables never mix with newer protocol contracts.
    const useCompiled = basename(dirname(options.runtimeDir)) !== 'src' && compiled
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
