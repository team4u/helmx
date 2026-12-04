/**
 * Validators for `usePersistedState` view-state values shared by the
 * management centers. Persisted JSON is untrusted input: a non-matching shape
 * must yield `undefined` (fall back to the initial value), never be coerced.
 */

/** Search-box query persisted per center (`'<center>-query'`, session tier). */
export function parseSearchQuery(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}
