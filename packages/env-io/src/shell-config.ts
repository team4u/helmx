/**
 * Cross-platform host Bash shell detection (pure orchestration; I/O injected via `ShellProbeIo`).
 * Discovers Windows Git Bash installs while skipping WSL launchers so hosts never silently run in WSL.
 */
import { win32 } from 'node:path'
import { getEnvEntry } from './process-env.js'

export interface ResolvedShellConfig {
  shell: string
  args: string[]
  commandTransport: 'stdin' | 'argv'
}

export type ResolveShellResult = { ok: true; value: ResolvedShellConfig } | { ok: false; message: string }

export interface ShellProbeIo {
  readonly platform: NodeJS.Platform
  readonly env: Readonly<Record<string, string | undefined>>
  readonly homedir: () => string
  pathExists(path: string): Promise<boolean>
  realpath(path: string): Promise<string | null>
  execProbe(command: string, args: string[], timeoutMs: number): Promise<{ stdout: string; status: number | null }>
}

const SHELL_PROBE_TIMEOUT_MS = 5000

/** True if `path` points to a legacy Windows WSL bash launcher (`System32`/`Sysnative/bash.exe`). */
export function isLegacyWslBashPath(
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const normalized = win32.normalize(path).toLowerCase()
  const systemRoot = getEnvEntry(env, 'SystemRoot', 'win32')
  if (systemRoot) {
    if (!/^[a-z]:[\\/]/i.test(systemRoot)) return false
    return ['System32', 'Sysnative'].some((dir) => normalized === win32.join(systemRoot, dir, 'bash.exe').toLowerCase())
  }
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized)
}

/** True if `path` is a WSL launcher or Microsoft Store WSL alias. */
export function isWslBashLauncherPath(
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (isLegacyWslBashPath(path, env)) return true
  const normalized = win32.normalize(path).toLowerCase()
  const localAppData = getEnvEntry(env, 'LOCALAPPDATA', 'win32')
  if (localAppData && /^[a-z]:[\\/]/i.test(localAppData) &&
      normalized === win32.join(localAppData, 'Microsoft', 'WindowsApps', 'bash.exe').toLowerCase()) {
    return true
  }
  return normalized.endsWith('\\microsoft\\windowsapps\\bash.exe')
}

export function getBashShellConfig(
  shell: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedShellConfig {
  return isLegacyWslBashPath(shell, env)
    ? { shell, args: ['-s'], commandTransport: 'stdin' }
    : { shell, args: ['-c'], commandTransport: 'argv' }
}

function pushUniqueWin32Path(list: string[], seen: Set<string>, candidate: string): void {
  const key = win32.normalize(candidate).toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  list.push(candidate)
}

/** Derive sibling Git Bash candidate paths from a `git.exe` path. */
export function gitBashCandidatesFromGitExe(gitExePath: string): string[] {
  const dir1 = win32.dirname(win32.normalize(gitExePath))
  const dir2 = win32.dirname(dir1)
  const dir3 = win32.dirname(dir2)
  const candidates: string[] = []
  const seen = new Set<string>()
  if (win32.basename(dir1).toLowerCase() === 'shims') {
    for (const app of ['git', 'git-with-openssh']) {
      pushUniqueWin32Path(candidates, seen, win32.join(dir2, 'apps', app, 'current', 'bin', 'bash.exe'))
    }
  }
  for (const root of [dir2, dir3]) {
    if (root === '' || root === win32.dirname(root)) continue
    pushUniqueWin32Path(candidates, seen, win32.join(root, 'bin', 'bash.exe'))
    pushUniqueWin32Path(candidates, seen, win32.join(root, 'usr', 'bin', 'bash.exe'))
  }
  return candidates
}

function collectKnownWindowsGitBashCandidates(io: ShellProbeIo): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  const add = (p: string) => pushUniqueWin32Path(candidates, seen, p)
  for (const key of ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)']) {
    const root = getEnvEntry(io.env, key, 'win32')
    if (root) add(win32.join(root, 'Git', 'bin', 'bash.exe'))
  }
  const localAppData = getEnvEntry(io.env, 'LOCALAPPDATA', 'win32')
  if (localAppData) add(win32.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'))
  const scoop = getEnvEntry(io.env, 'SCOOP', 'win32')
  if (scoop) add(win32.join(scoop, 'apps', 'git', 'current', 'bin', 'bash.exe'))
  const userProfile = getEnvEntry(io.env, 'USERPROFILE', 'win32') ?? io.homedir()
  if (userProfile) add(win32.join(userProfile, 'scoop', 'apps', 'git', 'current', 'bin', 'bash.exe'))
  return candidates
}

const probeOutputLines = (probe: { stdout: string; status: number | null }): string[] =>
  probe.status === 0 && probe.stdout ? probe.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []

async function resolveWindowsShellConfig(io: ShellProbeIo): Promise<ResolveShellResult> {
  const checkedSeen = new Set<string>()
  const checkedList: string[] = []
  const pickFirst = async (candidates: Iterable<string>): Promise<string | undefined> => {
    for (const c of candidates) {
      pushUniqueWin32Path(checkedList, checkedSeen, c)
      if (!isWslBashLauncherPath(c, io.env) && (await io.pathExists(c))) return c
    }
    return undefined
  }

  const known = await pickFirst(collectKnownWindowsGitBashCandidates(io))
  if (known !== undefined) return { ok: true, value: getBashShellConfig(known, io.env) }

  const systemRoot = getEnvEntry(io.env, 'SystemRoot', 'win32')
  const sysWhere = systemRoot && /^[a-z]:[\\/]/i.test(systemRoot) ? win32.join(systemRoot, 'System32', 'where.exe') : undefined
  const whereCmd = sysWhere && (await io.pathExists(sysWhere)) ? sysWhere : 'where'

  const derived: string[] = []
  const derivedSeen = new Set<string>()
  for (const gitPath of probeOutputLines(await io.execProbe(whereCmd, ['git.exe'], SHELL_PROBE_TIMEOUT_MS))) {
    for (const c of gitBashCandidatesFromGitExe(gitPath)) pushUniqueWin32Path(derived, derivedSeen, c)
    const realGit = await io.realpath(gitPath)
    if (realGit && realGit !== gitPath) {
      for (const c of gitBashCandidatesFromGitExe(realGit)) pushUniqueWin32Path(derived, derivedSeen, c)
    }
  }
  const fromGit = await pickFirst(derived)
  if (fromGit !== undefined) return { ok: true, value: getBashShellConfig(fromGit, io.env) }

  const skippedWsl: string[] = []
  for (const line of probeOutputLines(await io.execProbe(whereCmd, ['bash.exe'], SHELL_PROBE_TIMEOUT_MS))) {
    if (isWslBashLauncherPath(line, io.env)) {
      if (!skippedWsl.includes(line)) skippedWsl.push(line)
      continue
    }
    if (await io.pathExists(line)) return { ok: true, value: getBashShellConfig(line, io.env) }
  }
  const skippedNote = skippedWsl.length > 0
    ? `Skipped WSL launcher(s): ${skippedWsl.join(', ')} (Windows host sessions do not implicitly execute inside WSL)\n\n`
    : ''
  const searchedLines = checkedList.length > 0 ? checkedList.map((p) => `  ${p}`).join('\n') : '  (none)'
  return {
    ok: false,
    message:
      `No bash shell found. Options:\n  1. Install Git for Windows: https://git-scm.com/download/win\n  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n  3. Configure an explicit shellPath\n\n${skippedNote}Searched Git Bash in:\n${searchedLines}`,
  }
}

/** Resolve an available bash shell via injected `ShellProbeIo` (never silently falls back into WSL). */
export async function resolveShellConfigWithIo(
  customShellPath: string | undefined,
  io: ShellProbeIo,
): Promise<ResolveShellResult> {
  if (customShellPath) {
    return (await io.pathExists(customShellPath))
      ? { ok: true, value: getBashShellConfig(customShellPath, io.env) }
      : { ok: false, message: `Custom shell path not found: ${customShellPath}` }
  }
  if (io.platform === 'win32') return resolveWindowsShellConfig(io)
  if (await io.pathExists('/bin/bash')) return { ok: true, value: getBashShellConfig('/bin/bash', io.env) }
  const firstMatch = probeOutputLines(await io.execProbe('which', ['bash'], SHELL_PROBE_TIMEOUT_MS))[0]
  if (firstMatch && (await io.pathExists(firstMatch))) return { ok: true, value: getBashShellConfig(firstMatch, io.env) }
  return { ok: true, value: { shell: 'sh', args: ['-c'], commandTransport: 'argv' } }
}
