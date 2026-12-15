import { isSameResolvedTarget, type ResolvedTarget } from '../lib/types.js'

export type ScreenResolvedTarget = Extract<ResolvedTarget, { kind: 'screen' }>

export interface ScreenWindowEntry {
  readonly frameId: string
  tabKey: string
  pluginId: string
  screenId: string
  target: ScreenResolvedTarget
  lastUsedAt: number
}

export const DEFAULT_SCREEN_WINDOW_LIMIT = 16

function allocateFrameId(windows: ReadonlyArray<ScreenWindowEntry>, baseKey: string): string {
  if (!windows.some((w) => w.frameId === baseKey)) return baseKey
  let suffix = 2
  while (windows.some((w) => w.frameId === `${baseKey}#${suffix}`)) suffix += 1
  return `${baseKey}#${suffix}`
}

/**
 * Insert or refresh the active screen window and evict LRU clean overflow (idle before busy, never active/dirty).
 * When `replaceFromKey` identifies an existing window of the same `pluginId/screenId` and `tabKey` is not yet open,
 * rebinds the window in-place while preserving `frameId` so React keeps the mounted screen & editor live.
 */
export function touchScreenWindows(
  windows: ReadonlyArray<ScreenWindowEntry>,
  active: { tabKey: string; target: ScreenResolvedTarget; replaceFromKey?: string },
  limit: number,
  dirtyKeys?: ReadonlySet<string>,
  busyKeys?: ReadonlySet<string>,
): ReadonlyArray<ScreenWindowEntry> {
  const maxLastUsed = windows.length > 0 ? Math.max(...windows.map((w) => w.lastUsedAt)) : 0
  const existing = windows.find((w) => w.tabKey === active.tabKey)
  if (
    existing !== undefined &&
    existing.lastUsedAt === maxLastUsed &&
    isSameResolvedTarget(existing.target, active.target) &&
    windows.length <= limit
  ) {
    return windows
  }

  const replaceable =
    existing === undefined && active.replaceFromKey !== undefined && active.replaceFromKey !== active.tabKey
      ? windows.find(
          (w) =>
            w.tabKey === active.replaceFromKey &&
            w.pluginId === active.target.pluginId &&
            w.screenId === active.target.screenId,
        )
      : undefined

  const now = maxLastUsed + 1
  const entry: ScreenWindowEntry = {
    frameId: existing?.frameId ?? replaceable?.frameId ?? allocateFrameId(windows, active.tabKey),
    tabKey: active.tabKey,
    pluginId: active.target.pluginId,
    screenId: active.target.screenId,
    target: existing !== undefined && isSameResolvedTarget(existing.target, active.target) ? existing.target : active.target,
    lastUsedAt: now,
  }
  const next = existing !== undefined
    ? windows.map((w) => (w.tabKey === active.tabKey ? entry : w))
    : replaceable !== undefined
      ? windows.map((w) => (w.frameId === replaceable.frameId ? entry : w))
      : [...windows, entry]

  while (next.length > limit) {
    let idleIdx = -1
    let busyIdx = -1
    for (let i = 0; i < next.length; i++) {
      const c = next[i]!
      if (c.tabKey === active.tabKey || dirtyKeys?.has(c.tabKey)) continue
      if (busyKeys?.has(c.tabKey)) {
        if (busyIdx === -1 || c.lastUsedAt < next[busyIdx]!.lastUsedAt) busyIdx = i
      } else if (idleIdx === -1 || c.lastUsedAt < next[idleIdx]!.lastUsedAt) {
        idleIdx = i
      }
    }
    const victim = idleIdx !== -1 ? idleIdx : busyIdx
    if (victim === -1) break
    next.splice(victim, 1)
  }
  return next
}

export interface PruneScreenWindowsOptions {
  openTabKeys?: ReadonlySet<string>
  activeTabKey: string | null
  validScreenCoords?: ReadonlySet<string>
  screensLoaded: boolean
}

export function pruneScreenWindows(
  windows: ReadonlyArray<ScreenWindowEntry>,
  options: PruneScreenWindowsOptions,
): ReadonlyArray<ScreenWindowEntry> {
  if (windows.length === 0) return windows
  const kept = windows.filter((entry) => {
    if (options.openTabKeys && options.openTabKeys.size > 0 && entry.tabKey !== options.activeTabKey && !options.openTabKeys.has(entry.tabKey)) {
      return false
    }
    if (options.screensLoaded && options.validScreenCoords && !options.validScreenCoords.has(`${entry.pluginId}/${entry.screenId}`)) {
      return false
    }
    return true
  })
  return kept.length === windows.length ? windows : kept
}
