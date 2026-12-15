export interface ResourceCategoryPill<TKey extends string = string> {
  readonly key: TKey
  readonly label: string
  readonly count: number
}

export function createCategoryTabParser<TKey extends string>(allowed: ReadonlyArray<TKey>): (raw: unknown) => TKey | undefined {
  const set = new Set<string>(allowed)
  return (raw) => (typeof raw === 'string' && set.has(raw) ? (raw as TKey) : undefined)
}

export const buildCategoryPills = <TKey extends string>(
  keys: ReadonlyArray<TKey>,
  getLabel: (key: TKey) => string,
  counts: Readonly<Record<TKey, number>>,
): ResourceCategoryPill<TKey>[] => keys.map((key) => ({ key, label: getLabel(key), count: counts[key] ?? 0 }))

export function matchesNormalizedQuery(query: string, fields: ReadonlyArray<string | undefined | null>): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  return fields.some((field) => typeof field === 'string' && field.toLowerCase().includes(needle))
}
