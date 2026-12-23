import { useEffect, useState, type ReactNode } from 'react'

export interface LazyMountProps {
  children: ReactNode
  minHeight?: number
  inline?: boolean
  className?: string
  scrollRootSelector?: string
  rootMargin?: string
  scrollMargin?: string
  fallback?: ReactNode
  eager?: boolean
}

const hasIO = (): boolean => typeof IntersectionObserver === 'function'
const poolsByCtor = new WeakMap<typeof IntersectionObserver, Map<Element | null, Map<string, { observer: IntersectionObserver; callbacks: Map<Element, () => void> }>>>()

function observeInSharedPool(root: Element | null, rootMargin: string, scrollMargin: string | undefined, target: Element, onIntersect: () => void): () => void {
  const Ctor = IntersectionObserver
  let byRoot = poolsByCtor.get(Ctor)
  if (!byRoot) poolsByCtor.set(Ctor, (byRoot = new Map()))
  let byMargin = byRoot.get(root)
  if (!byMargin) byRoot.set(root, (byMargin = new Map()))
  const margins = `${rootMargin}\0${scrollMargin ?? ''}`
  let entry = byMargin.get(margins)
  const cleanup = (el: Element): void => {
    if (!entry || !entry.callbacks.delete(el)) return
    entry.observer.unobserve(el)
    if (entry.callbacks.size === 0) {
      entry.observer.disconnect()
      byMargin?.delete(margins)
      if (byMargin?.size === 0) byRoot?.delete(root)
    }
  }
  if (!entry) {
    const callbacks = new Map<Element, () => void>()
    const options: IntersectionObserverInit & { scrollMargin: string | undefined } = { root, rootMargin, scrollMargin }
    const observer = new Ctor((entries) => {
      for (const item of entries) {
        if (!item.isIntersecting) continue
        const cb = callbacks.get(item.target)
        if (cb !== undefined) { cleanup(item.target); cb() }
      }
    }, options)
    entry = { observer, callbacks }
    byMargin.set(margins, entry)
  }
  entry.callbacks.set(target, onIntersect)
  entry.observer.observe(target)
  return () => cleanup(target)
}

export function LazyMount({
  children, minHeight, inline = false, className, scrollRootSelector,
  rootMargin = '400px 0px', scrollMargin, fallback = null, eager = false,
}: LazyMountProps): ReactNode {
  const [mounted, setMounted] = useState(() => eager || !hasIO())
  const [slotEl, setSlotEl] = useState<HTMLElement | null>(null)

  useEffect(() => {
    if (eager || !hasIO()) { setMounted(true); return }
    if (mounted || slotEl === null) return
    const root = scrollRootSelector !== undefined ? slotEl.closest(scrollRootSelector) : null
    return observeInSharedPool(root, rootMargin, scrollMargin, slotEl, () => setMounted(true))
  }, [eager, mounted, slotEl, scrollRootSelector, rootMargin, scrollMargin])

  if (mounted) return children
  if (inline) {
    return <span ref={setSlotEl} className={className ? `lazy-mount-inline ${className}` : 'lazy-mount-inline'}>{fallback}</span>
  }
  return (
    <div ref={setSlotEl} className={className ? `lazy-mount ${className}` : 'lazy-mount'} style={minHeight !== undefined ? { minHeight } : undefined}>
      {fallback}
    </div>
  )
}
