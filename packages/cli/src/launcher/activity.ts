/** Fail-closed launcher reader of the Hub's activity heartbeat file. */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { controlRequest, readHubControlRecord } from '@helmx/env-io'
import { HUB_ACTIVITY_FILENAME, isHubActivityBusy, type HubActivityCounts, type HubActivityFile } from '@helmx/protocol'
import { DEFAULTS } from './layout.js'
import { readProcessStartTime, type HubPidRecord } from './records.js'
import { isAliveOf, type LauncherIo } from './io.js'

export type HubActivityGate =
  | { kind: 'idle' }
  | { kind: 'busy'; counts: HubActivityCounts }
  | { kind: 'unknown'; detail: string }

export interface ReadHubActivityOptions {
  ownsWrapper?: boolean
  now?: () => number
  staleAfterMs?: number
  readStartTime?: (pid: number) => Promise<number | null>
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0

function validateActivityFile(raw: unknown): HubActivityFile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (r['schema'] !== 1) return null
  const { pid, ppid, port, startTime, updatedAt, counts, launchId } = r
  if (launchId !== null && (typeof launchId !== 'string' || launchId === '')) return null
  if (!isCount(pid) || pid === 0 || !isCount(ppid) || !isCount(port) || port === 0 || port > 65535) return null
  if (startTime !== null && !isCount(startTime)) return null
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return null
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return null
  const c = counts as Record<string, unknown>
  if (!isCount(c['activeConversations']) || !isCount(c['activeCompactions']) || !isCount(c['queuedConversations']) || !isCount(c['settlingConversations'])) return null
  return {
    schema: 1, launchId, pid, ppid, port, startTime, updatedAt,
    counts: {
      activeConversations: c['activeConversations'],
      activeCompactions: c['activeCompactions'],
      queuedConversations: c['queuedConversations'],
      settlingConversations: c['settlingConversations'],
    },
  }
}

export const describeActivityCounts = (c: HubActivityCounts): string =>
  `${c.activeConversations} active conversation${c.activeConversations === 1 ? '' : 's'}, ${c.activeCompactions} compaction${c.activeCompactions === 1 ? '' : 's'}, ${c.queuedConversations} queued, ${c.settlingConversations} settling`

export async function readHubActivityGate(
  record: HubPidRecord,
  dataDir: string,
  io: LauncherIo,
  options?: ReadHubActivityOptions,
): Promise<HubActivityGate> {
  const now = options?.now ?? Date.now
  const staleAfterMs = options?.staleAfterMs ?? 20_000
  const readStartTime = options?.readStartTime ?? readProcessStartTime
  const isAlive = isAliveOf(io)
  const file = path.join(dataDir, HUB_ACTIVITY_FILENAME)
  const unknown = (detail: string): HubActivityGate => ({ kind: 'unknown', detail })

  if (record.launchId === undefined) return unknown('pid record has no activity launch identity')
  let verifiedControlPid: number | undefined
  if (record.startTime === undefined) {
    if (!options?.ownsWrapper) {
      const control = await readHubControlRecord(dataDir).catch(() => null)
      if (control) {
        const reply = await controlRequest(control.endpoint, { type: 'status', instanceId: control.instanceId }, DEFAULTS.identityProbeTimeoutMs, { instanceId: control.instanceId })
        if (reply?.ok === true && typeof reply.pid === 'number' && reply.pid > 0) verifiedControlPid = reply.pid
      }
      if (verifiedControlPid === undefined) {
        return unknown(`pid record for ${record.pid} carries no process start-time proof (and Hub control channel could not verify identity)`)
      }
    }
  } else if ((await readStartTime(record.pid)) !== record.startTime) {
    return unknown(`recorded wrapper pid ${record.pid} fails its start-time proof`)
  }

  let raw: unknown
  try { raw = JSON.parse(await fsp.readFile(file, 'utf8')) } catch (error) {
    return unknown(`activity file missing or unreadable at ${file} (${(error as Error).message}); the running hub may predate the heartbeat writer`)
  }
  const activity = validateActivityFile(raw)
  if (!activity) return unknown(`activity file at ${file} does not satisfy the heartbeat schema`)
  if (activity.launchId !== record.launchId) return unknown('activity file belongs to another launch')
  if (activity.port !== record.port) return unknown(`activity file reports port ${activity.port} but the recorded hub listens on ${record.port}`)
  if (activity.pid !== record.pid && activity.ppid !== record.pid) {
    return unknown(`activity file was written by pid ${activity.pid} (child of ${activity.ppid}), which is neither the recorded hub process ${record.pid} nor its direct child`)
  }
  if (verifiedControlPid !== undefined && activity.pid !== verifiedControlPid) {
    return unknown(`activity writer pid ${activity.pid} does not match control-channel verified hub pid ${verifiedControlPid}`)
  }
  if (!isAlive(activity.pid)) return unknown(`activity writer pid ${activity.pid} is no longer alive`)
  if (record.startTime !== undefined) {
    if (activity.startTime === null) return unknown('activity file carries no writer start-time proof')
    if ((await readStartTime(activity.pid)) !== activity.startTime) return unknown(`writer pid ${activity.pid} fails its start-time proof`)
  }
  const age = now() - activity.updatedAt
  if (age > staleAfterMs) return unknown(`activity file is stale (${Math.round(age)}ms old, bound ${staleAfterMs}ms); the hub may be hung or overloaded`)
  if (age < -5_000) return unknown(`activity file timestamp is in the future (${Math.round(-age)}ms ahead); clock skew counts as unknown`)
  return isHubActivityBusy(activity.counts) ? { kind: 'busy', counts: activity.counts } : { kind: 'idle' }
}
