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
  let timer: ReturnType<typeof setInterval> | undefined
  let activeIntervalMs = 0
  let inFlight: Promise<void> | null = null
  let lastAttemptAt = 0
  let visibilityBound = false

  const effectiveIntervalMs = (): number => {
    let minMs = 0
    for (const sub of subscribers) {
      if (sub.intervalMs > 0 && (minMs === 0 || sub.intervalMs < minMs)) minMs = sub.intervalMs
    }
    return minMs
  }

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
    if (!isDocumentVisible(doc)) return
    const interval = effectiveIntervalMs()
    if (interval > 0 && Date.now() - lastAttemptAt >= interval) triggerOnce()
  }

  const clearTimerAndListener = (): void => {
    if (timer !== undefined) { clearInterval(timer); timer = undefined; activeIntervalMs = 0 }
    if (visibilityBound && doc !== undefined) { doc.removeEventListener('visibilitychange', onVisibilityChange); visibilityBound = false }
  }

  const syncSchedule = (triggerImmediatelyIfDue: boolean): void => {
    const nextInterval = effectiveIntervalMs()
    if (subscribers.size === 0 || nextInterval <= 0) { clearTimerAndListener(); return }
    if (!visibilityBound && doc !== undefined) { doc.addEventListener('visibilitychange', onVisibilityChange); visibilityBound = true }
    if (timer === undefined || activeIntervalMs !== nextInterval) {
      if (timer !== undefined) clearInterval(timer)
      activeIntervalMs = nextInterval
      timer = globalThis.setInterval(triggerOnce, nextInterval)
    }
    if (triggerImmediatelyIfDue && Date.now() - lastAttemptAt >= nextInterval) triggerOnce()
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
      clearTimerAndListener()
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
