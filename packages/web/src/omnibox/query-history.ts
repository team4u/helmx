export const MAX_OMNIBOX_QUERY_HISTORY = 5
export const MAX_OMNIBOX_QUERY_HISTORY_CHARS = 200

let recentQueries: string[] = []

export function recordOmniboxQueryHistory(rawQuery: string): void {
  const trimmed = rawQuery.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_OMNIBOX_QUERY_HISTORY_CHARS) return
  recentQueries = [trimmed, ...recentQueries.filter((e) => e !== trimmed)].slice(0, MAX_OMNIBOX_QUERY_HISTORY)
}

export function getOmniboxQueryHistory(): ReadonlyArray<string> { return recentQueries }
export function clearOmniboxQueryHistory(): void { recentQueries = [] }
