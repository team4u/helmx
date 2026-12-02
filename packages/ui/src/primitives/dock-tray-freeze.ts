/**
 * Pure snapshot/reconciliation helpers for `DockTray` hover & focus freeze lock.
 * Kept separate from `DockTray.tsx` so the component module remains Fast Refresh compliant.
 */
import { Fragment, isValidElement } from 'react'
import type { ReactElement, ReactNode } from 'react'

/** Delay (ms) before an unfrozen tray collapses or converges after pointer/focus exit. */
export const DOCK_TRAY_UNFREEZE_DELAY_MS = 250

export interface FrozenTrayEntry {
  key: string
  element: ReactElement
}

/** Returns false for touch pointers and `(hover: none)` devices so coarse touch taps do not lock hover state. */
export function canHoverPointer(pointerType: string | undefined): boolean {
  if (pointerType === 'touch') return false
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover: none)').matches
  ) {
    return false
  }
  return true
}

function collectElements(node: ReactNode, out: ReactElement[]): void {
  if (
    node === null ||
    node === undefined ||
    typeof node === 'boolean' ||
    typeof node === 'string' ||
    typeof node === 'number'
  ) {
    return
  }
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out)
    return
  }
  if (isValidElement(node)) {
    if (node.type === Fragment) {
      const props = node.props as { children?: ReactNode }
      collectElements(props.children, out)
      return
    }
    out.push(node)
  }
}

/** Extracts direct child elements with deterministic keys (preferring explicit React `key`, falling back to positional keys). */
export function extractKeyedTrayChildren(children: ReactNode): FrozenTrayEntry[] {
  const elements: ReactElement[] = []
  collectElements(children, elements)
  return elements.map((element, index) => ({
    key: element.key !== null ? `k:${String(element.key)}` : `i:${index}`,
    element,
  }))
}

/**
 * Reconciles `incoming` live rows against the active `frozen` snapshot:
 * - Preserves locked order of previously seen rows and updates matched rows in place.
 * - Retains previously seen rows absent from `incoming` (e.g. just finished) at their locked slot.
 * - Appends brand-new rows (added while frozen) to the end.
 */
export function reconcileFrozenTrayChildren(
  frozen: ReadonlyArray<FrozenTrayEntry>,
  incoming: ReadonlyArray<FrozenTrayEntry>,
): FrozenTrayEntry[] {
  const incomingByKey = new Map<string, FrozenTrayEntry>()
  const incomingOrder: FrozenTrayEntry[] = []
  for (const entry of incoming) {
    if (!incomingByKey.has(entry.key)) {
      incomingByKey.set(entry.key, entry)
      incomingOrder.push(entry)
    }
  }

  const seen = new Set<string>()
  const next: FrozenTrayEntry[] = []
  for (const prev of frozen) {
    seen.add(prev.key)
    const updated = incomingByKey.get(prev.key)
    next.push(updated ?? prev)
  }
  for (const entry of incomingOrder) {
    if (!seen.has(entry.key)) {
      next.push(entry)
    }
  }
  return next
}
