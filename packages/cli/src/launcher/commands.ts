/** Launcher commands: check / update / start / stop / restart + local Hub snapshot. */
import { readCurrentRelease, readBlockedRelease } from '@helmx/env-io'
import type { HubUpdateCore } from '@helmx/env-io/hub-payload'
import { assertDistTag, pathsOf, resolvePayloadPackageName, resolveRegistryUrl } from './layout.js'
import { readLaunchConfig, resolveEffectiveLaunchConfig } from './records.js'
import { readRunningHub, refuseIfHubRunning, startHub, stopHubGraceful } from './process.js'
import { checkHubUpgrade, performHubUpdate } from './update.js'
import { runHubForeground } from './run.js'
import { describeActivityCounts } from './activity.js'
import { UsageError, isAliveOf, type LauncherIo } from './io.js'

export interface CommandContext {
  io: LauncherIo
  root: string
  fetchFn?: typeof fetch
  core?: HubUpdateCore
}

export interface CommandFlags {
  version?: string
  registry?: string
  tag?: string
  tarball?: string
  force?: boolean
  json?: boolean
  detached?: boolean
  port?: number
  host?: string
  dataDir?: string
  model?: string
  webDistDir?: string
  healthTimeoutMs?: number
}

const tagOf = (flags: CommandFlags, env: NodeJS.ProcessEnv): string | undefined =>
  flags.tag !== undefined ? assertDistTag(flags.tag) : env.HELMX_HUB_UPDATE_TAG ? assertDistTag(env.HELMX_HUB_UPDATE_TAG) : undefined

const launchFlagsOf = (f: CommandFlags) => ({
  ...(f.port !== undefined ? { port: f.port } : {}),
  ...(f.host !== undefined ? { host: f.host } : {}),
  ...(f.dataDir !== undefined ? { dataDir: f.dataDir } : {}),
  ...(f.model !== undefined ? { model: f.model } : {}),
  ...(f.webDistDir !== undefined ? { webDistDir: f.webDistDir } : {}),
})

const sharedUpdateOpts = (ctx: CommandContext, flags: CommandFlags) => {
  const tag = tagOf(flags, ctx.io.env)
  return {
    io: ctx.io,
    root: ctx.root,
    pkgName: resolvePayloadPackageName(ctx.io.env),
    registryUrl: resolveRegistryUrl(ctx.io.env, flags.registry),
    ...(tag !== undefined ? { tag } : {}),
    ...(flags.healthTimeoutMs !== undefined ? { healthTimeoutMs: flags.healthTimeoutMs } : {}),
    ...(ctx.fetchFn !== undefined ? { fetchFn: ctx.fetchFn } : {}),
    ...(ctx.core !== undefined ? { core: ctx.core } : {}),
  }
}

export async function cmdCheck(ctx: CommandContext, flags: CommandFlags): Promise<number> {
  const result = await checkHubUpgrade(sharedUpdateOpts(ctx, flags))
  if (flags.json === true) { ctx.io.out(`${JSON.stringify(result, null, 2)}\n`); return 0 }
  const lines = [
    `current:  ${result.currentVersion ?? '(not installed)'}`,
    `latest:   ${result.latestVersion}`,
    `update:   ${result.updateAvailable ? 'available' : 'up to date'}`,
    ...(result.blocked ? [`blocked:  ${result.blocked.version} since ${result.blocked.at} (${result.blocked.reason})`] : []),
  ]
  ctx.io.out(`${lines.join('\n')}\n`)
  return 0
}

export async function cmdUpdate(ctx: CommandContext, flags: CommandFlags): Promise<number> {
  const outcome = await performHubUpdate({
    ...sharedUpdateOpts(ctx, flags),
    ...(flags.version !== undefined ? { targetVersion: flags.version } : {}),
    ...(flags.tarball !== undefined ? { tarballPath: flags.tarball } : {}),
    ...(flags.force ? { force: true } : {}),
    startIfNotRunning: true,
    launchFlags: launchFlagsOf(flags),
  })
  if (flags.json === true) { ctx.io.out(`${JSON.stringify({ ok: true, ...outcome }, null, 2)}\n`); return 0 }
  if (outcome.deferred) {
    ctx.io.out(`update to ${outcome.targetVersion} deferred: hub is busy (${describeActivityCounts(outcome.deferred.counts)}); the candidate is staged and the current release keeps serving (pass --force to bypass)\n`)
    return 0
  }
  if (!outcome.changed) { ctx.io.out(`already at ${outcome.targetVersion}; nothing to do (use --force to restage)\n`); return 0 }
  const lines = [`updated: ${outcome.previousVersion ?? '(none)'} -> ${outcome.targetVersion}`]
  if (outcome.restarted) lines.push(`hub restarted (pid ${outcome.pid}, ${outcome.url})`)
  else if (outcome.started) lines.push(`hub started (pid ${outcome.pid}, ${outcome.url})`)
  ctx.io.out(`${lines.join('\n')}\n`)
  return 0
}

interface StartedInfo { pid: number; version: string; url: string; logPath: string }

async function ensureHubStartedDetached(ctx: CommandContext, flags: CommandFlags): Promise<StartedInfo> {
  await refuseIfHubRunning(ctx.root, isAliveOf(ctx.io), 'start_refuses_existing_hub')
  if ((await readCurrentRelease(ctx.root)) === null) {
    const outcome = await performHubUpdate({ ...sharedUpdateOpts(ctx, flags), startIfNotRunning: true, launchFlags: launchFlagsOf(flags) })
    if (outcome.pid === undefined || !outcome.url) throw new UsageError('install finished without a running hub (internal error)', 'bootstrap_start_failed')
    return { pid: outcome.pid, version: outcome.targetVersion, url: outcome.url, logPath: pathsOf(ctx.root).hubLogPath }
  }
  const s = await startHub(ctx.root, ctx.io, {
    flags: launchFlagsOf(flags),
    ...(flags.healthTimeoutMs !== undefined ? { healthTimeoutMs: flags.healthTimeoutMs } : {}),
    ...(ctx.fetchFn !== undefined ? { fetchFn: ctx.fetchFn } : {}),
  })
  return { pid: s.pid, version: s.version, url: s.url, logPath: s.logPath }
}

export async function cmdStart(ctx: CommandContext, flags: CommandFlags): Promise<number> {
  if (flags.detached === true) {
    const s = await ensureHubStartedDetached(ctx, flags)
    if (flags.json === true) ctx.io.out(`${JSON.stringify({ ok: true, detached: true, pid: s.pid, version: s.version, url: s.url, log: s.logPath }, null, 2)}\n`)
    else ctx.io.out(`hub started (pid ${s.pid}, ${s.url})\nlog: ${s.logPath}\n`)
    return 0
  }
  if (flags.json === true) {
    throw new UsageError('foreground start streams hub log lines and is meant for an interactive terminal or a service manager; --json is only supported with --detached', 'json_not_supported_for_foreground_start')
  }
  return runHubForeground({ ...sharedUpdateOpts(ctx, flags), launchFlags: launchFlagsOf(flags) })
}

export async function cmdStop(ctx: CommandContext, flags: CommandFlags): Promise<number> {
  const result = await stopHubGraceful(ctx.root, ctx.io)
  if (flags.json === true) { ctx.io.out(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`); return 0 }
  if (!result.wasRunning) {
    ctx.io.out(result.cleanedStalePid ? 'hub was not running (stale pid record removed)\n' : 'hub is not running\n')
    return 0
  }
  ctx.io.out(`hub pid ${result.pid} stopped${result.via === 'control-channel' ? ' via control channel' : ''}${result.escalated ? ' (escalated after graceful timeout)' : ''}\n`)
  return 0
}

export async function cmdRestart(ctx: CommandContext, flags: CommandFlags): Promise<number> {
  const stopped = await stopHubGraceful(ctx.root, ctx.io)
  const started = await ensureHubStartedDetached(ctx, flags)
  if (flags.json === true) {
    ctx.io.out(`${JSON.stringify({ ok: true, wasRunning: stopped.wasRunning, pid: started.pid, version: started.version, url: started.url, log: started.logPath }, null, 2)}\n`)
    return 0
  }
  ctx.io.out(`${stopped.wasRunning ? `hub pid ${stopped.pid} stopped` : 'hub was not running'}\nhub started (pid ${started.pid}, ${started.url})\n`)
  return 0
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
  const paths = pathsOf(ctx.root)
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
    launch: { port: effective.port, ...(effective.host !== undefined ? { host: effective.host } : {}), ...(effective.dataDir !== undefined ? { dataDir: effective.dataDir } : {}) },
    pidFile: paths.pidPath,
    logFile: paths.hubLogPath,
  }
}
