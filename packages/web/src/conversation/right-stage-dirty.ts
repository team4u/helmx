/**
 * Right-stage tab dirty-state bridge (module-level external store, no components):
 *
 * - Mirrors the primary stage's `workspaceTabs.strip.tabs[].dirty` for right-stage
 *   keep-alive frames (`<Screen tabDirty>` and workbench panels reporting `onDirtyChange`).
 * - Owned by each `RightStageFrameHost` outside React `<Activity>` so switching tabs
 *   preserves dirty status across `<Activity mode="hidden">`, while real frame unmount
 *   (tab close / eviction / overlay dismissal / logout) clears the entry automatically.
 * - Exposes a referentially stable sorted key array for `useSyncExternalStore` consumers
 *   (`RightStageShell` tab strip dirty dot & `useVersionWatcher` auto-refresh defer gate).
 */

const dirtyTabs = new Set<string>()
const listeners = new Set<() => void>()

export const EMPTY_RIGHT_STAGE_DIRTY_KEYS: ReadonlyArray<string> = []
let cachedKeys: ReadonlyArray<string> = EMPTY_RIGHT_STAGE_DIRTY_KEYS

function notify(): void {
  cachedKeys = dirtyTabs.size === 0 ? EMPTY_RIGHT_STAGE_DIRTY_KEYS : Array.from(dirtyTabs).sort()
  for (const listener of listeners) listener()
}

export function setRightStageTabDirty(tabKey: string, dirty: boolean): void {
  if (dirty) {
    if (dirtyTabs.has(tabKey)) return
    dirtyTabs.add(tabKey)
    notify()
    return
  }
  if (!dirtyTabs.has(tabKey)) return
  dirtyTabs.delete(tabKey)
  notify()
}

export function clearRightStageTabDirty(tabKey: string): void {
  setRightStageTabDirty(tabKey, false)
}

export function resetRightStageDirty(): void {
  if (dirtyTabs.size === 0) return
  dirtyTabs.clear()
  notify()
}

export function getRightStageDirtyKeys(): ReadonlyArray<string> {
  return cachedKeys
}

export function subscribeRightStageDirty(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
