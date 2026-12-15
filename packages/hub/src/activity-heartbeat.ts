/**
 * Hub activity heartbeat: writes `<dataDir>/hub-activity.json` synchronously on idle->busy
 * transitions and periodically via unref'd interval so the launcher's update busy-gate can
 * verify live Hub activity without adding any HTTP surface.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { parseLinuxStartTime } from '@helmx/env-io'
import { HUB_ACTIVITY_FILENAME, type HubActivityCounts, type HubActivityFile } from '@helmx/protocol'

function procStartTimeOf(pid: number): number | null {
  if (process.platform !== 'linux') return null
  try { return parseLinuxStartTime(readFileSync(`/proc/${pid}/stat`, 'utf8')) } catch { return null }
}

export interface ActivityHeartbeatOptions {
  file: string
  port: number
  launchId?: string
  snapshot(): HubActivityCounts
  subscribeBusyEntered(listener: () => void): () => void
  intervalMs?: number
  now?(): number
  onWriteError?(error: unknown): void
}

export interface ActivityHeartbeat {
  stop(): Promise<void>
}

export function startActivityHeartbeat(options: ActivityHeartbeatOptions): ActivityHeartbeat {
  const intervalMs = options.intervalMs ?? 5_000
  const now = options.now ?? Date.now
  const { pid, ppid } = process
  const startTime = procStartTimeOf(pid)
  let stopped = false
  let writeEpoch = 0
  let periodicInFlight: Promise<void> | undefined

  const buildSerialized = (): string => `${JSON.stringify({
    schema: 1,
    launchId: options.launchId ?? null,
    pid,
    ppid,
    port: options.port,
    startTime,
    updatedAt: now(),
    counts: options.snapshot(),
  } satisfies HubActivityFile)}\n`

  const writeSync = (): void => {
    if (stopped) return
    writeEpoch += 1
    const tmp = `${options.file}.tmp-${pid}`
    try {
      mkdirSync(path.dirname(options.file), { recursive: true })
      writeFileSync(tmp, buildSerialized(), { mode: 0o600 })
      renameSync(tmp, options.file)
    } catch (error) {
      for (const file of [tmp, options.file]) { try { unlinkSync(file) } catch { /* ignore */ } }
      options.onWriteError?.(error)
    }
  }

  const writePeriodicAsync = (): void => {
    if (stopped || periodicInFlight !== undefined) return
    const epochAtStart = ++writeEpoch
    const content = buildSerialized()
    const tmp = `${options.file}.tmp-${pid}-async`
    const run = (async () => {
      try {
        await fsp.mkdir(path.dirname(options.file), { recursive: true })
        if (stopped || epochAtStart !== writeEpoch) return
        await fsp.writeFile(tmp, content, { mode: 0o600 })
        if (stopped || epochAtStart !== writeEpoch) { await fsp.unlink(tmp).catch(() => undefined); return }
        await fsp.rename(tmp, options.file)
      } catch (error) {
        await fsp.unlink(tmp).catch(() => undefined)
        if (!stopped) {
          await fsp.unlink(options.file).catch(() => undefined)
          options.onWriteError?.(error)
        }
      }
    })()
    periodicInFlight = run
    void run.finally(() => { if (periodicInFlight === run) periodicInFlight = undefined })
  }

  writeSync()
  const unsubscribe = options.subscribeBusyEntered(writeSync)
  const timer = setInterval(writePeriodicAsync, intervalMs)
  timer.unref?.()

  return {
    async stop(): Promise<void> {
      if (stopped) { await periodicInFlight; return }
      stopped = true
      writeEpoch += 1
      clearInterval(timer)
      unsubscribe()
      await periodicInFlight
      try { unlinkSync(options.file) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.onWriteError?.(error)
      }
    },
  }
}

export function hubActivityFilePath(dataDir: string): string {
  return path.join(dataDir, HUB_ACTIVITY_FILENAME)
}
