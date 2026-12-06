/**
 * Primary-stage screen window keep-alive model (pure module, zero React/DOM, Fast Refresh safe):
 *
 * - Keeps a bounded LRU pool (`DEFAULT_SCREEN_WINDOW_LIMIT = 16`) of mounted primary screen
 *   windows keyed by canonical `tabKey` (`screen:<pluginId>/<screenId>` or
 *   `screen:<pluginId>/<screenId>?k1=v1&...` for `workspaceTabs` screens).
 * - Hard-protects the currently active window and any window whose workspace tab has `dirty === true`.
 * - Two-tier LRU eviction: prefers evicting idle clean windows first, falling back to oldest
 *   busy (`working`/`blocked`) clean windows only when all remaining evictable windows are busy,
 *   so pool memory stays strictly capped at `limit`.
 * - Prunes entries immediately when their workspace tab closes, their plugin screen disappears,
 *   or on logout.
 */
import { isSameResolvedTarget, type ResolvedTarget } from '../lib/types.js'

export type ScreenResolvedTarget = Extract<ResolvedTarget, { kind: 'screen' }>

/** One kept-alive primary screen window slot in `ScreenWindowStage`. */
export interface ScreenWindowEntry {
  tabKey: string
  pluginId: string
  screenId: string
  /** Frozen target for this tab frame; updated only while this frame is active. */
  target: ScreenResolvedTarget
  /** Monotonic activation counter; larger means used more recently. */
  lastUsedAt: number
}

/** Default keep-alive capacity for the primary screen window pool. */
export const DEFAULT_SCREEN_WINDOW_LIMIT = 16

/**
 * Insert or refresh the active screen window entry and evict least-recently-used clean overflow.
 * Never evicts `active.tabKey` or any key present in `dirtyKeys`. When `busyKeys` is provided,
 * idle clean windows are evicted before busy (`working`/`blocked`) windows while still enforcing
 * the hard `limit` ceiling. Render order stays insertion-stable so React never reorders surviving
 * `<Activity>` DOM subtrees.
 */
export function touchScreenWindows(
  windows: ReadonlyArray<ScreenWindowEntry>,
  active: { tabKey: string; target: ScreenResolvedTarget },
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

  const now = maxLastUsed + 1
  const next: ScreenWindowEntry[] =
    existing !== undefined
      ? windows.map((w) =>
          w.tabKey === active.tabKey
            ? {
                tabKey: active.tabKey,
                pluginId: active.target.pluginId,
                screenId: active.target.screenId,
                target: isSameResolvedTarget(w.target, active.target) ? w.target : active.target,
                lastUsedAt: now,
              }
            : w,
        )
      : [
          ...windows,
          {
            tabKey: active.tabKey,
            pluginId: active.target.pluginId,
            screenId: active.target.screenId,
            target: active.target,
            lastUsedAt: now,
          },
        ]

  while (next.length > limit) {
    let idleVictimIndex = -1
    let busyVictimIndex = -1
    for (let i = 0; i < next.length; i++) {
      const candidate = next[i]!
      if (candidate.tabKey === active.tabKey) continue
      if (dirtyKeys?.has(candidate.tabKey)) continue
      if (busyKeys?.has(candidate.tabKey)) {
        if (busyVictimIndex === -1 || candidate.lastUsedAt < next[busyVictimIndex]!.lastUsedAt) {
          busyVictimIndex = i
        }
      } else if (idleVictimIndex === -1 || candidate.lastUsedAt < next[idleVictimIndex]!.lastUsedAt) {
        idleVictimIndex = i
      }
    }
    const victimIndex = idleVictimIndex !== -1 ? idleVictimIndex : busyVictimIndex
    if (victimIndex === -1) break // Only active and dirty windows remain: preserve them all.
    next.splice(victimIndex, 1)
  }

  return next
}

export interface PruneScreenWindowsOptions {
  /** Currently open workspace tab keys (closed tabs are pruned immediately). */
  openTabKeys?: ReadonlySet<string>
  /** Active screen tab key (protected from transient pre-sync tab list gaps). */
  activeTabKey: string | null
  /** Currently registered `${pluginId}/${screenId}` screen coordinates. */
  validScreenCoords?: ReadonlySet<string>
  /** True once plugins/screens have loaded so missing coordinates mean disabled/removed. */
  screensLoaded: boolean
}

/**
 * Drop screen windows whose workspace tab was closed or whose plugin screen disappeared.
 * Returns the original array reference when nothing changes so `setState` bails out cleanly.
 */
export function pruneScreenWindows(
  windows: ReadonlyArray<ScreenWindowEntry>,
  options: PruneScreenWindowsOptions,
): ReadonlyArray<ScreenWindowEntry> {
  if (windows.length === 0) return windows
  const kept = windows.filter((entry) => {
    if (
      options.openTabKeys !== undefined &&
      options.openTabKeys.size > 0 &&
      entry.tabKey !== options.activeTabKey &&
      !options.openTabKeys.has(entry.tabKey)
    ) {
      return false
    }
    if (
      options.screensLoaded &&
      options.validScreenCoords !== undefined &&
      !options.validScreenCoords.has(`${entry.pluginId}/${entry.screenId}`)
    ) {
      return false
    }
    return true
  })
  return kept.length === windows.length ? windows : kept
}
