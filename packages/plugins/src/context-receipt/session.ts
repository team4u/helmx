import type { HelmxPluginContext, MaybePromise, PluginActionContext } from '@helmx/protocol'
import type { ActionFields } from '../tiers/actions.js'
import { asConversationEntryEvent, asDeletedConversationId, ignoreConversationNotFound, resolveTargetConversationId } from '../shared-helpers.js'
import { CONTEXT_INVALIDATION_ENTRY_KINDS } from './session-contracts.js'

/** Conversation actions reject conflicting targets. Mentions deliberately uses different precedence. */
export function sessionAction<I extends { conversationId?: number }, O>(
  ctx: HelmxPluginContext,
  spec: ActionFields<I, O>,
  run: (id: number, input: I, context: PluginActionContext) => MaybePromise<O>,
) {
  ctx.action<I, O>({
    ...spec, exposeToPrompt: false,
    handler: (input, context) => run(resolveTargetConversationId(input.conversationId, context), input, context),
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
  const remove = (id: number) => {
    lifecycle.forget(id)
    ignoreConversationNotFound(() => doc.delete(id))
  }
  on('conversation.entry', raw => {
    const entry = asConversationEntryEvent(raw)
    if (!entry) return
    if (CONTEXT_INVALIDATION_ENTRY_KINDS.has(entry.kind)) lifecycle.boundary(entry.conversationId, entry.kind)
    else if (entry.kind === 'pi.assistant') lifecycle.assistant?.(raw)
  })
  on('conversation.deleted', raw => {
    const id = asDeletedConversationId(raw)
    if (id !== undefined) remove(id)
  })
  ctx.service({
    id: lifecycle.id,
    start: () => { active = true },
    stop: () => { active = false; lifecycle.clear() },
  })
  return {
    on, remove, get active() { return active },
    read: (id: number) => ignoreConversationNotFound(() => doc.get(id)),
    write: (id: number, value: T | null) => ignoreConversationNotFound(() => { doc.set(id, value); return true }),
  }
}
