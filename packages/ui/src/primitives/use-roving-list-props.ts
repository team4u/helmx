import { useCallback, type ComponentPropsWithoutRef, type ForwardedRef } from 'react'
import { assignRef } from '../has-renderable.js'
import { useArrowItemNavigation, type UseArrowItemNavigationOptions } from './roving-nav.js'

type DivHandlers = Pick<ComponentPropsWithoutRef<'div'>, 'onKeyDown' | 'onFocusCapture'>

export function useRovingListProps(
  ref: ForwardedRef<HTMLDivElement>,
  { onKeyDown, onFocusCapture }: DivHandlers,
  options: Omit<UseArrowItemNavigationOptions, 'roving'>,
): DivHandlers & { ref: ForwardedRef<HTMLDivElement> } {
  const nav = useArrowItemNavigation({ ...options, roving: true })
  const attach = useCallback((node: HTMLDivElement | null) => {
    nav.containerRef.current = node
    assignRef(ref, node)
  }, [nav.containerRef, ref])

  return {
    ref: attach,
    onKeyDown: (event) => {
      onKeyDown?.(event)
      nav.onKeyDown(event)
    },
    onFocusCapture: (event) => {
      onFocusCapture?.(event)
      nav.onFocusCapture(event)
    },
  }
}
