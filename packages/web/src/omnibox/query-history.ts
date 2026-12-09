/**
 * Strictly in-memory bounded MRU query history for Omnibox (`Alt+↑` / `Alt+↓`).
 *
 * Security & privacy invariant (matching `frecency.ts`):
 * - NEVER writes to `localStorage`, `sessionStorage`, or any persistent storage;
 * - Records ONLY when the user explicitly executes a result for a non-empty query
 *   (so accidentally pasted secrets dismissed via `Esc` are never captured);
 * - Cleared immediately on logout (`clearOmniboxQueryHistory`).
 */

export const MAX_OMNIBOX_QUERY_HISTORY = 5
export const MAX_OMNIBOX_QUERY_HISTORY_CHARS = 200

let recentQueries: string[] = []

export function recordOmniboxQueryHistory(rawQuery: string): void {
  const trimmed = rawQuery.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_OMNIBOX_QUERY_HISTORY_CHARS) return
  recentQueries = [trimmed, ...recentQueries.filter((entry) => entry !== trimmed)].slice(
    0,
    MAX_OMNIBOX_QUERY_HISTORY,
  )
}

export function getOmniboxQueryHistory(): ReadonlyArray<string> {
  return recentQueries
}

export function clearOmniboxQueryHistory(): void {
  recentQueries = []
}
