export function normalizeTabMru(
  rawMru: ReadonlyArray<unknown>,
  validKeys: ReadonlySet<string>,
  fallbackKeys?: Iterable<string>,
): string[] {
  const mru: string[] = []
  const seen = new Set<string>()
  const push = (k: unknown): void => {
    if (typeof k === 'string' && validKeys.has(k) && !seen.has(k)) {
      seen.add(k)
      mru.push(k)
    }
  }
  for (const k of rawMru) push(k)
  if (fallbackKeys) for (const k of fallbackKeys) push(k)
  return mru
}
