import { randomUUID } from 'node:crypto'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, errorMessageOf, isConversationArchived, pickDefinedFields, s,
  type ConversationActionGuardCapability, type ConversationSummary, type HelmxPluginContext, type Infer,
} from '@helmx/protocol'
import { truncate } from '../entry-text.js'
import { asDeletedConversationId, getConversationOrUndefined, isConversationNotFoundError, listAllKvEntries, reportPluginError } from '../shared-helpers.js'
import {
  adviceSchema, assertExecutable, consultInput, createPeer, prepareQuestion, receiptFields, route, selectedMessages, unavailable,
  type Advice, type ConsultInput, type Target,
} from './consult-target.js'
import { keyOf } from './dispatch-ledger.js'
import { assertOnline } from './dispatch-target.js'
import { caller } from './member.js'

const lookup = s.object(receiptFields)
const statusSchema = s.object({
  status: s.enum(['running', 'completed', 'cancelled', 'interrupted']), result: s.optional(adviceSchema),
  error: s.optional(s.string()), executionConversationId: s.optional(s.integer({ minimum: 1 })),
})
type Status = Infer<typeof statusSchema>
type Receipt = {
  source: number; fingerprint: string; target: Target; anchor: string; tag: string
  messagesHash: string; materials: Advice['materials']; execution?: number; outcome?: Status
}
type Flight = { source: number; fingerprint: string; controller: AbortController; result: Promise<Advice> }
const keyFor = (source: number, requestId: string) => `${source}:${keyOf(requestId)}`
const conflict = () => new HelmxError('request_id_conflict', 'This requestId already identifies a different question.', 409)
const interrupted = () => new HelmxError('consult_interrupted', 'No verified answer. Check the original operation before retrying. It may already have taken effect.', 409)
const cancelled = () => new HelmxError('consult_cancelled', 'Consultation stopped. Check any external effects before retrying.', 409)
const diagnostic = (ctx: HelmxPluginContext, detail: unknown) => reportPluginError(ctx.host, { logTag: 'collaboration', title: 'Consultation cleanup failed', detail })

// A disconnected waiter may reconnect with the same requestId. Only explicit cancellation stops the run.
async function wait(result: Promise<Advice>, signal?: AbortSignal) {
  if (!signal) return result
  let stop!: () => void
  const abort = new Promise<never>((_, reject) => {
    stop = () => reject(new HelmxError('aborted', 'Stopped waiting. Use consult_status with the original requestId.', 499))
  })
  if (signal.aborted) stop()
  else signal.addEventListener('abort', stop, { once: true })
  try { return await Promise.race([result, abort]) }
  finally { signal.removeEventListener('abort', stop) }
}

export function registerConsult(ctx: HelmxPluginContext) {
  const { host } = ctx
  const receipts = ctx.kv<Receipt>('consultations')
  const pending = new Map<string, Flight>()
  const workers = new Map<number, string>()
  const exists = (id: number) => getConversationOrUndefined(host, id)
  const save = async (key: string, record: Receipt) => {
    receipts.set(key, record)
    await receipts.flush()
  }
  function verify(record: Receipt) {
    const current = route(ctx, record.source, record.target)
    if (current.anchor !== record.anchor) throw unavailable()
    return current
  }
  async function verifyAnswer(record: Receipt) {
    if (record.target.entryIds) {
      try {
        if (keyOf(await selectedMessages(ctx, record.target)) !== record.messagesHash) throw unavailable()
      } catch { throw unavailable() }
    }
    return verify(record)
  }
  function worker(record: Receipt) {
    const peer = record.execution ? exists(record.execution) : host.listConversations({ level: 'top', ownedBy: 'helmx', tag: record.tag }).find(c => c.tags.includes(record.tag))
    return peer?.ownedBy === 'helmx' && peer.tags.includes(record.tag) ? peer : undefined
  }
  async function reap(key: string, record: Receipt) {
    const peer = worker(record)
    if (peer) {
      try { await host.deleteConversationGuarded(peer.id, { expectedOwnership: 'helmx' }, { allowActive: true }) }
      catch (error) { if (!isConversationNotFoundError(error)) throw error }
    }
    if (!exists(record.source)) receipts.delete(key)
    else if (record.execution) {
      delete record.execution
      receipts.set(key, record)
    }
    await receipts.flush()
  }
  function checkWorker(record: Receipt, peer: ConversationSummary) {
    const { scope, provider } = verify(record)
    const current = worker(record)
    if (!current || current.id !== peer.id || isConversationArchived(current) || current.profileId !== peer.profileId ||
      current.nodeId !== peer.nodeId || current.cwd !== peer.cwd || current.model !== peer.model ||
      (scope ? provider?.resolve(peer.id)?.id !== scope.id : current.hasGroupMembership)) throw unavailable()
    return current
  }

  async function execute(key: string, source: number, fingerprint: string, signal: AbortSignal, input?: ConsultInput): Promise<Advice> {
    let record = receipts.get(key)
    if (record) {
      if (record.fingerprint !== fingerprint) throw conflict()
      if (record.outcome) {
        if (!record.outcome.result) throw record.outcome.status === 'cancelled' ? cancelled() : interrupted()
        await verifyAnswer(record)
        return record.outcome.result
      }
    }
    let release: (() => void) | undefined
    let peer: ConversationSummary | undefined
    const requestId = `consult:${key}`
    try {
      if (!record) {
        if (!input) throw interrupted()
        const target = pickDefinedFields(input, 'targetScope', 'targetConversationId', 'workspaceId', 'entryIds')
        const destination = route(ctx, source, target)
        assertExecutable(ctx, source, target.targetConversationId)
        const question = await prepareQuestion(ctx, source, destination.scope, input, signal)
        signal.throwIfAborted()
        // The unique tag bridges a crash between conversation creation and recording its ID.
        record = { source, fingerprint, target, anchor: destination.anchor, tag: `consult:${randomUUID()}`,
          messagesHash: question.messagesHash, materials: question.materials }
        await save(key, record)
        verify(record)
        peer = await createPeer(ctx, destination, input, record.tag, signal)
        record.execution = peer.id
        workers.set(peer.id, requestId)
        release = host.manageConversation(peer.id)
        await save(key, record)
        const { scope, provider } = verify(record)
        if (scope && provider) await provider.exclusive(() => provider.attach(scope.id, peer!.id))
        await verifyAnswer(record)
        const snapshot = record, instance = peer
        const check = (): undefined => {
          signal.throwIfAborted()
          assertExecutable(ctx, source, target.targetConversationId)
          assertOnline(ctx, checkWorker(snapshot, instance).nodeId ?? 'local')
        }
        check()
        await host.deliverAgentReport(peer.id, question.text, {
          requestId, quiet: true, whenBusy: 'reject', whenPendingAsk: 'reject', assertBeforeCommit: check,
          expectedStateSeq: host.getConversation(peer.id).stateChangeSeq, meta: { renderer: 'collaboration:consult' },
          ...(destination.peer?.environment.thinkingLevel && { thinkingLevel: destination.peer.environment.thinkingLevel }),
        })
      } else {
        peer = worker(record)
        if (!peer || !record.execution) throw interrupted()
        workers.set(peer.id, requestId)
        release = host.manageConversation(peer.id)
        checkWorker(record, peer)
      }
      const submission = await host.getConversationSubmission(peer.id, requestId)
      if (!submission || submission.unplaced) throw interrupted()
      const reply = await host.waitForInput(peer.id, submission.id, signal)
      const { scope } = await verifyAnswer(record)
      checkWorker(record, peer)
      signal.throwIfAborted()
      const text = host.redact(reply.text.trim())
      if (!text) throw new HelmxError('consult_empty', 'No answer was returned.', 502)
      const answer = truncate(text, 32000)
      const result: Advice = {
        ...pickDefinedFields(record.target, 'targetConversationId'), ...(scope && { targetScope: scope }),
        profileId: peer.profileId, model: peer.model, nodeId: peer.nodeId ?? 'local', cwd: peer.cwd,
        materials: record.materials, entryIds: record.target.entryIds ?? [], answer, truncated: answer !== text,
      }
      record.outcome = { status: 'completed', result }
      await save(key, record)
      return result
    } catch (error) {
      if (record && !host.isClosing) {
        record.outcome = signal.aborted ? { status: 'cancelled', error: cancelled().message }
          : { status: 'interrupted', error: truncate(host.redact(errorMessageOf(error)), 500) }
        await save(key, record)
      }
      throw signal.aborted ? cancelled() : error
    } finally {
      release?.()
      if (record?.outcome && !host.isClosing) await reap(key, record).catch(error => diagnostic(ctx, error))
      if (peer) workers.delete(peer.id)
    }
  }

  function launch(key: string, source: number, fingerprint: string, input?: ConsultInput) {
    const current = pending.get(key)
    if (current) {
      if (current.fingerprint !== fingerprint) throw conflict()
      return current.result
    }
    const controller = new AbortController()
    const result = execute(key, source, fingerprint, controller.signal, input).finally(() => pending.delete(key))
    pending.set(key, { source, fingerprint, controller, result })
    return result
  }
  ctx.action<ConsultInput, Advice>({
    id: 'consult', scope: { topLevelOnly: true }, exposeToPrompt: false, exposeAsTool: { name: 'collaboration_consult' },
    description: 'Ask a project (targetScope) or use a conversation’s role and environment (targetConversationId) in a fresh temporary session with normal tools. No inherited history, Work or authority. Reuse requestId to retrieve the answer, never repeat an uncertain operation.',
    inputSchema: consultInput, outputSchema: adviceSchema,
    presentationMetaSchema: s.object({ text: s.string(), model: s.string() }),
    projectPresentationMeta: (input, out) => ({ text: truncate(host.redact(input.text), 160), model: out.model }),
    handler(input, context) {
      const source = caller(input.conversationId, context)
      context.signal?.throwIfAborted()
      if (workers.has(source) || (input.targetConversationId && workers.has(input.targetConversationId))) {
        throw new HelmxError('consult_cycle', 'Return this answer to the caller before further consultation.', 409)
      }
      const fingerprint = keyOf(input.targetScope?.pluginId, input.targetScope?.id, input.targetConversationId,
        input.workspaceId, input.text, input.entryIds, input.resources?.map(r => [r.resourceId, r.path, r.query, r.offset]))
      return wait(launch(keyFor(source, input.requestId), source, fingerprint, input), context.signal)
    },
  })
  for (const cancel of [false, true]) {
    ctx.action<Infer<typeof lookup>, Status>({
      id: cancel ? 'consult_cancel' : 'consult_status', scope: { topLevelOnly: true }, exposeToPrompt: false,
      ...(!cancel && { readOnly: true, idempotent: true }),
      description: cancel ? 'Stop the original consultation. This does not undo external effects.' : 'Check a consultation by requestId without starting a new one.',
      inputSchema: lookup, outputSchema: statusSchema,
      async handler(input, context) {
        const source = caller(input.conversationId, context)
        const key = keyFor(source, input.requestId)
        const task = pending.get(key)
        if (cancel && task) {
          task.controller.abort()
          await task.result.catch(() => {})
        }
        const record = receipts.get(key)
        if (!record && !pending.has(key)) throw new HelmxError('not_found', 'Unknown consultation', 404)
        if (record?.outcome) {
          if (record.outcome.result) await verifyAnswer(record)
          return record.outcome
        }
        return { status: 'running', ...(record?.execution && { executionConversationId: record.execution }) }
      },
    })
  }
  ctx.hook.onInput(({ conversationId, input }) => {
    const requestId = workers.get(conversationId)
    if (requestId && (input.id !== requestId || input.origin !== 'agent')) return { action: 'block', reason: 'A temporary consultation only accepts its original request.' }
  })
  ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
    assertActionAllowed({ conversationId, pluginId, actionId }) {
      if (workers.has(conversationId) && pluginId === ctx.pluginId && ['consult', 'dispatch', 'work_create'].includes(actionId)) {
        throw new HelmxError('consult_transient', 'Return the proposed work to the caller. This temporary session cannot own it.', 409)
      }
    },
  })
  ctx.service({
    id: 'consultations',
    start() {},
    liveTasks: () => [...pending.keys()].map(key => `consult:${key}`),
    async reconcile() {
      for (const { key, value } of listAllKvEntries(receipts)) {
        if (pending.has(key)) continue
        if (value.outcome || !exists(value.source)) {
          if (value.execution || !exists(value.source)) await reap(key, value)
        } else {
          // A recovered request may wait for a human. Never wait on it during Hub startup.
          void launch(key, value.source, value.fingerprint).catch(error => diagnostic(ctx, error))
        }
      }
    },
    async stop() {
      for (const task of pending.values()) task.controller.abort()
      await Promise.allSettled([...pending.values()].map(t => t.result))
    },
  })
  host.onEvent('conversation.deleted', async event => {
    const id = asDeletedConversationId(event)
    if (!id || workers.has(id)) return
    for (const task of pending.values()) if (task.source === id) task.controller.abort()
    for (;;) {
      const page = receipts.list({ prefix: `${id}:`, limit: 500 })
      for (const { key, value } of page.items) {
        if (!pending.has(key)) await reap(key, value)
      }
      if (!page.nextCursor || page.items.some(item => pending.has(item.key))) return
    }
  })
  return (id: number) => workers.has(id)
}
