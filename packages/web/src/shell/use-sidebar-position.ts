import type { RefObject } from 'react'
import { useReadingPosition } from '@helmx/ui'

export function useSidebarPosition(scopeKey: string, scroller: RefObject<HTMLDivElement | null>, ready: boolean) {
  useReadingPosition({
    scopeKey: `sidebar:${scopeKey}`, scroller, active: true, ready,
    parse: raw => typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined,
    capture: el => el.scrollTop || null,
    restore: (el, top) => { el.scrollTop = top },
  })
}
