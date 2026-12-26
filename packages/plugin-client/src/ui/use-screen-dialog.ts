/**
 * URL-hash-backed dialog controller for plugin Screen views.
 * Pure `.ts` hook module (Fast Refresh friendly).
 */
import { useMemo, useState } from 'react'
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
  const { param = 'edit', createParam, hasItem, scope } = options ?? {}
  const context = useScreenParams()
  const { params, setParams } = (typeof scope?.setParams === 'function' ? scope : context) ?? {}
  const [local, setLocal] = useState<{ item?: string; creating?: boolean }>({})
  const creating = createParam !== undefined && (setParams ? params?.[createParam] === '1' : local.creating === true)
  const itemId = creating ? undefined : (setParams ? params?.[param] : local.item) || undefined
  const open = creating || (itemId !== undefined && (hasItem?.(itemId) ?? true))
  const mode = creating ? 'create' : open ? 'edit' : 'closed'
  const latest = useLatest({ open, setParams })

  const actions = useMemo(() => {
    type Patch = Record<string, string | undefined>
    function navigate(item?: string, creating = false, extra?: Patch) {
      const { open, setParams } = latest.current
      if (!setParams) return setLocal({ item, creating })
      const patch = { ...extra }
      if (item === undefined) patch[param] = undefined
      if (createParam !== undefined) patch[createParam] = creating ? '1' : undefined
      if (item !== undefined) patch[param] = item
      setParams(patch, !open && (creating || item !== undefined) ? { push: true } : undefined)
    }
    return {
      openItem(id: string, extra?: Patch) {
        if (id) navigate(id, false, extra)
      },
      openCreate(extra?: Patch) {
        if (createParam !== undefined) navigate(undefined, true, extra)
      },
      close: (extra?: Patch) => navigate(undefined, false, extra),
    }
  }, [latest, param, createParam])
  const dialogProps = useMemo(() => ({ open, onClose: () => actions.close() }), [open, actions])
  return { open, mode, itemId, creating, ...actions, dialogProps }
}
