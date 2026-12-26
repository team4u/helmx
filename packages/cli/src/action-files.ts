import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, type Stats } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { atomicWriteFile, isPathWithin, nativeRealpathSync } from '@helmx/env-io'
import { assertSafeSkillRelativePath, compareCodeUnit, isPlainObject } from '@helmx/protocol'
import { CliError } from './errors.js'
import { errMessage } from './commands/shared.js'

function lstatOptional(p: string): Stats | undefined {
  try { return lstatSync(p) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

function assertSafeLocalOutDir(targetDir: string): void {
  if (dirname(targetDir) === targetDir) throw new CliError(`refusing to write files directly into filesystem root: ${targetDir}`, 'invalid_target_dir')
  const st = lstatOptional(targetDir)
  if (st?.isSymbolicLink()) throw new CliError(`target directory "${targetDir}" is a symlink; refusing to write files`, 'invalid_target_dir')
  if (st && !st.isDirectory()) throw new CliError(`target path "${targetDir}" exists and is not a directory`, 'invalid_target_dir')
}

export function resolveOutputDirectory(cwd: string, raw: string): string {
  if (!raw.trim()) throw new CliError('--write-files requires a non-empty directory', 'invalid_target_dir')
  const target = resolve(cwd, raw)
  assertSafeLocalOutDir(target)
  return target
}

/** Preflight the entire response before creating files. Each replacement uses an atomic rename. */
export async function writeActionFiles(targetDir: string, result: unknown, required: unknown) {
  if (!isPlainObject(result) || !isPlainObject(result.files)) {
    throw new CliError('Expected an action result with a UTF-8 files map', 'invalid_response')
  }
  if (Array.isArray(required) && required.some(key => typeof key !== 'string' || !Object.hasOwn(result, key))) {
    throw new CliError('Missing required action response fields', 'invalid_response')
  }
  const { files, ...metadata } = result
  assertSafeLocalOutDir(targetDir)
  const seen = new Set<string>()
  const entries = Object.entries(files)
    .map(([rawRel, content]) => {
      if (typeof content !== 'string') throw new CliError(`Invalid content for "${rawRel}"`, 'invalid_response')
      let rel: string
      try { rel = assertSafeSkillRelativePath(rawRel) } catch (err) {
        throw new CliError(`Hub returned unsafe relative file path "${rawRel}": ${errMessage(err)}`, 'invalid_response')
      }
      if (rel.includes(':') || rel.split('/').some(part => /\.$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
        throw new CliError(`Unsafe file path "${rel}"`, 'invalid_response')
      }
      seen.add(rel)
      return { rel, content }
    })
    .sort((a, b) => compareCodeUnit(a.rel, b.rel))

  for (const { rel } of entries) {
    for (let i = rel.indexOf('/'); i !== -1; i = rel.indexOf('/', i + 1)) {
      if (seen.has(rel.slice(0, i))) throw new CliError(`File conflicts with parent of "${rel}"`, 'invalid_response')
    }
  }
  const totalBytes = entries.reduce((n, entry) => n + Buffer.byteLength(entry.content), 0)
  if ((metadata.totalBytes !== undefined && metadata.totalBytes !== totalBytes) ||
      (metadata.warnings !== undefined && (!Array.isArray(metadata.warnings) || metadata.warnings.some(w => typeof w !== 'string')))) {
    throw new CliError('Invalid action file metadata', 'invalid_response')
  }
  mkdirSync(targetDir, { recursive: true })
  const rootReal = nativeRealpathSync(targetDir)
  // Existing subdirectories can be mounts or have their own case-folding rules.
  // Group aliases of the same physical directory into one collision check.
  const groups = new Map<string, { dir: string; paths: string[] }>()
  for (const { rel } of entries) {
    const segs = rel.split('/')
    let dir = rootReal
    let i = 0
    for (; i < segs.length; i++) {
      const cur = join(dir, segs[i]!)
      const st = lstatOptional(cur)
      if (!st) break
      if (st.isSymbolicLink()) throw new CliError(`refusing to write through symlink at "${rel}" inside "${targetDir}"`, 'invalid_target_dir')
      if (i === segs.length - 1) {
        if (!st.isFile()) throw new CliError(`existing path "${rel}" inside "${targetDir}" is not a regular file`, 'invalid_target_dir')
        break
      }
      if (!st.isDirectory()) throw new CliError(`existing parent path "${segs.slice(0, i + 1).join('/')}" inside "${targetDir}" is not a directory`, 'invalid_target_dir')
      dir = cur
    }
    const { dev, ino } = lstatSync(dir, { bigint: true })
    const key = ino ? `${dev}:${ino}` : nativeRealpathSync(dir)
    const group = groups.get(key) ?? { dir, paths: [] }
    group.paths.push(segs.slice(i).join('/'))
    groups.set(key, group)
  }
  for (const { dir, paths } of groups.values()) {
    let probe: string | undefined
    try {
      probe = mkdtempSync(join(dir, '.helmx-check-'))
      for (const rel of paths) {
        const file = join(probe, rel)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, '', { flag: 'wx' })
      }
    } catch (error) {
      throw new CliError(`Cannot create distinct paths under "${dir}": ${errMessage(error)}`, 'invalid_target_dir')
    } finally {
      if (probe) rmSync(probe, { recursive: true, force: true })
    }
  }
  for (const { rel, content } of entries) {
    const dest = join(rootReal, rel)
    const parent = dirname(dest)
    mkdirSync(parent, { recursive: true })
    const parentReal = nativeRealpathSync(parent)
    if (!isPathWithin(parentReal, rootReal)) {
      throw new CliError(`target path "${rel}" escapes "${targetDir}"`, 'invalid_target_dir')
    }
    await atomicWriteFile(dest, content)
  }
  return { ...metadata, outDir: targetDir, files: entries.map((e) => e.rel), fileCount: entries.length, totalBytes }
}
