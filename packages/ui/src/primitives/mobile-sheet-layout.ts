import { useState, useSyncExternalStore } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'

function sheetViewport(maxWidth: number) {
  const query = `(max-width: ${maxWidth}px)`
  return {
    matches: () => window.matchMedia?.(query).matches ?? false,
    subscribe(listener: () => void) {
      const media = window.matchMedia?.(query)
      media?.addEventListener?.('change', listener)
      return () => media?.removeEventListener?.('change', listener)
    },
  }
}
const compact = sheetViewport(680)
const navigation = sheetViewport(860)
const inactive = () => () => {}
const desktop = () => false

export function useModalSheet(open: boolean, forceSheet = false): boolean {
  const active = open && !forceSheet
  return useSyncExternalStore(active ? compact.subscribe : inactive, active ? compact.matches : desktop, desktop) || forceSheet
}

export function useNavigationSheet(): boolean {
  return useSyncExternalStore(navigation.subscribe, navigation.matches, desktop)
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
      backdrop.style.setProperty('--helmx-sheet-top', visible ? `${viewport.offsetTop}px` : '')
      backdrop.style.setProperty('--helmx-sheet-height', visible ? `${viewport.height}px` : '')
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
      backdrop.style.removeProperty('--helmx-sheet-top')
      backdrop.style.removeProperty('--helmx-sheet-height')
      backdrop.removeEventListener('pointerdown', begin)
      backdrop.removeEventListener('pointerup', end)
    }
  }, [enabled, backdrop])
  return enabled ? setBackdrop : undefined
}
