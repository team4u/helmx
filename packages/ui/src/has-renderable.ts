/**
 * Whether a ReactNode slot would produce any output at all.
 *
 * React renders `undefined`, `null` and booleans as nothing, so a slot carrying
 * only those values must not emit an empty wrapper element (title rows, close
 * buttons, description blocks...). Shared by every primitive that gates an
 * optional slot; keep this in a `.ts` module so `.tsx` files stay
 * Fast-Refresh-compliant (components and types only).
 */
import type { ReactNode } from 'react'

export function hasRenderable(node: ReactNode): boolean {
  return node !== undefined && node !== null && typeof node !== 'boolean'
}
