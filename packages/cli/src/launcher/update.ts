/** Update orchestration: staging, busy gate, atomic stop->commit->start, and rollback. */
import { pickDefinedFields, compareStrictSemver, isStrictSemver, type HubActivityCounts } from '@helmx/protocol'
import {
  commitAndSwitchHubRelease, isBlockedVersionActive, readBlockedRelease, readCurrentRelease,
  resolveBlockedCooldownMs, withUpdateLock, assertHubSwitch,
  readHubPidRecord, type LaunchConfig,
} from '@helmx/env-io'
import { assertInstallIsolation, defaultHubUpdateCore, stageHubRelease, type HubUpdateCore } from '@helmx/env-io/hub-payload'
import { defaultHubDataDir, launchConfig } from './layout.js'
import { isAliveOf, UsageError, type LauncherIo } from './io.js'
import { startHubLocked, stopHubGracefulLocked, withLifecycleLock } from './process.js'
import { readHubActivityGate } from './activity.js'

export interface UpdateSource {
  io: LauncherIo
  root: string
  pkgName: string
  registryUrl?: string
  tag?: string
  fetchFn?: typeof fetch
  core?: HubUpdateCore
}

export interface PerformUpdateOptions extends UpdateSource {
  targetVersion?: string
  tarballPath?: string
  force?: boolean
  startIfNotRunning?: boolean
  launchFlags?: LaunchConfig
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

async function fetchLatestSemver(opts: UpdateSource): Promise<string> {
  const latest = await (opts.core ?? defaultHubUpdateCore()).fetchLatestVersion(opts.pkgName, pickDefinedFields(opts, 'registryUrl', 'fetchFn', 'tag'))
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
    const unchanged = { previousVersion, targetVersion, changed: false, restarted: false, started: false }
    const config = await launchConfig(root, io.env, options.launchFlags)
    const dataDir = config.dataDir ?? defaultHubDataDir(io.env)
    assertInstallIsolation(root, dataDir, io.env)
    await assertHubSwitch(root, current, dataDir)
    if (previousVersion === targetVersion && options.force !== true) return unchanged
    if (previousVersion !== null && compareStrictSemver(targetVersion, previousVersion) < 0 && options.force !== true) {
      throw new UsageError(`target version ${targetVersion} is older than current ${previousVersion}; pass --force to downgrade deliberately`, 'downgrade_rejected')
    }

    const staged = await stageHubRelease({
      env: io.env,
      core,
      root,
      version: targetVersion,
      pkgName: options.pkgName,
      dataDir,
      ...pickDefinedFields(options, 'registryUrl', 'tarballPath', 'fetchFn', 'payloadCheckTimeoutMs'),
      ...(options.force ? { force: true } : {}),
    })

    return withLifecycleLock(root, async (): Promise<UpdateOutcome> => {
      const pidRecord = await readHubPidRecord(root)
      const wasRunning = pidRecord !== null && isAliveOf(io)(pidRecord.pid)
      if (wasRunning && options.force !== true) {
        const gate = await readHubActivityGate(pidRecord, pidRecord.dataDir ?? defaultHubDataDir(io.env), io)
        if (gate.kind === 'unknown') {
          throw new UsageError(`cannot verify hub activity before stopping: ${gate.detail}. The candidate remains staged and the running hub was left alone (pass --force to bypass explicitly)`, 'hub_activity_unverifiable')
        }
        if (gate.kind === 'busy') {
          return { ...unchanged, deferred: { reason: 'hub_busy', counts: gate.counts } }
        }
      }
      const effective = await launchConfig(root, io.env, options.launchFlags)
      if ((effective.dataDir ?? defaultHubDataDir(io.env)) !== dataDir || (wasRunning && (pidRecord.dataDir ?? defaultHubDataDir(io.env)) !== dataDir)) {
        throw new UsageError('Hub data directory changed during staging or differs from the running Hub', 'hub_data_directory_mismatch')
      }

      const { started } = await commitAndSwitchHubRelease({
        root,
        targetVersion,
        targetEntryPath: staged.entryPath,
        previousRecord: current,
        shouldStart: wasRunning || options.startIfNotRunning === true,
        env: io.env, dataDir, checkTimeoutMs: options.payloadCheckTimeoutMs,
        stopPrevious: wasRunning ? async () => {
          await stopHubGracefulLocked(root, io, pickDefinedFields(options, 'stopTimeoutMs', 'fetchFn'))
        } : undefined,
        startRelease: ({ phase }) => startHubLocked(root, io, {
          flags: { ...effective, dataDir },
          healthTimeoutMs: phase === 'rollback' ? options.rollbackHealthTimeoutMs ?? options.healthTimeoutMs : options.healthTimeoutMs,
          ...pickDefinedFields(options, 'pollMs', 'fetchFn'),
        }),
        onLog: message => io.err(`${message}\n`),
      })
      if (!started) return { ...unchanged, changed: true }
      return { previousVersion, targetVersion, changed: true, restarted: wasRunning, started: !wasRunning, pid: started.pid, url: started.url }
    })
  })
}

export async function checkHubUpgrade(options: UpdateSource) {
  const latestVersion = await fetchLatestSemver(options)
  const [current, blocked] = await Promise.all([readCurrentRelease(options.root), readBlockedRelease(options.root)])
  return { currentVersion: current?.version ?? null, latestVersion, updateAvailable: !current || compareStrictSemver(latestVersion, current.version) > 0, blocked }
}
