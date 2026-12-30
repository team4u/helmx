import { randomUUID } from 'node:crypto'
import {
  assertJsonSafe, assertSchemaCompilable, CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, isPlainObject, matchesConversationScope, s,
  type ConversationActionGuardCapability, type HelmxPluginContext, type Infer, type PluginActionContext, type ActionPin, type ResourceDelegation, type ResourceRef,
} from '@helmx/protocol'
import { isBlacklistedExternalMcpAction } from '../external-mcp-allowlist.js'
import { deferredTask, watchTask } from '../task-lifetime.js'
import { canAccess } from '../resource-access.js'
import { assertInstance, guard, receiptResource } from './access.js'
import { cid } from './contracts.js'
import { keyOf } from './message-store.js'
import { caller, memberId, topLevel } from './member.js'

export const EFFECT_CAPABILITY_ID = 'helmx.effect'
type Receipt = { askId: string; receiptId: string }
/** Opt in one public action. Share its authorization and implementation, preserving the original caller. */
export interface EffectProvider {
  actionId: string
  target(input: Record<string, unknown>, context: PluginActionContext): string
  execute(askId: string, input: Record<string, unknown>, context: PluginActionContext): Promise<Receipt | undefined>
  lookup(askId: string, context: PluginActionContext): Promise<Receipt | undefined>
}

const key = { conversationId: s.optional(cid) }
const name = s.string({ pattern: /\S/, maxLength: 128 })
const operation = { requestId: name, pluginId: name, actionId: name }
const request = s.object({ ...key, ...operation, input: s.anyObject() })
const query = s.object(key)
const lookup = s.object({ ...key, askId: name })
const view = s.object({
  ...operation, conversationId: cid, approvalConversationId: cid, askId: name, target: s.string(),
  status: s.enum(['pending', 'declined', 'superseded', 'uncertain', 'confirmed']), receiptId: s.optional(s.string()),
  issue: s.optional(s.enum(['provider_error', 'invalid_receipt'])),
})
type Effect = Infer<typeof view>
type RecordRow = Effect & {
  fingerprint: string; aliases?: string[]; delegation: ResourceDelegation
  binding?: { pin: ActionPin; resources: readonly ResourceRef[]; target: string }
}
const effectId = (row: Pick<Effect, 'conversationId' | 'requestId'>) => `${row.conversationId}:${keyOf(row.requestId)}`
const busy = () => new HelmxError('effect_pending', 'Resolve the original approval or check its receipt before another submission.', 409)

function member(id: number | undefined, context: PluginActionContext) {
  // A scoped token's grant for this action says nothing about the provider's action.
  if (context.callerPrincipal) throw new HelmxError('forbidden', 'Scoped callers cannot delegate effects', 403)
  const participant = memberId(id, context)
  // Approvals and provider guards must follow the actual caller, even when another conversation holds the receipt.
  const actor = caller(context.conversationId ?? participant, context)
  return { participant, context: { ...context, conversationId: actor } }
}

function provider(ctx: HelmxPluginContext, { pluginId, actionId }: Pick<Effect, 'pluginId' | 'actionId'>,
  context: PluginActionContext & { conversationId: number }, input?: Record<string, unknown>) {
  const { conversationId } = context
  const action = ctx.host.listActions().find(a => a.pluginId === pluginId && a.id === actionId)
  const matches = ctx.consume<EffectProvider>(EFFECT_CAPABILITY_ID).filter(p => p.pluginId === pluginId && p.impl.actionId === actionId)
  const impl = matches[0]?.impl
  if (pluginId.startsWith('core:') || pluginId === ctx.pluginId || isBlacklistedExternalMcpAction(pluginId, actionId)
    || action?.visibility !== 'public' || action.readOnly || matches.length !== 1 || !impl
    || typeof impl.execute !== 'function' || typeof impl.target !== 'function' || typeof impl.lookup !== 'function') {
    throw new HelmxError('effect_unavailable', 'A single active provider for this public write action is required', 409)
  }
  assertSchemaCompilable(action.inputSchema, node => {
    const meta = node['x-helmx']
    if (node['writeOnly'] || node['format'] === 'password' || isPlainObject(meta) && meta['secret']) {
      throw new HelmxError('forbidden', 'Secret inputs cannot be approved as effects', 403)
    }
  })
  const conversation = topLevel(ctx, conversationId)
  const prepared = input && ctx.host.prepareAction(pluginId, actionId, input, context)
  if (!input && !matchesConversationScope(action.scope, conversation)) {
    throw new HelmxError('conversation_scope_violation', 'Action outside this conversation scope', 403)
  }
  // prepareAction applies plugin guards. The model surface can have stricter rules.
  for (const guard of ctx.consume<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)) {
    const target = { conversationId, pluginId, actionId, idempotent: action.idempotent === true }
    guard.impl.assertActionAllowed({ ...target, surface: 'run_action' })
    if (!input) guard.impl.assertActionAllowed({ ...target, surface: 'plugin' })
    // The wrapper remains a write even when the target supports idempotent submissions.
    guard.impl.assertActionAllowed({ conversationId, pluginId: ctx.pluginId, actionId: input ? 'effect' : 'effect_check', idempotent: false, surface: 'run_action' })
  }
  const binding = prepared?.resources && prepared.target && action.contract
    ? { pin: action.contract, resources: prepared.resources, target: prepared.target } : undefined
  return { impl, binding }
}

async function approve(ctx: HelmxPluginContext, row: Effect, description: string, context: PluginActionContext & { conversationId: number }) {
  const { host } = ctx
  const { askId: id, pluginId, actionId } = row
  const { conversationId, signal } = context
  const failed = deferredTask<never>()
  const cancel = () => void host.cancelAsk(id, 'superseded').catch(error => {
    if (!(error instanceof HelmxError && ['not_found', 'ask_already_settled'].includes(error.code))) failed.reject(error)
  })
  using watch = watchTask({ signal, onAbort: cancel })
  // Abort can race publication while createAsk is still waiting for admission.
  watch.defer(host.onEvent('ask.upsert', ({ ask }) => { if (ask.id === id && signal?.aborted) cancel() }))
  signal?.throwIfAborted()
  return await Promise.race([host.createAsk({
    id, conversationId, ownerPluginId: ctx.pluginId, kind: 'approval', cancelOnRestart: true,
    expectedStateSeq: topLevel(ctx, conversationId).stateChangeSeq,
    title: { en: `Execute ${pluginId}.${actionId}?`, 'zh-CN': `执行 ${pluginId}.${actionId}？` },
    description, inputSchema: s.object({}), decisions: [
      { value: 'approve', label: { en: 'Approve once', 'zh-CN': '批准本次操作' }, validateAnswers: true },
      { value: 'decline', label: { en: 'Do not execute', 'zh-CN': '不执行' }, validateAnswers: false },
    ],
  }), failed.promise])
}

export function registerEffects(ctx: HelmxPluginContext) {
  const { host } = ctx
  const records = ctx.sessionDoc<RecordRow[]>('effects', [])
  type Approval = { controller: AbortController; done: Promise<void>; askId: string }
  const active = new Map<number, Approval | 'executing' | 'lookup'>()

  function project({ fingerprint: _, aliases: _aliases, delegation, binding, ...row }: RecordRow): Effect {
    assertInstance(ctx, 'effect', effectId(row), 'read')
    guard(ctx, [row.conversationId, 'read'], [row.approvalConversationId, 'read'])
    if (binding) host.assertReceiptAccess(binding.pin, binding.resources, binding.target, undefined, delegation)
    return row
  }
  function rows(id: number) {
    topLevel(ctx, id)
    return records.get(id)
  }
  function find(id: number, askId: string) {
    const row = rows(id).find(r => r.askId === askId)
    if (!row) throw new HelmxError('not_found', 'Unknown effect', 404)
    return row
  }
  const identify = (input: Infer<typeof lookup>, context: PluginActionContext) => effectId(find(member(input.conversationId, context).participant, input.askId))
  function readReceipt(id: string) {
    const conversationId = Number(id.split(':', 1)[0])
    const row = rows(conversationId).find(item => effectId(item) === id || item.aliases?.some(requestId => effectId({ conversationId, requestId }) === id))
    if (!row) throw new HelmxError('resource_changed', 'Effect receipt is missing', 409)
    project(row)
  }
  function safe(text: string) {
    if (host.redact(text) !== text) throw new HelmxError('validation_error', 'Effects must not contain registered secrets', 400)
    return text
  }
  async function save(row: RecordRow) {
    records.update(row.conversationId, current => [...current.filter(r => r.askId !== row.askId), row])
    await records.flush()
  }

  async function settle(row: RecordRow, run: () => Promise<Receipt | undefined>) {
    let receipt: Receipt | undefined
    try { receipt = await run() }
    catch (error) {
      if (error instanceof HelmxError && error.code === 'resource_forbidden') throw error
      // A write may have succeeded before the connection failed.
      return { ...project(row), issue: 'provider_error' as const }
    }
    if (receipt === undefined) return project(row)
    if (receipt?.askId !== row.askId || typeof receipt.receiptId !== 'string' || !receipt.receiptId.trim()
      || receipt.receiptId.length > 256 || host.redact(receipt.receiptId) !== receipt.receiptId) {
      return { ...project(row), issue: 'invalid_receipt' as const }
    }
    const confirmed = { ...row, status: 'confirmed' as const, receiptId: receipt.receiptId }
    try { await save(confirmed) }
    catch (error) {
      // Keep the interlock even if the durable receipt cannot be saved.
      await save(row)
      throw error
    }
    return project(confirmed)
  }

  ctx.action<Infer<typeof request>, Effect>({
    resource: receiptResource<Infer<typeof request>>(ctx, 'effect', 'write', (input, context) => effectId({ conversationId: member(input.conversationId, context).participant, requestId: input.requestId }), readReceipt),
    id: 'effect', exposeToPrompt: false, inputSchema: request, outputSchema: view,
    description: 'Request one-time approval in the calling conversation for an opted-in public write action. conversationId selects the receipt history. Include the exact target in input. Reuse requestId on replay. For uncertain results use effect_check only.',
    async handler(raw, callerContext) {
      const { participant: id, context } = member(raw.conversationId, callerContext)
      const access = guard(ctx, [id, 'write'], [context.conversationId, 'write'])
      const { requestId, pluginId, actionId } = raw
      safe(requestId)
      const input = assertJsonSafe(raw.input, { requirePlainObject: true, redact: safe, maxNodes: 2048, maxDepth: 16, maxStringUnits: 16000 })
      const json = JSON.stringify(input, (_, v) => isPlainObject(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
      const fingerprint = keyOf(pluginId, actionId, json)
      const history = rows(id)
      const previous = history.find(r => r.requestId === requestId || r.aliases?.includes(requestId))
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HelmxError('request_id_conflict', 'Changed effects require a new request and approval', 409)
        // A concurrent retry can see the alias before its first flush has finished.
        if (previous.requestId !== requestId) await records.flush()
        return project(previous)
      }
      if (active.has(id) || history.some(r => r.status === 'uncertain' || r.status === 'pending')) throw busy()
      const controller = new AbortController()
      const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal
      const check = () => {
        signal.throwIfAborted()
        if (host.isClosing) throw new HelmxError('effect_unavailable', 'Host is closing', 409)
        if (id !== context.conversationId) topLevel(ctx, id)
        access()
        assertInstance(ctx, 'effect', effectId({ conversationId: id, requestId }), 'write')
        const { impl, binding } = provider(ctx, { pluginId, actionId }, context, input)
        const target = impl.target(structuredClone(input), { ...context })
        if (typeof target !== 'string' || !target.trim() || target.length > 512) throw new HelmxError('validation_error', 'Missing or invalid effect target', 400)
        const description = safe(JSON.stringify({ target, input, conversationId: id, requestId, pluginId, actionId }, null, 2))
        return { impl, binding, execute: impl.execute, target: safe(target), description }
      }
      const original = check()
      const sent = history.find(r => r.fingerprint === fingerprint && r.target === original.target && r.status === 'confirmed')
      if (sent) {
        // Pin the new ID to this receipt before a later account change can resolve a different target.
        project(sent)
        await save({ ...sent, aliases: [...(sent.aliases ?? []), requestId] })
        return project(sent)
      }
      const row: RecordRow = {
        delegation: host.captureDelegation(), ...(original.binding && { binding: original.binding }),
        conversationId: id, approvalConversationId: context.conversationId, requestId, pluginId, actionId,
        target: original.target, fingerprint, askId: randomUUID(), status: 'pending',
      }
      const done = deferredTask<void>()
      active.set(id, { controller, done: done.promise, askId: row.askId })
      try {
        try {
          await save(row)
          access()
          const answer = await approve(ctx, row, original.description, { ...context, signal })
          if (answer.id !== row.askId || answer.status !== 'answered' || answer.decision !== 'approve') {
            row.status = answer.status === 'answered' && answer.decision === 'decline' ? 'declined' : 'superseded'
            await save(row)
            return project(row)
          }
          // After this flush a restart may only look up the receipt, never execute again.
          row.status = 'uncertain'
          await save(row)
          const current = check()
          if (current.binding?.target !== original.binding?.target || current.impl !== original.impl || current.execute !== original.execute || current.description !== original.description) {
            throw new HelmxError('effect_changed', 'Effect target or provider changed. Request approval again.', 409)
          }
        } catch (error) {
          await save({ ...row, status: 'superseded' })
          throw error
        }
        active.set(id, 'executing')
        return await settle(row, () => original.impl.execute(row.askId, input, context))
      } finally {
        done.resolve()
        active.delete(id)
      }
    },
  })
  ctx.action<Infer<typeof query>, { items: Effect[] }>({
    id: 'effects', exposeToPrompt: false, inputSchema: query, outputSchema: s.object({ items: s.array(view) }), idempotent: true, readOnly: true,
    description: 'List one conversation’s effect requests, approval IDs and receipts without contacting providers.',
    handler({ conversationId }, context) { return { items: rows(member(conversationId, context).participant).filter(row => canAccess(() => project(row))).map(project) } },
  })
  ctx.action<Infer<typeof lookup>, Effect>({
    resource: receiptResource(ctx, 'effect', 'control', identify, readReceipt),
    id: 'effect_cancel', exposeToPrompt: false, inputSchema: lookup, outputSchema: view,
    description: 'Revoke a pending approval by its exact askId. Cannot undo a submitted effect or clear an uncertain result.',
    async handler({ conversationId, askId }, context) {
      const { participant: id } = member(conversationId, context)
      const row = find(id, askId)
      guard(ctx, [id, 'control'], [row.approvalConversationId, 'control'])
      project(row)
      const approval = active.get(id)
      if (typeof approval === 'object' && approval.askId === askId) {
        approval.controller.abort()
        await approval.done
        return project(find(id, askId))
      }
      if (row.status === 'uncertain' || row.status === 'confirmed') throw new HelmxError('effect_submitted', 'This effect cannot be revoked', 409)
      return project(row)
    },
  })
  ctx.action<Infer<typeof lookup>, Effect>({
    resource: receiptResource(ctx, 'effect', 'write', identify, readReceipt),
    id: 'effect_check', exposeToPrompt: false, inputSchema: lookup, outputSchema: view,
    description: 'Check an uncertain effect by original approval ID. Only a matching provider receipt settles uncertainty. Never sends again.',
    async handler({ conversationId, askId }, callerContext) {
      const { participant: id, context } = member(conversationId, callerContext)
      const row = find(id, askId)
      if (row.status !== 'uncertain') return project(row)
      if (active.has(id)) throw busy()
      context.signal?.throwIfAborted()
      host.guardConversationAccess(id, 'write')
      project(row)
      const { impl } = provider(ctx, row, context)
      active.set(id, 'lookup')
      try { return await host.withDelegation(row.delegation, () => settle(row, () => impl.lookup(askId, context))) }
      finally { active.delete(id) }
    },
  })

  let unsubscribe: () => void
  ctx.service({
    id: 'effects',
    start() {
      unsubscribe = host.onEvent('conversation.deleted', ({ conversationId }) => {
        const approval = active.get(conversationId)
        if (typeof approval === 'object') approval.controller.abort()
      })
    },
    stop() { unsubscribe?.() },
    async prepare() {
      for (const id of records.listConversationIds()) {
        const history = records.get(id)
        // cancelOnRestart supersedes the original AskDoc. Its answer is never reusable.
        if (history.some(r => r.status === 'pending')) {
          records.set(id, history.map(r => r.status === 'pending' ? { ...r, status: 'superseded' } : r))
        }
      }
      await records.flush()
    },
    liveTasks: () => [...active.keys()].map(id => `effect:${id}`),
  })
}
