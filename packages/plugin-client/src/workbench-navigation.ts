import { useContext, useMemo } from 'react'
import { useScreenTabHost } from '@helmx/ui'
import { PluginClientHostContext, type WorkbenchNavigation } from './host-port.js'
import { useHostSubscription } from './internal/hooks.js'
import { resolveWorkbenchPanelTabId, useRequiredPluginContextBase } from './plugin-context.js'
import { useScreenParams } from './screen-params.js'
import { PaneShortcutContext } from './ui/pane-shortcut.js'

const unavailable: WorkbenchNavigation = Object.freeze({
  active: false, canCompare: false, openIfEmpty: () => false, toggle: () => {},
})

/** Navigate a panel relative to the calling conversation, never the last focused pane. */
export function useWorkbenchNavigation(panelId: string): WorkbenchNavigation {
  const { pluginId, conversationId } = useRequiredPluginContextBase()
  const host = useContext(PluginClientHostContext)
  const tab = resolveWorkbenchPanelTabId(pluginId, panelId)
  const isSplit = useScreenParams()?.isSplit
  const visible = useScreenTabHost().active
  const paneId = useContext(PaneShortcutContext)
  const binding = useMemo(() => visible && paneId === undefined && tab !== undefined
    ? host?.workbenchNavigation?.({ pluginId, tab, conversationId, isSplit })
    : undefined, [host, pluginId, tab, conversationId, isSplit, visible, paneId])
  return useHostSubscription(binding, binding?.subscribe, binding?.getSnapshot, unavailable)
}
