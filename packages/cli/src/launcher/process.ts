/** Hub process lifecycle owned by the launcher (detached start, verified stop, lifecycle lock). */
import { access } from 'node:fs/promises'
import { assertInstallIsolation } from '@helmx/env-io/hub-payload'
import type { ChildProcess } from 'node:child_process'
import process from 'node:process'
import {
  killChildProcessTree, killProcessTree, readLogTailBounded, spawnDetachedHubRelease,
  stopHubViaControlChannel, waitForPidExit, withCrossProcessFileLock,
  hubPidPath, hubLogPath, hubLifecycleLockPath,
  persistableLaunchConfig, readLaunchConfig, readHubPidRecord, readProcessStartTime,
  removeHubPidRecordIfMatch, resolveEffectiveLaunchConfig, writeLaunchConfig, writeHubPidRecord,
  type HubPidRecord, type LaunchConfig,
} from '@helmx/env-io'
import { DEFAULTS, defaultHubDataDir } from './layout.js'
import { hubHealthUrl, probeHubHealth, type HubHealthStatus } from './health.js'
import { isAliveOf, UsageError, type LauncherIo } from './io.js'
import { readCurrentEntry } from './current.js'

const LOG_TAIL_LINES = 40

export interface StartHubOptions {
  flags?: LaunchConfig
  healthTimeoutMs?: number
  pollMs?: number
  fetchFn?: typeof fetch
  onSpawn?: (child: ChildProcess) => void
}

export interface StartHubResult {
  pid: number
  version: string
  entryPath: string
  url: string
  logPath: string
  logStartOffset: number
  health: HubHealthStatus | null
}

export interface StopHubOptions {
  stopTimeoutMs?: number
  escalationWaitMs?: number
  fetchFn?: typeof fetch
}

export interface StopHubResult {
  wasRunning: boolean
  pid?: number
  escalated: boolean
  cleanedStalePid: boolean
}

export interface TerminateHubOptions {
  stopTimeoutMs: number
  escalationWaitMs: number
  beforeEscalate?: () => Promise<boolean>
}

export interface GracefulStopResult extends StopHubResult {
  via: 'control-channel' | 'pid-proof'
}

export interface RunningHubInfo {
  record: HubPidRecord
  alive: boolean
  health: HubHealthStatus | null
}

const notRunning = (cleanedStalePid: boolean): StopHubResult => ({ wasRunning: false, escalated: false, cleanedStalePid })

async function settleRecordedHub(root: string, isAlive: (pid: number) => boolean): Promise<{ record: HubPidRecord | null; cleanedStalePid: boolean }> {
  const record = await readHubPidRecord(root)
  if (!record) return { record: null, cleanedStalePid: false }
  if (isAlive(record.pid)) return { record, cleanedStalePid: false }
  await removeHubPidRecordIfMatch(root, record)
  return { record: null, cleanedStalePid: true }
}

export async function refuseIfHubRunning(root: string, isAlive: (pid: number) => boolean, code: 'start_refuses_existing_hub' | 'run_refuses_existing_hub'): Promise<void> {
  const record = await readHubPidRecord(root)
  if (record && isAlive(record.pid)) {
    throw new UsageError(`a hub is already running (pid ${record.pid}, version ${record.version}); use helmx restart to take it over, helmx stop to stop it, or keep managing it manually`, code)
  }
}

export async function terminateHubPid(root: string, pid: number, isAlive: (pid: number) => boolean, options: TerminateHubOptions): Promise<boolean> {
  try { process.kill(pid, 'SIGTERM') } catch { /* exited */ }
  if (await waitForPidExit(pid, options.stopTimeoutMs, isAlive)) return false
  if (options.beforeEscalate && !(await options.beforeEscalate())) return false
  killProcessTree(pid)
  if (!(await waitForPidExit(pid, options.escalationWaitMs, isAlive))) {
    throw new Error(`hub pid ${pid} did not exit within ${options.stopTimeoutMs}ms graceful budget plus ${options.escalationWaitMs}ms after escalation; pid file retained for diagnostics (${hubPidPath(root)})`)
  }
  return true
}

export function withLifecycleLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const busyError = (file: string, ownerPid?: number): Error =>
    new UsageError(
      `concurrent lifecycle operation conflict: ${file} already exists${ownerPid !== undefined ? ` (held by pid ${ownerPid})` : ''} (another start/stop/update is in progress, or a previous one crashed); confirm nothing is running and remove the lock file before retrying`,
      'lifecycle_lock_busy',
    )
  const recoveringError = (_file: string, markers: string[]): Error =>
    new UsageError(
      `stale lifecycle lock recovery is unresolved: ${markers.join(', ')} (a recovery may still be in progress, or the marker was left behind by a crashed one); retry in a moment; if no start/stop/update is running, remove the stale marker file(s) named above`,
      'lifecycle_lock_recovering',
    )
  return withCrossProcessFileLock(hubLifecycleLockPath(root), fn, { waitMs: 0, onBusy: busyError, onCorrupt: (f) => busyError(f), onRecovering: recoveringError })
}

async function assertNoLiveHub(root: string, io: LauncherIo, fetchFn: typeof fetch | undefined): Promise<void> {
  const { record: existing } = await settleRecordedHub(root, isAliveOf(io))
  if (!existing) return
  const health = await probeHubHealth(existing.port, existing.host, { fetchFn, timeoutMs: DEFAULTS.identityProbeTimeoutMs })
  if (health) {
    throw new UsageError(`hub is already running (pid ${existing.pid}, version ${existing.version}, ${hubHealthUrl(existing.port, existing.host)}); use restart or stop first`, 'hub_already_running')
  }
  throw new UsageError(
    `pid ${existing.pid} is alive, but the hub health endpoint is unreachable (${hubHealthUrl(existing.port, existing.host)}): cannot verify identity safely (possible pid reuse); verify the process manually, stop it directly, or remove ${hubPidPath(root)}`,
    'hub_identity_unverifiable',
  )
}

export async function startHubLocked(root: string, io: LauncherIo, options: StartHubOptions): Promise<StartHubResult> {
  const isAlive = isAliveOf(io)
  await assertNoLiveHub(root, io, options.fetchFn)
  const current = await readCurrentEntry(root)
  try {
    await access(current.entryPath)
  } catch {
    throw new Error(`current.json (version ${current.version}) points to a missing entry (${current.entryPath}): staged release may be corrupted; fix current.json or re-run the update instead of guessing another entry`)
  }
  const config = resolveEffectiveLaunchConfig({ flags: options.flags, env: io.env, saved: await readLaunchConfig(root) })
  assertInstallIsolation(root, config.dataDir, io.env)

  const spawned = await spawnDetachedHubRelease({
    root,
    entryPath: current.entryPath,
    config,
    env: io.env,
    timeoutMs: options.healthTimeoutMs ?? DEFAULTS.healthTimeoutMs,
    pollMs: options.pollMs ?? DEFAULTS.healthPollMs,
    isAlive,
    onSpawn: options.onSpawn,
  })
  try {
    const health = await probeHubHealth(config.port, config.host, { fetchFn: options.fetchFn, timeoutMs: DEFAULTS.healthRequestTimeoutMs })
    await writeHubPidRecord(root, {
      pid: spawned.pid,
      launchId: spawned.launchId,
      version: current.version,
      entryPath: current.entryPath,
      port: config.port,
      ...(config.host !== undefined ? { host: config.host } : {}),
      ...(config.dataDir !== undefined ? { dataDir: config.dataDir } : {}),
      startedAt: new Date().toISOString(),
      ...(spawned.startTime !== null ? { startTime: spawned.startTime } : {}),
    })
    await writeLaunchConfig(root, persistableLaunchConfig(config))
    return { pid: spawned.pid, version: current.version, entryPath: current.entryPath, url: spawned.listenUrl, logPath: spawned.logPath, logStartOffset: spawned.logStartOffset, health }
  } catch (error) {
    // Exit is confirmed through the process handle (pid polling cannot prove it: Windows recycles a dead pid at once).
    const exited = await killChildProcessTree(spawned.child, 5_000)
    const reason = (error instanceof Error ? error.message : String(error))
      + (exited ? '' : `; spawned hub pid ${spawned.pid} is still alive 5000ms after its kill was issued (it may still hold port ${config.port})`)
    const logPath = hubLogPath(root)
    const tail = await readLogTailBounded(logPath, LOG_TAIL_LINES)
    throw new Error(`hub failed to become ready: ${reason}${tail && !reason.includes('---') ? `\n--- ${logPath} last ${LOG_TAIL_LINES} lines ---\n${tail}` : ''}`)
  }
}

export const startHub = (root: string, io: LauncherIo, options: StartHubOptions): Promise<StartHubResult> =>
  withLifecycleLock(root, () => startHubLocked(root, io, options))

async function stopVerifiedHub(root: string, record: HubPidRecord, io: LauncherIo, options?: StopHubOptions): Promise<StopHubResult> {
  const pidPath = hubPidPath(root)
  const isAlive = isAliveOf(io)
  if (record.startTime === undefined) {
    throw new UsageError(
      `pid ${record.pid} cannot be verified as this launcher's hub: the pid record carries no process start-time proof; refusing to signal it — stop from foreground 'helmx start' (Ctrl+C), or verify manually and remove ${pidPath}`,
      'hub_identity_unverifiable',
    )
  }
  const current = await readProcessStartTime(record.pid)
  if (current === null || current !== record.startTime) {
    throw new UsageError(`pid ${record.pid} no longer matches the recorded process start time (recorded ${record.startTime}, current ${current ?? 'unavailable'}): remove ${pidPath} after verifying`, 'hub_identity_unverifiable')
  }
  const escalated = await terminateHubPid(root, record.pid, isAlive, {
    stopTimeoutMs: options?.stopTimeoutMs ?? DEFAULTS.stopTimeoutMs,
    escalationWaitMs: options?.escalationWaitMs ?? DEFAULTS.stopEscalationWaitMs,
    beforeEscalate: async () => {
      const rechecked = await readProcessStartTime(record.pid)
      if (rechecked === null) {
        if (!isAlive(record.pid)) return false
        throw new UsageError(`pid ${record.pid} cannot be verified before escalation (recorded ${record.startTime}, current unavailable): remove ${pidPath} after verifying`, 'hub_identity_unverifiable')
      }
      if (rechecked !== record.startTime) {
        throw new UsageError(`pid ${record.pid} no longer matches the recorded process start time before escalation (recorded ${record.startTime}, current ${rechecked}): remove ${pidPath} after verifying`, 'hub_identity_unverifiable')
      }
      return true
    },
  })
  await removeHubPidRecordIfMatch(root, record)
  return { wasRunning: true, pid: record.pid, escalated, cleanedStalePid: false }
}

export async function stopHubLocked(root: string, io: LauncherIo, options?: StopHubOptions): Promise<StopHubResult> {
  const { record, cleanedStalePid } = await settleRecordedHub(root, isAliveOf(io))
  return record ? stopVerifiedHub(root, record, io, options) : notRunning(cleanedStalePid)
}

export async function stopHubGracefulLocked(root: string, io: LauncherIo, options?: StopHubOptions): Promise<GracefulStopResult> {
  const isAlive = isAliveOf(io)
  const { record, cleanedStalePid } = await settleRecordedHub(root, isAlive)
  if (!record) return { ...notRunning(cleanedStalePid), via: 'pid-proof' }
  const dataDir = record.dataDir ?? resolveEffectiveLaunchConfig({ env: io.env, saved: await readLaunchConfig(root) }).dataDir ?? defaultHubDataDir(io.env)
  let controlOutcome: Awaited<ReturnType<typeof stopHubViaControlChannel>>
  try {
    controlOutcome = await stopHubViaControlChannel({
      dataDir,
      pid: record.pid,
      ...(record.startTime !== undefined ? { expectedStartTime: record.startTime } : {}),
      stopTimeoutMs: options?.stopTimeoutMs ?? DEFAULTS.stopTimeoutMs,
      escalationWaitMs: options?.escalationWaitMs ?? DEFAULTS.stopEscalationWaitMs,
      escalateOnTimeout: true,
      isAlive,
    })
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'hub_identity_unverifiable') {
      throw new UsageError(`${error instanceof Error ? error.message : String(error)} (remove ${hubPidPath(root)} after verifying manually)`, 'hub_identity_unverifiable')
    }
    throw error
  }
  if (controlOutcome.stopped) {
    await removeHubPidRecordIfMatch(root, record)
    return { wasRunning: true, pid: record.pid, escalated: controlOutcome.escalated, cleanedStalePid: false, via: 'control-channel' }
  }
  return { ...(await stopHubLocked(root, io, options)), via: 'pid-proof' }
}

export const stopHubGraceful = (root: string, io: LauncherIo, options?: StopHubOptions): Promise<GracefulStopResult> =>
  withLifecycleLock(root, () => stopHubGracefulLocked(root, io, options))

export async function readRunningHub(root: string, io: LauncherIo, fetchFn?: typeof fetch): Promise<RunningHubInfo | null> {
  const record = await readHubPidRecord(root)
  if (!record) return null
  const alive = isAliveOf(io)(record.pid)
  const health = alive ? await probeHubHealth(record.port, record.host, { fetchFn, timeoutMs: DEFAULTS.identityProbeTimeoutMs }) : null
  return { record, alive, health }
}
