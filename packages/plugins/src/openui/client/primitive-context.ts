/**
 * Shared render context, prop evaluators, and remote-synced state hook for builtin:json-render primitives.
 * `SpecRenderContext` is the contract every primitive consumes; the card runtime (card-runtime.ts) implements it.
 */
import { createContext, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import type { UiNoticeLevel } from '@helmx/protocol/browser'
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import { evaluateSpecValue, type EvalScope } from './evaluator.ts'
import type { NormalizedSpecNode } from './spec-normalize.ts'

// Single source (#65 / #67-1): the key rule lives in evaluator.ts; re-exported here so existing importers keep working.
export { isSafeStateKey } from './evaluator.ts'

export const CardModalFeedbackContext = createContext(false)

/** Result of an awaited declarative action; `result` is the raw host action output (for `resultKey` binding). */
export type SpecActionOutcome = { ok: true; result?: unknown } | { ok: false; error: string }

/** Per-control runtime status surfaced to primitives (inline error, retry, pending). */
export interface SpecActionState {
  pending: boolean
  succeeded: boolean
  error?: string
}

export interface SpecRenderContext {
  /** Evaluation scope for this subtree: `$data` (immutable root), `$state`, `$result`, plus local `$row`/`$value`/`$form`. */
  scope: EvalScope
  locale: HelmxLocale
  conversationId?: number
  browseNodeId?: string
  pluginId?: string
  /** Read-only preview (document editor): primitives must disable real interaction and never dispatch. */
  readOnly?: boolean
  /** True while a user-triggered refresh action is in flight (card shows "refreshing" state). */
  refreshing?: boolean
  /** ISO timestamp of the snapshot currently displayed (initial or last successful refresh); undefined when never refreshed. */
  snapshotAt?: string
  renderChildren(children: NormalizedSpecNode[]): ReactNode
  /** Fire-and-forget dispatch (legacy path). Kept void for existing callers; prefer `runActionAsync` when a rollback is needed. */
  runAction(rawAction: unknown, scope: EvalScope, pendingKey: string, feedback?: 'inline'): void
  /** Awaited dispatch resolving to the action outcome; rejections are captured (never thrown) so callers can roll back. */
  runActionAsync?(rawAction: unknown, scope: EvalScope, pendingKey: string): Promise<SpecActionOutcome>
  isPending(pendingKey: string): boolean
  isSucceeded?(pendingKey: string): boolean
  /** Inline error message for a control (undefined when none). */
  actionError?(pendingKey: string): string | undefined
  /** Clear the inline error of a control (called when the user edits the value again). */
  clearActionError?(pendingKey: string): void
  /** Retry the last failed dispatch when the action and scope can be replayed. */
  retryActionFor?(pendingKey: string): (() => void) | undefined
  /** Read a bound top-level state key (`undefined` when unset). */
  getState?(key: string): unknown
  /** Write a bound top-level state key (validated by `isSafeStateKey`); returns false when rejected. */
  setState?(key: string, value: unknown): boolean
  notify?(message: string, tone: UiNoticeLevel): void
}

export const tr = (ctx: SpecRenderContext, text: LocalizedText): string => resolveLocalizedText(text, ctx.locale)
export const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : fallback)
export const bool = (v: unknown): boolean => v === true
export const ownProp = <T,>(record: Record<string, T>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
export const asPlainObject = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
export const evalIn = <T,>(template: unknown, scope: EvalScope): T => evaluateSpecValue<T>(template, scope)
export const evalProp = <T = unknown,>(node: NormalizedSpecNode, ctx: SpecRenderContext, key: string): T =>
  evaluateSpecValue<T>(node.props[key], ctx.scope)
export const propStr = (node: NormalizedSpecNode, ctx: SpecRenderContext, key: string, fallback = ''): string =>
  str(evaluateSpecValue(node.props[key], ctx.scope), fallback)
export const isComposingKey = (e: { keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } }): boolean =>
  Boolean(e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229)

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
