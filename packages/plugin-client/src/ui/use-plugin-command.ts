/**
 * Narrow plugin command shortcut consumer (`usePluginCommand`).
 *
 * Subscribes to host-dispatched `helmx:shortcut` events (`action: 'run-plugin-command'`)
 * scoped to the current plugin (`usePluginContext().pluginId`), the given `commandId`,
 * the owning pane (`[data-helmx-panel]` via optional `containerRef`, or `ScreenParamsContext.isSplit`
 * for hosted full-screen views, falling back to `'primary'`), and active visibility
 * (`useScreenTabHost().active`, so hidden `<Activity mode="hidden">` screens never fire).
 */
import { useEffect, useRef } from 'react'
import { useScreenTabHost } from '@helmx/ui'
import { usePluginContext } from '../plugin-context.js'
import { useScreenParams } from '../screen-params.js'
import {
  HELMX_SHORTCUT_EVENT,
  isShortcutPanelMatch,
  type HelmxPanel,
  type HelmxShortcutEventDetail,
} from './model-picker-model.js'

export interface UsePluginCommandOptions {
  /** When `false`, incoming command dispatches are ignored (defaults to `true`). */
  enabled?: boolean
  /**
   * Optional DOM ref inside the owning pane; when attached under `[data-helmx-panel]`,
   * its closest panel attribute takes precedence over `ScreenParamsContext` (useful for
   * workbench panels or slots mounted outside `ScreenHost`).
   */
  containerRef?: { readonly current: Element | null }
}

/**
 * Subscribe to a declared `ctx.ui.command` (`commandId`) for the enclosing plugin.
 * Fires only when `enabled` is true, the enclosing screen is visible (`useScreenTabHost().active`),
 * and the dispatched `helmx:shortcut` panel matches this component's owning pane.
 */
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

  const handlerRef = useRef(handler)
  handlerRef.current = handler

  useEffect(() => {
    if (!enabled || !active || commandId.length === 0) return
    if (typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<Partial<HelmxShortcutEventDetail> | undefined>).detail
      if (
        detail === undefined ||
        detail === null ||
        detail.action !== 'run-plugin-command' ||
        detail.pluginId !== pluginId ||
        detail.commandId !== commandId
      ) {
        return
      }
      if (!isShortcutPanelMatch(containerRef?.current, detail.panel, fallbackPanel)) return
      handlerRef.current()
    }
    window.addEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
    return () => window.removeEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
  }, [enabled, active, pluginId, commandId, containerRef, fallbackPanel])
}
