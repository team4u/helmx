import { useCallback, type ForwardedRef, type ReactNode } from 'react'

export function hasRenderable(node: ReactNode): boolean {
  return node !== undefined && node !== null && typeof node !== 'boolean' && node !== ''
}

export function assignRef<T>(ref: ForwardedRef<T> | undefined, value: T | null): void {
  if (typeof ref === 'function') ref(value)
  else if (ref !== undefined && ref !== null) ref.current = value
}

export function useMergedRef<T>(first: ForwardedRef<T>, second?: ForwardedRef<T>, third?: ForwardedRef<T>) {
  return useCallback((node: T | null) => {
    assignRef(first, node)
    assignRef(second, node)
    assignRef(third, node)
  }, [first, second, third])
}

export const nonBlank = (value?: string) => value?.trim() || undefined
