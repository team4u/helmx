/**
 * Internal shared tab menu renderer for `<TabStrip>` (`...` dropdown and right-click `<PointDropdownMenu>`).
 * Fast Refresh compliant: exports React components and TS types only.
 */
import type { ReactNode } from 'react'
import { DropdownMenuItem, DropdownMenuSeparator } from './DropdownMenu.js'
import { Kbd } from './InlineTags.js'
import type { ResolvedTabMenuData, TabMenuCallbacks, TabMenuLabels } from './tab-group-model.js'

export interface TabMenuSectionsProps {
  data: ResolvedTabMenuData | null
  containerItems?: ReactNode
  activeKey: string
  labels: TabMenuLabels
  callbacks: TabMenuCallbacks
  onActionDone: () => void
  closeShortcut?: string
}

export function TabMenuSections({ data, containerItems, activeKey, labels, callbacks, onActionDone, closeShortcut }: TabMenuSectionsProps): ReactNode {
  if (!data) return containerItems
  const menu = data.builtIn
  const hasTabActions = data.hasCustom || menu?.canPin || menu?.showClose
  const hasBatch = menu?.showCloseOthers || menu?.showCloseToRight || menu?.showCloseAll
  // Never show the active-tab close shortcut when targeting an inactive background tab.
  const shortcut = data.target.key === activeKey ? closeShortcut?.trim() : undefined
  const key = data.target.key
  const run = (fn?: () => void) => () => { onActionDone(); fn?.() }

  return (
    <>
      {data.hasCustom && data.custom}
      {data.hasCustom && (menu?.canPin || menu?.showClose) && <DropdownMenuSeparator />}
      {menu !== null && (
        <>
          {menu.canPin && <DropdownMenuItem icon="check" onSelect={run(() => callbacks.onPin?.(key))}>{labels.pin}</DropdownMenuItem>}
          {menu.showClose && (
            <DropdownMenuItem icon="x" shortcut={shortcut ? <Kbd size="sm" desktopOnly>{shortcut}</Kbd> : undefined} onSelect={run(() => callbacks.onClose?.(key))}>
              {labels.close}
            </DropdownMenuItem>
          )}
        </>
      )}
      {hasTabActions && (containerItems != null || hasBatch) && <DropdownMenuSeparator />}
      {containerItems}
      {containerItems != null && hasBatch && <DropdownMenuSeparator />}
      {menu !== null && (
        <>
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
