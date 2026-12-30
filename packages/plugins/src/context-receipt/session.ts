import { HelmxError, type HelmxHostApi, type HelmxPluginContext, type MaybePromise, type PluginActionContext, type ResourceTick } from '@helmx/protocol'
import type { ActionFields } from '../tiers/actions.js'
import { asConversationEntryEvent, asDeletedConversationId, ignoreConversationNotFound, resolveConversationTarget } from '../shared-helpers.js'
import { CONTEXT_INVALIDATION_ENTRY_KINDS } from './session-contracts.js'

export function guardSession(host: HelmxHostApi, id: number, ...ticks: ResourceTick[]) {
  const guards = ticks.map(tick => host.guardConversationAccess(id, tick))
  return () => { for (const check of guards) check() }
}

// Only host events identify a source agent. An explicit action target never replaces its caller.
export function withSessionSource<T>(host: HelmxHostApi, id: number, run: () => T): T {
  const caller = host.captureDelegation()
  return host.withDelegation({ ...caller, subjects: [...caller.subjects, `agent:${id}`], conversationId: caller.conversationId ?? id }, run)
}

export function sessionAccessLost(error: unknown) {
  return error instanceof HelmxError && ['resource_forbidden', 'project_membership_conflict', 'not_found'].includes(error.code)
}

export function sessionAction<I extends { conversationId?: number }, O>(
  ctx: HelmxPluginContext,
  spec: ActionFields<I, O> & { ticks?: readonly ResourceTick[] },
  run: (id: number, input: I, context: PluginActionContext, check: () => void) => MaybePromise<O>,
) {
  const { ticks = [], ...action } = spec
  ctx.action<I, O>({
    ...action, exposeToPrompt: false,
    handler: (input, context) => ctx.host.withDelegation(ctx.host.captureDelegation(), async () => {
      const id = resolveConversationTarget(input.conversationId, context)
      const check = guardSession(ctx.host, id, 'read', ...ticks)
      const result = await run(id, input, context, check)
      check()
      return result
    }),
  })
}

/** Each plugin owns its lifecycle and its own transient session documents. */
export function sessionTelemetry<T>(ctx: HelmxPluginContext, name: string, lifecycle: {
  id: string
  forget(id: number): void
  clear(): void
  boundary(id: number, kind: string): void
  assistant?(raw: unknown): void
}) {
  const doc = ctx.sessionDoc<T | null>(name, null, { public: true, durable: false })
  let active = true
  const on = (event: string, handle: (raw: unknown) => void) => ctx.host.onEvent(event, raw => { if (active) handle(raw) })
  const observe = (id: number, handle: (check: () => void) => void, recheck?: () => void) => {
    if (!active) return
    try {
      if (recheck) {
        recheck()
        handle(recheck)
      } else {
        withSessionSource(ctx.host, id, () => handle(guardSession(ctx.host, id, 'read', 'write')))
      }
    } catch (error) {
      if (!sessionAccessLost(error)) throw error
      lifecycle.forget(id)
    }
  }
  const remove = (id: number) => {
    lifecycle.forget(id)
    ignoreConversationNotFound(() => doc.delete(id))
  }
  on('conversation.entry', raw => {
    const entry = asConversationEntryEvent(raw)
    if (!entry) return
    const { conversationId, kind } = entry
    if (CONTEXT_INVALIDATION_ENTRY_KINDS.has(kind)) observe(conversationId, () => lifecycle.boundary(conversationId, kind))
    else if (kind === 'pi.assistant' && lifecycle.assistant) observe(conversationId, () => lifecycle.assistant?.(raw))
  })
  on('conversation.deleted', raw => {
    const id = asDeletedConversationId(raw)
    // The host already removes transient session documents on deletion.
    if (id !== undefined) lifecycle.forget(id)
  })
  ctx.service({
    id: lifecycle.id,
    start: () => { active = true },
    stop: () => { active = false; lifecycle.clear() },
  })
  return {
    on, observe, remove,
    read: (id: number) => ignoreConversationNotFound(() => doc.get(id)),
    write: (id: number, value: T | null) => ignoreConversationNotFound(() => { doc.set(id, value); return true }),
  }
}
