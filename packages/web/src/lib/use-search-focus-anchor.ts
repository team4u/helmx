import { useEffect, type RefObject } from 'react'
import { useOptionalSearchFocusAnchor, useOptionalStoreActions } from './store-context.js'

export const SEARCH_FOCUS_HIGHLIGHT_CLASS = 'search-focus-highlight'
export const SEARCH_FOCUS_HIGHLIGHT_MS = 1500
export const SEARCH_FOCUS_OBSERVER_TIMEOUT_MS = 3000

const findAnchor = (root: ParentNode, id: string): HTMLElement | null =>
  Array.from(root.querySelectorAll<HTMLElement>('[data-search-anchor]')).find(
    (el) => el.getAttribute('data-search-anchor') === id,
  ) ?? null

function scrollIntoView(el: HTMLElement): void {
  if (typeof el.scrollIntoView !== 'function') return
  const reduced = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  try {
    el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' })
  } catch {
    el.scrollIntoView()
  }
}

export function useSearchFocusAnchor(containerRef?: RefObject<HTMLElement | null>): void {
  const anchor = useOptionalSearchFocusAnchor()
  const actions = useOptionalStoreActions()

  useEffect(() => {
    if (anchor === null || typeof document === 'undefined') return
    const root: ParentNode = containerRef?.current ?? document
    const seqToken = String(anchor.seq)
    let highlightedEl: HTMLElement | null = null
    let highlightTimer: ReturnType<typeof setTimeout> | null = null
    let waitTimer: ReturnType<typeof setTimeout> | null = null
    let observer: MutationObserver | null = null

    const stopObserving = () => {
      observer?.disconnect()
      observer = null
      if (waitTimer !== null) {
        clearTimeout(waitTimer)
        waitTimer = null
      }
    }

    const activate = (el: HTMLElement) => {
      stopObserving()
      if (el.dataset.searchFocusSeq === seqToken) return
      el.dataset.searchFocusSeq = seqToken
      highlightedEl = el
      scrollIntoView(el)
      el.classList.add(SEARCH_FOCUS_HIGHLIGHT_CLASS)
      highlightTimer = setTimeout(() => {
        highlightTimer = null
        el.classList.remove(SEARCH_FOCUS_HIGHLIGHT_CLASS)
        if (el.dataset.searchFocusSeq === seqToken) delete el.dataset.searchFocusSeq
        actions?.clearSearchFocusAnchor()
      }, SEARCH_FOCUS_HIGHLIGHT_MS)
    }

    const immediate = findAnchor(root, anchor.anchorId)
    if (immediate) activate(immediate)
    else if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(() => {
        const found = findAnchor(root, anchor.anchorId)
        if (found) activate(found)
      })
      observer.observe(root instanceof Document ? (root.body ?? root.documentElement) : root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-search-anchor'],
      })
      waitTimer = setTimeout(() => {
        stopObserving()
        actions?.clearSearchFocusAnchor()
      }, SEARCH_FOCUS_OBSERVER_TIMEOUT_MS)
    }

    return () => {
      stopObserving()
      if (highlightTimer !== null) clearTimeout(highlightTimer)
      if (highlightedEl) {
        highlightedEl.classList.remove(SEARCH_FOCUS_HIGHLIGHT_CLASS)
        if (highlightedEl.dataset.searchFocusSeq === seqToken) delete highlightedEl.dataset.searchFocusSeq
      }
    }
  }, [anchor, actions, containerRef])
}
