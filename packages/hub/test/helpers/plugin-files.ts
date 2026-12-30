import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Materialize the exact layout the loader will see, including corrupt or missing manifests. */
export function writeTree(root: string, files: Record<string, string>) {
  for (const [name, contents] of Object.entries(files)) {
    const target = join(root, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, contents)
  }
  return root
}

export function writeRawPlugin(parent: string, dir: string, manifest: Record<string, unknown>, files: Record<string, string>) {
  return writeTree(join(parent, dir), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, ...manifest }), ...files })
}

export function writeExternalPlugin(parent: string, id: string, source: string, version?: string) {
  return writeRawPlugin(parent, id, { id, main: 'index.mjs', version }, { 'index.mjs': source })
}
