/**
 * Build/source-mode `npmDependencies` helper for `builtin:notes`'s lazy Headless Milkdown editor.
 *
 * Prebuilt `dist-client` bundles Milkdown into static async chunks with zero runtime editor
 * dependencies; `resolveNotesEditorNpmDependencies` therefore returns `{}` whenever
 * `prebuiltClientDir` is defined and only attaches controlled npm roots in source-compile mode.
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HelmxError } from '@helmx/protocol'

/**
 * Every bare npm specifier imported directly by `packages/plugins/src/notes/client/**`.
 * Transitive dependencies inside these packages are authorized automatically by
 * `@helmx/plugin-build` containment once their entry packages are listed here.
 */
export const NOTES_EDITOR_NPM_SPECIFIERS = [
  '@milkdown/core',
  '@milkdown/preset-commonmark',
  '@milkdown/preset-gfm',
  '@milkdown/plugin-history',
  '@milkdown/plugin-listener',
  '@milkdown/utils',
  '@milkdown/prose/commands',
  '@milkdown/prose/model',
  '@milkdown/prose/schema-list',
  '@milkdown/prose/state',
  '@milkdown/prose/view',
] as const

function resolvePluginsPackageRoot(): string {
  let root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (;;) {
    if (existsSync(join(root, 'node_modules', '@milkdown', 'core', 'package.json'))) {
      return root
    }
    const parent = dirname(root)
    if (parent === root) break
    root = parent
  }
  throw new HelmxError(
    'notes_editor_dependency_missing',
    'the built-in Notes WYSIWYG editor build-time Milkdown dependencies are not installed',
    500,
  )
}

/**
 * Mirrors `packages/plugins/src/mermaid.ts`: returns `{ npmDependencies }` ONLY when
 * `prebuiltClientDir === undefined` (source-compile mode), keeping prebuilt runtime payloads
 * completely free of editor `npmDependencies`.
 */
export function resolveNotesEditorNpmDependencies(
  prebuiltClientDir: string | undefined,
): { npmDependencies?: Record<string, string> } {
  if (prebuiltClientDir !== undefined) {
    return {}
  }
  const packageRoot = resolvePluginsPackageRoot()
  const npmDependencies: Record<string, string> = {}
  for (const specifier of NOTES_EDITOR_NPM_SPECIFIERS) {
    npmDependencies[specifier] = packageRoot
  }
  return { npmDependencies }
}
