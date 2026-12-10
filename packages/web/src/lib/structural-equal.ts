/**
 * Deterministic structural value equality for JSON-like values (plain objects,
 * arrays, primitives). Preserves referential identity across snapshot and
 * detail refreshes when payload content is unchanged.
 */
export function isStructurallyEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!isStructurallyEqual(a[i], b[i])) return false
    }
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!
    if (!isStructurallyEqual(objA[key], objB[key])) return false
  }
  const keysB = Object.keys(objB)
  for (let i = 0; i < keysB.length; i += 1) {
    const key = keysB[i]!
    if (!Object.hasOwn(objA, key) && objB[key] !== undefined) return false
  }
  return true
}
