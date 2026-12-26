/**
 * Narrow plugin command shortcut consumer (`usePluginCommand`).
 */
import { useScreenTabHost } from '@helmx/ui'
import { useRequiredPluginContextBase } from '../plugin-context.js'
import { useScreenParams } from '../screen-params.js'
import { usePaneListener } from './pane-shortcut.js'

export interface UsePluginCommandOptions {
  enabled?: boolean
  containerRef?: { readonly current: Element | null }
}

export function usePluginCommand(
  commandId: string,
  handler: () => void,
  options?: UsePluginCommandOptions,
): void {
  const { pluginId } = useRequiredPluginContextBase()
  const { active } = useScreenTabHost()
  const fallback = useScreenParams()?.isSplit ? 'split' : 'primary'
  const enabled = active && options?.enabled !== false && commandId.length > 0
  usePaneListener(options?.containerRef, enabled ? 'run-plugin-command' : undefined, fallback, (_, detail) => {
    if (detail.pluginId === pluginId && detail.commandId === commandId) handler()
  })
}
