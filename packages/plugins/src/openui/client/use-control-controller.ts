/**
 * Shared interaction hooks for builtin:openui primitives (Fast Refresh compliant: hooks + non-component exports only).
 * Encapsulates bind read/write, optimistic update with rollback, per-control error/retry, and read-only gating.
 * Consumes the runtime-owned `SpecRenderContext` (#35): `runActionAsync` / `getState` / `setState` / `actionError`.
 */
import { useRef, useState } from 'react'
import type { SpecRenderContext } from './primitive-context.ts'
import { isSafeStateKey } from './primitive-context.ts'
import { cardCopy } from './copy.ts'
import type { EvalScope } from './primitive-context.ts'

export interface ControlController<T> {
  /** Current committed value (from bind or evaluated prop). */
  readonly committed: T
  /** Value shown to the user: optimistic while pending, committed otherwise. */
  readonly shown: T
  readonly pending: boolean
  readonly error: string | undefined
  readonly readOnly: boolean
  readonly bindKey: string | undefined
  readonly bindError: string | undefined
  /**
   * Apply a user gesture. Handles optimistic update, bind write, action dispatch, rollback and error surfacing.
   */
  commit(next: T, action: unknown, buildScope: (value: T) => EvalScope): void
  retry(action: unknown): void
  clearError(): void
}

interface Options<T> {
  ctx: SpecRenderContext
  /** Evaluated `bind` prop (raw). */
  bind: unknown
  /** Evaluated `value` prop when not bound. */
  value: T
  areEqual: (a: T, b: T) => boolean
  pendingKey: string
  decodeBoundValue?: (raw: unknown) => T | undefined
  /**
   * Secret controls never keep their dispatched payload for a generic retry (#87): the value stays only in the
   * component's draft and is re-submitted explicitly from the control's *current* value.
   */
  secret?: boolean
}

/**
 * Read a bound value from the runtime state, falling back to the evaluated prop value.
 * Bind keys are validated so `__proto__` / `constructor` can never reach the state store.
 */
function readBoundValue<T>(ctx: SpecRenderContext, bind: unknown, fallback: T, decode?: (raw: unknown) => T | undefined): { value: T; bindKey?: string; error?: string } {
  if (bind === undefined || bind === null) return { value: fallback }
  if (!isSafeStateKey(bind)) return { value: fallback, error: typeof bind === 'string' ? `bind "${bind}" is not a safe state key` : 'bind must be a string' }
  if (ctx.getState === undefined) return { value: fallback, bindKey: bind }
  const stored = ctx.getState(bind)
  if (stored === undefined) return { value: fallback, bindKey: bind }
  const value = decode === undefined ? stored as T : decode(stored)
  return value === undefined
    ? { value: fallback, bindKey: bind, error: `bind "${bind}" does not hold a supported value` }
    : { value, bindKey: bind }
}

/**
 * Shared controller for Select / Switch / Checkbox / TextInput / number input.
 * - optimistic: the control shows `next` immediately, then rolls back if the action rejects
 * - per-control error: exposed via `error` for inline rendering, with `retry()` re-dispatching the last payload
 * - read-only: no dispatch, no bind write, control stays disabled
 */
export function useControlController<T>(options: Options<T>): ControlController<T> {
  const { ctx, bind, value, areEqual, pendingKey } = options
  const bound = readBoundValue(ctx, bind, value, options.decodeBoundValue)
  const [bindWriteRejected, setBindWriteRejected] = useState(false)
  // Remember only the user's last selection. The current render supplies the action and confirmation.
  const attempt = useRef<{ next: T; scope: EvalScope } | undefined>(undefined)
  const pending = ctx.isPending(pendingKey)
  const readOnly = ctx.readOnly === true
  const clearError = () => ctx.clearActionError?.(pendingKey)

  function commit(next: T, action: unknown, buildScope: (value: T) => EvalScope) {
    if (readOnly) {
      ctx.notify?.(cardCopy('previewReadonly', ctx.locale), 'info')
      return
    }
    if (pending) return
    let rollback: (() => void) | undefined
    if (bound.bindKey !== undefined) {
      const edit = ctx.beginEdit?.(bound.bindKey, next)
      if (!edit) { setBindWriteRejected(true); return }
      rollback = edit
    }
    setBindWriteRejected(false)
    clearError()
    if (action === undefined) return
    const scope = buildScope(next)
    if (!options.secret) attempt.current = { next, scope }
    if (!ctx.runActionAsync) { ctx.runAction(action, scope, pendingKey); return }
    void ctx.runActionAsync(action, scope, pendingKey).then(outcome => {
      if (!outcome.ok) rollback?.()
    })
  }
  const last = attempt.current
  return {
    committed: bound.value,
    shown: pending && !bound.bindKey && last && !areEqual(last.next, bound.value) ? last.next : bound.value,
    pending,
    error: ctx.actionError?.(pendingKey),
    readOnly,
    bindKey: bound.bindKey,
    bindError: bound.error ?? (bindWriteRejected ? `bind "${bound.bindKey ?? ''}" was rejected by the runtime` : undefined),
    commit,
    retry(action) { if (last) commit(last.next, action, () => last.scope) },
    clearError,
  }
}
