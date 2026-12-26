import { createContext, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import type { ActionCatalog } from '../program.js'
import type { UiNoticeLevel } from '@helmx/protocol/browser'
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
export { formatSpecText, records, str } from './data-format.ts'
export { isSafeStateKey } from '../data-contract.js'
export type EvalScope = Record<string, unknown>

export const CardModalFeedbackContext = createContext(false)

export interface SpecRenderContext {
  controlId?: string
  catalog?: ActionCatalog
  /** Roll back only if no later change has superseded this gesture. */
  beginEdit?(key: string, value: unknown): false | (() => void)
  /** Gesture values are provided only while handling the corresponding event. */
  scope: EvalScope
  locale: HelmxLocale
  browseNodeId?: string
  /** Read-only preview (document editor): primitives must disable real interaction and never dispatch. */
  readOnly?: boolean
  renderChildren(children: unknown, scope?: EvalScope): ReactNode
  /** Bound controls can roll back an optimistic edit if dispatch fails. */
  runAction(raw: unknown, scope: EvalScope, key: string, feedback?: 'inline', rollback?: () => void): void
  isPending(pendingKey: string): boolean
  isSucceeded?(pendingKey: string): boolean
  /** Inline error message for a control (undefined when none). */
  actionError?(pendingKey: string): string | undefined
  /** Clear the inline error of a control (called when the user edits the value again). */
  clearActionError?(pendingKey: string): void
  /** Read a bound top-level state key (`undefined` when unset). */
  getState?(key: string): unknown
  /** Write a bound top-level state key (validated by `isSafeStateKey`); returns false when rejected. */
  setState?(key: string, value: unknown): boolean
  notify?(message: string, tone: UiNoticeLevel): void
}

export const tr = (ctx: SpecRenderContext, text: LocalizedText): string => resolveLocalizedText(text, ctx.locale)
export const bool = (v: unknown): boolean => v === true
export { asRecord as asPlainObject } from '@helmx/plugin-client'
export { isImeComposingEvent as isComposingKey } from '@helmx/ui'

/** Preserves uncommitted local input across parent re-renders while re-syncing whenever `remote` changes. */
export function useRemoteSyncedState<T>(remote: T, areEqual: (a: T, b: T) => boolean): [T, Dispatch<SetStateAction<T>>] {
  const [local, setLocal] = useState<T>(remote)
  const prevRemoteRef = useRef<T>(remote)
  useEffect(() => {
    if (!areEqual(prevRemoteRef.current, remote)) {
      prevRemoteRef.current = remote
      setLocal(remote)
    }
  }, [remote, areEqual])
  return [local, setLocal]
}
