/** `helmx start` (foreground): bootstrap/start Hub, stream logs, and handle SIGINT/SIGTERM gracefully. */
import type { ChildProcess } from 'node:child_process'
import fsp from 'node:fs/promises'
import process from 'node:process'
import { hubLogPath, readCurrentRelease, readLogFrom, readLogTailBounded, readHubPidRecord, removeHubPidRecordIfMatch } from '@helmx/env-io'
import { DEFAULTS } from './layout.js'
import { isAliveOf, UsageError, type LauncherIo } from './io.js'
import { refuseIfHubRunning, startHub, stopHubGraceful, terminateHubPid } from './process.js'
import { performHubUpdate, type PerformUpdateOptions, type UpdateSource } from './update.js'

type LaunchOptions = Pick<PerformUpdateOptions, 'io' | 'root' | 'launchFlags' | 'healthTimeoutMs' | 'fetchFn' | 'pollMs'>

export interface RunHubOptions extends LaunchOptions, UpdateSource {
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

/** Resolve the package and registry lazily for detached starts of an existing release. */
export async function launchHub(options: LaunchOptions, bootstrap: () => UpdateSource, foreground: boolean): Promise<FollowState> {
  const { io, root, launchFlags, healthTimeoutMs, fetchFn, pollMs } = options
  await refuseIfHubRunning(root, isAliveOf(io), foreground ? 'run_refuses_existing_hub' : 'start_refuses_existing_hub')
  if (await readCurrentRelease(root)) {
    let child: ChildProcess | undefined
    const started = await startHub(root, io, {
      flags: launchFlags, healthTimeoutMs, fetchFn, pollMs,
      onSpawn: foreground ? c => { child = c } : undefined,
    })
    return { ...started, logOffset: started.logStartOffset, child }
  }
  const { pkgName, registryUrl, tag, core } = bootstrap()
  if (foreground) io.out(`no release installed under ${root}; installing ${pkgName} (tag ${tag ?? 'latest'})\n`)
  const { previousVersion, targetVersion, pid, url } = await performHubUpdate({
    root, io, pkgName, registryUrl, tag: foreground ? tag ?? 'latest' : tag, core,
    startIfNotRunning: true, launchFlags, healthTimeoutMs, fetchFn,
  })
  if (foreground) io.out(`installed ${previousVersion ?? '(none)'} -> ${targetVersion}; hub started${pid !== undefined ? ` (pid ${pid}, ${url})` : ''}\n`)
  if (pid === undefined || !url) {
    throw new UsageError(`${foreground ? 'bootstrap ' : ''}install finished without a running hub (internal error)`, 'bootstrap_start_failed')
  }
  const logPath = hubLogPath(root)
  const logOffset = foreground ? await fsp.stat(logPath).then(s => s.size, () => 0) : 0
  return { pid, version: targetVersion, url, logPath, logOffset }
}

async function stopHubOnShutdown(state: FollowState, options: RunHubOptions, isAlive: (pid: number) => boolean): Promise<{ exitCode: number; exitMessage: string }> {
  if (state.child && state.child.pid === state.pid) {
    try {
      const record = await readHubPidRecord(options.root)
      await terminateHubPid(options.root, state.pid, isAlive, {
        stopTimeoutMs: options.stopTimeoutMs ?? DEFAULTS.stopTimeoutMs,
        escalationWaitMs: options.stopEscalationWaitMs ?? DEFAULTS.stopEscalationWaitMs,
      })
      if (record && record.pid === state.pid) await removeHubPidRecordIfMatch(options.root, record)
      return { exitCode: 0, exitMessage: `hub pid ${state.pid} stopped` }
    } catch (error) {
      return { exitCode: 1, exitMessage: `failed to stop hub pid ${state.pid}: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  const stop = await stopHubGraceful(options.root, options.io, {
    stopTimeoutMs: options.stopTimeoutMs,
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
  const { io } = options
  const isAlive = isAliveOf(io)
  const state = await launchHub(options, () => options, true)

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
  const hubGone = followLog(state, io, isAlive, followAbort.signal)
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
