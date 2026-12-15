export const SIDEBAR_WIDTH_STATE_KEY = 'sidebar-width'
export const DEFAULT_SIDEBAR_WIDTH = 296
export const MIN_SIDEBAR_WIDTH = 240
export const MAX_SIDEBAR_WIDTH = 440
export const MIN_MAIN_STAGE_WIDTH = 480
export const SIDEBAR_WIDTH_STEP = 16

export function computeSidebarMaxWidth(viewportWidth?: number | null): number {
  if (viewportWidth == null || !Number.isFinite(viewportWidth) || viewportWidth <= 0) return MAX_SIDEBAR_WIDTH
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.floor(viewportWidth - MIN_MAIN_STAGE_WIDTH)))
}

export function clampSidebarWidth(raw: number, viewportWidth?: number | null): number {
  const maxWidth = computeSidebarMaxWidth(viewportWidth)
  if (!Number.isFinite(raw)) return Math.min(maxWidth, DEFAULT_SIDEBAR_WIDTH)
  return Math.round(Math.min(maxWidth, Math.max(MIN_SIDEBAR_WIDTH, raw)))
}

export const stepSidebarWidth = (current: number, delta: number, viewportWidth?: number | null): number =>
  clampSidebarWidth(clampSidebarWidth(current, viewportWidth) + delta, viewportWidth)

export const parsePersistedSidebarWidth = (raw: unknown): number | undefined =>
  typeof raw === 'number' && Number.isFinite(raw) ? clampSidebarWidth(raw) : undefined

export const resolveSidebarResizeActive = (s: { drawerMode: boolean; sidebarCollapsed: boolean; railOnly: boolean }): boolean =>
  !s.drawerMode && !s.sidebarCollapsed && !s.railOnly
