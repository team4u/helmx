#!/usr/bin/env node
import { errorMessageOf } from '@helmx/protocol'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertHubSwitch, atomicWriteJson, HUB_DATA_FILE, HUB_DATA_FORMATS, readCurrentRelease, withHubWriterLock } from '@helmx/env-io'
import { assertInstallIsolation } from '@helmx/env-io/hub-payload'
import { startHub } from '@helmx/hub-http'
import { hubVersion, resolveDataDir } from '@helmx/kernel'
import { hubActivityFilePath, startActivityHeartbeat } from './activity-heartbeat.js'
import { createHelmx } from './app.js'
import { startHubControlServer, type HubControlHandle } from './control.js'
import { inspectHubData } from './data-check.js'
import { recordRunVersion } from './run-version.js'
import { createHubShutdownCoordinator } from './shutdown.js'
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
const dataDir = resolveDataDir(process.env.HELMX_DATA_DIR)
// A direct invocation of an installed release must observe the same journal as the CLI.
const payloadDir = resolve(entryDir, '../../../..')
const releases = dirname(dirname(payloadDir))
const installed = entryDir === join(payloadDir, 'node_modules/@helmx/hub/dist')
const installRoot = installed && basename(releases) === 'releases' ? dirname(releases) : process.env.HELMX_HUB_INSTALL_ROOT
if (installRoot) assertInstallIsolation(installRoot, dataDir, process.env)

await withHubWriterLock(dataDir, async () => {
  const version = hubVersion()
  const current = installRoot ? await readCurrentRelease(installRoot) : null
  if (installRoot) {
    await assertHubSwitch(installRoot, current, dataDir)
    // Older launchers can roll back a failed start. They must never reach createHelmx.
    if (!current?.hubSwitchId) throw new Error('managed Hub requires a committed switch. Update the CLI and run helmx update.')
    const entry = current.entries.entryPath
    // Canonicalize both sides: Windows 8.3 short names (e.g. RUNNER~1 in %TEMP%) resolve through the native
    // realpath, while import.meta.url only resolves symlinks, so the same file can be spelled differently.
    if (!entry || current.version !== version || await realpath(entry) !== await realpath(join(payloadDir, 'start.mjs'))) {
      throw new Error('running Hub does not match the committed release in current.json')
    }
  }
  const generation = await inspectHubData(dataDir, HUB_DATA_FORMATS, false)
  const app = await createHelmx({
    dataDir,
    cwd: process.env.HELMX_CWD ?? process.cwd(),
    model: process.env.HELMX_MODEL,
    ...(publicUrl ? { publicUrl } : {}),
    autoStart: false,
  })

  let hub: Awaited<ReturnType<typeof startHub>> | undefined
  let heartbeat: ReturnType<typeof startActivityHeartbeat> | undefined
  let updater: ReturnType<typeof startHubUpdater> | undefined
  let control: HubControlHandle | undefined
  let markStopped!: () => void
  const stopped = new Promise<void>(resolve => { markStopped = resolve })
  const shutdown = createHubShutdownCoordinator({
    stopHeartbeat: () => heartbeat?.stop(),
    closeIngress: () => hub?.closeIngress(),
    closeApp: () => app.close(),
    closeHub: () => hub?.close(),
    stopUpdater: () => updater?.stop(),
    closeControl: () => control?.close(),
    onError: (err) => { process.stderr.write(`${errorMessageOf(err)}\n`) },
    onFailure: () => { process.exitCode = 1 },
  })
  try {
    if (!generation) {
      await atomicWriteJson(join(dataDir, HUB_DATA_FILE), { generation: current?.hubSwitchId ?? randomUUID(), formats: HUB_DATA_FORMATS })
    }
    const changelog = await loadHubChangelog(process.env, entryDir)
    const { upgradedFrom } = await recordRunVersion(dataDir, version)
    updater = startHubUpdater({
      root: installRoot || undefined,
      pkgName: process.env.HELMX_PAYLOAD_PACKAGE ?? '@helmx/hub',
      env: process.env,
      dataDir,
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
        kernel: app.kernel,
        root: updater !== null && installRoot !== undefined ? installRoot : null,
      }),
    })
    await app.kernel.start()

    heartbeat = startActivityHeartbeat({
      file: hubActivityFilePath(dataDir),
      port: hub.port,
      ...(launchId !== undefined ? { launchId } : {}),
      snapshot: () => app.kernel.activitySnapshot(),
      subscribeBusyEntered: (listener) => app.kernel.onActivityBusyEntered(listener),
      onWriteError: (err) => {
        process.stderr.write(`[hub] activity heartbeat write failed: ${errorMessageOf(err)}\n`)
      },
    })
    control = await startHubControlServer({
      dataDir,
      version,
      port: hub.port,
      requestStop: () => shutdown('control').finally(markStopped),
    })
    const onSignal = (): void => { void shutdown('signal').finally(markStopped) }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    process.stdout.write(`Helmx Hub: ${hub.url}\nData directory: ${dataDir}\n`)
    await stopped
  } catch (error) {
    await shutdown('startup-failure')
    throw error
  }
})
