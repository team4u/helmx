import { useMemo, useRef, useSyncExternalStore } from 'react'
import type { UiNoticeLevel } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect, useKeepAliveCleanup } from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { CardProgram } from './use-card-program.ts'
import { checkTree } from '../program.js'
import type { EvalScope } from './primitive-context.ts'
import { cardTr } from './copy.ts'
import { actionDiagnostic } from './shell-feedback.ts'
import { executeAction } from './spec-action.ts'
import { pickPinnableParams } from './workspace/pinned-model.ts'

export type StateMap = Readonly<Record<string, unknown>>

export class SequenceGate {
  private next = 1
  private readonly latest = new Map<string, number>()

  issue(): number {
    return this.next++
  }

  /** Returns true when `seq` is the newest for `slot` and should be applied. */
  claim(slot: string, seq: number): boolean {
    const current = this.latest.get(slot)
    if (current !== undefined && seq < current) return false
    this.latest.set(slot, seq)
    return true
  }
}

type Failure = { key: string; message: string; diagnostic: string }
type Status = { pending: true } | { timer: ReturnType<typeof setTimeout> } | Failure
const idle = () => () => {}
const empty = () => undefined

/** One lifetime per prepared program, including its drafts and in-flight gestures. */
function session() {
  const status = new Map<string, Status>()
  const listeners = new Set<() => void>()
  let version = 0
  let failure: Failure | undefined
  let notice: { message: string; tone: UiNoticeLevel } | undefined
  const changed = () => {
    version++
    for (const listener of listeners) listener()
  }
  function set(key: string, next?: Status) {
    const old = status.get(key)
    if (old === next) return
    if (old && 'timer' in old) clearTimeout(old.timer)
    if (next && 'diagnostic' in next) failure = next
    else if (failure?.key === key) failure = undefined
    if (next) status.set(key, next)
    else status.delete(key)
    changed()
  }
  return {
    gate: new SequenceGate(), set, active: false, blocked: true,
    notify(message: string, tone: UiNoticeLevel) {
      notice = { message, tone }
      changed()
    },
    get notice() { return notice },
    isPending: (key: string) => 'pending' in (status.get(key) ?? {}),
    isSucceeded: (key: string) => 'timer' in (status.get(key) ?? {}),
    actionError(key: string) {
      const item = status.get(key)
      return item && 'message' in item ? item.message : undefined
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    snapshot: () => version,
    get failure() { return failure },
    dispose() {
      this.active = false
      for (const item of status.values()) if ('timer' in item) clearTimeout(item.timer)
    },
  }
}

export function useCardRuntime(result: CardProgram, options: {
  conversationId?: number
  readOnlyPreview?: boolean
  inline?: boolean
  initialState?: StateMap
  onStateChange?: (state: StateMap) => void
}) {
  const host = usePluginContext()
  const locale = usePluginLocale()
  const { catalog, ready: program } = result
  const { conversationId, inline, initialState, onStateChange } = options
  const store = program?.view.store
  const snapshot = useSyncExternalStore(store?.subscribe ?? idle, store?.getSnapshot ?? empty, store?.getSnapshot ?? empty)
  const frame = useMemo(() => {
    if (!program || result.waiting || result.paramError) return {}
    if (snapshot === program.initial) return { root: program.root }
    try {
      const root = program.render()
      checkTree(root, program.view.store, program.defaults, catalog)
      return { root }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }, [result, program, snapshot, catalog])
  const readOnly = !!(program?.view.isStreaming || options.readOnlyPreview)
  const run = useMemo(() => session(), [program])
  const { gate, set, isPending, isSucceeded, actionError } = run
  useSyncExternalStore(run.subscribe, run.snapshot, run.snapshot)
  const current = useRef(run)
  useIsomorphicLayoutEffect(() => {
    if (current.current !== run) current.current.dispose()
    current.current = run
    run.active = true
    run.blocked = readOnly || !frame.root
  }, [run, readOnly, frame.root])
  useKeepAliveCleanup(() => current.current.dispose())
  const allowed = () => run.active && !run.blocked
  const notify = inline ? run.notify : (message: string, tone: UiNoticeLevel) => host.notify(message, tone)

  // Only deliberate control edits may become pinned parameters. Result slots, @Set, forms and secrets never report state.
  const edits = useMemo(() => ({
    values: Object.fromEntries([...(program?.bindKeys ?? [])].map(key => [key, program?.get(key)])),
    saved: program ? pickPinnableParams(initialState, program.bindKeys) : {},
  }), [program, initialState])
  function beginEdit(key: string, value: unknown) {
    if (!program || !allowed()) return false
    const { write: commit, bindKeys } = program
    const previous = program.get(key)
    const saved = edits.values[key]
    const version = gate.issue()
    function write(next: unknown, param: unknown) {
      try {
        commit(key, next)
        gate.claim(`$${key}`, version)
        set('edit')
      } catch (error) {
        set('edit', { key: 'edit', message: String(error), diagnostic: 'state_write_failed' })
        return false
      }
      if (bindKeys.has(key)) {
        edits.values[key] = param
        // Saved keys keep their priority within the parameter count limit.
        const params = pickPinnableParams(edits.values, bindKeys)
        edits.saved = initialState ? pickPinnableParams({ ...initialState, ...params }, bindKeys) : params
        onStateChange?.(params)
      }
      return true
    }
    if (!write(value, value)) return false
    return () => {
      if (run.active && gate.claim(`$${key}`, version)) write(previous, saved)
    }
  }
  async function dispatch(raw: unknown, scope: EvalScope, key: string, feedback?: 'inline', rollback?: () => void) {
    if (!program || !allowed() || isPending(key)) return rollback?.()
    set(key, { pending: true })
    try {
      await executeAction(raw, scope, program, host, catalog, conversationId, locale, gate, allowed)
      if (run.active) set(key, { timer: setTimeout(() => set(key), 1500) })
    } catch (error) {
      if (!run.active) return
      const message = scope.$secret === true ? cardTr(locale, 'Secret submission failed', '机密提交失败')
        : error instanceof Error ? error.message : String(error)
      set(key, { key, message, diagnostic: actionDiagnostic(raw, error) })
      if (!feedback) notify(message, 'error')
      rollback?.()
    }
  }
  const refresh = frame.root?.props.refresh
  return {
    ...frame, notice: run.notice, failed: run.failure, edits, refreshing: isPending('refresh'),
    refresh: refresh && !readOnly ? () => dispatch(refresh, {}, 'refresh', 'inline') : undefined,
    controls: {
      locale, readOnly, catalog, notify, beginEdit, getState: program?.get, runAction: dispatch, isPending,
      setState: (key: string, value: unknown) => beginEdit(key, value) !== false,
      isSucceeded, actionError,
      clearActionError: (key: string) => { if (!isPending(key)) set(key) },
    },
  }
}
