/** Launcher commands: check / update / start / stop / restart + local Hub snapshot. */
import { pickDefinedFields } from '@helmx/protocol'
import {
  assertDistTag, hubLogPath, hubPidPath, readCurrentRelease, readBlockedRelease, readLaunchConfig,
  resolveEffectiveLaunchConfig, type LaunchConfig,
} from '@helmx/env-io'
import { resolveRegistryUrlForEnv } from '@helmx/env-io/hub-payload'
import { printSuccess } from '../output.js'
import { resolvePayloadPackageName } from './layout.js'
import { readRunningHub, stopHubGraceful, type GracefulStopResult } from './process.js'
import { checkHubUpgrade, performHubUpdate, type UpdateSource } from './update.js'
import { launchHub, runHubForeground } from './run.js'
import { describeActivityCounts } from './activity.js'
import { UsageError } from './io.js'

export type CommandContext = Pick<UpdateSource, 'io' | 'root' | 'fetchFn' | 'core'>

export interface CommandFlags extends LaunchConfig {
  version?: string
  registry?: string
  tag?: string
  tarball?: string
  force?: boolean
  json?: boolean
  detached?: boolean
  healthTimeoutMs?: number
}

function updateSource(ctx: CommandContext, flags: CommandFlags): UpdateSource {
  const { env } = ctx.io
  const tag = flags.tag ?? (env.HELMX_HUB_UPDATE_TAG || undefined)
  return {
    ...ctx,
    tag: tag === undefined ? undefined : assertDistTag(tag),
    pkgName: resolvePayloadPackageName(env),
    registryUrl: resolveRegistryUrlForEnv(env, flags.registry),
  }
}

const launchOptions = (flags: CommandFlags) => ({
  launchFlags: pickDefinedFields(flags, 'port', 'host', 'dataDir', 'model', 'webDistDir'),
  healthTimeoutMs: flags.healthTimeoutMs,
})

export async function cmdCheck(ctx: CommandContext, flags: CommandFlags): Promise<number> {
  const result = await checkHubUpgrade(updateSource(ctx, flags))
  return printSuccess(ctx.io, flags.json, result, () => [
    `current:  ${result.currentVersion ?? '(not installed)'}`,
    `latest:   ${result.latestVersion}`,
    `update:   ${result.updateAvailable ? 'available' : 'up to date'}`,
    ...(result.blocked ? [`blocked:  ${result.blocked.version} since ${result.blocked.at} (${result.blocked.reason})`] : []),
  ])
}

export async function cmdUpdate(ctx: CommandContext, flags: CommandFlags): Promise<number> {
  const outcome = await performHubUpdate({
    ...updateSource(ctx, flags),
    ...launchOptions(flags),
    targetVersion: flags.version,
    tarballPath: flags.tarball,
    force: flags.force,
    startIfNotRunning: true,
  })
  return printSuccess(ctx.io, flags.json, { ok: true, ...outcome }, () => {
    const { previousVersion, targetVersion, deferred, changed, restarted, started, pid, url } = outcome
    if (deferred) return [`update to ${targetVersion} deferred: hub is busy (${describeActivityCounts(deferred.counts)}); the candidate is staged and the current release keeps serving (pass --force to bypass)`]
    if (!changed) return [`already at ${targetVersion}; nothing to do (use --force to restage)`]
    const lines = [`updated: ${previousVersion ?? '(none)'} -> ${targetVersion}`]
    if (restarted || started) lines.push(`hub ${restarted ? 'restarted' : 'started'} (pid ${pid}, ${url})`)
    return lines
  })
}

async function startDetached(ctx: CommandContext, flags: CommandFlags, stopped?: GracefulStopResult): Promise<number> {
  const { pid, version, url, logPath } = await launchHub({ ...ctx, ...launchOptions(flags) }, () => updateSource(ctx, flags), false)
  const status = stopped ? { wasRunning: stopped.wasRunning } : { detached: true }
  const started = `hub started (pid ${pid}, ${url})`
  return printSuccess(ctx.io, flags.json, { ok: true, ...status, pid, version, url, log: logPath }, () => stopped
    ? [stopped.wasRunning ? `hub pid ${stopped.pid} stopped` : 'hub was not running', started]
    : [started, `log: ${logPath}`])
}

export async function cmdStart(ctx: CommandContext, flags: CommandFlags): Promise<number> {
  if (flags.detached) return startDetached(ctx, flags)
  if (flags.json) {
    throw new UsageError('foreground start streams hub log lines and is meant for an interactive terminal or a service manager; --json is only supported with --detached', 'json_not_supported_for_foreground_start')
  }
  return runHubForeground({ ...updateSource(ctx, flags), ...launchOptions(flags) })
}

export async function cmdStop(ctx: CommandContext, flags: CommandFlags): Promise<number> {
  const result = await stopHubGraceful(ctx.root, ctx.io)
  return printSuccess(ctx.io, flags.json, { ok: true, ...result }, () => {
    if (!result.wasRunning) return [result.cleanedStalePid ? 'hub was not running (stale pid record removed)' : 'hub is not running']
    return [`hub pid ${result.pid} stopped${result.via === 'control-channel' ? ' via control channel' : ''}${result.escalated ? ' (escalated after graceful timeout)' : ''}`]
  })
}

export async function cmdRestart(ctx: CommandContext, flags: CommandFlags): Promise<number> {
  return startDetached(ctx, flags, await stopHubGraceful(ctx.root, ctx.io))
}

export interface LocalHubSnapshot {
  installRoot: string
  current: { version: string; updatedAt: string } | null
  running: { pid: number; version: string; port: number; alive: boolean; healthy: boolean; startedAt: string } | null
  blocked: { version: string; reason: string; at: string } | null
  launch: { port: number; host?: string; dataDir?: string }
  pidFile: string
  logFile: string
}

export async function readLocalHubSnapshot(ctx: CommandContext): Promise<LocalHubSnapshot> {
  const [current, running, saved, blocked] = await Promise.all([
    readCurrentRelease(ctx.root),
    readRunningHub(ctx.root, ctx.io, ctx.fetchFn),
    readLaunchConfig(ctx.root),
    readBlockedRelease(ctx.root),
  ])
  const effective = resolveEffectiveLaunchConfig({ env: ctx.io.env, saved })
  return {
    installRoot: ctx.root,
    current: current ? { version: current.version, updatedAt: current.updatedAt } : null,
    running: running ? { pid: running.record.pid, version: running.record.version, port: running.record.port, alive: running.alive, healthy: running.health !== null, startedAt: running.record.startedAt } : null,
    blocked,
    launch: { port: effective.port, ...pickDefinedFields(effective, 'host', 'dataDir') },
    pidFile: hubPidPath(ctx.root),
    logFile: hubLogPath(ctx.root),
  }
}
