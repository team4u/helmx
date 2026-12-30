import { randomUUID } from 'node:crypto'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, errorMessageOf, isConversationArchived, pickDefinedFields, s,
  type ConversationActionGuardCapability, type ConversationSubmissionInfo, type ConversationSummary, type HelmxPluginContext, type Infer, type PluginActionContext, type ResourceDelegation,
} from '@helmx/protocol'
import { guard, assertInstance, receiptResource } from './access.js'
import { truncate } from '../entry-text.js'
import { deferredTask, watchTask } from '../task-lifetime.js'
import { asDeletedConversationId, getConversationOrUndefined, isConversationNotFoundError, listAllKvEntries, reportPluginError } from '../shared-helpers.js'
import {
  adviceSchema, assertExecutable, consultInput, createPeer, environment, materialBinding, prepareQuestion, receiptFields, route, selectedMessages, unavailable,
  type Advice, type ConsultInput, type Target,
} from './consult-target.js'
import { assertSameRequest, keyOf } from './message-store.js'
import { assertOnline, deliverWithReceipt } from './message-target.js'
import { memberId } from './member.js'

const lookup = s.object(receiptFields)
const statusSchema = s.object({
  status: s.enum(['running', 'completed', 'cancelled', 'interrupted']), result: s.optional(adviceSchema),
  error: s.optional(s.string()), executionConversationId: s.optional(s.integer({ minimum: 1 })),
})
type Status = Infer<typeof statusSchema>
type Receipt = {
  delegation: ResourceDelegation
  source: number; fingerprint: string; target: Target; anchor: string; tag: string
  environment?: ReturnType<typeof environment>; stopping?: true
  messagesHash?: string; materialsHash?: string; materials: Advice['materials']; execution?: number; outcome?: Status
}
type Flight = { source: number; fingerprint: string; controller: AbortController; result: Promise<Advice> }
const keyFor = (source: number, requestId: string) => `${source}:${keyOf(requestId)}`
const interrupted = () => new HelmxError('consult_interrupted', 'No verified answer. Check the original operation before retrying. It may already have taken effect.', 409)
const cancelled = () => new HelmxError('consult_cancelled', 'Consultation stopped. Check any external effects before retrying.', 409)
const diagnostic = (ctx: HelmxPluginContext, detail: unknown) => reportPluginError(ctx.host, { logTag: 'collaboration', title: 'Consultation cleanup failed', detail })

// A disconnected waiter may reconnect with the same requestId. Only explicit cancellation stops the run.
async function wait(result: Promise<Advice>, signal?: AbortSignal) {
  if (!signal) return result
  const abort = deferredTask<never>()
  const onAbort = () => abort.reject(new HelmxError('aborted', 'Stopped waiting. Use consult_status with the original requestId.', 499))
  using _watch = watchTask({ signal, onAbort })
  if (signal.aborted) onAbort()
  return await Promise.race([result, abort.promise])
}

export function registerConsult(ctx: HelmxPluginContext) {
  const { host } = ctx
  const identify = (input: Infer<typeof lookup>, context: PluginActionContext) => keyFor(memberId(input.conversationId, context), input.requestId)
  const access = (id: number, target: Target) => {
    const source = host.guardConversationAccess(id, 'read')
    const peer = target.targetConversationId && host.guardConversationAccess(target.targetConversationId, 'read')
    return () => { source(); if (peer) peer() }
  }
  const receipts = ctx.kv<Receipt>('consultations')
  function readReceipt(key: string) {
    const record = receipts.get(key)
    if (!record) throw unavailable()
    access(record.source, record.target)
    if (record.execution) host.guardConversationAccess(record.execution, 'read')
    verify(record)
  }
  const pending = new Map<string, Flight>()
  const workers = new Map<number, { requestId: string; release: () => void }>()
  function protect(id: number, key: string) {
    if (!workers.has(id)) workers.set(id, { requestId: `consult:${key}`, release: host.manageConversation(id, { exclusive: true }) })
  }
  function release(id: number) {
    workers.get(id)?.release()
    workers.delete(id)
  }
  const exists = (id: number) => getConversationOrUndefined(host, id)
  const save = async (key: string, record: Receipt) => {
    receipts.set(key, record)
    await receipts.flush()
  }
  function verify(record: Receipt) {
    const current = route(ctx, record.source, record.target)
    if (current.anchor !== record.anchor || materialBinding(ctx, current.scope, record.materials) !== record.materialsHash) throw unavailable()
    return current
  }
  async function verifyAnswer(record: Receipt) {
    if (record.target.entryIds) {
      try {
        if (keyOf(await selectedMessages(ctx, record.target)) !== record.messagesHash) throw unavailable()
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'resource_forbidden') throw error
        throw unavailable()
      }
    }
    return verify(record)
  }
  function worker(record: Receipt) {
    if (record.execution) {
      const peer = exists(record.execution)
      if (peer && peer.ownedBy !== 'helmx') throw unavailable()
      return peer
    }
    const peers: ConversationSummary[] = []
    host.visitConversations({ level: 'top', ownedBy: 'helmx', tag: record.tag, requireComplete: true, visit(c) {
      if (c.tags.includes(record.tag)) peers.push(host.getConversation(c.id))
    } })
    if (peers.length > 1) throw unavailable()
    return peers[0]
  }
  async function stop(record: Receipt) {
    const peer = worker(record)
    if (!peer) return
    host.guardConversationAccess(peer.id, 'control')
    await host.abortConversationGuarded(peer.id, { expectedOwnership: 'helmx' })
    if (exists(peer.id)?.status === 'working') throw interrupted()
  }
  function reap(key: string, record: Receipt) {
    return host.withDelegation(record.delegation, () => reapOriginal(key, record))
  }
  async function reapOriginal(key: string, record: Receipt) {
    const peer = worker(record)
    if (peer) {
      host.guardConversationAccess(peer.id, 'manage')
      release(peer.id)
      try { await host.deleteConversationGuarded(peer.id, { expectedOwnership: 'helmx' }, { allowActive: true }) }
      catch (error) {
        if (!isConversationNotFoundError(error)) {
          if (exists(peer.id)?.ownedBy === 'helmx') protect(peer.id, key)
          throw error
        }
      }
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
    if (!current || current.id !== peer.id || isConversationArchived(current) || !current.tags.includes(record.tag)
      || keyOf(environment(current)) !== keyOf(record.environment) ||
      provider.rootScopeId(peer.id) !== scope.id) throw unavailable()
    return current
  }

  async function execute(key: string, source: number, fingerprint: string, signal: AbortSignal, input?: ConsultInput, actor = source): Promise<Advice> {
    let record = receipts.get(key)
    if (record) {
      assertSameRequest(record, fingerprint)
      if (record.outcome) {
        if (!record.outcome.result) throw record.outcome.status === 'cancelled' ? cancelled() : interrupted()
        await verifyAnswer(record)
        return record.outcome.result
      }
    }
    const requestId = `consult:${key}`
    try {
      const read = access(source, record?.target ?? input ?? {})
      let peer: ConversationSummary | undefined, submission: ConversationSubmissionInfo | undefined
      if (!record) {
        if (!input) throw interrupted()
        const target = pickDefinedFields(input, 'targetScope', 'targetConversationId', 'workspaceId', 'entryIds')
        const destination = route(ctx, source, target)
        assertExecutable(ctx, source, actor, target.targetConversationId)
        // Reserve before the first await. A retry must never launch a second execution, even during preparation.
        const send = host.guardConversationAccess(source, 'send')
        record = { delegation: host.captureDelegation(), source, fingerprint, target, anchor: destination.anchor, tag: `consult:${randomUUID()}`, materials: [] }
        await save(key, record)
        signal.throwIfAborted()
        const question = await prepareQuestion(ctx, actor, destination.scope, input, signal)
        record.materials = question.materials
        if (record.materials.length) record.materialsHash = materialBinding(ctx, destination.scope, record.materials)
        signal.throwIfAborted()
        if (verify(record).placement !== destination.placement) throw unavailable()
        read(); send()
        assertInstance(ctx, 'consultation', key, 'run')
        const instance = await createPeer(ctx, destination, input, record.tag, signal, actor)
        peer = instance
        record.messagesHash = question.messagesHash
        record.environment = environment(instance)
        record.execution = instance.id
        protect(instance.id, key)
        await save(key, record)
        const deliver = guard(ctx, [instance.id, 'send'], [instance.id, 'run'])
        const selected = target.entryIds && target.targetConversationId ? host.getConversation(target.targetConversationId) : undefined
        await verifyAnswer(record)
        const snapshot = record
        const check = (): undefined => {
          signal.throwIfAborted()
          read(); send(); deliver()
          assertInstance(ctx, 'consultation', key, 'run')
          assertExecutable(ctx, source, actor, target.targetConversationId)
          if (verify(snapshot).placement !== destination.placement) throw unavailable()
          if (selected && host.getConversation(selected.id).lastEntryId !== selected.lastEntryId) throw unavailable()
          const fresh = checkWorker(snapshot, instance)
          if (fresh.lastEntryId || fresh.completionSeq || fresh.pendingAskCount || fresh.stateChangeSeq !== instance.stateChangeSeq) throw unavailable()
          assertOnline(ctx, fresh.nodeId ?? 'local')
        }
        check()
        submission = await deliverWithReceipt(host, instance, question.text, {
          requestId, quiet: true, whenBusy: 'reject', assertBeforeCommit: check, meta: { renderer: 'collaboration:consult' },
          ...(destination.peer?.conversation.thinkingLevel && { thinkingLevel: destination.peer.conversation.thinkingLevel }),
        })
      } else {
        peer = worker(record)
        if (!peer || !record.execution) throw interrupted()
        protect(peer.id, key)
        checkWorker(record, peer)
        submission = await host.getConversationSubmission(peer.id, requestId)
      }
      if (!submission || submission.unplaced) throw interrupted()
      const readPeer = host.guardConversationAccess(peer.id, 'read')
      assertInstance(ctx, 'consultation', key, 'read')
      const reply = await host.waitForInput(peer.id, submission.id, signal)
      const { scope } = await verifyAnswer(record)
      read(); readPeer()
      assertInstance(ctx, 'consultation', key, 'read')
      checkWorker(record, peer)
      signal.throwIfAborted()
      const text = host.redact(reply.text.trim())
      if (!text) throw new HelmxError('consult_empty', 'No answer was returned.', 502)
      const answer = truncate(text, 32000)
      const result: Advice = {
        ...pickDefinedFields(record.target, 'targetConversationId'), targetScope: scope,
        ...environment(peer),
        materials: record.materials, entryIds: record.target.entryIds ?? [], answer, truncated: answer !== text,
      }
      record.outcome = { status: 'completed', result }
      await save(key, record)
      return result
    } catch (error) {
      if (record && !host.isClosing) {
        if (signal.aborted) {
          record.stopping = true
          await save(key, record)
          await stop(record)
          delete record.stopping
        }
        record.outcome = signal.aborted ? { status: 'cancelled', error: cancelled().message }
          : { status: 'interrupted', error: truncate(host.redact(errorMessageOf(error)), 500) }
        await save(key, record)
      }
      throw signal.aborted ? cancelled() : error
    } finally {
      if (record?.outcome && !host.isClosing) await reap(key, record).catch(error => diagnostic(ctx, error))
    }
  }

  function launch(key: string, source: number, fingerprint: string, input?: ConsultInput, actor = source) {
    const current = pending.get(key)
    if (current) {
      assertSameRequest(current, fingerprint)
      return current.result
    }
    const controller = new AbortController()
    const result = execute(key, source, fingerprint, controller.signal, input, actor).finally(() => pending.delete(key))
    pending.set(key, { source, fingerprint, controller, result })
    return result
  }
  ctx.action<ConsultInput, Advice>({
    id: 'consult', scope: { topLevelOnly: true }, exposeToPrompt: false, exposeAsTool: { name: 'collaboration_consult' },
    description: 'Wait for an answer in a fresh temporary session with normal tools. Use the current project by default, another project (targetScope) or a conversation’s role and environment (targetConversationId). No inherited history or authority. Reuse requestId to retrieve the answer, never repeat an uncertain operation.',
    resource: receiptResource(ctx, 'consultation', 'run', identify, readReceipt),
    inputSchema: consultInput, outputSchema: adviceSchema,
    presentationMetaSchema: s.object({ text: s.string(), model: s.string() }),
    projectPresentationMeta: (input, out) => ({ text: truncate(host.redact(input.text), 160), model: out.model }),
    async handler(input, context) {
      const source = memberId(input.conversationId, context)
      context.signal?.throwIfAborted()
      if (workers.has(source) || (input.targetConversationId && workers.has(input.targetConversationId))) {
        throw new HelmxError('consult_cycle', 'Return this answer to the caller before further consultation.', 409)
      }
      const fingerprint = keyOf(input.targetScope?.pluginId, input.targetScope?.id, input.targetConversationId,
        input.workspaceId, input.text, input.entryIds, input.resources?.map(r => [r.resourceId, r.path, r.query, r.offset]))
      const read = access(source, input)
      const key = keyFor(source, input.requestId)
      const result = await wait(launch(key, source, fingerprint, input, context.conversationId), context.signal)
      // A concurrent waiter has its own authorization, even when sharing the running promise.
      read()
      const record = receipts.get(key)
      if (!record) throw unavailable()
      if (record.execution) host.guardConversationAccess(record.execution, 'read')
      await verifyAnswer(record)
      read()
      return result
    },
  })
  for (const cancel of [false, true]) {
    ctx.action<Infer<typeof lookup>, Status>({
      id: cancel ? 'consult_cancel' : 'consult_status', scope: { topLevelOnly: true }, exposeToPrompt: false,
      ...(!cancel && { readOnly: true, idempotent: true }),
      resource: receiptResource(ctx, 'consultation', cancel ? 'control' : 'read', identify, readReceipt),
      description: cancel ? 'Stop the original consultation. This does not undo external effects.' : 'Check a consultation by requestId without starting a new one.',
      inputSchema: lookup, outputSchema: statusSchema,
      async handler(input, context) {
        const source = memberId(input.conversationId, context)
        const key = keyFor(source, input.requestId)
        const initial = receipts.get(key)
        const read = access(source, initial?.target ?? {})
        if (initial?.execution) host.guardConversationAccess(initial.execution, cancel ? 'control' : 'read')
        const task = pending.get(key)
        if (cancel && task) {
          if (context.authKind !== 'user' && context.conversationId !== undefined && receipts.get(key)?.execution === context.conversationId) {
            throw new HelmxError('self_mutation_forbidden', 'Cannot cancel your own consultation', 409)
          }
          host.guardConversationAccess(source, 'control')
          task.controller.abort()
          await task.result.catch(() => {})
        }
        read()
        const record = receipts.get(key)
        if (record?.stopping) throw new HelmxError('consult_stop_unconfirmed', 'Cannot verify that execution stopped. Check the original operation.', 409)
        if (!record && !pending.has(key)) throw new HelmxError('not_found', 'Unknown consultation', 404)
        if (record?.outcome) {
          if (record.outcome.result) await verifyAnswer(record)
          read()
          return record.outcome
        }
        return { status: 'running', ...(record?.execution && { executionConversationId: record.execution }) }
      },
    })
  }
  ctx.hook.onInput(({ conversationId, input }) => {
    const requestId = workers.get(conversationId)?.requestId
    if (requestId && (input.id !== requestId || input.origin !== 'agent')) return { action: 'block', reason: 'A temporary consultation only accepts its original request.' }
  })
  ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
    assertActionAllowed({ conversationId, pluginId, actionId }) {
      if (workers.has(conversationId) && pluginId === ctx.pluginId && ['consult', 'send'].includes(actionId)) {
        throw new HelmxError('consult_transient', 'Return the proposed work to the caller. This temporary session cannot own it.', 409)
      }
    },
  })
  ctx.service({
    id: 'consultations',
    async prepare() {
      // Harness scheduling resumes before reconciliation. Restore isolation and stop intents first.
      for (const { key, value } of listAllKvEntries(receipts)) {
        if (value.outcome && !value.execution) continue
        try {
          const peer = worker(value)
          if (!peer) continue
          protect(peer.id, key)
          if (value.stopping || value.outcome || !exists(value.source)) await host.withDelegation(value.delegation, () => stop(value))
        } catch (error) { diagnostic(ctx, error) }
      }
    },
    start() {},
    liveTasks: () => [...pending.keys()].map(key => `consult:${key}`),
    async reconcile() {
      for (const { key, value } of listAllKvEntries(receipts)) {
        if (pending.has(key)) continue
        if (value.outcome || value.stopping || !exists(value.source)) {
          try {
            if (value.stopping) {
              await host.withDelegation(value.delegation, () => stop(value))
              value.outcome = { status: 'cancelled', error: cancelled().message }
              delete value.stopping
              await save(key, value)
            }
            if (value.execution || !exists(value.source)) await reap(key, value)
          } catch (error) { diagnostic(ctx, error) }
        } else {
          // A recovered request may wait for a human. Never wait on it during Hub startup.
          void host.withDelegation(value.delegation, () => launch(key, value.source, value.fingerprint)).catch(error => diagnostic(ctx, error))
        }
      }
    },
    async stop() {
      for (const task of pending.values()) task.controller.abort()
      await Promise.allSettled([...pending.values()].map(t => t.result))
      for (const id of workers.keys()) release(id)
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
