/** Signal-bound stream lifecycle helpers for SSE and NDJSON CLI commands. */
import process from 'node:process'
import { CliError } from './errors.js'
import type { HubClient } from './hub-client.js'
import type { Io } from './options.js'

export interface StreamRunContext {
  signal: AbortSignal
  abort(): void
  readonly cancelled: boolean
  readonly timedOut: boolean
}

export interface StreamRunResult {
  cancelled: boolean
  timedOut: boolean
  aborted: boolean
}

export async function runWithSignalAbort(
  run: (stream: StreamRunContext) => Promise<void>,
  options: { timeoutMs?: number; swallowAbort?: boolean; swallowOnlyOnSignal?: boolean } = {},
): Promise<StreamRunResult> {
  const controller = new AbortController()
  let cancelled = false
  let timedOut = false
  const onSignal = (): void => {
    if (cancelled) return
    cancelled = true
    controller.abort()
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  const timer = options.timeoutMs !== undefined ? setTimeout(() => { timedOut = true; controller.abort() }, options.timeoutMs) : undefined
  timer?.unref?.()

  let aborted = false
  try {
    await run({
      signal: controller.signal,
      abort: () => controller.abort(),
      get cancelled() { return cancelled },
      get timedOut() { return timedOut },
    })
  } catch (err) {
    const isAbortErr = err instanceof CliError && err.code === 'aborted'
    const shouldSwallow =
      options.swallowOnlyOnSignal === true
        ? cancelled && isAbortErr
        : options.swallowAbort !== false && (isAbortErr || controller.signal.aborted)
    if (shouldSwallow) aborted = true
    else throw err
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
  return { cancelled, timedOut, aborted: aborted || controller.signal.aborted }
}

export function watchJsonSse(
  hub: HubClient,
  io: Io,
  path: string,
  onJsonFrame: (event: string, payload: unknown, stream: StreamRunContext) => void,
  options: { timeoutMs?: number } = {},
): Promise<StreamRunResult> {
  return runWithSignalAbort(
    (stream) =>
      hub.streamSse(path, {
        signal: stream.signal,
        onFrame: ({ event, data }) => {
          try {
            onJsonFrame(event, JSON.parse(data), stream)
          } catch (err) {
            if (err instanceof SyntaxError) io.err(`helmx: ignoring non-JSON SSE frame (${data.slice(0, 120)})\n`)
            else throw err
          }
        },
      }),
    options,
  )
}
