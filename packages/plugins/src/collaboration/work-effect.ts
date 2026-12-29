import { randomUUID } from 'node:crypto'
import {
  assertJsonSafe, assertSchemaCompilable, CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, isPlainObject, matchesConversationScope, s,
  type ConversationActionGuardCapability, type HelmxPluginContext, type Infer, type PluginActionContext,
} from '@helmx/protocol'
import { isBlacklistedExternalMcpAction } from '../external-mcp-allowlist.js'
import { asDeletedConversationId, getConversationOrUndefined } from '../shared-helpers.js'
import { deferredTask, watchTask } from '../task-lifetime.js'
import { cid } from './contracts.js'
import { entries, keyOf } from './work-ledger.js'
import { caller, memberId, topLevel } from './member.js'

export const WORK_EFFECT_CAPABILITY_ID = 'helmx.work-effect'
type Receipt = { askId: string; receiptId: string }
/** Opt in one public action. Share its authorization and implementation, preserving the original caller. */
export interface WorkEffectProvider {
  actionId: string
  target(input: Record<string, unknown>, context: PluginActionContext): string
  execute(askId: string, input: Record<string, unknown>, context: PluginActionContext): Promise<Receipt | undefined>
  lookup(askId: string, context: PluginActionContext): Promise<Receipt | undefined>
}

const key = { workId: s.string({ pattern: '^[a-f0-9]{32}$' }), conversationId: s.optional(cid) }
const name = s.string({ pattern: /\S/, maxLength: 128 })
const operation = { requestId: name, pluginId: name, actionId: name }
const request = s.object({ ...key, ...operation, expectedRevision: cid, input: s.anyObject() })
const query = s.object(key)
const lookup = s.object({ ...key, askId: name })
const view = s.object({
  ...operation, workId: key.workId, revision: cid, askId: name, target: s.string(),
  status: s.enum(['pending', 'declined', 'superseded', 'uncertain', 'confirmed']), receiptId: s.optional(s.string()),
  issue: s.optional(s.enum(['provider_error', 'invalid_receipt'])),
})
type Effect = Infer<typeof view>
type RecordRow = Effect & { fingerprint: string }
const project = ({ fingerprint: _, ...effect }: RecordRow): Effect => effect
const busy = () => new HelmxError('work_effect_pending', 'Resolve the original approval or check its receipt before another submission.', 409)

function member(id: number | undefined, context: PluginActionContext) {
  // A scoped token's grant for this action says nothing about the provider's action.
  if (context.callerPrincipal) throw new HelmxError('forbidden', 'Scoped callers cannot delegate work effects', 403)
  const participant = memberId(id, context)
  // Approvals and provider guards must follow the actual caller, even for another worker's ledger.
  const actor = caller(context.conversationId ?? participant, context)
  return { participant, context: { ...context, conversationId: actor } }
}

function provider(ctx: HelmxPluginContext, { pluginId, actionId }: Pick<Effect, 'pluginId' | 'actionId'>,
  context: PluginActionContext & { conversationId: number }, input?: Record<string, unknown>) {
  const { conversationId } = context
  const action = ctx.host.listActions().find(a => a.pluginId === pluginId && a.id === actionId)
  const matches = ctx.consume<WorkEffectProvider>(WORK_EFFECT_CAPABILITY_ID).filter(p => p.pluginId === pluginId && p.impl.actionId === actionId)
  const impl = matches[0]?.impl
  if (pluginId.startsWith('core:') || pluginId === ctx.pluginId || isBlacklistedExternalMcpAction(pluginId, actionId)
    || action?.visibility !== 'public' || action.readOnly || matches.length !== 1 || !impl
    || typeof impl.execute !== 'function' || typeof impl.target !== 'function' || typeof impl.lookup !== 'function') {
    throw new HelmxError('work_effect_unavailable', 'A single active provider for this public write action is required', 409)
  }
  assertSchemaCompilable(action.inputSchema, node => {
    const meta = node['x-helmx']
    if (node['writeOnly'] || node['format'] === 'password' || isPlainObject(meta) && meta['secret']) {
      throw new HelmxError('forbidden', 'Secret inputs cannot be approved as work effects', 403)
    }
  })
  const conversation = topLevel(ctx, conversationId)
  if (input) ctx.host.prepareAction(pluginId, actionId, input, context)
  else if (!matchesConversationScope(action.scope, conversation)) {
    throw new HelmxError('conversation_scope_violation', 'Action outside this conversation scope', 403)
  }
  // prepareAction applies plugin guards. The model surface can have stricter rules.
  for (const guard of ctx.consume<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)) {
    const target = { conversationId, pluginId, actionId, idempotent: action.idempotent === true }
    guard.impl.assertActionAllowed({ ...target, surface: 'run_action' })
    if (!input) guard.impl.assertActionAllowed({ ...target, surface: 'plugin' })
    // The wrapper remains a write even when the target supports idempotent submissions.
    guard.impl.assertActionAllowed({ conversationId, pluginId: ctx.pluginId, actionId: input ? 'work_effect' : 'work_effect_check', idempotent: false, surface: 'run_action' })
  }
  return impl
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

export function registerWorkEffects(ctx: HelmxPluginContext, deps: {
  check(workId: string, revision: number, conversationId: number): void
  changed(workId: string): void
  delegatedWorker(workId: string): number | undefined
  canInspect(workId: string, participant: number): boolean
}) {
  const { host } = ctx
  const records = ctx.sessionDoc<RecordRow[]>('work-effects', [])
  // A delegation belongs to the work ledger. A worker's session docs disappear at deletion,
  // before the owner can verify a provider's receipt, even while this plugin is disabled.
  const delegated = ctx.kv<RecordRow>('dispatch-effects')
  const unresolved = new Map<string, number | null>()
  type Approval = { controller: AbortController; done: Promise<void>; askId: string }
  const active = new Map<string, Approval | 'executing' | 'lookup'>()
  function approval(workId: string) {
    const stage = active.get(workId)
    if (typeof stage === 'object') return stage
  }
  async function cancelPending(workId: string) {
    const pending = approval(workId)
    if (!pending) return
    pending.controller.abort()
    await pending.done
  }
  const uncertain = (workId: string) => unresolved.has(workId)
  function rows(participant: number, workId: string, submit = false) {
    topLevel(ctx, participant)
    const worker = deps.delegatedWorker(workId)
    if (worker === undefined) return records.get(participant).filter(r => r.workId === workId)
    if (worker !== participant && (submit || !deps.canInspect(workId, participant))) {
      throw new HelmxError('conversation_scope_violation', 'Select the worker or an eligible reviewer to inspect these receipts', 403)
    }
    return Array.from(entries(delegated, `${workId}:`), entry => entry.value)
  }
  function releaseTransferred(id: number) {
    const history = records.get(id)
    const remaining = history.filter(row => deps.delegatedWorker(row.workId) === undefined)
    if (remaining.length === history.length) return
    if (remaining.length) records.set(id, remaining)
    else records.delete(id)
  }
  async function handoff(workId: string, worker: number, commit: () => Promise<void>) {
    // Stage the request fingerprints before publishing the new owner in the same KV store.
    // No await here: an approval must not start between checking the interlock and committing.
    const history = records.get(worker).filter(row => row.workId === workId)
    for (const row of history) delegated.set(`${workId}:${row.askId}`, row)
    await commit()
    if (history.length && getConversationOrUndefined(host, worker)) {
      releaseTransferred(worker)
      await records.flush()
    }
  }
  async function prune(ids?: string[]) {
    // The work head decides which side of an interrupted handoff owns the receipts.
    if (!ids) {
      for (const id of records.listConversationIds()) releaseTransferred(id)
      await records.flush()
    }
    const stale = ids ?? [...new Set(Array.from(entries(delegated), entry => entry.value.workId))]
    for (const id of stale) {
      if (deps.delegatedWorker(id) !== undefined) continue
      for (const { key } of Array.from(entries(delegated, `${id}:`))) delegated.delete(key)
      if (unresolved.get(id) === null) unresolved.delete(id)
    }
    await delegated.flush()
  }
  function safe(text: string) {
    if (host.redact(text) !== text) throw new HelmxError('validation_error', 'Work effects must not contain registered secrets', 400)
    return text
  }
  async function save(id: number, row: RecordRow) {
    if (deps.delegatedWorker(row.workId) !== undefined) {
      delegated.set(`${row.workId}:${row.askId}`, row)
      return delegated.flush()
    }
    records.update(id, current => [...current.filter(r => r.askId !== row.askId), row])
    await records.flush()
  }

  async function settle(id: number, row: RecordRow, run: () => Promise<Receipt | undefined>) {
    let receipt: Receipt | undefined
    try { receipt = await run() }
    catch { return { ...project(row), issue: 'provider_error' as const } } // An exception can follow a successful write.
    if (receipt === undefined) return project(row)
    if (receipt?.askId !== row.askId || typeof receipt.receiptId !== 'string' || !receipt.receiptId.trim()
      || receipt.receiptId.length > 256 || host.redact(receipt.receiptId) !== receipt.receiptId) {
      return { ...project(row), issue: 'invalid_receipt' as const }
    }
    const confirmed = { ...row, status: 'confirmed' as const, receiptId: receipt.receiptId }
    try { await save(id, confirmed) }
    catch (error) {
      // A failed flush must not release the local interlock either.
      await save(id, row)
      throw error
    }
    unresolved.delete(row.workId)
    return project(confirmed)
  }

  ctx.action<Infer<typeof request>, Effect>({
    id: 'work_effect', exposeToPrompt: false, inputSchema: request, outputSchema: view,
    description: 'Select the worker with conversationId. Request AskDoc approval in the calling conversation and execute one opted-in public plugin action for this work revision. Include the exact target in input. Reuse requestId on replay. For uncertain results use work_effect_check only.',
    async handler(raw, callerContext) {
      const { participant: id, context } = member(raw.conversationId, callerContext)
      const controller = new AbortController()
      const signal = context.signal ? AbortSignal.any([context.signal,controller.signal]) : controller.signal
      const { workId, expectedRevision: revision, requestId, pluginId, actionId } = raw
      safe(requestId)
      const input = assertJsonSafe(raw.input, { requirePlainObject: true, redact: safe, maxNodes: 2048, maxDepth: 16, maxStringUnits: 16000 })
      const json = JSON.stringify(input, (_, v) => isPlainObject(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
      const fingerprint = keyOf(id, workId, revision, pluginId, actionId, json)
      const history = rows(id, workId, true)
      const previous = history.find(r => r.requestId === requestId)
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HelmxError('request_id_conflict', 'Changed effects require a new request and approval', 409)
        return project(previous)
      }
      if (active.has(workId) || uncertain(workId)) throw busy()
      const check = () => {
        signal?.throwIfAborted()
        if (host.isClosing) throw new HelmxError('work_effect_unavailable', 'Host is closing', 409)
        if (id !== context.conversationId) topLevel(ctx, id)
        deps.check(workId, revision, id)
        const impl = provider(ctx, { pluginId, actionId }, context, input)
        const target = impl.target(structuredClone(input), { ...context })
        if (typeof target !== 'string' || !target.trim() || target.length > 512) throw new HelmxError('validation_error', 'Missing or invalid effect target', 400)
        const description = safe(JSON.stringify({
          target, input, workId, revision, requestId, pluginId, actionId,
          ...(id !== context.conversationId && { workerConversationId: id }),
        }, null, 2))
        return { impl, target: safe(target), description }
      }
      const original = check()
      const sent = history.find(r => r.fingerprint === fingerprint && r.target === original.target && r.status === 'confirmed')
      if (sent) return project(sent)
      const row: RecordRow = { workId, revision, requestId, pluginId, actionId, target: original.target, fingerprint, askId: randomUUID(), status: 'pending' }
      const done = deferredTask<void>()
      active.set(workId, { controller, done: done.promise, askId: row.askId })
      try {
        try {
          await save(id, row)
          const answer = await approve(ctx, row, original.description, {...context,signal})
          if (answer.id !== row.askId || answer.status !== 'answered' || answer.decision !== 'approve') {
            row.status = answer.status === 'answered' && answer.decision === 'decline' ? 'declined' : 'superseded'
            await save(id, row)
            return project(row)
          }
          // From this durable boundary onward a restart can only look up the receipt.
          row.status = 'uncertain'
          await save(id, row)
          const current = check()
          if (current.impl !== original.impl || current.description !== original.description) {
            throw new HelmxError('work_effect_changed', 'Effect target or provider changed. Request approval again.', 409)
          }
        } catch (error) {
          await save(id, { ...row, status: 'superseded' })
          throw error
        }
        active.set(workId, 'executing')
        unresolved.set(workId, deps.delegatedWorker(workId) === undefined ? id : null)
        deps.changed(workId)
        return await settle(id, row, () => original.impl.execute(row.askId, input, context))
      } finally {
        done.resolve()
        active.delete(workId)
        deps.changed(workId)
      }
    },
  })
  ctx.action<Infer<typeof query>, { items: Effect[] }>({
    id: 'work_effects', exposeToPrompt: false, inputSchema: query, outputSchema: s.object({ items: s.array(view) }), idempotent: true, readOnly: true,
    description: 'List work effect requests, approval IDs and receipts. Select the worker with conversationId, or an eligible reviewer after worker deletion. Never submits or contacts a provider.',
    handler({ workId, conversationId }, context) { return { items: rows(member(conversationId, context).participant, workId).map(project) } },
  })
  ctx.action<Infer<typeof lookup>, Effect>({
    id: 'work_effect_check', exposeToPrompt: false, inputSchema: lookup, outputSchema: view,
    description: 'Check a previously submitted work effect by original approval ID. Only a matching provider receipt settles uncertainty. Never sends again.',
    async handler({ workId, conversationId, askId }, callerContext) {
      const { participant: id, context } = member(conversationId, callerContext)
      const row = rows(id, workId).find(r => r.askId === askId)
      if (!row) throw new HelmxError('not_found', 'Unknown work effect', 404)
      if (row.status !== 'uncertain') return project(row)
      if (active.has(workId)) throw busy()
      context.signal?.throwIfAborted()
      const impl = provider(ctx, row, context)
      active.set(workId, 'lookup')
      try { return await settle(id, row, () => impl.lookup(askId, context)) }
      finally {
        active.delete(workId)
        if (!uncertain(workId)) deps.changed(workId)
      }
    },
  })

  let unsubscribe: () => void
  ctx.service({
    id: 'work-effects',
    async prepare() {
      unresolved.clear()
      for (const { key, value } of entries(delegated)) {
        if (value.status === 'uncertain') unresolved.set(value.workId, null)
        if (value.status === 'pending') delegated.set(key, { ...value, status: 'superseded' })
      }
      await delegated.flush()
      for (const id of records.listConversationIds()) {
        const history = records.get(id)
        for (const row of history) if (row.status === 'uncertain') unresolved.set(row.workId, id)
        // cancelOnRestart supersedes the original AskDoc. Its answer is never reusable.
        if (history.some(r => r.status === 'pending')) {
          records.set(id, history.map(r => r.status === 'pending' ? { ...r, status: 'superseded' } : r))
        }
      }
      await records.flush()
    },
    start() {
      unsubscribe = host.onEvent('conversation.deleted', event => {
        const id = asDeletedConversationId(event)
        for (const [workId, owner] of unresolved) if (owner === id) { unresolved.delete(workId); deps.changed(workId) }
      })
    },
    liveTasks: () => [...active.keys()].map(id => `work-effect:${id}`),
    stop() { unsubscribe?.() },
  })
  return {
    handoff, prune, uncertain, cancelPending,
    executing: (id: string) => active.get(id) === 'executing',
    pending: (id: string) => !!approval(id), approval: (id: string) => approval(id)?.askId,
  }
}
