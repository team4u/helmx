import type { Io } from '../options.js';
import { resolveInstallRoot } from './layout.js';

export * from './commands.js';
export { resolveInstallRoot };
export { readCurrentEntry } from './current.js';
export { stopHubGraceful } from './process.js';

export const launcherContext = (io: Io) => ({ io, root: resolveInstallRoot(io.env), fetchFn: io.fetchImpl });
