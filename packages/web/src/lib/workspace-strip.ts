import { normalizeTabMru } from './tab-mru.js'

/** Resolve aliases without reordering tabs. The visible location wins a collision,
 * and a preview must never demote an already pinned document. */
export function remapWorkspaceItems<T>(
  strip: { tabs: readonly T[]; activeKey: string; mru: readonly string[] },
  keyOf: (item: T) => string, transform: (item: T) => T, preview: (item: T) => boolean,
  completeMru = false,
) {
  const rekeyed = new Map<string, string>()
  const items = new Map<string, T>()
  const pinned = new Set<string>()
  let changed = false
  for (const item of strip.tabs) {
    const old = keyOf(item)
    const next = transform(item)
    const key = keyOf(next)
    if (old !== key) rekeyed.set(old, key)
    if (!preview(item)) pinned.add(key)
    if (!items.has(key) || old === strip.activeKey) items.set(key, next)
    changed ||= item !== next
  }
  const remap = (key: string) => rekeyed.get(key) ?? key
  if (!changed) return { rekeyed, remap }
  const keys = new Set(items.keys())
  const mru = normalizeTabMru(strip.mru.map(remap), keys, completeMru ? keys : undefined)
  const active = remap(strip.activeKey)
  const activeKey = keys.has(active) ? active : mru[0] ?? keys.values().next().value ?? ''
  return { rekeyed, remap, pinned, strip: { tabs: [...items.values()], activeKey, mru } }
}
