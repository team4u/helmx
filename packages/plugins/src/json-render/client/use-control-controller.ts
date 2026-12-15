/**
 * Shared interaction hooks for builtin:json-render primitives (Fast Refresh compliant: hooks + non-component exports only).
 * Encapsulates bind read/write, optimistic update with rollback, per-control error/retry, and read-only gating.
 * Consumes the runtime-owned `SpecRenderContext` (#35): `runActionAsync` / `getState` / `setState` / `actionError`.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SpecRenderContext, SpecActionOutcome } from './primitive-context.ts'
import { isSafeStateKey } from './primitive-context.ts'
import { JR_COPY, jrCopy, jrTr } from './copy.ts'
import { evalVisibleProp, type VisibleResult } from './control-model.ts'
import type { EvalScope } from './evaluator.ts'
import { evaluateSpecValue } from './evaluator.ts'
import { evaluateCondition } from './data-expr.ts'

export type ActionOutcome = SpecActionOutcome
/** Every runtime field is optional, so a minimal legacy `SpecRenderContext` (tests, old callers) stays assignable. */
export type ControlContext = SpecRenderContext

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
   * `toState` converts the control value into the shape stored under the bind key (defaults to the value itself).
   */
  commit(next: T, action: unknown, buildScope: (value: T) => EvalScope, toState?: (value: T) => unknown): void
  retry(): void
  /** Re-submit from the control's current value (required for secret controls, which keep no stored attempt). */
  retryWith?(current: T, action: unknown, buildScope: (value: T) => EvalScope): void
  clearError(): void
}

interface Options<T> {
  ctx: ControlContext
  /** Evaluated `bind` prop (raw). */
  bind: unknown
  /** Evaluated `value` prop when not bound. */
  value: T
  areEqual: (a: T, b: T) => boolean
  pendingKey: string
  /** When provided, overrides error copy for a failed action. */
  formatError?: (error: string) => string
  /**
   * Secret controls never keep their dispatched payload for a generic retry (#87): the value stays only in the
   * component's draft and is re-submitted explicitly from the control's *current* value.
   */
  secret?: boolean
}

const STRICT_EQUAL = (a: unknown, b: unknown): boolean => a === b

/**
 * Read a bound value from the runtime state, falling back to the evaluated prop value.
 * Bind keys are validated so `__proto__` / `constructor` can never reach the state store.
 */
export function readBoundValue<T>(ctx: ControlContext, bind: unknown, fallback: T): { value: T; bindKey?: string; error?: string } {
  if (bind === undefined || bind === null) return { value: fallback }
  if (!isSafeStateKey(bind)) return { value: fallback, error: typeof bind === 'string' ? `bind "${bind}" is not a safe state key` : 'bind must be a string' }
  if (ctx.getState === undefined) return { value: fallback, bindKey: bind }
  const stored = ctx.getState(bind)
  return { value: (stored === undefined ? fallback : stored) as T, bindKey: bind }
}

export function isContextReadOnly(ctx: ControlContext): boolean {
  return ctx.readOnly === true
}

/**
 * Shared controller for Select / Switch / Checkbox / TextInput / number input.
 * - optimistic: the control shows `next` immediately, then rolls back if the action rejects
 * - per-control error: exposed via `error` for inline rendering, with `retry()` re-dispatching the last payload
 * - read-only: no dispatch, no bind write, control stays disabled
 */
export function useControlController<T>(options: Options<T>): ControlController<T> {
  const { ctx, bind, value, areEqual, pendingKey } = options
  const bound = readBoundValue<T>(ctx, bind, value)
  const [optimistic, setOptimistic] = useState<T | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [bindWriteRejected, setBindWriteRejected] = useState(false)
  const lastAttemptRef = useRef<{ next: T; action: unknown; scope: EvalScope } | undefined>(undefined)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // Drop a stale optimistic value once the committed value catches up (SSE / state refresh).
  useEffect(() => {
    setOptimistic((prev) => (prev !== undefined && areEqual(prev, bound.value) ? undefined : prev))
  }, [bound.value, areEqual])

  const pending = ctx.isPending(pendingKey)
  const readOnly = isContextReadOnly(ctx)
  const shown = optimistic !== undefined ? optimistic : bound.value

  const commit = useCallback((next: T, action: unknown, buildScope: (value: T) => EvalScope, toState?: (value: T) => unknown) => {
    if (readOnly) {
      ctx.notify?.(jrCopy('previewReadonly', ctx.locale), 'info')
      return
    }
    if (pending) return
    const changed = !areEqual(bound.value, next)
    if (options.secret !== true) lastAttemptRef.current = { next, action, scope: buildScope(next) }
    setError(undefined)
    ctx.clearActionError?.(pendingKey)
    if (bound.bindKey !== undefined && ctx.setState !== undefined) {
      // Bind-only write is the whole effect when there is no action; a rejected key surfaces as a diagnostic.
      const accepted = ctx.setState(bound.bindKey, toState !== undefined ? toState(next) : next)
      if (!accepted) setBindWriteRejected(true)
    }
    if (action === undefined) {
      // No action: bind-only write is the whole effect.
      return
    }
    if (changed) setOptimistic(next)
    const dispatch = (): void => {
      ctx.runAction(action, buildScope(next), pendingKey)
    }
    if (ctx.runActionAsync !== undefined) {
      void ctx.runActionAsync(action, buildScope(next), pendingKey)
        .then((outcome: SpecActionOutcome) => {
          if (!mountedRef.current) return
          if (outcome.ok) {
            setOptimistic(undefined)
          } else {
            setOptimistic(undefined)
            setError(options.formatError !== undefined ? options.formatError(outcome.error) : outcome.error)
            if (bound.bindKey !== undefined && ctx.setState !== undefined) ctx.setState(bound.bindKey, bound.value)
          }
        })
      return
    }
    dispatch()
  }, [readOnly, pending, areEqual, bound.value, bound.bindKey, ctx, pendingKey, options])

  const retryWith = useCallback((current: T, action: unknown, buildScope: (value: T) => EvalScope) => {
    if (readOnly || pending) return
    setError(undefined)
    ctx.clearActionError?.(pendingKey)
    if (ctx.runActionAsync !== undefined) {
      void ctx.runActionAsync(action, buildScope(current), pendingKey).then((outcome: SpecActionOutcome) => {
        if (!mountedRef.current) return
        if (!outcome.ok) setError(options.formatError !== undefined ? options.formatError(outcome.error) : outcome.error)
        else setOptimistic(undefined)
      })
      return
    }
    ctx.runAction(action, buildScope(current), pendingKey)
  }, [readOnly, pending, ctx, pendingKey, options])

  const retry = useCallback(() => {
    const last = lastAttemptRef.current
    if (last === undefined || readOnly || pending) return
    setError(undefined)
    ctx.clearActionError?.(pendingKey)
    if (ctx.runActionAsync !== undefined) {
      void ctx.runActionAsync(last.action, last.scope, pendingKey).then((outcome: SpecActionOutcome) => {
        if (!mountedRef.current) return
        if (!outcome.ok) setError(options.formatError !== undefined ? options.formatError(outcome.error) : outcome.error)
        else setOptimistic(undefined)
      })
      return
    }
    ctx.runAction(last.action, last.scope, pendingKey)
  }, [readOnly, pending, ctx, pendingKey, options])

  const clearError = useCallback(() => { setError(undefined); ctx.clearActionError?.(pendingKey) }, [ctx, pendingKey])
  const externalError = ctx.actionError?.(pendingKey)
  return {
    committed: bound.value,
    shown,
    pending,
    error: error ?? externalError,
    readOnly,
    bindKey: bound.bindKey,
    bindError: bound.error ?? (bindWriteRejected ? `bind "${bound.bindKey ?? ''}" was rejected by the runtime` : undefined),
    commit,
    retry,
    retryWith,
    clearError,
  }
}

export const strictEqualValues = STRICT_EQUAL

/** Evaluate the universal `visible` prop using the shared evaluator. */
/**
 * Universal `visible` gate. Path/binding strings resolve through the shared evaluator; condition objects
 * (`{op:'eq',...}`, `{and|or|not}`) go through the shared `evaluateCondition` so `visible` and `validate_spec`
 * agree on the same predicate semantics. A predicate that **throws** is returned as an error so the caller
 * degrades the node to a local diagnostic (#176): it must neither be shown (it may be an action meant to be
 * hidden) nor silently dropped without a reason. Diagnostics are rendered in place, never `notify`-ed, so a
 * failing predicate cannot fan out repeated notifications on every render.
 */
export function useVisibleResult(node: { props: Record<string, unknown> }, ctx: ControlContext): VisibleResult {
  return evalVisibleProp(
    node.props['visible'], ctx.scope,
    (expr, scope) => evaluateSpecValue(expr, scope),
    (expr, scope) => evaluateCondition(expr as Parameters<typeof evaluateCondition>[0], scope),
  )
}

/** Boolean form for callers that only need the gate (a failed predicate hides the node; see `useVisibleResult`). */
export function useVisible(node: { props: Record<string, unknown> }, ctx: ControlContext): boolean {
  return useVisibleResult(node, ctx).visible
}

export const readOnlyReason = (ctx: ControlContext): string => jrTr(ctx.locale, 'Read-only preview: actions are disabled.', '只读预览：已禁用动作提交。')
export const CONTROL_COPY = JR_COPY
