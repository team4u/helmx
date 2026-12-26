/**
 * Shared foreground auto-refresh coordinator for `builtin:magpie`.
 * Stored on `globalThis` via `Symbol.for(...)` so separately built surfaces share
 * a single timer, in-flight lock, and manual-refresh timestamp.
 */

export interface MagpieAutoRefreshSubscription {
  intervalMs: number
  run: () => Promise<void>
  onResult?: (checkedAt: number, error?: string) => void
}

export interface MagpieAutoRefreshCoordinator {
  subscribe(options: MagpieAutoRefreshSubscription): () => void
  noteManualRefresh(checkedAt?: number): void
  dispose(): void
}

export interface MagpieVisibilityDocument {
  readonly visibilityState?: string
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

const AUTO_REFRESH_KEY = Symbol.for('helmx:builtin:magpie:auto-refresh-coordinator')
const isDocumentVisible = (doc: MagpieVisibilityDocument | undefined): boolean => doc === undefined || doc.visibilityState !== 'hidden'

export function createMagpieAutoRefreshCoordinator(
  doc: MagpieVisibilityDocument | undefined = typeof document !== 'undefined' ? document : undefined,
): MagpieAutoRefreshCoordinator {
  const subscribers = new Set<MagpieAutoRefreshSubscription>()
  let schedule: { timer: ReturnType<typeof setInterval>; interval: number } | undefined
  let inFlight: Promise<void> | null = null
  let lastAttemptAt = 0
  const notifyResult = (checkedAt: number, error?: string): void => {
    for (const sub of [...subscribers]) sub.onResult?.(checkedAt, error)
  }

  const triggerOnce = (): void => {
    if (subscribers.size === 0 || !isDocumentVisible(doc) || inFlight !== null) return
    const runner = subscribers.values().next().value
    if (!runner) return
    lastAttemptAt = Date.now()
    inFlight = runner
      .run()
      .then(() => notifyResult(Date.now(), undefined))
      .catch((err: unknown) => notifyResult(Date.now(), err instanceof Error ? err.message : String(err)))
      .finally(() => { inFlight = null })
  }

  const onVisibilityChange = (): void => {
    if (schedule && Date.now() - lastAttemptAt >= schedule.interval) triggerOnce()
  }

  const syncSchedule = (checkNow: boolean): void => {
    let interval = 0
    for (const sub of subscribers) {
      if (sub.intervalMs > 0 && (!interval || sub.intervalMs < interval)) interval = sub.intervalMs
    }
    if (schedule?.interval !== interval) {
      if (schedule) clearInterval(schedule.timer)
      if (interval && !schedule) doc?.addEventListener('visibilitychange', onVisibilityChange)
      if (!interval && schedule) doc?.removeEventListener('visibilitychange', onVisibilityChange)
      schedule = interval ? { timer: globalThis.setInterval(triggerOnce, interval), interval } : undefined
    }
    if (checkNow) onVisibilityChange()
  }

  return {
    subscribe(options: MagpieAutoRefreshSubscription): () => void {
      const entry: MagpieAutoRefreshSubscription = { intervalMs: options.intervalMs, run: options.run, onResult: options.onResult }
      subscribers.add(entry)
      syncSchedule(true)
      return () => { subscribers.delete(entry); syncSchedule(false) }
    },
    noteManualRefresh(checkedAt = Date.now()): void {
      lastAttemptAt = checkedAt
      notifyResult(checkedAt, undefined)
    },
    dispose(): void {
      subscribers.clear()
      syncSchedule(false)
      inFlight = null
      lastAttemptAt = 0
    },
  }
}

function getSharedCoordinator(): MagpieAutoRefreshCoordinator {
  const g = globalThis as Record<PropertyKey, unknown>
  return ((g[AUTO_REFRESH_KEY] as MagpieAutoRefreshCoordinator | undefined) ??= createMagpieAutoRefreshCoordinator())
}

export const subscribeMagpieAutoRefresh = (options: MagpieAutoRefreshSubscription): () => void => getSharedCoordinator().subscribe(options)
export const noteMagpieManualRefresh = (checkedAt = Date.now()): void => getSharedCoordinator().noteManualRefresh(checkedAt)
