export interface ModelThinkingRow {
  model: string
  level: string
}

export type ModelThinkingRowIssue =
  | { kind: 'missingLevel'; model: string }
  | { kind: 'duplicate'; model: string }

export function rowsFromModelThinkingLevels(map: Record<string, string> | undefined): ModelThinkingRow[] {
  return map === undefined ? [] : Object.keys(map).sort().map((model) => ({ model, level: map[model] ?? '' }))
}

export function reviewModelThinkingRows(rows: ReadonlyArray<ModelThinkingRow>): ModelThinkingRowIssue | null {
  const seen = new Set<string>()
  for (const row of rows) {
    if (row.model === '') continue
    if (row.level === '') return { kind: 'missingLevel', model: row.model }
    if (seen.has(row.model)) return { kind: 'duplicate', model: row.model }
    seen.add(row.model)
  }
  return null
}

export function modelThinkingLevelsFromRows(rows: ReadonlyArray<ModelThinkingRow>): Record<string, string> {
  const levels: Record<string, string> = {}
  for (const row of rows) if (row.model !== '') levels[row.model] = row.level
  return levels
}
