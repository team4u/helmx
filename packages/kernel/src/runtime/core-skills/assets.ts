/**
 * Loads kernel-owned skill manuals from package assets.
 *
 * Markdown is data. Keeping it outside TypeScript removes the generated source module and makes
 * the published skill bundle inspectable without executing the kernel.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { SkillBundleAsset } from '@helmx/protocol'

const ASSET_ROOT = fileURLToPath(new URL('./assets/', import.meta.url))

function readAsset(skillId: string, relativePath: string): string {
  return readFileSync(join(ASSET_ROOT, skillId, relativePath), 'utf8').replace(/\r\n/g, '\n')
}

export function loadCoreSkillAsset(
  id: string,
  referencePaths: readonly string[] = [],
): SkillBundleAsset {
  return {
    id,
    skillMd: readAsset(id, 'SKILL.md'),
    references: Object.fromEntries(referencePaths.map((path) => [path, readAsset(id, join('references', path))])),
  }
}

export function readCoreSkillAsset(skillId: string, relativePath: string): string {
  return readAsset(skillId, relativePath)
}
