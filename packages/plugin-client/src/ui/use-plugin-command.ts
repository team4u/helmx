/**
 * Narrow plugin command shortcut consumer (`usePluginCommand`).
 */
import { useEffect } from 'react'
import { useScreenTabHost } from '@helmx/ui'
import { useLatest } from '../internal/hooks.js'
import { usePluginContext } from '../plugin-context.js'
import { useScreenParams } from '../screen-params.js'
import {
  HELMX_SHORTCUT_EVENT,
  isShortcutPanelMatch,
  type HelmxPanel,
  type HelmxShortcutEventDetail,
} from './model-picker-model.js'

export interface UsePluginCommandOptions {
  enabled?: boolean
  containerRef?: { readonly current: Element | null }
}

export function usePluginCommand(
  commandId: string,
  handler: () => void,
  options?: UsePluginCommandOptions,
): void {
  const { pluginId } = usePluginContext()
  const { active } = useScreenTabHost()
  const screenParams = useScreenParams()
  const enabled = options?.enabled !== false
  const containerRef = options?.containerRef
  const fallbackPanel: HelmxPanel = screenParams?.isSplit === true ? 'split' : 'primary'
  const handlerRef = useLatest(handler)

  useEffect(() => {
    if (!enabled || !active || commandId.length === 0 || typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<Partial<HelmxShortcutEventDetail> | undefined>).detail
      if (
        detail == null ||
        detail.action !== 'run-plugin-command' ||
        detail.pluginId !== pluginId ||
        detail.commandId !== commandId
      ) {
        return
      }
      if (isShortcutPanelMatch(containerRef?.current, detail.panel, fallbackPanel)) {
        handlerRef.current()
      }
    }
    window.addEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
    return () => window.removeEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
  }, [enabled, active, pluginId, commandId, containerRef, fallbackPanel, handlerRef])
}
