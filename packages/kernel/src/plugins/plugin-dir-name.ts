/**
 * Maps plugin IDs to cross-platform on-disk directory names for per-plugin runtime data
 * (`<dataDir>/plugins/<id>` = `ctx.dataDir`). External plugin CODE lives in the physically
 * separate `<dataDir>/installed-plugins/` root owned by `@helmx/plugin-build`
 * (`EXTERNAL_PLUGINS_DIR_NAME`) and is never mixed with runtime data.
 *
 * Background: plugin IDs allow `:` (`/^[A-Za-z0-9:_-]+$/`), whereas Windows filenames forbid `:`
 * (interpreted as an NTFS alternate data stream, causing `mkdir builtin:mentions` to fail with ENOENT).
 * Escapes `:` to `%3A` while preserving all other characters so IDs without `:` keep identical layouts.
 */
import { join } from 'node:path';

const COLON = /:/g;

/** Subdirectory under `<dataDir>` for per-plugin runtime data (`ctx.dataDir`). Never scanned for code. */
export const PLUGIN_DATA_DIR_NAME = 'plugins';

/** Returns the on-disk directory name under `<dataDir>/plugins/` for `pluginId`. */
export function pluginDataDirName(pluginId: string): string {
  return pluginId.replace(COLON, '%3A');
}

/** Returns `<dataDir>/plugins/<pluginDataDirName(pluginId)>`: the runtime data directory bound to `ctx.dataDir`. */
export function pluginDataDir(dataDir: string, pluginId: string): string {
  return join(dataDir, PLUGIN_DATA_DIR_NAME, pluginDataDirName(pluginId));
}
