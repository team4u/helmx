/**
 * Primary-stage screen window keep-alive model (pure module, zero React/DOM, Fast Refresh safe):
 *
 * - Keeps a bounded LRU pool (`DEFAULT_SCREEN_WINDOW_LIMIT = 8`) of mounted primary screen
 *   windows keyed by canonical `tabKey` (`screen:<pluginId>/<screenId>` or
 *   `screen:<pluginId>/<screenId>?k1=v1&...` for `workspaceTabs` screens).
 * - Never evicts the currently active window or any window whose workspace tab has `dirty === true`.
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
export const DEFAULT_SCREEN_WINDOW_LIMIT = 8

/**
 * Insert or refresh the active screen window entry and evict least-recently-used clean overflow.
 * Never evicts `active.tabKey` or any key present in `dirtyKeys`. Render order stays
 * insertion-stable so React never reorders surviving `<Activity>` DOM subtrees.
 */
export function touchScreenWindows(
  windows: ReadonlyArray<ScreenWindowEntry>,
  active: { tabKey: string; target: ScreenResolvedTarget },
  limit: number,
  dirtyKeys?: ReadonlySet<string>,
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
    let victimIndex = -1
    for (let i = 0; i < next.length; i++) {
      const candidate = next[i]!
      if (candidate.tabKey === active.tabKey) continue
      if (dirtyKeys?.has(candidate.tabKey)) continue
      if (victimIndex === -1 || candidate.lastUsedAt < next[victimIndex]!.lastUsedAt) {
        victimIndex = i
      }
    }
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
