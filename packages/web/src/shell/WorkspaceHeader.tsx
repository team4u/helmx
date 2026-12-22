import { useRef } from 'react'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { GlobalNotices } from './GlobalNotices.js'
import { WorkspaceTabBar } from './WorkspaceTabBar.js'

export function WorkspaceHeader({ connectionDelayMs, toastHost }: { connectionDelayMs?: number; toastHost: HTMLElement | null }) {
  const headerRef = useRef<HTMLDivElement>(null)
  useIsomorphicLayoutEffect(() => {
    const header = headerRef.current
    if (header === null || toastHost === null) return
    const sync = () => toastHost.style.setProperty('--helmx-workspace-header-bottom', `${header.getBoundingClientRect().bottom}px`)
    sync()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null
    observer?.observe(header)
    return () => {
      observer?.disconnect()
      toastHost.style.removeProperty('--helmx-workspace-header-bottom')
    }
  }, [toastHost])

  return (
    <div ref={headerRef} className="workspace-header">
      <WorkspaceTabBar />
      <GlobalNotices connectionDelayMs={connectionDelayMs} />
    </div>
  )
}
