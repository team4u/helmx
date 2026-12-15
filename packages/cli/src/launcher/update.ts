/** Update orchestration: staging, busy gate, atomic stop->commit->start, and rollback. */
import { compareStrictSemver, isStrictSemver, type HubActivityCounts } from '@helmx/protocol'
import {
  commitAndSwitchHubRelease, isBlockedVersionActive, readBlockedRelease, readCurrentRelease,
  resolveBlockedCooldownMs, withUpdateLock,
} from '@helmx/env-io'
import { defaultHubUpdateCore, stageHubRelease, type HubUpdateCore } from '@helmx/env-io/hub-payload'
import { defaultHubDataDir, pathsOf } from './layout.js'
import { readLaunchConfig, readPidRecord, resolveEffectiveLaunchConfig, type LaunchConfig } from './records.js'
import { isAliveOf, UsageError, type LauncherIo } from './io.js'
import { startHubLocked, stopHubGracefulLocked, withLifecycleLock } from './process.js'
import { readHubActivityGate } from './activity.js'

export interface PerformUpdateOptions {
  io: LauncherIo
  root: string
  pkgName: string
  registryUrl?: string
  targetVersion?: string
  tag?: string
  tarballPath?: string
  force?: boolean
  startIfNotRunning?: boolean
  launchFlags?: LaunchConfig
  fetchFn?: typeof fetch
  core?: HubUpdateCore
  healthTimeoutMs?: number
  rollbackHealthTimeoutMs?: number
  pollMs?: number
  stopTimeoutMs?: number
  payloadCheckTimeoutMs?: number
}

export interface UpdateOutcome {
  previousVersion: string | null
  targetVersion: string
  changed: boolean
  restarted: boolean
  started: boolean
  deferred?: { reason: 'hub_busy'; counts: HubActivityCounts }
  pid?: number
  url?: string
}

export interface HubUpgradeCheckResult {
  currentVersion: string | null
  latestVersion: string
  updateAvailable: boolean
  blocked: { version: string; reason: string; at: string } | null
}

async function fetchLatestSemver(opts: { pkgName: string; registryUrl?: string; tag?: string; fetchFn?: typeof fetch; core?: HubUpdateCore }): Promise<string> {
  const latest = await (opts.core ?? defaultHubUpdateCore()).fetchLatestVersion(opts.pkgName, {
    ...(opts.registryUrl !== undefined ? { registryUrl: opts.registryUrl } : {}),
    ...(opts.fetchFn !== undefined ? { fetchFn: opts.fetchFn } : {}),
    ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
  })
  if (!isStrictSemver(latest)) throw new Error(`registry latest version is not strict SemVer: "${latest}"`)
  return latest
}

export async function performHubUpdate(options: PerformUpdateOptions): Promise<UpdateOutcome> {
  const { io, root } = options
  const core = options.core ?? defaultHubUpdateCore()
  return withUpdateLock(root, async () => {
    if (options.tarballPath !== undefined && options.targetVersion === undefined) {
      throw new UsageError('--tarball requires an explicit --version to name the staged release', 'tarball_requires_version')
    }
    const targetVersion = options.targetVersion ?? (await fetchLatestSemver(options))
    if (!isStrictSemver(targetVersion)) {
      throw new UsageError(`invalid target version: "${targetVersion}" (expected strict x.y.z[-pre][+build] without v prefix)`, 'invalid_version')
    }

    const blocked = await readBlockedRelease(root)
    if (options.force !== true && isBlockedVersionActive(blocked, targetVersion, new Date(), resolveBlockedCooldownMs(io.env))) {
      throw new UsageError(`update to ${targetVersion} is blocked since ${blocked!.at} (reason: ${blocked!.reason}); wait for the cooldown, pick another --version, or pass --force`, 'update_blocked_cooldown')
    }

    const current = await readCurrentRelease(root)
    const previousVersion = current?.version ?? null
    if (previousVersion === targetVersion && options.force !== true) {
      return { previousVersion, targetVersion, changed: false, restarted: false, started: false }
    }
    if (previousVersion !== null && compareStrictSemver(targetVersion, previousVersion) < 0 && options.force !== true) {
      throw new UsageError(`target version ${targetVersion} is older than current ${previousVersion}; pass --force to downgrade deliberately`, 'downgrade_rejected')
    }

    const effectiveDataDir = resolveEffectiveLaunchConfig({
      ...(options.launchFlags !== undefined ? { flags: options.launchFlags } : {}),
      env: io.env,
      saved: await readLaunchConfig(root),
    }).dataDir ?? defaultHubDataDir(io.env)

    const staged = await stageHubRelease({
      env: io.env,
      core,
      root,
      version: targetVersion,
      pkgName: options.pkgName,
      dataDir: effectiveDataDir,
      ...(options.registryUrl !== undefined ? { registryUrl: options.registryUrl } : {}),
      ...(options.tarballPath !== undefined ? { tarballPath: options.tarballPath } : {}),
      ...(options.force ? { force: true } : {}),
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      ...(options.payloadCheckTimeoutMs !== undefined ? { payloadCheckTimeoutMs: options.payloadCheckTimeoutMs } : {}),
    })

    return withLifecycleLock(root, async (): Promise<UpdateOutcome> => {
      const pidRecord = await readPidRecord(root)
      const wasRunning = pidRecord !== null && isAliveOf(io)(pidRecord.pid)
      if (wasRunning && options.force !== true) {
        const gate = pidRecord
          ? await readHubActivityGate(pidRecord, pidRecord.dataDir ?? defaultHubDataDir(io.env), io)
          : { kind: 'unknown' as const, detail: 'the running hub has no pid record' }
        if (gate.kind === 'unknown') {
          throw new UsageError(`cannot verify hub activity before stopping: ${gate.detail}. The candidate remains staged and the running hub was left alone (pass --force to bypass explicitly)`, 'hub_activity_unverifiable')
        }
        if (gate.kind === 'busy') {
          return { previousVersion, targetVersion, changed: false, restarted: false, started: false, deferred: { reason: 'hub_busy', counts: gate.counts } }
        }
      }
      if (wasRunning) {
        await stopHubGracefulLocked(root, io, {
          ...(options.stopTimeoutMs !== undefined ? { stopTimeoutMs: options.stopTimeoutMs } : {}),
          ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
        })
      }

      const startOpts = {
        ...(options.launchFlags !== undefined ? { flags: options.launchFlags } : {}),
        ...(options.healthTimeoutMs !== undefined ? { healthTimeoutMs: options.healthTimeoutMs } : {}),
        ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
        ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      }
      const rollbackStartOpts = options.rollbackHealthTimeoutMs !== undefined ? { ...startOpts, healthTimeoutMs: options.rollbackHealthTimeoutMs } : startOpts
      const { started } = await commitAndSwitchHubRelease({
        root,
        targetVersion,
        targetEntryPath: staged.entryPath,
        previousRecord: current,
        shouldStart: wasRunning || options.startIfNotRunning === true,
        restartPreviousOnRollback: wasRunning,
        logPathHint: pathsOf(root).hubLogPath,
        startRelease: ({ phase }) => startHubLocked(root, io, phase === 'rollback' ? rollbackStartOpts : startOpts),
        formatRestored: (oldStart, prev) => `rolled back to ${prev.version} (pid ${oldStart.pid}, ${oldStart.url})`,
        onStartError: (healthError) =>
          healthError instanceof UsageError && healthError.code === 'hub_already_running'
            ? new UsageError(`current.json was committed to ${targetVersion}, but another hub instance was started concurrently and was not restarted by this update; stop or restart it manually when convenient`, 'update_race_with_start')
            : 'rollback',
      })
      if (!started) return { previousVersion, targetVersion, changed: true, restarted: false, started: false }
      return { previousVersion, targetVersion, changed: true, restarted: wasRunning, started: !wasRunning, pid: started.pid, url: started.url }
    })
  })
}

export async function checkHubUpgrade(options: {
  io: LauncherIo
  root: string
  pkgName: string
  registryUrl?: string
  tag?: string
  fetchFn?: typeof fetch
  core?: HubUpdateCore
}): Promise<HubUpgradeCheckResult> {
  const latestVersion = await fetchLatestSemver(options)
  const [current, blocked] = await Promise.all([readCurrentRelease(options.root), readBlockedRelease(options.root)])
  return { currentVersion: current?.version ?? null, latestVersion, updateAvailable: !current || compareStrictSemver(latestVersion, current.version) > 0, blocked }
}
