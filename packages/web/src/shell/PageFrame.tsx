import { useCallback, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button, ScreenTopbarNavigationContext, ScreenTopbarTrailingContext, useScreenTopbarTrailing } from '@helmx/ui'
import { PaneShortcutContext } from '../lib/pane-shortcuts.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { PanePlacement } from './pane-host.js'

/** Keep the portal container stable when moving an editor between the tab, a tile and a window. */
export function PageFrame({ placement, children }: { placement?: PanePlacement; children: ReactNode }) {
  const [container] = useState(() => {
    if (typeof document === 'undefined') return null
    const el = document.createElement('div')
    el.className = 'workspace-page-frame'
    return el
  })
  const slot = placement?.slot
  const attach = useCallback((el: HTMLDivElement | null) => {
    if (!container) return
    if (!el) container.remove()
    else (slot ?? el).appendChild(container)
  }, [container, slot])
  const trailing = useScreenTopbarTrailing()
  const headerSlot = slot?.closest('.split-group-pane')?.querySelector<HTMLElement>('.split-group-page-header')
  const body = (
    <PaneShortcutContext.Provider value={placement?.id}>
      <ScreenTopbarTrailingContext.Provider value={placement ? null : trailing}>
        <ScreenTopbarNavigationContext.Provider value={{ headerSlot }}>
          <div className="workspace-page-body" onFocusCapture={placement?.focus} onPointerDownCapture={placement?.focus}>
            {children}
          </div>
        </ScreenTopbarNavigationContext.Provider>
      </ScreenTopbarTrailingContext.Provider>
    </PaneShortcutContext.Provider>
  )
  return <><div ref={attach} className="workspace-page-home" hidden={!!slot} />{container ? createPortal(body, container) : body}</>
}

export function FloatedPageNotice({ onReturn }: { onReturn: () => void }) {
  const { locale } = useWebLocale()
  return <div className="workspace-page-notice"><Button size="sm" onClick={onReturn}>{locale === 'zh-CN' ? '将悬浮窗移回此处' : 'Return floating window here'}</Button></div>
}
