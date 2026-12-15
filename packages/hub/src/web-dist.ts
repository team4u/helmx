/**
 * Web static asset directory resolution policy for the Hub product layer.
 */
import { statSync } from 'node:fs'
import { join } from 'node:path'

export function resolveHubWebDistDir(entryDir: string): string | undefined {
  const distDir = join(entryDir, '..', '..', 'web', 'dist')
  try {
    return statSync(join(distDir, 'index.html')).isFile() ? distDir : undefined
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

export function resolveWebDistOption(env: string | undefined, entryDir: string): { webDistDir: string | false | undefined } {
  if (env === undefined) return { webDistDir: resolveHubWebDistDir(entryDir) }
  if (env === 'false' || env === '0' || env === '') return { webDistDir: false }
  return { webDistDir: env }
}
