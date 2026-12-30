import { useCallback, useContext, useMemo } from 'react'
import { parseNavigationTarget, type PluginClientContext } from '@helmx/protocol/browser'
import { useScreenTabHost } from '@helmx/ui'
import { PreviewNavigationContext, PluginClientHostContext, type WorkbenchNavigation } from './host-port.js'
import { useHostSubscription } from './internal/hooks.js'
import { resolveWorkbenchPanelTabId, useRequiredPluginContextBase } from './plugin-context.js'
import { useScreenParams } from './screen-params.js'
import { PaneShortcutContext } from './ui/pane-shortcut.js'

const unavailable: WorkbenchNavigation = Object.freeze({
  active: false, canCompare: false, openIfEmpty: () => false, toggle: () => {},
})

function useNavigationBinding(panelId?: string) {
  const { pluginId, conversationId } = useRequiredPluginContextBase()
  const host = useContext(PluginClientHostContext)
  const tab = resolveWorkbenchPanelTabId(pluginId, panelId)
  const isSplit = useScreenParams()?.isSplit
  const visible = useScreenTabHost().active
  const paneId = useContext(PaneShortcutContext)
  const preview = useContext(PreviewNavigationContext)
  const enabled = visible && !preview && paneId === undefined && (panelId === undefined || tab !== undefined)
  return useMemo(() => enabled ? host?.workbenchNavigation?.({ pluginId, tab, conversationId, isSplit }) : undefined,
    [host, pluginId, tab, conversationId, isSplit, enabled])
}

/** Navigate a panel relative to the calling conversation, never the last focused pane. */
export function useWorkbenchNavigation(panelId: string): WorkbenchNavigation {
  const binding = useNavigationBinding(panelId)
  return useHostSubscription(binding, binding?.subscribe, binding?.getSnapshot, unavailable)
}

/** Whether a conversation link can keep the current page visible alongside its destination. */
export function useConversationComparison(): boolean {
  const binding = useNavigationBinding()
  return useHostSubscription(binding, binding?.subscribe, binding?.getSnapshot, unavailable).canCompare
}

/** Read the layout at click time, including when a menu or dialog retained the callback. */
export function useConversationLink(): PluginClientContext['openScreen'] {
  const ctx = useRequiredPluginContextBase()
  const binding = useNavigationBinding()
  const preview = useContext(PreviewNavigationContext)
  return useCallback((target, options) => {
    if (preview && !options?.draft && !options?.tabMode && !options?.history && !options?.replaceTarget) {
      const link = parseNavigationTarget(target)
      if (link?.kind === 'conversation') return preview.open(link.conversationId, link.entryId, undefined, { askId: options?.askId })
    }
    if (binding?.getSnapshot().canCompare) ctx.openSplitScreen(target, options)
    else ctx.openScreen(target, options)
  }, [binding, ctx, preview])
}
