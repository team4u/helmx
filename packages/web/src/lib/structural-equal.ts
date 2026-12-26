/** Compare the exact set of own keys, including fields explicitly set to undefined. */
export function sameRecord<V>(
  a: Readonly<Record<string, V>>, b: Readonly<Record<string, V>>,
  equal: (left: V, right: V) => boolean = (left, right) => left === right,
): boolean {
  if (a === b) return true
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && equal(a[k]!, b[k]!))
}
