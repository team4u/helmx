/**
 * Local materialization of an action's response file map (`cli.resultFiles`): validates every relative path
 * and collision before touching disk, then writes each UTF-8 file atomically on the caller's machine while
 * refusing symlinked or non-directory path segments inside the target directory.
 *
 * The Hub never learns the local directory; it only returns `Record<relativePath, UTF-8 text>`.
 */
import { lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { atomicWriteFile } from '@helmx/env-io'
import { assertSafeSkillRelativePath, compareCodeUnit } from '@helmx/protocol'
import { CliError } from '../errors.js'

function isWithinDir(child: string, parent: string): boolean {
  if (child === parent) return true
  return child.startsWith(parent + sep)
}

export function assertSafeLocalOutDir(targetDir: string): void {
  if (dirname(targetDir) === targetDir) {
    throw new CliError(`refusing to write files directly into filesystem root: ${targetDir}`, 'invalid_target_dir')
  }
  let st: Stats | undefined
  try {
    st = lstatSync(targetDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (st !== undefined) {
    if (st.isSymbolicLink()) {
      throw new CliError(`target directory "${targetDir}" is a symlink; refusing to write into it`, 'invalid_target_dir')
    }
    if (!st.isDirectory()) {
      throw new CliError(`target path "${targetDir}" exists and is not a directory`, 'invalid_target_dir')
    }
  }
}

/** Boundary-validate an action response file map (`Record<relativePath, UTF-8 text>`); unsafe shapes fail explicitly. */
export function parseResultFileMap(raw: unknown, label: string): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError(`Hub returned an invalid ${label} (expected an object mapping relative paths to UTF-8 text)`, 'invalid_response')
  }
  for (const value of Object.values(raw)) {
    if (typeof value !== 'string') {
      throw new CliError(`Hub returned an invalid ${label} (every file content must be a string)`, 'invalid_response')
    }
  }
  return raw as Record<string, string>
}

/** Optional string-array echo (e.g. export warnings); anything else is an invalid response. */
export function parseResultWarnings(raw: unknown, label: string): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new CliError(`Hub returned an invalid ${label} (expected a string array)`, 'invalid_response')
  }
  return raw as string[]
}

/**
 * Write a response file map into `targetDir` atomically. Every relative path is validated and checked for
 * prefix collisions before any write; existing symlinked / non-directory segments inside the target are refused.
 * Returns the written relative paths in deterministic order.
 */
export async function writeResultFilesAtomically(
  targetDir: string,
  files: Readonly<Record<string, string>>,
): Promise<string[]> {
  assertSafeLocalOutDir(targetDir)

  const entries: Array<{ rel: string; content: string }> = []
  const seen = new Set<string>()
  for (const [rawRel, content] of Object.entries(files)) {
    let rel: string
    try {
      rel = assertSafeSkillRelativePath(rawRel)
    } catch (err) {
      throw new CliError(
        `Hub returned unsafe relative file path "${rawRel}": ${err instanceof Error ? err.message : String(err)}`,
        'invalid_response',
      )
    }
    if (seen.has(rel)) {
      throw new CliError(`Hub returned duplicate file path "${rel}"`, 'invalid_response')
    }
    seen.add(rel)
    entries.push({ rel, content })
  }
  entries.sort((a, b) => compareCodeUnit(a.rel, b.rel))
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1]!.rel
    const curr = entries[i]!.rel
    if (curr.startsWith(`${prev}/`)) {
      throw new CliError(`Hub returned conflicting exported paths "${prev}" and "${curr}"`, 'invalid_response')
    }
  }

  mkdirSync(targetDir, { recursive: true })
  const rootReal = realpathSync(targetDir)

  // Verify no existing directory segments or target files inside targetDir are symlinks before writing.
  for (const { rel } of entries) {
    const segs = rel.split('/')
    let current = targetDir
    for (let i = 0; i < segs.length; i++) {
      current = join(current, segs[i]!)
      let st: Stats | undefined
      try {
        st = lstatSync(current)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      if (st === undefined) break
      if (st.isSymbolicLink()) {
        throw new CliError(`refusing to write through symlink at "${rel}" inside "${targetDir}"`, 'invalid_target_dir')
      }
      const isLast = i === segs.length - 1
      if (isLast && !st.isFile()) {
        throw new CliError(`existing path "${rel}" inside "${targetDir}" is not a regular file`, 'invalid_target_dir')
      }
      if (!isLast && !st.isDirectory()) {
        throw new CliError(
          `existing parent path "${segs.slice(0, i + 1).join('/')}" inside "${targetDir}" is not a directory`,
          'invalid_target_dir',
        )
      }
    }
  }

  for (const { rel, content } of entries) {
    const dest = join(targetDir, rel)
    const parent = dirname(dest)
    mkdirSync(parent, { recursive: true })
    const parentReal = realpathSync(parent)
    if (!isWithinDir(parentReal, rootReal)) {
      throw new CliError(`target path "${rel}" escapes "${targetDir}"`, 'invalid_target_dir')
    }
    await atomicWriteFile(dest, content)
  }

  return entries.map((entry) => entry.rel)
}
