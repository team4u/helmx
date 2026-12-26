import { createContext, useContext, useEffect } from 'react'
import { useLatest } from '../internal/hooks.js'

export type HelmxPanel = 'primary' | 'split'
export const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const
export const PaneShortcutContext = createContext<string | undefined>(undefined)

interface ShortcutScope {
  panel: HelmxPanel
  paneId?: string
}

export interface HelmxShortcutEventDetail extends ShortcutScope {
  action: string
  pluginId?: string
  commandId?: string
}

export function resolveElementShortcutScope(
  element: Element | null | undefined,
  fallback: HelmxPanel = 'primary',
  paneId?: string,
): ShortcutScope {
  const id = paneId ?? element?.closest('[data-pane-id]')?.getAttribute('data-pane-id') ?? undefined
  if (id !== undefined) return { panel: 'primary', paneId: id }
  const panel = element?.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel')
  return { panel: panel === 'primary' || panel === 'split' ? panel : fallback }
}

export function matchesPaneShortcut(
  element: Element | null | undefined,
  detail: Partial<ShortcutScope>,
  fallback: HelmxPanel,
  paneId: string | undefined,
): boolean {
  const owner = resolveElementShortcutScope(element, fallback, paneId)
  return detail.panel === owner.panel && detail.paneId === owner.paneId
}

/** A consumer claims a cancelable shortcut by returning true after handling it. */
export function usePanelShortcut(
  rootRef: { current: Element | null },
  action: HelmxShortcutEventDetail['action'],
  handler: (event: Event) => boolean | void,
  fallback: HelmxPanel = 'primary',
): void {
  usePaneListener(rootRef, action, fallback, event => {
    if (!event.defaultPrevented && handler(event) === true) event.preventDefault()
  })
}

export function usePaneListener(
  rootRef: { readonly current: Element | null } | undefined,
  action: string | undefined,
  fallback: HelmxPanel,
  listener: (event: Event, detail: Partial<HelmxShortcutEventDetail>) => void,
) {
  const paneId = useContext(PaneShortcutContext)
  const latest = useLatest(listener)
  useEffect(() => {
    if (action === undefined || typeof window === 'undefined') return
    const onShortcut = (event: Event) => {
      const detail = (event as CustomEvent<Partial<HelmxShortcutEventDetail> | undefined>).detail
      if (detail?.action === action && matchesPaneShortcut(rootRef?.current, detail, fallback, paneId)) latest.current(event, detail)
    }
    window.addEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
    return () => window.removeEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
  }, [rootRef, action, fallback, paneId, latest])
}
