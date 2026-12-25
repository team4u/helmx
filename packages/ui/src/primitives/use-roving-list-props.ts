import { type ComponentPropsWithoutRef, type ForwardedRef } from 'react'
import { useMergedRef } from '../has-renderable.js'
import { useArrowItemNavigation, type UseArrowItemNavigationOptions } from './roving-nav.js'

export interface RovingListProps extends ComponentPropsWithoutRef<'div'> {
  keyboardNav?: boolean
  itemSelector?: string
  rowSelector?: string
  rowActionSelector?: string
}

export function useRovingListProps(
  ref: ForwardedRef<HTMLDivElement>,
  props: RovingListProps,
  defaults: Required<Pick<UseArrowItemNavigationOptions, 'orientation' | 'itemSelector' | 'rowSelector' | 'rowActionSelector'>>,
) {
  const {
    keyboardNav = true, itemSelector = defaults.itemSelector, rowSelector = defaults.rowSelector,
    rowActionSelector = defaults.rowActionSelector, onKeyDown, onFocusCapture, ...rest
  } = props
  const nav = useArrowItemNavigation({
    itemSelector, rowSelector, rowActionSelector, orientation: defaults.orientation, enabled: keyboardNav, roving: true,
  })
  const attach = useMergedRef(nav.containerRef, ref)

  return {
    ...rest,
    ref: attach,
    onKeyDown: (event) => {
      onKeyDown?.(event)
      nav.onKeyDown(event)
    },
    onFocusCapture: (event) => {
      onFocusCapture?.(event)
      nav.onFocusCapture(event)
    },
  } satisfies React.ComponentPropsWithRef<'div'>
}
