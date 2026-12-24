/**
 * CLI entrypoint resolution and runtime install mode detection (`source` vs `release`).
 */
import fs, { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NodeInstallMode } from '@helmx/protocol';
import { UsageError } from './cli-context.js';

export const SOURCE_MODE_UPGRADE_MESSAGE =
  'not_supported (source_mode): helmx-node is running in source/link mode; npm self-upgrade is disabled — update the source repository and restart helmx-node manually';

export function detectNodeInstallMode(selfPath: string = fileURLToPath(import.meta.url)): NodeInstallMode {
  let resolved = path.resolve(selfPath);
  try { resolved = realpathSync.native(resolved); } catch { /* synthetic path in tests */ }
  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'source';
  let dir = path.dirname(resolved);
  for (let depth = 0; depth < 3; depth += 1) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      if (fs.existsSync(path.join(dir, 'src', 'cli.ts'))) return 'source';
      try {
        if ((JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { private?: unknown }).private === true) return 'source';
      } catch { /* ignore malformed package.json */ }
      return 'release';
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'release';
}

export function cliSelfEntry(): string {
  const dir = path.dirname(path.resolve(fileURLToPath(import.meta.url)));
  const cli = path.resolve(dir, 'cli.ts');
  return fs.existsSync(cli) ? cli : path.resolve(dir, '..', 'dist', 'cli.js');
}

export function resolveServiceEntry(selfPath: string = fileURLToPath(import.meta.url)): string {
  const self = path.resolve(selfPath);
  if (self.endsWith(path.join('dist', 'cli.js'))) {
    try { return realpathSync.native(self); } catch { return self; }
  }
  const distEntry = path.resolve(path.dirname(self), '..', 'dist', 'cli.js');
  try {
    return realpathSync.native(distEntry);
  } catch {
    throw new UsageError(
      `service entrypoint must be the compiled artifact (${distEntry}), which was not found while running from source; run pnpm build in the repository first`,
      'missing_build',
    );
  }
}
