import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CORE_MANAGED_SKILLS } from '../runtime/core-skills/index.js'

/** Seed only a newly allocated fixture. Boot still validates the real files and registers their owners. */
export function seedCoreSkills(dataDir: string): void {
  const root = join(dataDir, 'skills')
  mkdirSync(root)
  for (const { asset } of CORE_MANAGED_SKILLS) {
    const dir = join(root, asset.id)
    mkdirSync(dir)
    writeFileSync(join(dir, 'SKILL.md'), asset.skillMd)
    for (const [name, content] of Object.entries(asset.references)) {
      const path = join(dir, 'references', name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }
  }
}
