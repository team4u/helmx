#!/usr/bin/env node
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHelmx } from './app.js';
import { hubVersion } from '@helmx/kernel';
import { startHub } from '@helmx/hub-http';
import { hubActivityFilePath, startActivityHeartbeat } from './activity-heartbeat.js';
import { resolveWebDistOption } from './web-dist.js';
import { startHubControlServer, type HubControlHandle } from './control.js';
import { startHubUpdater } from './updater.js';
import { createHubUpdateRoutes } from './updater-routes.js';
import { loadHubChangelog } from './changelog.js';
import { recordRunVersion } from './run-version.js';
import { createHubShutdownCoordinator, runSequentialShutdownSteps } from './shutdown.js';

const launchId = process.env.HELMX_HUB_ACTIVITY_LAUNCH_ID;
delete process.env.HELMX_HUB_ACTIVITY_LAUNCH_ID;

const port = Number(process.env.HELMX_PORT ?? '3202');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('HELMX_PORT must be an integer between 1 and 65535');
// Listen address: loopback only by default (remote helmx-node requires explicit HELMX_HOST=0.0.0.0 or a reverse proxy).
const hostname = process.env.HELMX_HOST ?? '127.0.0.1';
// Static web hosting directory (product policy): explicit HELMX_WEB_DIST_DIR takes precedence; 'false'/'0'/'' disables it.
// By default, probe ../../web/dist relative to this hub entrypoint (see web-dist.ts); the kernel performs no default probing
// and does not guess paths from where @helmx/kernel is installed inside node_modules.
const { webDistDir } = resolveWebDistOption(process.env.HELMX_WEB_DIST_DIR, dirname(fileURLToPath(import.meta.url)));
const publicUrl = process.env.HELMX_PUBLIC_URL?.trim();
const app = await createHelmx({
  dataDir: process.env.HELMX_DATA_DIR,
  cwd: process.env.HELMX_CWD ?? process.cwd(),
  model: process.env.HELMX_MODEL,
  ...(publicUrl ? { publicUrl } : {}),
  // Two-phase boot: assemble + recover only. The HTTP listener (incl. `/ws/node`) opens below
  // BEFORE `kernel.start()` so remote nodes reconnect while the kernel is still pre-start; the
  // kernel's bounded node-join grace then waits for recovery-dependent registered nodes before
  // driving plugin recovery and the scheduler (restart recovery no longer races node reconnection).
  autoStart: false,
});
let hub: Awaited<ReturnType<typeof startHub>> | undefined;
let heartbeat: ReturnType<typeof startActivityHeartbeat> | undefined;
let updater: ReturnType<typeof startHubUpdater> | undefined;
try {
  // Background updater + product update routes (`/api/hub-update/*`): silent check/stage only —
  // switching is always an explicit act (`helmx update` or the Web UI apply). Inactive unless the
  // launcher marked this Hub as payload-managed via `HELMX_HUB_INSTALL_ROOT` (docker/dev hubs
  // report `active: false` and apply explains how to update them instead).
  // Installed-version changelog (shipped CHANGELOG.md, offline) + last-run version tracking:
  // the Web "what changed" notice reads `upgradedFrom` from the status route below.
  const version = hubVersion();
  const changelog = await loadHubChangelog(process.env, dirname(fileURLToPath(import.meta.url)));
  const { upgradedFrom } = await recordRunVersion(app.kernel.dataDir, version);
  // Payload-managed install root (unset for docker/dev hubs); the updater is inactive without it.
  const installRoot = process.env.HELMX_HUB_INSTALL_ROOT;
  updater = startHubUpdater({
    root: installRoot !== undefined && installRoot !== '' ? installRoot : undefined,
    pkgName: process.env.HELMX_PAYLOAD_PACKAGE ?? '@helmx/hub',
    env: process.env,
    dataDir: app.kernel.dataDir,
  });
  hub = await startHub({
    kernel: app.kernel,
    port,
    hostname,
    ...(webDistDir !== undefined ? { webDistDir } : {}),
    productRoutes: createHubUpdateRoutes({
      updater,
      changelog: { ...changelog, version },
      upgrade: { upgradedFrom },
      kernel: { activitySnapshot: () => app.kernel.activitySnapshot(), dataDir: app.kernel.dataDir },
      root: updater !== null && installRoot !== undefined ? installRoot : null,
    }),
  });
  // Recovery + scheduler resume happen only after the socket is listening (`503 hub_starting` gate
  // covers API requests arriving in between; once `kernel.start()` finishes, `onStarted` wakes the
  // Hub's `NodeAutoUpgradeCoordinator.onHubReady()`, and the readiness banner below still prints only
  // when the Hub is fully started and its control channel is listening).
  await app.kernel.start();
  const listeningHub = hub;
  const parsedPort = Number(new URL(listeningHub.url).port);
  const boundPort = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : port;
  // Activity heartbeat (process-private update busy-gate signal; see activity-heartbeat.ts). Started
  // only after the server is listening so the recorded port is the real bound one; stopped first on
  // shutdown so no stale record outlives this instance.
  heartbeat = startActivityHeartbeat({
    file: hubActivityFilePath(app.kernel.dataDir),
    port: boundPort,
    ...(launchId !== undefined ? { launchId } : {}),
    snapshot: () => app.kernel.activitySnapshot(),
    subscribeBusyEntered: (listener) => app.kernel.onActivityBusyEntered(listener),
    onWriteError: (error) => {
      process.stderr.write(`[hub] activity heartbeat write failed: ${error instanceof Error ? error.message : String(error)}\n`);
    },
  });
  const activeHeartbeat = heartbeat;
  const activeUpdater = updater;
  let control: HubControlHandle | undefined;
  // Graceful shutdown order: heartbeat -> HTTP/SSE/plugin ingress -> kernel (drains tasks while node gateways stay up)
  // -> HTTP server & node gateways -> updater -> control channel.
  // The control-initiated path omits `closeControl` because `@helmx/env-io` closes the control
  // listener after replying on `requestStop`.
  const shutdown = createHubShutdownCoordinator({
    stopHeartbeat: () => activeHeartbeat.stop(),
    closeIngress: () => listeningHub.closeIngress(),
    closeApp: () => app.close(),
    closeHub: () => listeningHub.close(),
    ...(activeUpdater ? { stopUpdater: () => activeUpdater.stop() } : {}),
    closeControl: () => control?.close(),
    onError: (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    },
    onFailure: () => {
      process.exitCode = 1;
    },
  });
  // Control channel (cross-platform verified stop/restart; record lives under the data directory).
  // Started BEFORE printing the readiness banner so `helmx stop` / `helmx update` arriving immediately
  // after `start -d` never races `hub-control.json`. Failure to listen is fatal honesty: without it
  // `helmx stop` cannot address this Hub, so we refuse to serve as an unstoppable process.
  control = await startHubControlServer({
    dataDir: app.kernel.dataDir,
    version,
    port: boundPort,
    requestStop: () => shutdown('control'),
  });
  const onSignal = (): void => {
    void shutdown('signal');
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.stdout.write(`Helmx Hub: ${hub.url}\nData directory: ${app.kernel.dataDir}\n`);
} catch (error) {
  // The listener / heartbeat / updater may already be active when a later step (kernel.start / control)
  // failed: close them cleanly before the kernel so no half-started listener or stale record outlives the process.
  const activeHeartbeat = heartbeat;
  const activeHub = hub;
  const activeUpdater = updater;
  await runSequentialShutdownSteps([
    ...(activeHeartbeat !== undefined ? [{ name: 'heartbeat', run: () => activeHeartbeat.stop() }] : []),
    ...(activeHub !== undefined ? [{ name: 'http-ingress', run: () => activeHub.closeIngress() }] : []),
    { name: 'app', run: () => app.close() },
    ...(activeHub !== undefined ? [{ name: 'http-hub', run: () => activeHub.close() }] : []),
    ...(activeUpdater ? [{ name: 'updater', run: () => activeUpdater.stop() }] : []),
  ]);
  throw error;
}
