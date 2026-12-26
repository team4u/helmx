import { activateTab, closeTab, openTab, pruneTabs, type TabStripItem, type TabStripState } from '@helmx/ui'

/** The caller chooses the replaceable slot (one per family on the main strip).
 * A rename onto an existing tab must activate it without demoting it to preview. */
export function openWorkspaceItem(
  strip: TabStripState, item: TabStripItem, mode: 'preview' | 'pinned',
  source?: TabStripItem, scopedPreview = false,
): TabStripState {
  const { key } = item
  if (strip.tabs.some(tab => tab.key === key)) {
    const base = source && source.key !== key ? closeTab(strip, source.key) : strip
    return openTab(base, item, { mode })
  }
  if (!source && !(scopedPreview && mode === 'preview')) return openTab(strip, item, { mode })
  // The UI strip otherwise replaces the first preview, even in another family.
  const tabs = strip.tabs.slice()
  const active = tabs.findIndex(tab => tab.key === strip.activeKey)
  const index = source ? tabs.indexOf(source) : active < 0 ? tabs.length : Math.max(active, tabs.findLastIndex(tab => tab.fixed)) + 1
  tabs.splice(index, source ? 1 : 0, { ...item, preview: mode === 'preview' && !item.dirty })
  return { tabs, activeKey: key, mru: [key, ...strip.mru.filter(k => k !== key && k !== source?.key)] }
}

/** The main strip returns to a neighbour, the companion to its most recent source. */
export function retainWorkspaceItems(strip: TabStripState, valid: ReadonlySet<string>, fallback?: string, recent = false): TabStripState {
  const next = pruneTabs(strip, valid, { keepDirty: false })
  if (next === strip || !next.tabs.length || valid.has(strip.activeKey)) return next
  const preferred = fallback && valid.has(fallback) ? fallback : undefined
  if (!recent) return preferred ? activateTab(next, preferred) : next
  const index = strip.tabs.findIndex(tab => tab.key === strip.activeKey)
  const key = preferred ?? strip.mru.find(k => valid.has(k)) ??
    strip.tabs.findLast((tab, i) => i < index && valid.has(tab.key))?.key ?? next.tabs[0]!.key
  // pruneTabs promotes a neighbour for main-strip navigation. A companion
  // must retain the order of *all* other frames after promoting its source.
  return activateTab({ ...next, mru: strip.mru }, key)
}
