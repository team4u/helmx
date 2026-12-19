import { useRef, type RefObject } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { findVerticalScrollContainers } from './roving-nav.js'

/** Transient attribute set on scroll containers during a user-triggered disclosure reveal. */
export const DISCLOSURE_SCROLLING_ATTR = 'data-disclosure-scrolling'

const TOP_GAP_PX = 8
const BOTTOM_GAP_PX = 8
const PEEK_MIN_PX = 96
const PEEK_MAX_PX = 148
const PEEK_RATIO = 0.45
const SMOOTH_GUARD_MS = 700
const INSTANT_GUARD_MS = 100

const activeScrollGuards = new WeakMap<HTMLElement, () => void>()

function markDisclosureScrolling(container: HTMLElement, durationMs: number): void {
  activeScrollGuards.get(container)?.()
  container.setAttribute(DISCLOSURE_SCROLLING_ATTR, '')
  const doc = container.ownerDocument ?? document
  const view = doc.defaultView ?? window
  let timer: number | undefined
  const cleanup = (): void => {
    if (timer !== undefined) {
      view.clearTimeout(timer)
      timer = undefined
    }
    container.removeAttribute(DISCLOSURE_SCROLLING_ATTR)
    container.removeEventListener('scrollend', cleanup)
    container.removeEventListener('wheel', cleanup)
    container.removeEventListener('touchstart', cleanup)
    container.removeEventListener('pointerdown', cleanup)
    container.removeEventListener('keydown', cleanup)
    if (activeScrollGuards.get(container) === cleanup) activeScrollGuards.delete(container)
  }
  container.addEventListener('scrollend', cleanup, { passive: true })
  container.addEventListener('wheel', cleanup, { passive: true })
  container.addEventListener('touchstart', cleanup, { passive: true })
  container.addEventListener('pointerdown', cleanup, { passive: true })
  container.addEventListener('keydown', cleanup, { passive: true })
  timer = view.setTimeout(cleanup, durationMs)
  activeScrollGuards.set(container, cleanup)
}

function prefersReducedMotion(doc: Document): boolean {
  const view = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
  return Boolean(view && typeof view.matchMedia === 'function' && view.matchMedia('(prefers-reduced-motion: reduce)').matches)
}

function revealExpandedPanel(headerEl: HTMLElement | null, controlsId: string): void {
  if (!headerEl || !headerEl.isConnected) return
  const doc = headerEl.ownerDocument
  const panelEl = doc?.getElementById(controlsId)
  if (!doc || !panelEl || !panelEl.isConnected) return

  const headerRect = headerEl.getBoundingClientRect()
  const panelRect = panelEl.getBoundingClientRect()
  if (headerRect.height <= 0 || panelRect.height <= 0) return

  const reducedMotion = prefersReducedMotion(doc)
  const containers = findVerticalScrollContainers(headerEl)
  let projHeaderTop = headerRect.top
  let projPanelTop = panelRect.top
  let projPanelBottom = panelRect.bottom

  for (const container of containers) {
    const maxScroll = container.scrollHeight - container.clientHeight
    const remainingScroll = Math.max(0, maxScroll - container.scrollTop)
    const rect = container.getBoundingClientRect()
    if (rect.height <= 0) continue

    const scrollTopEdge = rect.top + container.clientTop
    const scrollBottomEdge = scrollTopEdge + container.clientHeight
    const viewportHeight = container.clientHeight
    const panelHeight = projPanelBottom - projPanelTop

    if (maxScroll > 1 && remainingScroll > 1 && panelHeight > 0) {
      const targetPeek = Math.min(viewportHeight, Math.max(PEEK_MIN_PX, Math.min(PEEK_MAX_PX, Math.round(viewportHeight * PEEK_RATIO))))
      const desiredPeek = Math.min(panelHeight + BOTTOM_GAP_PX, targetPeek)
      const targetBottom = Math.min(projPanelBottom + BOTTOM_GAP_PX, projPanelTop + desiredPeek)
      const needed = targetBottom - scrollBottomEdge
      const maxDeltaByHeader = Math.max(0, projHeaderTop - (scrollTopEdge + TOP_GAP_PX))
      const delta = Math.round(Math.min(needed, maxDeltaByHeader, remainingScroll))

      if (delta > 1) {
        markDisclosureScrolling(container, reducedMotion ? INSTANT_GUARD_MS : SMOOTH_GUARD_MS)
        if (!reducedMotion && typeof container.scrollBy === 'function') {
          container.scrollBy({ top: delta, behavior: 'smooth' })
        } else {
          container.scrollTop += delta
        }
        projHeaderTop -= delta
        projPanelTop -= delta
        projPanelBottom -= delta
      }
    }

    // Clip projected coordinates to this container's visible scrollport for outer ancestors
    // when the container actually clips overflowing content.
    if (maxScroll > 1) {
      projHeaderTop = Math.max(projHeaderTop, scrollTopEdge)
      projPanelTop = Math.max(projPanelTop, scrollTopEdge)
      projPanelBottom = Math.min(projPanelBottom, scrollBottomEdge)
    }
  }
}

export interface DisclosureRevealSource {
  open: boolean
  controls?: string
  onToggle: () => void
}

/**
 * Reveals the newly expanded panel controlled by a user-clicked disclosure toggle
 * strictly enough to show short panels completely or peek into long ones while
 * keeping the clicked header visible.
 */
export function useDisclosureReveal(
  headerRef: RefObject<HTMLElement | null>,
  disclosure: DisclosureRevealSource | undefined,
): () => void {
  const pendingControlsRef = useRef<string | null>(null)
  const open = disclosure?.open === true
  const controls = disclosure?.controls

  useIsomorphicLayoutEffect(() => {
    const pending = pendingControlsRef.current
    pendingControlsRef.current = null
    if (!open || !pending || pending !== controls) return
    revealExpandedPanel(headerRef.current, pending)
  }, [open, controls, headerRef])

  return () => {
    if (!disclosure) return
    pendingControlsRef.current = !disclosure.open && disclosure.controls ? disclosure.controls : null
    disclosure.onToggle()
  }
}
