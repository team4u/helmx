import { createContext, useContext } from 'react'

export const WindowTopContext = createContext(0)

type CollisionPadding = number | Partial<Record<'top' | 'right' | 'bottom' | 'left', number>>

export function useWindowCollisionPadding(padding?: CollisionPadding): CollisionPadding | undefined {
  const top = useContext(WindowTopContext)
  if (top === 0) return padding
  if (typeof padding === 'number') return { top: top + padding, right: padding, bottom: padding, left: padding }
  return { ...padding, top: top + (padding?.top ?? 0) }
}
