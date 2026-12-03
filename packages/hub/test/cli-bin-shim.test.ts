/**
 * helmx CLI shim wrapper tests (Hub `installCliBinDir` + cli-shim pure helpers):
 * 1. POSIX host (platform injected, so the contract holds on Windows runners too): generates native exec shim
 *    (byte-identical to historical format) + 0o755 (mode bits are POSIX-only; NTFS has no exec bit);
 * 2. Simulated win32 host (injected platform/execPath): `helmx` is a runtime-resolving shim
 *    (converts node.exe only, keeps host path for entry; prefers wslpath with cygpath fallback;
 *    fails with diagnostic + exit 127 instead of falling back to Linux node), and `helmx.cmd`
 *    matches historical output byte-for-byte (including doubled `%` escaping);
 * 3. Stale scripts (including old buggy Windows direct-exec script) are unconditionally overwritten; idempotent;
 * 4. shQuote round-trips verbatim through the host POSIX sh (spaces / single quotes / double quotes / backslashes / `$` etc.);
 * 5. Generated win32 `helmx` shim executes live through the host POSIX sh (fake wslpath/cygpath/node without external tools):
 *    wslpath succeeds, cygpath fallback works, missing tools / empty stdout / non-executable target exit 127 cleanly;
 * 6. Kernel port contract: `installCliBinDir` satisfies `CliBinDirectoryPort` (kernel-provided `dataDir` + `onWarning`
 *    only), and a write failure is reported exactly once and resolves `undefined` (never throws, never a fake dir).
 *
 * Ownership: the `<dataDir>/bin` layout, entrypoint resolution and shim dialects are Hub product policy; the kernel
 * only calls the installer through `CliBinDirectoryPort` and consumes the returned directory (`PATH` prepend).
 *
 * Platform policy (product design): Windows has no `/bin/sh`, no shebang dispatch (spawning a `#!/bin/sh` file is
 * ENOENT) and no POSIX mode bits, and the product offers no Windows emulation of them. Live execution therefore
 * spawns the script directly on POSIX and as `sh <script>` through the Git for Windows (MSYS) `sh.exe` on Windows —
 * the shim's real Windows caller (WSL / Git Bash) — and skips with an explicit reason when no POSIX shell exists.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CliBinDirectoryPort } from '@helmx/kernel'
import { resolveHostShellConfig } from '@helmx/env-io'
import { installCliBinDir } from '../src/cli-bin-installer.js'
import { buildPosixHostShim, buildWindowsCmdWrapper, buildWindowsPosixShim, shQuote, type CliShimPlan } from '../src/cli-shim.js'

const run = promisify(execFile)
const isWindows = process.platform === 'win32'

let rootDir: string

test('setup: create temporary directory', { timeout: 60_000 }, () => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-cli-shim-'))
})

// ---------------------------------------------------------------------------
// POSIX shell for live execution
// ---------------------------------------------------------------------------

/**
 * POSIX `sh` used to execute generated sh scripts: `/bin/sh` on POSIX hosts. Windows has neither `/bin/sh` nor
 * shebang dispatch, so the shim is run there as `sh <script>` through the Git for Windows (MSYS) `sh.exe` next to
 * the host bash that `@helmx/env-io` resolves for managed sessions. `undefined` when the host has no POSIX shell.
 */
async function resolvePosixSh(): Promise<string | undefined> {
  if (!isWindows) return '/bin/sh'
  const resolved = await resolveHostShellConfig()
  if (!resolved.ok) return undefined
  const bashDir = dirname(resolved.value.shell)
  // Prefer `usr\bin\sh.exe`: the `bin\` launcher rewrites PATH, which would shadow the fake converters under test.
  const candidates = [join(bashDir, '..', 'usr', 'bin', 'sh.exe'), join(bashDir, 'sh.exe'), resolved.value.shell]
  for (const candidate of candidates) {
    if (await access(candidate).then(() => true, () => false)) return candidate
  }
  return undefined
}

const posixSh = await resolvePosixSh()

/** The resolved POSIX sh for tests that execute scripts (they declare `skip` when it is missing, so this never trips). */
function requirePosixSh(): string {
  assert.ok(posixSh !== undefined, 'requires a POSIX sh on Windows (Git for Windows / MSYS2); the test must be skipped when none is available')
  return posixSh
}

/** Environment variables MSYS needs to initialize at all; only PATH is ever under test. */
const MSYS_SYSTEM_ENV = ['SystemRoot', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'ProgramFiles', 'ProgramData'] as const

/** Environment exposing only the given PATH (and optional record file) to the script under test. */
function scriptEnv(path: string, record?: string): Record<string, string> {
  const env: Record<string, string> = { PATH: path }
  if (record !== undefined) env.HELMX_SHIM_RECORD = record
  if (isWindows) {
    for (const name of MSYS_SYSTEM_ENV) {
      const value = process.env[name]
      if (value !== undefined) env[name] = value
    }
  }
  return env
}

/**
 * Execute a POSIX sh script as its real callers would: direct spawn (kernel shebang dispatch) on POSIX, explicit
 * `sh <script>` on Windows. Tests calling this must be skipped when `posixSh` is undefined.
 */
function runShScript(script: string, args: readonly string[], env: Record<string, string>): Promise<{ stdout: string; stderr: string }> {
  if (!isWindows) return run(script, [...args], { env })
  return run(requirePosixSh(), [script, ...args], { env })
}

/** 0o755 exec bit is a POSIX-only contract (NTFS has no mode bits; `stat().mode` only mirrors the read-only attribute). */
async function assertExecutable(path: string): Promise<void> {
  if (isWindows) return
  assert.equal((await stat(path)).mode & 0o777, 0o755)
}

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

/** Kernel-provided host facts for one installer call, recording every warning the installer reports. */
async function install(
  dataDir: string,
  override: { platform?: NodeJS.Platform; execPath?: string } = {},
): Promise<{ dir: string | undefined; warnings: Array<{ title: string; body: string }> }> {
  const warnings: Array<{ title: string; body: string }> = []
  const dir = await installCliBinDir({
    dataDir,
    onWarning: (title, body) => {
      warnings.push({ title, body })
    },
    ...override,
  })
  return { dir, warnings }
}

/**
 * In-repo shim plan matching installCliBinDir's resolution: hub tests run via tsx from src,
 * so useCompiled is always false -> tsx entrypoint (the installer swaps to the compiled entry when the Hub
 * itself runs from dist; this test locks the src layout). The repository root is derived from this test file's
 * own location (not the installer's anchor); the POSIX test also checks both entry paths really exist so a
 * drifted layout inference fails loudly instead of writing a shim to a non-existent entry.
 */
function currentRepoPlan(override: Partial<CliShimPlan> = {}): CliShimPlan {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const sourceCli = join(repoRoot, 'packages', 'cli', 'src', 'index.ts')
  return {
    execPath: override.execPath ?? process.execPath,
    entryArgs: override.entryArgs ?? [tsxCli, sourceCli],
  }
}

/** Writes an executable (0o755) fake POSIX shell tool. */
async function writeTool(dir: string, name: string, body: string): Promise<void> {
  const path = join(dir, name)
  await writeFile(path, `#!/bin/sh\n${body}\n`, 'utf8')
  await chmod(path, 0o755)
}

/** Fake wslpath/cygpath: logs received args and prints emit to stdout (nothing by default). */
function pathToolBody(name: 'wslpath' | 'cygpath', emit?: string): string {
  return [
    `printf 'tool ${name}\\n' >> "$HELMX_SHIM_RECORD"`,
    'for a in "$@"; do printf \'recv-tool %s\\n\' "$a" >> "$HELMX_SHIM_RECORD"; done',
    ...(emit === undefined ? [] : [`printf '%s\\n' '${emit}'`]),
  ].join('\n')
}

/** Fake node: logs $0 and all argv (verifies exact binary exec'd and argument forwarding). */
const FAKE_NODE_BODY = [
  'printf \'exec %s\\n\' "$0" >> "$HELMX_SHIM_RECORD"',
  'for a in "$@"; do printf \'recv-node %s\\n\' "$a" >> "$HELMX_SHIM_RECORD"; done',
].join('\n')

/** Generates shims for a simulated win32 host and returns relevant paths. */
async function prepareWin32Shim(execPath: string): Promise<{ dir: string; helmx: string; plan: CliShimPlan }> {
  const dir = await mkdtemp(join(rootDir, 'shim-'))
  const installed = await install(dir, { platform: 'win32', execPath })
  assert.equal(installed.dir, join(dir, 'bin'))
  return { dir, helmx: join(dir, 'bin', 'helmx'), plan: currentRepoPlan({ execPath }) }
}

async function readLines(path: string): Promise<string[]> {
  return (await readFile(path, 'utf8')).split('\n')
}

// ---------------------------------------------------------------------------
// 1. POSIX host generation
// ---------------------------------------------------------------------------

test('POSIX host: helmx is a direct exec shim (byte-identical to legacy, 0o755) with no helmx.cmd', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(rootDir, 'posix-'))
  try {
    // Host platform is injected: on Windows runners the real host would (correctly) emit the Windows shim instead.
    const installed = await install(dir, { platform: 'linux' })
    const plan = currentRepoPlan()
    // The expected plan points at real files: the generated shim must exec an entry that actually exists.
    for (const entry of plan.entryArgs) await access(entry)
    const content = await readFile(join(dir, 'bin', 'helmx'), 'utf8')
    // Byte-for-byte lock: matches legacy format (exec + single-quoted paths + "$@" passthrough).
    const expected = `#!/bin/sh\nexec ${[plan.execPath, ...plan.entryArgs].map(shQuote).join(' ')} "$@"\n`
    assert.equal(content, expected)
    assert.equal(content, buildPosixHostShim(plan))
    await assertExecutable(join(dir, 'bin', 'helmx'))
    assert.equal(installed.dir, join(dir, 'bin'))
    assert.deepEqual(installed.warnings, [], 'a successful install reports no warning')
    // No helmx.cmd emitted on POSIX hosts.
    await assert.rejects(readFile(join(dir, 'bin', 'helmx.cmd')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. Simulated win32 host generation
// ---------------------------------------------------------------------------

test('simulated win32 host: helmx resolves runtime node.exe (keeps host paths for entry); helmx.cmd matches legacy byte-for-byte', { timeout: 60_000 }, async () => {
  const execPath = 'C:\\Program Files\\helmx space\\node.exe'
  const dir = await mkdtemp(join(rootDir, 'win32-'))
  try {
    await install(dir, { platform: 'win32', execPath })
    const plan = currentRepoPlan({ execPath })
    const helmx = await readFile(join(dir, 'bin', 'helmx'), 'utf8')
    assert.equal(helmx, buildWindowsPosixShim(plan))
    assert.ok(helmx.startsWith('#!/bin/sh\n'), 'must be a POSIX sh script')
    // Windows node path single-quoted safely (spaces never split tokens).
    assert.ok(helmx.includes(`helmx_node_win=${shQuote(execPath)}`))
    // Prefers wslpath with cygpath fallback; converts node path only.
    assert.ok(helmx.includes('wslpath -u "$helmx_node_win"'))
    assert.ok(helmx.includes('cygpath -u "$helmx_node_win"'))
    // exec uses converted binary; entry args and user args pass through untouched; failure exits 127.
    assert.ok(helmx.includes('exec "$helmx_node"'))
    assert.ok(helmx.includes('"$@"'))
    assert.ok(helmx.includes('exit 127'))
    for (const arg of plan.entryArgs) {
      assert.ok(helmx.includes(shQuote(arg)), `entry argument must be embedded verbatim: ${arg}`)
    }
    // Never falls back to Linux node (no bare `node` or `/usr/bin/env node`).
    assert.ok(!helmx.includes('\nexec node '))
    assert.ok(!helmx.includes('exec /usr/bin/env node'))
    await assertExecutable(join(dir, 'bin', 'helmx'))
    // helmx.cmd: byte-identical to legacy format (quoted spaced paths).
    const cmd = await readFile(join(dir, 'bin', 'helmx.cmd'), 'utf8')
    const cmdArgs = [execPath, ...plan.entryArgs]
      .map((value) => `"${value.replaceAll('%', '%%')}"`)
      .join(' ')
    assert.equal(cmd, `@echo off\r\n${cmdArgs} %*\r\n`)
    assert.equal(cmd, buildWindowsCmdWrapper(plan))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('simulated win32 host: % doubling escape in helmx.cmd never regresses', { timeout: 60_000 }, async () => {
  const execPath = 'C:\\tools 100%\\node.exe'
  const dir = await mkdtemp(join(rootDir, 'cmd-escape-'))
  try {
    await install(dir, { platform: 'win32', execPath })
    const cmd = await readFile(join(dir, 'bin', 'helmx.cmd'), 'utf8')
    assert.ok(cmd.includes('"C:\\tools 100%%\\node.exe"'), '% must be doubled as %%')
    assert.equal(cmd, buildWindowsCmdWrapper(currentRepoPlan({ execPath })))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. Stale script overwrite and idempotence
// ---------------------------------------------------------------------------

test('stale script overwrite: unconditionally replaces stale helmx (including legacy buggy Windows exec script) and helmx.cmd; idempotent', { timeout: 60_000 }, async () => {
  const execPath = 'C:\\Program Files\\nodejs\\node.exe'
  const dir = await mkdtemp(join(rootDir, 'rewrite-'))
  try {
    await mkdir(join(dir, 'bin'), { recursive: true })
    // Legacy buggy version: win32 Hub previously wrote raw Windows path directly into #!/bin/sh.
    await writeFile(
      join(dir, 'bin', 'helmx'),
      `#!/bin/sh\nexec 'C:\\\\Old Node\\node.exe' 'C:\\\\Old\\cli\\index.js' "$@"\n`,
      'utf8',
    )
    await writeFile(join(dir, 'bin', 'helmx.cmd'), '@echo off\r\nstale\r\n', 'utf8')

    await install(dir, { platform: 'win32', execPath })
    const plan = currentRepoPlan({ execPath })
    const helmx = await readFile(join(dir, 'bin', 'helmx'), 'utf8')
    assert.equal(helmx, buildWindowsPosixShim(plan), 'stale buggy script must be completely replaced by new shim')
    assert.ok(!helmx.includes('Old Node'), 'no legacy content should remain')
    assert.equal(await readFile(join(dir, 'bin', 'helmx.cmd'), 'utf8'), buildWindowsCmdWrapper(plan))
    await assertExecutable(join(dir, 'bin', 'helmx'))

    // Idempotent: re-generating leaves file identical.
    await install(dir, { platform: 'win32', execPath })
    assert.equal(await readFile(join(dir, 'bin', 'helmx'), 'utf8'), buildWindowsPosixShim(plan))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  // POSIX branch also overwrites stale scripts and restores executable bit.
  const posixDir = await mkdtemp(join(rootDir, 'rewrite-posix-'))
  try {
    await mkdir(join(posixDir, 'bin'), { recursive: true })
    await writeFile(join(posixDir, 'bin', 'helmx'), '#!/bin/sh\nexec /stale/helmx "$@"\n', 'utf8')
    await chmod(join(posixDir, 'bin', 'helmx'), 0o644)
    await install(posixDir, { platform: 'linux' })
    assert.equal(await readFile(join(posixDir, 'bin', 'helmx'), 'utf8'), buildPosixHostShim(currentRepoPlan()))
    await assertExecutable(join(posixDir, 'bin', 'helmx'))
  } finally {
    await rm(posixDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. shQuote pure helper: round-trips verbatim through sh
// ---------------------------------------------------------------------------

test('shQuote: round-trips verbatim through sh (spaces / single quotes / double quotes / backslashes / $ / symbols / newlines / %)', { timeout: 60_000, skip: posixSh === undefined ? 'no POSIX sh on this Windows host (Git for Windows / MSYS2 not installed): executing a sh shim needs one' : false }, async () => {
  const sh = requirePosixSh()
  const samples = [
    'C:\\Program Files\\helmx\\node.exe',
    "it's",
    'a"b',
    'back\\slash',
    '$HOME `cmd` $(pwd)',
    'semi;colon|pipe&bg&',
    'line1\nline2',
    '100%',
  ]
  // The quoted word is fed as a script file rather than `-c` argv: Windows command-line quoting would mangle
  // embedded newlines/backslashes before the shell ever sees them, POSIX and MSYS sh parse files identically.
  const dir = await mkdtemp(join(rootDir, 'quote-'))
  try {
    const script = join(dir, 'roundtrip.sh')
    for (const value of samples) {
      await writeFile(script, `printf '%s\\n' ${shQuote(value)}\n`, 'utf8')
      const { stdout } = await run(sh, [script])
      assert.equal(stdout, `${value}\n`, `shQuote output must round-trip verbatim through sh: ${JSON.stringify(value)}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. Real execution of generated win32 helmx shim (host POSIX sh + fake tools)
// ---------------------------------------------------------------------------

/** The fake node must be exec'd with `$0` exactly as the converter emitted it (Git Bash hands a Win32 exec path through verbatim too). */
function assertExecTarget(lines: string[], expected: string): void {
  assert.ok(lines.includes(`exec ${expected}`), `must exec the converter output verbatim (${expected}); record:\n${lines.join('\n')}`)
}

test('win32 helmx shim execution: executes wslpath result cleanly; node path and entry/user args pass through verbatim', { timeout: 60_000, skip: posixSh === undefined ? 'no POSIX sh on this Windows host (Git for Windows / MSYS2 not installed): executing a sh shim needs one' : false }, async () => {
  const execPath = 'C:\\Program Files\\helmx space\\node.exe'
  const { dir, helmx, plan } = await prepareWin32Shim(execPath)
  try {
    const toolsDir = join(dir, 'tools')
    await mkdir(toolsDir, { recursive: true })
    const fakeNode = join(dir, 'fake-node')
    await writeTool(dir, 'fake-node', FAKE_NODE_BODY)
    await writeTool(toolsDir, 'wslpath', pathToolBody('wslpath', fakeNode))
    const record = join(dir, 'record.log')
    await runShScript(helmx, ['--version', 'arg with space'], scriptEnv(toolsDir, record))
    const lines = await readLines(record)
    // wslpath receives full Windows node path (spaces preserved without splitting, backslashes verbatim).
    assert.ok(lines.includes('tool wslpath'))
    assert.ok(lines.includes(`recv-tool ${execPath}`), `wslpath argument must be complete Windows path: ${execPath}`)
    // exec uses converted target (fake node); entry args and user args pass through untouched.
    assertExecTarget(lines, fakeNode)
    assert.ok(lines.includes(`recv-node ${plan.entryArgs[0]}`), 'entry argument 1 passed verbatim')
    assert.ok(lines.includes(`recv-node ${plan.entryArgs[1]}`), 'entry argument 2 passed verbatim')
    assert.ok(lines.includes('recv-node --version'))
    assert.ok(lines.includes('recv-node arg with space'))
    // Skips cygpath once wslpath succeeds.
    assert.ok(!lines.includes('tool cygpath'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('win32 helmx shim execution: falls back to cygpath cleanly when wslpath is unavailable', { timeout: 60_000, skip: posixSh === undefined ? 'no POSIX sh on this Windows host (Git for Windows / MSYS2 not installed): executing a sh shim needs one' : false }, async () => {
  const execPath = 'C:\\Program Files\\nodejs\\node.exe'
  const { dir, helmx } = await prepareWin32Shim(execPath)
  try {
    const toolsDir = join(dir, 'tools')
    await mkdir(toolsDir, { recursive: true })
    const fakeNode = join(dir, 'fake-node')
    await writeTool(dir, 'fake-node', FAKE_NODE_BODY)
    await writeTool(toolsDir, 'cygpath', pathToolBody('cygpath', fakeNode))
    const record = join(dir, 'record.log')
    await runShScript(helmx, ['--version'], scriptEnv(toolsDir, record))
    const lines = await readLines(record)
    assert.ok(lines.includes('tool cygpath'))
    assertExecTarget(lines, fakeNode)
    assert.ok(!lines.includes('tool wslpath'), 'must not invoke wslpath when absent from PATH')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** Exit code 127 of a failed shim run (promisified execFile rejects with the child's error). */
async function runExpectingExit(script: string, args: readonly string[], env: Record<string, string>): Promise<{ code: number | string; stderr: string }> {
  try {
    await runShScript(script, args, env)
  } catch (error) {
    const err = error as { code?: number | string; stderr?: string }
    return { code: err.code ?? 'none', stderr: err.stderr ?? '' }
  }
  return assert.fail('shim must exit non-zero instead of succeeding')
}

test('win32 helmx shim execution: exits 127 with readable diagnostics when both wslpath and cygpath are missing', { timeout: 60_000, skip: posixSh === undefined ? 'no POSIX sh on this Windows host (Git for Windows / MSYS2 not installed): executing a sh shim needs one' : false }, async () => {
  const execPath = 'C:\\Program Files\\nodejs\\node.exe'
  const { dir, helmx } = await prepareWin32Shim(execPath)
  try {
    const emptyDir = join(dir, 'empty-path')
    await mkdir(emptyDir, { recursive: true })
    const { code, stderr } = await runExpectingExit(helmx, ['--version'], scriptEnv(emptyDir))
    assert.equal(code, 127, `exit code must be 127; stderr:\n${stderr}`)
    assert.ok(stderr.includes(execPath), `diagnostics must include Windows node path; stderr:\n${stderr}`)
    assert.ok(stderr.includes('wslpath') && stderr.includes('cygpath'), `diagnostics must list attempted converters; stderr:\n${stderr}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('win32 helmx shim execution: rejects untrusted converter outputs (empty stdout or non-executable file) with exit 127', { timeout: 60_000, skip: posixSh === undefined ? 'no POSIX sh on this Windows host (Git for Windows / MSYS2 not installed): executing a sh shim needs one' : false }, async () => {
  const execPath = 'C:\\Program Files\\nodejs\\node.exe'
  // Case A: wslpath exits zero with empty stdout, cygpath missing.
  {
    const { dir, helmx } = await prepareWin32Shim(execPath)
    try {
      const toolsDir = join(dir, 'tools')
      await mkdir(toolsDir, { recursive: true })
      await writeTool(toolsDir, 'wslpath', pathToolBody('wslpath'))
      const { code, stderr } = await runExpectingExit(helmx, ['--version'], scriptEnv(toolsDir, join(dir, 'record.log')))
      assert.equal(code, 127, `empty output must abort execution; stderr:\n${stderr}`)
      assert.ok(stderr.length > 0, 'must print diagnostics')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  // Case B: wslpath returns an existing non-executable plain file path.
  {
    const { dir, helmx } = await prepareWin32Shim(execPath)
    try {
      const toolsDir = join(dir, 'tools')
      await mkdir(toolsDir, { recursive: true })
      const plain = join(toolsDir, 'plain.txt')
      await writeFile(plain, 'not executable\n', 'utf8')
      await chmod(plain, 0o644)
      await writeTool(toolsDir, 'wslpath', pathToolBody('wslpath', plain))
      const { code, stderr } = await runExpectingExit(helmx, ['--version'], scriptEnv(toolsDir, join(dir, 'record.log')))
      assert.equal(code, 127, `non-executable result must abort execution; stderr:\n${stderr}`)
      assert.ok(stderr.includes('plain.txt'), `diagnostics must include resolved path; stderr:\n${stderr}`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

// ---------------------------------------------------------------------------
// 6. Env injection (Electron host) and HELMX_CLI_ENTRY explicit entrypoint (packaged app layout)
// ---------------------------------------------------------------------------

test('env injection: all three wrappers inject ELECTRON_RUN_AS_NODE=1 via env/set while preserving legacy output when unset', { timeout: 60_000 }, () => {
  const base: CliShimPlan = { execPath: '/opt/electron/helmx', entryArgs: ['/release/cli/dist/index.js'] }
  const withEnv: CliShimPlan = { ...base, env: { ELECTRON_RUN_AS_NODE: '1' } }

  // POSIX host: `exec env 'K=V'` -- verified via /bin/sh to inject env without altering argument forwarding.
  const posix = buildPosixHostShim(withEnv)
  assert.equal(
    posix,
    `#!/bin/sh\nexec env 'ELECTRON_RUN_AS_NODE=1' '/opt/electron/helmx' '/release/cli/dist/index.js' "$@"\n`,
  )
  assert.equal(buildPosixHostShim(base), `#!/bin/sh\nexec '/opt/electron/helmx' '/release/cli/dist/index.js' "$@"\n`, 'byte-identical to legacy output when env omitted')

  // Windows cmd: setlocal + set "K=V" (avoids polluting caller cmd session); byte-identical to legacy output when unset.
  const cmd = buildWindowsCmdWrapper(withEnv)
  assert.equal(
    cmd,
    `@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"/opt/electron/helmx" "/release/cli/dist/index.js" %*\r\n`,
  )
  assert.equal(buildWindowsCmdWrapper(base), `@echo off\r\n"/opt/electron/helmx" "/release/cli/dist/index.js" %*\r\n`, 'byte-identical to legacy output when env omitted')

  // Windows POSIX shim (WSL/Git Bash): `exec env 'K=V' "$helmx_node"`.
  const winPosix = buildWindowsPosixShim(withEnv)
  assert.ok(winPosix.includes(`exec env 'ELECTRON_RUN_AS_NODE=1' "$helmx_node"`), 'must inject env')
  assert.ok(!buildWindowsPosixShim(base).includes('exec env '), 'must omit env prefix when no env is configured')
})

test('env injection live execution: POSIX shim takes effect via sh (child sees ELECTRON_RUN_AS_NODE=1)', { timeout: 60_000, skip: posixSh === undefined ? 'no POSIX sh on this Windows host (Git for Windows / MSYS2 not installed): executing a sh shim needs one' : false }, async () => {
  const dir = await mkdtemp(join(rootDir, 'env-real-'))
  try {
    // Use node binary itself as stand-in "Electron": shim runs env ELECTRON_RUN_AS_NODE=1 node -e 'print env'
    const plan: CliShimPlan = {
      execPath: process.execPath,
      entryArgs: ['-e', 'process.stdout.write(process.env.ELECTRON_RUN_AS_NODE ?? "<unset>")'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    }
    const shim = join(dir, 'helmx')
    await writeFile(shim, buildPosixHostShim(plan), 'utf8')
    await chmod(shim, 0o755)
    // Launch from a deliberately polluted environment to verify shim overrides rather than inherits it.
    const { stdout } = await runShScript(shim, [], { ...process.env, ELECTRON_RUN_AS_NODE: 'polluted' } as Record<string, string>)
    assert.equal(stdout, '1', 'shim must inject ELECTRON_RUN_AS_NODE=1 into CLI child process')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('HELMX_CLI_ENTRY: generates shim directly from explicit entrypoint without probing repo tree; preserves default when unset', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(rootDir, 'explicit-entry-'))
  const entry = '/opt/helmx-release/cli/dist/index.js'
  const prev = process.env.HELMX_CLI_ENTRY
  try {
    process.env.HELMX_CLI_ENTRY = entry
    // Host platform injected so the entry-resolution contract (not the host's shim dialect) is what gets locked.
    await install(dir, { platform: 'linux' })
    const content = await readFile(join(dir, 'bin', 'helmx'), 'utf8')
    // entryArgs contains the explicit path alone, free of repo tsx/source probes.
    assert.ok(content.includes(shQuote(entry)), 'shim must point to HELMX_CLI_ENTRY')
    assert.ok(!content.includes('tsx'), 'explicit entrypoint must not probe repo tsx')
    assert.ok(!content.includes('src/index.ts'), 'explicit entrypoint must not probe repo CLI sources')
    assert.equal(content, buildPosixHostShim({ execPath: process.execPath, entryArgs: [entry] }))
  } finally {
    if (prev === undefined) delete process.env.HELMX_CLI_ENTRY
    else process.env.HELMX_CLI_ENTRY = prev
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 7. Kernel port contract: CliBinDirectoryPort shape and explicit failure state
// ---------------------------------------------------------------------------

// Compile-time lock: the Hub installer must satisfy the kernel's narrow port with nothing beyond the
// kernel-provided host facts (`dataDir` + `onWarning`); the platform / execPath seams stay optional.
const cliBinPort: CliBinDirectoryPort = installCliBinDir
assert.equal(typeof cliBinPort, 'function')

test('write failure: reports exactly one warning with the OS diagnosis and resolves undefined (no throw, no fabricated dir)', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(rootDir, 'write-fail-'))
  try {
    // A regular file at the bin path makes mkdir fail (EEXIST); nothing below it can be written.
    await writeFile(join(dir, 'bin'), 'not a directory', 'utf8')
    const installed = await install(dir, { platform: 'linux' })
    assert.equal(installed.dir, undefined, 'a failed install must not return a directory')
    assert.equal(installed.warnings.length, 1, 'the failure is reported exactly once')
    assert.equal(installed.warnings[0]?.title, 'Failed to generate helmx CLI wrapper script')
    assert.ok(installed.warnings[0]?.body.includes(join(dir, 'bin')), `warning body carries the OS diagnosis (offending path); got: ${installed.warnings[0]?.body}`)
    assert.equal(await readFile(join(dir, 'bin'), 'utf8'), 'not a directory', 'the blocking file is left untouched')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('teardown: clean up temporary directory', { timeout: 60_000 }, () => {
  rmSync(rootDir, { recursive: true, force: true })
})
