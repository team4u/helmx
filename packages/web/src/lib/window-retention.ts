interface RecentWindow { lastUsedAt: number }

type RetentionPriority = 'idle' | 'busy' | 'protected'

export function latestWindowUse(windows: readonly RecentWindow[]): number {
  return windows.reduce((latest, window) => Math.max(latest, window.lastUsedAt), 0)
}

/** Drop old idle windows first, then busy windows. Protected windows can exceed the limit. */
export function trimWindows<T extends RecentWindow>(windows: T[], limit: number, priority: (window: T) => RetentionPriority): T[] {
  if (windows.length <= limit) return windows
  const order = { idle: 0, busy: 1, protected: 2 }
  const evictable = windows.map((window) => ({ window, priority: order[priority(window)] }))
    .filter((item) => item.priority < order.protected)
    .sort((a, b) => a.priority - b.priority || a.window.lastUsedAt - b.window.lastUsedAt)
  const evicted = new Set(evictable.slice(0, Math.ceil(windows.length - limit)).map((item) => item.window))
  return windows.filter((window) => !evicted.has(window))
}
