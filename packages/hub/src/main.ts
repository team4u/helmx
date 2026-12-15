#!/usr/bin/env node
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHub } from '@helmx/hub-http'
import { hubVersion } from '@helmx/kernel'
import { hubActivityFilePath, startActivityHeartbeat } from './activity-heartbeat.js'
import { createHelmx } from './app.js'
import { startHubControlServer, type HubControlHandle } from './control.js'
import { recordRunVersion } from './run-version.js'
import { createHubShutdownCoordinator, runSequentialShutdownSteps } from './shutdown.js'
import { createHubUpdateRoutes, loadHubChangelog, startHubUpdater } from './updater.js'
import { resolveWebDistOption } from './web-dist.js'

const launchId = process.env.HELMX_HUB_ACTIVITY_LAUNCH_ID
delete process.env.HELMX_HUB_ACTIVITY_LAUNCH_ID

const port = Number(process.env.HELMX_PORT ?? '3202')
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('HELMX_PORT must be an integer between 1 and 65535')
}
const hostname = process.env.HELMX_HOST ?? '127.0.0.1'
const entryDir = dirname(fileURLToPath(import.meta.url))
const { webDistDir } = resolveWebDistOption(process.env.HELMX_WEB_DIST_DIR, entryDir)
const publicUrl = process.env.HELMX_PUBLIC_URL?.trim()

const app = await createHelmx({
  dataDir: process.env.HELMX_DATA_DIR,
  cwd: process.env.HELMX_CWD ?? process.cwd(),
  model: process.env.HELMX_MODEL,
  ...(publicUrl ? { publicUrl } : {}),
  autoStart: false,
})

let hub: Awaited<ReturnType<typeof startHub>> | undefined
let heartbeat: ReturnType<typeof startActivityHeartbeat> | undefined
let updater: ReturnType<typeof startHubUpdater> | undefined
try {
  const version = hubVersion()
  const changelog = await loadHubChangelog(process.env, entryDir)
  const { upgradedFrom } = await recordRunVersion(app.kernel.dataDir, version)
  const installRoot = process.env.HELMX_HUB_INSTALL_ROOT
  updater = startHubUpdater({
    root: installRoot || undefined,
    pkgName: process.env.HELMX_PAYLOAD_PACKAGE ?? '@helmx/hub',
    env: process.env,
    dataDir: app.kernel.dataDir,
  })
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
  })
  await app.kernel.start()

  const listeningHub = hub
  const parsedPort = Number(new URL(listeningHub.url).port)
  const boundPort = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : port
  heartbeat = startActivityHeartbeat({
    file: hubActivityFilePath(app.kernel.dataDir),
    port: boundPort,
    ...(launchId !== undefined ? { launchId } : {}),
    snapshot: () => app.kernel.activitySnapshot(),
    subscribeBusyEntered: (listener) => app.kernel.onActivityBusyEntered(listener),
    onWriteError: (err) => {
      process.stderr.write(`[hub] activity heartbeat write failed: ${err instanceof Error ? err.message : String(err)}\n`)
    },
  })
  const activeHeartbeat = heartbeat
  const activeUpdater = updater
  let control: HubControlHandle | undefined
  const shutdown = createHubShutdownCoordinator({
    stopHeartbeat: () => activeHeartbeat.stop(),
    closeIngress: () => listeningHub.closeIngress(),
    closeApp: () => app.close(),
    closeHub: () => listeningHub.close(),
    ...(activeUpdater ? { stopUpdater: () => activeUpdater.stop() } : {}),
    closeControl: () => control?.close(),
    onError: (err) => { process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`) },
    onFailure: () => { process.exitCode = 1 },
  })
  control = await startHubControlServer({
    dataDir: app.kernel.dataDir,
    version,
    port: boundPort,
    requestStop: () => shutdown('control'),
  })
  const onSignal = (): void => { void shutdown('signal') }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  process.stdout.write(`Helmx Hub: ${hub.url}\nData directory: ${app.kernel.dataDir}\n`)
} catch (error) {
  const activeHeartbeat = heartbeat
  const activeHub = hub
  const activeUpdater = updater
  await runSequentialShutdownSteps([
    ...(activeHeartbeat ? [{ name: 'heartbeat', run: () => activeHeartbeat.stop() }] : []),
    ...(activeHub ? [{ name: 'http-ingress', run: () => activeHub.closeIngress() }] : []),
    { name: 'app', run: () => app.close() },
    ...(activeHub ? [{ name: 'http-hub', run: () => activeHub.close() }] : []),
    ...(activeUpdater ? [{ name: 'updater', run: () => activeUpdater.stop() }] : []),
  ])
  throw error
}
