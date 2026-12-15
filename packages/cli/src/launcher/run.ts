/** `helmx start` (foreground): bootstrap/start Hub, stream logs, and handle SIGINT/SIGTERM gracefully. */
import type { ChildProcess } from 'node:child_process'
import fsp from 'node:fs/promises'
import process from 'node:process'
import { readCurrentRelease, readLogFrom, readLogTailBounded } from '@helmx/env-io'
import type { HubUpdateCore } from '@helmx/env-io/hub-payload'
import { DEFAULTS, pathsOf } from './layout.js'
import { readPidRecord, removePidFileIfMatch, type LaunchConfig } from './records.js'
import { isAliveOf, UsageError, type LauncherIo } from './io.js'
import { refuseIfHubRunning, startHub, stopHubGraceful, terminateHubPid } from './process.js'
import { performHubUpdate } from './update.js'

export interface RunHubOptions {
  io: LauncherIo
  root: string
  pkgName: string
  registryUrl?: string
  tag?: string
  launchFlags?: LaunchConfig
  core?: HubUpdateCore
  fetchFn?: typeof fetch
  healthTimeoutMs?: number
  pollMs?: number
  stopTimeoutMs?: number
  stopEscalationWaitMs?: number
  shutdownSignal?: Promise<void>
}

interface FollowState {
  pid: number
  version: string
  url: string
  logPath: string
  logOffset: number
  child?: ChildProcess
}

async function followLog(state: FollowState, io: LauncherIo, isAlive: (pid: number) => boolean, signal: AbortSignal): Promise<void> {
  for (;;) {
    if (signal.aborted || !isAlive(state.pid)) return
    const chunk = await readLogFrom(state.logPath, state.logOffset)
    state.logOffset = chunk.offset
    if (chunk.text !== '') io.out(chunk.text)
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      const onAbort = (): void => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, DEFAULTS.healthPollMs)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}

async function launchHubToAttach(options: RunHubOptions, tag: string): Promise<FollowState> {
  if ((await readCurrentRelease(options.root)) !== null) {
    let child: ChildProcess | undefined
    const s = await startHub(options.root, options.io, {
      flags: options.launchFlags,
      healthTimeoutMs: options.healthTimeoutMs,
      pollMs: options.pollMs,
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
      onSpawn: (c) => { child = c },
    })
    return { pid: s.pid, version: s.version, url: s.url, logPath: s.logPath, logOffset: s.logStartOffset, child }
  }
  options.io.out(`no release installed under ${options.root}; installing ${options.pkgName} (tag ${tag})\n`)
  const outcome = await performHubUpdate({
    io: options.io,
    root: options.root,
    pkgName: options.pkgName,
    registryUrl: options.registryUrl,
    tag,
    startIfNotRunning: true,
    launchFlags: options.launchFlags,
    ...(options.healthTimeoutMs !== undefined ? { healthTimeoutMs: options.healthTimeoutMs } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(options.core ? { core: options.core } : {}),
  })
  options.io.out(`installed ${outcome.previousVersion ?? '(none)'} -> ${outcome.targetVersion}; hub started${outcome.pid !== undefined ? ` (pid ${outcome.pid}, ${outcome.url})` : ''}\n`)
  if (outcome.pid === undefined || !outcome.url) throw new UsageError('bootstrap install finished without a running hub (internal error)', 'bootstrap_start_failed')
  const logPath = pathsOf(options.root).hubLogPath
  return { pid: outcome.pid, version: outcome.targetVersion, url: outcome.url, logPath, logOffset: await fsp.stat(logPath).then((s) => s.size, () => 0) }
}

async function stopHubOnShutdown(state: FollowState, options: RunHubOptions, isAlive: (pid: number) => boolean): Promise<{ exitCode: number; exitMessage: string }> {
  if (state.child && state.child.pid === state.pid) {
    try {
      const record = await readPidRecord(options.root)
      await terminateHubPid(options.root, state.pid, isAlive, {
        stopTimeoutMs: options.stopTimeoutMs ?? DEFAULTS.stopTimeoutMs,
        escalationWaitMs: options.stopEscalationWaitMs ?? DEFAULTS.stopEscalationWaitMs,
      })
      if (record && record.pid === state.pid) await removePidFileIfMatch(options.root, record)
      return { exitCode: 0, exitMessage: `hub pid ${state.pid} stopped` }
    } catch (error) {
      return { exitCode: 1, exitMessage: `failed to stop hub pid ${state.pid}: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  const stop = await stopHubGraceful(options.root, options.io, {
    ...(options.stopTimeoutMs !== undefined ? { stopTimeoutMs: options.stopTimeoutMs } : {}),
    ...(options.stopEscalationWaitMs !== undefined ? { stopEscalationWaitMs: options.stopEscalationWaitMs } : {}),
  })
  if (!stop.wasRunning) {
    return { exitCode: 1, exitMessage: `the hub process exited before the stop request completed (pid ${state.pid}); inspect ${state.logPath}` }
  }
  return {
    exitCode: 0,
    exitMessage: stop.escalated
      ? `hub pid ${stop.pid} stopped (escalated after graceful timeout)`
      : `hub pid ${stop.pid} stopped${stop.via === 'control-channel' ? ' (control channel)' : ''}`,
  }
}

export async function runHubForeground(options: RunHubOptions): Promise<number> {
  const { io, root } = options
  const isAlive = isAliveOf(io)
  await refuseIfHubRunning(root, isAlive, 'run_refuses_existing_hub')
  const state = await launchHubToAttach(options, options.tag ?? 'latest')

  io.out(`hub ${state.version} running: pid ${state.pid} at ${state.url}\n`)
  io.out('attached in the foreground: Ctrl+C stops the hub (updates are manual: helmx update)\n')

  let stopping = false
  let signalName: string | undefined
  let shutdownRequested: (() => void) | undefined
  const shutdownSignal = options.shutdownSignal ?? new Promise<void>((resolve) => { shutdownRequested = resolve })
  const onSignal = shutdownRequested
    ? (signal: NodeJS.Signals) => {
        if (stopping) process.exit(130)
        stopping = true
        signalName = signal
        shutdownRequested?.()
      }
    : undefined
  const followAbort = new AbortController()
  if (onSignal) { process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal) }

  let exitCode = 0
  const hubGone = followLog(state, io, isAlive, followAbort.signal).then(() => true)
  try {
    const winner = await Promise.race([shutdownSignal.then(() => 'signal'), hubGone.then(() => 'gone')])
    followAbort.abort()
    if (winner === 'gone') {
      exitCode = 1
      io.err(`the hub process exited (pid ${state.pid}); inspect ${state.logPath}\n`)
      const tail = await readLogTailBounded(state.logPath, 40)
      if (tail) io.err(`--- ${state.logPath} last 40 lines ---\n${tail}\n`)
    } else {
      const stop = await stopHubOnShutdown(state, options, isAlive)
      exitCode = stop.exitCode
      io.err(`launcher stopping${signalName ? ` (${signalName})` : ''}: ${stop.exitMessage}\n`)
    }
  } finally {
    followAbort.abort()
    if (onSignal) { process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal) }
    await hubGone.catch(() => undefined)
  }
  return exitCode
}
