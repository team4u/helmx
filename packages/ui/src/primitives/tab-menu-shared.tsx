/**
 * Internal shared tab menu renderer for `<TabStrip>` (`...` dropdown and right-click `<PointDropdownMenu>`).
 * Fast Refresh compliant: exports React components and TS types only.
 */
import type { ReactNode } from 'react'
import { DropdownMenuItem, DropdownMenuSeparator } from './DropdownMenu.js'
import { Kbd } from './InlineTags.js'
import type { ResolvedTabMenuData, TabMenuCallbacks, TabMenuLabels } from './tab-group-model.js'

export interface TabMenuSectionsProps {
  data: ResolvedTabMenuData
  activeKey: string
  labels: TabMenuLabels
  callbacks: TabMenuCallbacks
  onActionDone: () => void
  closeShortcut?: string
}

export function TabMenuSections({ data, activeKey, labels, callbacks, onActionDone, closeShortcut }: TabMenuSectionsProps): ReactNode {
  const menu = data.builtIn
  // Never show the active-tab close shortcut when targeting an inactive background tab.
  const shortcut = data.target.key === activeKey ? closeShortcut?.trim() : undefined
  const key = data.target.key
  const run = (fn?: () => void) => () => { onActionDone(); fn?.() }

  return (
    <>
      {data.hasCustom && data.custom}
      {data.hasCustom && menu !== null && <DropdownMenuSeparator />}
      {menu !== null && (
        <>
          {menu.canPin && <DropdownMenuItem icon="check" onSelect={run(() => callbacks.onPin?.(key))}>{labels.pin}</DropdownMenuItem>}
          {menu.showClose && (
            <DropdownMenuItem icon="x" shortcut={shortcut ? <Kbd size="sm" desktopOnly>{shortcut}</Kbd> : undefined} onSelect={run(() => callbacks.onClose?.(key))}>
              {labels.close}
            </DropdownMenuItem>
          )}
          {(menu.canPin || menu.showClose) && (menu.showCloseOthers || menu.showCloseToRight || menu.showCloseAll) && <DropdownMenuSeparator />}
          {menu.showCloseOthers && (
            <DropdownMenuItem disabled={!menu.canCloseOthers} onSelect={run(() => callbacks.onCloseOthers?.(key))}>{labels.closeOthers}</DropdownMenuItem>
          )}
          {menu.showCloseToRight && (
            <DropdownMenuItem disabled={!menu.canCloseToRight} onSelect={run(() => callbacks.onCloseToRight?.(key))}>{labels.closeToRight}</DropdownMenuItem>
          )}
          {menu.showCloseAll && (
            <DropdownMenuItem disabled={!menu.canCloseAll} onSelect={run(() => callbacks.onCloseAll?.())}>{labels.closeAll}</DropdownMenuItem>
          )}
        </>
      )}
    </>
  )
}
