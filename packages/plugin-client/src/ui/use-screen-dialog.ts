/**
 * URL-hash-backed dialog controller for plugin Screen views.
 * Pure `.ts` hook module (Fast Refresh friendly).
 */
import { useCallback, useMemo, useState } from 'react'
import type { ScreenParamsScope } from '@helmx/protocol/browser'
import { useLatest } from '../internal/hooks.js'
import { useScreenParams } from '../screen-params.js'

export type ScreenDialogMode = 'closed' | 'create' | 'edit'

export interface UseScreenDialogOptions {
  param?: string
  createParam?: string
  hasItem?: (id: string) => boolean
  scope?: Partial<Pick<ScreenParamsScope, 'params' | 'setParams'>>
}

export interface UseScreenDialogResult {
  open: boolean
  mode: ScreenDialogMode
  itemId: string | undefined
  creating: boolean
  openItem: (id: string, extraPatch?: Record<string, string | undefined>) => void
  openCreate: (extraPatch?: Record<string, string | undefined>) => void
  close: (extraPatch?: Record<string, string | undefined>) => void
  dialogProps: { open: boolean; onClose: () => void }
}

export function useScreenDialog(options?: UseScreenDialogOptions): UseScreenDialogResult {
  const param = options?.param ?? 'edit'
  const createParam = options?.createParam
  const contextScope = useScreenParams()
  const overrideSetParams = options?.scope?.setParams
  const hasOverrideScope = typeof overrideSetParams === 'function'
  const activeSetParams = hasOverrideScope ? overrideSetParams : contextScope?.setParams
  const isHosted = typeof activeSetParams === 'function'
  const activeParams = hasOverrideScope ? options?.scope?.params : contextScope?.params

  const [local, setLocal] = useState<{ item?: string; creating: boolean }>({ creating: false })

  const creating = createParam !== undefined ? (isHosted ? activeParams?.[createParam] === '1' : local.creating) : false
  const rawItem = isHosted ? activeParams?.[param] : local.item
  const itemId = creating ? undefined : rawItem !== undefined && rawItem !== '' ? rawItem : undefined
  const open = creating || (itemId !== undefined && (options?.hasItem ? options.hasItem(itemId) : true))
  const mode: ScreenDialogMode = creating ? 'create' : open ? 'edit' : 'closed'

  const stateRef = useLatest({ open, isHosted, setParams: activeSetParams })

  const mutate = useCallback(
    (patch: Record<string, string | undefined>, pushIfClosed: boolean, nextCreating: boolean, nextItem: string | undefined) => {
      const { open: isOpen, isHosted: hosted, setParams } = stateRef.current
      if (hosted) { setParams?.(patch, pushIfClosed && !isOpen ? { push: true } : undefined); return }
      setLocal({ creating: nextCreating, item: nextItem })
    },
    [stateRef],
  )

  const openItem = useCallback(
    (id: string, extraPatch?: Record<string, string | undefined>) => {
      if (id !== '') mutate({ ...extraPatch, ...(createParam !== undefined ? { [createParam]: undefined } : {}), [param]: id }, true, false, id)
    },
    [param, createParam, mutate],
  )

  const openCreate = useCallback(
    (extraPatch?: Record<string, string | undefined>) => {
      if (createParam !== undefined) mutate({ ...extraPatch, [param]: undefined, [createParam]: '1' }, true, true, undefined)
    },
    [param, createParam, mutate],
  )

  const close = useCallback(
    (extraPatch?: Record<string, string | undefined>) => {
      mutate({ ...extraPatch, [param]: undefined, ...(createParam !== undefined ? { [createParam]: undefined } : {}) }, false, false, undefined)
    },
    [param, createParam, mutate],
  )

  const dialogProps = useMemo(() => ({ open, onClose: () => close() }), [open, close])
  return { open, mode, itemId, creating, openItem, openCreate, close, dialogProps }
}
