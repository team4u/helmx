/**
 * Shared pure list/MRU/rekey/reconciliation primitives complementing `@helmx/ui`'s
 * `tab-strip-model` and `./tab-mru` so `right-stage-model` and `workspace-tabs-model`
 * share identical slot mechanics without introducing a third tab state machine.
 */
import { normalizeTabMru } from './tab-mru.js'

export function replaceItemAt<T>(items: readonly T[], index: number, next: T): T[] {
  const copy = items.slice()
  copy[index] = next
  return copy
}

export function promoteTabMru<T>(
  mru: readonly string[],
  items: readonly T[],
  getKey: (item: T) => string,
  options?: { promoteKey?: string; dropKey?: string; appendMissing?: boolean },
): string[] {
  const valid = new Set(items.map(getKey))
  const dropKey = options?.dropKey
  const filtered = dropKey !== undefined ? mru.filter((k) => k !== dropKey) : mru
  const raw = options?.promoteKey !== undefined ? [options.promoteKey, ...filtered] : filtered
  return normalizeTabMru(raw, valid, options?.appendMissing ? valid : undefined)
}

export function reconcileClosedActiveKey<T>(
  prevItems: readonly T[],
  nextItems: readonly T[],
  prevActiveKey: string,
  getKey: (item: T) => string,
  options?: {
    mru?: readonly string[]
    fallbackActiveKey?: string
    neighborOrder?: 'left-then-right' | 'right-then-left'
  },
): string {
  if (nextItems.length === 0) return ''
  const surviving = new Set(nextItems.map(getKey))
  if (surviving.has(prevActiveKey)) return prevActiveKey
  if (options?.fallbackActiveKey !== undefined && surviving.has(options.fallbackActiveKey)) {
    return options.fallbackActiveKey
  }
  const mruHit = options?.mru?.find((k) => k !== prevActiveKey && surviving.has(k))
  if (mruHit !== undefined) return mruHit
  const idx = prevItems.findIndex((item) => getKey(item) === prevActiveKey)
  if (idx !== -1) {
    const order = options?.neighborOrder ?? 'left-then-right'
    const scanLeft = (): string | undefined => {
      for (let i = idx - 1; i >= 0; i -= 1) {
        const key = getKey(prevItems[i]!)
        if (surviving.has(key)) return key
      }
      return undefined
    }
    const scanRight = (): string | undefined => {
      for (let i = idx + 1; i < prevItems.length; i += 1) {
        const key = getKey(prevItems[i]!)
        if (surviving.has(key)) return key
      }
      return undefined
    }
    const hit = order === 'left-then-right' ? (scanLeft() ?? scanRight()) : (scanRight() ?? scanLeft())
    if (hit !== undefined) return hit
  }
  return getKey(nextItems[0]!)
}

export function replaceTabInPlace<T>(
  tabs: readonly T[],
  mru: readonly string[],
  fromIndex: number,
  nextItem: T,
  getKey: (item: T) => string,
  options?: { isFixed?: boolean; appendMissingMru?: boolean },
): { tabs: T[]; activeKey: string; mru: string[] } {
  const fromKey = getKey(tabs[fromIndex]!)
  const nextKey = getKey(nextItem)
  const nextTabs = replaceItemAt(tabs, fromIndex, nextItem)
  return {
    tabs: nextTabs,
    activeKey: nextKey,
    mru: promoteTabMru(mru, nextTabs, getKey, {
      promoteKey: options?.isFixed ? undefined : nextKey,
      dropKey: fromKey,
      appendMissing: options?.appendMissingMru,
    }),
  }
}

export interface RekeyableTabState<T> {
  readonly tabs: readonly T[]
  readonly activeKey: string
  readonly mru: readonly string[]
  readonly previewKey?: string
}

export function rekeyTabCollection<T>(
  state: RekeyableTabState<T>,
  getKey: (item: T) => string,
  resolveNext: (item: T, oldKey: string) => T,
  mergeCollision: (existing: T, incoming: T, oldKey: string) => T,
  options?: { appendMissingMru?: boolean },
): { tabs: T[]; activeKey: string; mru: string[]; previewKey?: string; rekeyed: Map<string, string> } {
  const rekeyed = new Map<string, string>()
  const nextTabs: T[] = []
  const indexByKey = new Map<string, number>()

  for (const item of state.tabs) {
    const oldKey = getKey(item)
    const nextItem = resolveNext(item, oldKey)
    const nextKey = getKey(nextItem)
    if (nextKey !== oldKey) rekeyed.set(oldKey, nextKey)
    const existingIdx = indexByKey.get(nextKey)
    if (existingIdx !== undefined) {
      nextTabs[existingIdx] = mergeCollision(nextTabs[existingIdx]!, nextItem, oldKey)
      continue
    }
    indexByKey.set(nextKey, nextTabs.length)
    nextTabs.push(nextItem)
  }

  if (rekeyed.size === 0) {
    return {
      tabs: state.tabs as T[],
      activeKey: state.activeKey,
      mru: state.mru as string[],
      ...(state.previewKey !== undefined ? { previewKey: state.previewKey } : {}),
      rekeyed,
    }
  }

  const remap = (key: string): string => rekeyed.get(key) ?? key
  const keys = new Set(indexByKey.keys())
  const mru = normalizeTabMru(state.mru.map(remap), keys, options?.appendMissingMru ? keys : undefined)
  const remappedActive = remap(state.activeKey)
  const activeKey = keys.has(remappedActive) ? remappedActive : (mru[0] ?? (nextTabs[0] !== undefined ? getKey(nextTabs[0]) : ''))
  const previewKey = state.previewKey === undefined ? undefined : remap(state.previewKey)
  return { tabs: nextTabs, activeKey, mru, ...(previewKey !== undefined ? { previewKey } : {}), rekeyed }
}
