import { useState, useSyncExternalStore } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'

const compactQuery = '(max-width: 680px)'
function subscribe(listener: () => void) {
  const query = window.matchMedia?.(compactQuery)
  query?.addEventListener?.('change', listener)
  return () => query?.removeEventListener?.('change', listener)
}
const inactive = () => () => {}
const desktop = () => false
const compact = () => window.matchMedia?.(compactQuery).matches ?? false

export function useModalSheet(open: boolean, forceSheet = false): boolean {
  return useSyncExternalStore(open && !forceSheet ? subscribe : inactive, compact, desktop) || forceSheet
}

/** Share keyboard avoidance and header gestures without replacing the dialog or its scroll container. */
export function useSheetBackdrop(enabled: boolean) {
  const [backdrop, setBackdrop] = useState<HTMLDivElement | null>(null)
  useIsomorphicLayoutEffect(() => {
    if (!enabled || !backdrop) return
    const viewport = backdrop.ownerDocument.defaultView?.visualViewport
    const sync = () => {
      // Pin to the visible area above a soft keyboard, but leave pinch zoom to the browser.
      const visible = viewport && viewport.scale === 1 && viewport.height > 0
      backdrop.style.top = visible ? `${viewport.offsetTop}px` : ''
      backdrop.style.height = visible ? `${viewport.height}px` : ''
    }
    sync()
    viewport?.addEventListener('resize', sync)
    viewport?.addEventListener('scroll', sync)

    let start: PointerEvent | undefined
    const begin = (event: PointerEvent) => {
      start = undefined
      const target = event.target
      if (event.pointerType !== 'touch' || !event.isPrimary || !(target instanceof Element)) return
      if (target.closest('.helmx-mobile-sheet-backdrop') !== backdrop || !target.closest('.helmx-mobile-sheet-header') ||
        target.closest('button, a, input, textarea, [role="button"], [contenteditable]')) return
      start = event
    }
    const end = (event: PointerEvent) => {
      const origin = start
      start = undefined
      if (!origin || origin.pointerId !== event.pointerId || !(origin.target instanceof Element)) return
      const dy = event.clientY - origin.clientY
      if (dy >= 64 && dy > Math.abs(event.clientX - origin.clientX) * 1.5) {
        origin.target.closest('.helmx-mobile-sheet-header')?.querySelector<HTMLButtonElement>('[data-sheet-close]')?.click()
      }
    }
    backdrop.addEventListener('pointerdown', begin)
    backdrop.addEventListener('pointerup', end)
    return () => {
      viewport?.removeEventListener('resize', sync)
      viewport?.removeEventListener('scroll', sync)
      backdrop.style.top = ''
      backdrop.style.height = ''
      backdrop.removeEventListener('pointerdown', begin)
      backdrop.removeEventListener('pointerup', end)
    }
  }, [enabled, backdrop])
  return enabled ? setBackdrop : undefined
}
