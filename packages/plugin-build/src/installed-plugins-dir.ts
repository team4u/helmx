/**
 * External plugin code root: `<dataDir>/installed-plugins/<dir>` is the sole directory scanned for
 * external plugin code (both managed package installs and hand-placed dev plugins). It is physically
 * separate from per-plugin runtime data (`<dataDir>/plugins/<id>`, `ctx.dataDir`), which is never
 * scanned for code. `@helmx/plugin-build` owns this root; the kernel host only owns the data root.
 */
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Subdirectory under `<dataDir>` for external plugin code packages (physically separate from `ctx.dataDir`). */
export const EXTERNAL_PLUGINS_DIR_NAME = 'installed-plugins';

/** Returns the external plugin code root `<dataDir>/installed-plugins`. */
export function externalPluginsDir(dataDir: string): string {
  return join(dataDir, EXTERNAL_PLUGINS_DIR_NAME);
}

/** Keep enumeration separate from registration: a reload must see all matching IDs. */
export function* installedPluginDirectories(dataDir: string) {
  const root = externalPluginsDir(dataDir);
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) yield { name: entry.name, dir: resolve(root, entry.name) };
  }
}
