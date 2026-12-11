/**
 * Pure clamping, stepping, viewport-safety, and persistence validation model
 * for the resizable desktop navigation sidebar.
 *
 * Default desktop width is 296px (48px Activity Rail + 248px Context Sidebar).
 * Custom width is bounded to [240px, 440px] and further narrowed when needed so
 * the main stage keeps at least `MIN_MAIN_STAGE_WIDTH` pixels.
 */

export const SIDEBAR_WIDTH_STATE_KEY = 'sidebar-width'
export const DEFAULT_SIDEBAR_WIDTH = 296
export const MIN_SIDEBAR_WIDTH = 240
export const MAX_SIDEBAR_WIDTH = 440
export const MIN_MAIN_STAGE_WIDTH = 480
export const SIDEBAR_WIDTH_STEP = 16

/**
 * Computes the safe upper bound for desktop sidebar width given the current
 * viewport width, ensuring the main stage never shrinks below `MIN_MAIN_STAGE_WIDTH`
 * and never inverting below `MIN_SIDEBAR_WIDTH`.
 */
export function computeSidebarMaxWidth(viewportWidth?: number | null): number {
  if (viewportWidth == null || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return MAX_SIDEBAR_WIDTH
  }
  const available = Math.floor(viewportWidth - MIN_MAIN_STAGE_WIDTH)
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, available))
}

/**
 * Clamps a raw pixel width into `[MIN_SIDEBAR_WIDTH, computeSidebarMaxWidth(viewportWidth)]`.
 * Non-finite inputs fall back to `DEFAULT_SIDEBAR_WIDTH` (clamped to the safe upper bound).
 */
export function clampSidebarWidth(raw: number, viewportWidth?: number | null): number {
  const maxWidth = computeSidebarMaxWidth(viewportWidth)
  if (!Number.isFinite(raw)) {
    return Math.min(maxWidth, DEFAULT_SIDEBAR_WIDTH)
  }
  return Math.round(Math.min(maxWidth, Math.max(MIN_SIDEBAR_WIDTH, raw)))
}

/** Adjusts the current sidebar width by `delta` pixels within safe bounds. */
export function stepSidebarWidth(current: number, delta: number, viewportWidth?: number | null): number {
  const base = clampSidebarWidth(current, viewportWidth)
  return clampSidebarWidth(base + delta, viewportWidth)
}

/**
 * Validator for `usePersistedState` (`tier: 'local'`).
 * Persisted JSON is untrusted: non-number or non-finite values return `undefined`
 * so the hook falls back to `DEFAULT_SIDEBAR_WIDTH`.
 */
export function parsePersistedSidebarWidth(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  return clampSidebarWidth(raw)
}

/**
 * Resize handle & custom sidebar width apply strictly in desktop expanded mode
 * (`> 860px`, not collapsed, and not rail-only).
 */
export function resolveSidebarResizeActive(state: {
  drawerMode: boolean
  sidebarCollapsed: boolean
  railOnly: boolean
}): boolean {
  return !state.drawerMode && !state.sidebarCollapsed && !state.railOnly
}
