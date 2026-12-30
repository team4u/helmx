/**
 * Hub-side verified control channel (UDS / Windows named pipe + `<dataDir>/hub-control.json`).
 */
import { errorMessageOf } from '@helmx/protocol'
import { randomBytes } from 'node:crypto'
import fsp from 'node:fs/promises'
import process from 'node:process'
import {
  atomicWriteJson,
  controlEndpoint,
  createControlServer,
  hubControlRecordPath,
  HUB_CONTROL_PRODUCT,
  isProcessAlive,
  readHubControlRecord,
  removeStaleControlEndpoint,
  type ControlServer,
  type HubControlRecord,
} from '@helmx/env-io'

export { hubControlRecordPath, readHubControlRecord, HUB_CONTROL_PRODUCT, type HubControlRecord } from '@helmx/env-io'

export type HubControlState = 'serving'

export interface HubControlHandle {
  endpoint: string
  instanceId: string
  server: ControlServer
  close(): Promise<void>
}

export async function startHubControlServer(options: {
  dataDir: string
  version: string
  port: number
  requestStop: () => Promise<void>
}): Promise<HubControlHandle> {
  const previous = await readHubControlRecord(options.dataDir).catch(() => null)
  if (previous !== null && !isProcessAlive(previous.pid)) {
    await removeStaleControlEndpoint(previous.endpoint)
  }
  const instanceId = randomBytes(16).toString('hex')
  const endpoint = controlEndpoint(options.dataDir, instanceId, HUB_CONTROL_PRODUCT)
  const recordPath = hubControlRecordPath(options.dataDir)
  const removeRecord = () => fsp.rm(recordPath, { force: true }).catch(() => undefined)
  const server = createControlServer({
    endpoint,
    instanceId,
    // start.mjs is the recorded launcher process; naming its pid lets `helmx stop` verify the relation without /proc.
    onStatus: () => ({ pid: process.pid, ppid: process.ppid, state: 'serving' satisfies HubControlState, version: options.version }),
    onStop: async () => { await options.requestStop(); await removeRecord() },
  })
  try {
    await server.listening
  } catch (error) {
    throw new Error(`cannot listen on the Hub control endpoint ${endpoint}: ${errorMessageOf(error)}`)
  }
  const record: HubControlRecord = {
    instanceId, endpoint, pid: process.pid, version: options.version, port: options.port, startedAt: new Date().toISOString(),
  }
  try {
    await atomicWriteJson(recordPath, record, { mode: 0o600 })
  } catch (error) {
    // Before publication only the socket belongs to this instance.
    await server.close()
    throw error
  }
  return {
    endpoint,
    instanceId,
    server,
    close: async () => { await server.close(); await removeRecord() },
  }
}
