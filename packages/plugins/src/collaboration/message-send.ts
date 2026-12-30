import { createHash } from 'node:crypto'
import { HelmxError, isJsonObject, omitUndefined, pickDefinedFields, redactJsonValue, type HelmxPluginContext, type PluginActionContext } from '@helmx/protocol'
import { assertCanDispatch, turnSource, WORKFLOW_PLUGIN_ID, type WorkflowRunSummary } from '../contracts.js'
import { readDraftFiles, saveDraftFiles } from '../draft-input.js'
import { conversationEnvironment } from '../conversation-state.js'
import { guard, guardMessage } from './access.js'
import { rootBinding, sameScope, scopeProvider } from './contracts.js'
import { memberId, topLevel } from './member.js'
import type { SendInput } from './message-contracts.js'
import type { Delivery } from './message-delivery.js'
import type { MessageDirectory } from './message-scope.js'
import { assertSameRequest, conflict, diagnostic, isReply, keyOf, receipt, type Draft, type Envelope, type MessageStore } from './message-store.js'
import { assertActive, assertAvailable, assertFreshPeer, assertOnline, environmentOf, isolatePeer, pinWorktree, resolvePeer, scopeChanged, selectTarget, verifyEnvironment, verifyPeer } from './message-target.js'

const invalid = (reason: string) => new HelmxError('validation_error', reason, 400)
export const forbidden = () => new HelmxError('conversation_scope_violation', 'Choose an authorized participant of this message', 403)
function validate(input: SendInput, context: PluginActionContext) {
  const sharing = context.files?.length || input.attachments?.length || input.references?.length
  if (input.targetConversationId !== undefined) {
    if (input.isolation === 'worktree') throw invalid('Worktree isolation applies only to a new conversation')
    if (sharing && context.callerPrincipal) throw forbidden()
    if (sharing && input.expectedScope === undefined) throw invalid('Sharing materials with an existing conversation requires expectedScope')
    for (const key of ['workspaceId', 'nodeId', 'cwd', 'profileId', 'model', 'thinkingLevel', 'nextTurnModel', 'nextTurnThinkingLevel'] as const) {
      if (input[key] !== undefined) throw invalid(`${key} applies only to a new conversation`)
    }
  }
  if (input.requiredWorktreeId && (!input.targetConversationId || input.isolation === 'worktree')) throw invalid('Pin an existing peer without allocating a different tree')
  if (input.workspaceId && (input.nodeId || input.cwd)) throw invalid('workspaceId excludes nodeId and cwd')
}
function fingerprintOf({ requestId: _, sourceConversationId: _source, ...input }: SendInput, context: PluginActionContext) {
  const files = context.files?.map(f => [f.name, f.mimeType, createHash('sha256').update(f.bytes).digest('hex')])
  return keyOf(JSON.stringify(input, (_, v) => isJsonObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v), files)
}

async function evidence(ctx: HelmxPluginContext, source: number, input: SendInput, request?: Envelope) {
  const entry = (conversationId: number, entryId: number) => ctx.host.invokeAction('core:conversations', 'entry', { conversationId, entryId })
  for (const item of input.evidence ?? []) {
    const { runId, entryId, conversationId, artifactId } = item
    if (runId) {
      const { run } = await ctx.host.invokeAction(WORKFLOW_PLUGIN_ID, 'inspect', { runId }) as { run: WorkflowRunSummary }
      if (run.id !== runId || run.conversationId !== source || (request && (run.source?.conversationId !== source ||
        ![run.source.requestId, run.source.inputId, run.guidance?.inputId].includes(request.inputId)))) throw conflict('Execution does not belong to this input')
      if (conversationId !== source && !run.nodes?.some(e => e.conversationId === conversationId)) throw forbidden()
    } else if (conversationId !== source) throw forbidden()
    if (entryId) await entry(conversationId, entryId)
    if (artifactId && !(await ctx.host.listArtifacts(conversationId)).some(a => a.id === artifactId)) throw conflict('Evidence artifact not found')
  }
  if (!input.sourceEntryId) return false
  const original = await entry(source, input.sourceEntryId)
  return isJsonObject(original) && original.kind === 'helmx.input' && isJsonObject(original.data) && original.data.origin === 'human'
}

function guardChain(store: MessageStore, source: number, target: number | undefined) {
  const seen = new Set([source])
  const depth = new Map([[source, 0]])
  for (const id of seen) {
    if (target === id) throw new HelmxError('message_cycle', 'Use replyTo to respond to an upstream request', 409)
    const level = depth.get(id)!
    if (level >= 8) throw new HelmxError('message_depth_exceeded', 'Too many nested requests', 409)
    for (const row of store.incoming(id)) if (store.waiting(row)) {
      for (const parent of [row.sourceConversationId, row.replyConversationId]) if (parent && !seen.has(parent)) {
        depth.set(parent, level + 1)
        seen.add(parent)
      }
    }
  }
}

export function createSender(ctx: HelmxPluginContext, store: MessageStore, directory: MessageDirectory, delivery: Delivery) {
  const { host } = ctx
  async function stage(row: Envelope, context: PluginActionContext, check: () => void) {
    if (!row.attachments && (row.options?.attachments?.length || row.needsFiles)) {
      if (row.needsFiles && !context.files?.length) throw conflict('Retry send with the original files')
      check()
      const files = await readDraftFiles(ctx, row.sourceConversationId, row.options?.attachments, context.files)
      check()
      row.attachments = await saveDraftFiles(ctx, row.targetConversationId, files)
      row.attachmentNames = files.map(file => host.redact(file.name))
      delete row.needsFiles
      await store.save(row)
    }
  }
  async function admit(row: Envelope, context: PluginActionContext, checkDelivery: () => void) {
    const { sourceConversationId: id, targetConversationId: peer, options = {} } = row
    if (row.replyTo) {
      const previous = store.resolve(row.replyTo)
      const request = isReply(previous) ? store.resolve(previous.replyTo!) : previous
      if (id !== request.replyConversationId || !sameScope(request.replyScope, row.sourceScope)) throw forbidden()
    }
    const source = topLevel(ctx, id)
    const actor = row.sentByConversationId ?? source.id
    const binding = rootBinding(ctx, id)
    if (!binding) throw scopeChanged()
    const { provider, group } = binding
    function check() {
      context.signal?.throwIfAborted()
      checkDelivery()
      if (scopeProvider(ctx)?.impl !== provider.impl || !directory.allowed(id, row.sourceScope)) throw scopeChanged()
      if (topLevel(ctx, id).stateChangeSeq !== source.stateChangeSeq) throw conflict('Sender changed before delivery')
      assertCanDispatch(ctx, id, actor)
    }
    let target = topLevel(ctx, peer)
    // Retrying an unplaced append can cross a verified attach/detach boundary. Keep
    // the original snapshot for explicit environments and recheck the live binding at commit.
    const checkPeer = row.intent === 'append' && row.environment!.cwd !== target.cwd && !options.requiredWorktreeId && options.isolation !== 'worktree'
      ? await verifyEnvironment(ctx, row, target)
      : (current: typeof target) => verifyPeer(row, current)
    const checkTarget = () => {
      check()
      const current = topLevel(ctx, peer)
      if (!directory.allowed(peer, row.targetScope)) throw scopeChanged()
      if (current.stateChangeSeq !== target.stateChangeSeq) throw conflict('Target changed before delivery')
      if (row.creation) assertFreshPeer(current)
      checkPeer(current)
      assertOnline(ctx, current.nodeId ?? 'local')
      assertAvailable(current, options.whenBusy === 'reject')
    }
    check()
    checkPeer(target)
    const { checkDestination, destination } = selectTarget(ctx, { ...options, text: row.text, targetScope: row.targetScope, ...(!row.creation && { targetConversationId: peer }) }, row, provider, group)
    checkTarget()
    if (options.thinkingLevel && !row.environment!.thinkingLevel) {
      host.guardConversationAccess(peer, 'write')
      target = await host.updateConversation(peer, { thinkingLevel: options.thinkingLevel })
      row.environment!.thinkingLevel = target.thinkingLevel
      await store.save(row)
    }
    if (options.isolation === 'worktree' && !row.worktreeId) {
      checkTarget()
      const isolated = await isolatePeer(ctx, target, context.signal)
      target = isolated.target
      row.worktreeId = isolated.worktreeId
      row.worktreeBoundAt = Date.now()
      row.environment!.cwd = target.cwd
      await store.save(row)
    }
    await stage(row, context, checkTarget)
    await resolvePeer(ctx, row.targetScope, destination, source, { ...options, text: row.text }, target, async () => { throw conflict('Missing peer') }, context.signal, actor)
    const request = row.replyTo && store.resolve(row.replyTo)
    const original = request && (isReply(request) ? store.resolve(request.replyTo!) : request)
    const verify = original && original.environment && await verifyEnvironment(ctx, original, target)
    const checkTree = options.requiredWorktreeId && await pinWorktree(ctx, target, options.requiredWorktreeId)
    const guard = () => {
      if (checkTree) checkTree()
      checkTarget()
      checkDestination(peer)
      if (verify) verify(topLevel(ctx, peer))
    }
    await delivery.submit([row], guard)
  }
  async function retry(row: Envelope, context: PluginActionContext) {
    const check = guardMessage(ctx, row)
    const result = await host.withDelegation(row.delegation, () => retryOriginal(row, context))
    check()
    return result
  }
  async function retryOriginal(row: Envelope, context: PluginActionContext) {
    guardMessage(ctx, row, 'send')
    if (row.delivery === 'delivered' || row.inputId && await delivery.confirm(row)) return receipt(row)
    if (row.submissionId || row.delivery === 'withdrawn' || row.delivery === 'stored') return receipt(row)
    const checkDelivery = delivery.guardDelivery(row)
    try {
      if (isReply(row)) {
        if (row.needsFiles || row.options?.attachments?.length) {
          const request = store.resolve(row.replyTo!)
          if (request.replyConversationId !== row.targetConversationId || row.replyVersion !== request.handoffVersion) throw scopeChanged()
        }
        const check = () => {
          checkDelivery()
          if (!directory.allowed(row.sourceConversationId, row.sourceScope) || !directory.allowed(row.targetConversationId, row.targetScope)) throw scopeChanged()
        }
        await stage(row, context, check)
        checkDelivery()
        row.delivery = 'pending'
        await store.save(row)
        await delivery.flush(row.targetConversationId)
      } else await admit(row, context, checkDelivery)
    } catch (error) {
      row.delivery = 'failed'
      row.error = diagnostic(ctx, error)
      await store.save(row)
      throw error
    }
    return receipt(row)
  }
  async function send(params: SendInput, context: PluginActionContext) {
    const id = memberId(params.sourceConversationId, context)
    const source = topLevel(ctx, id)
    const checkSource = guard(ctx, [id, 'send'])
    assertActive(source)
    const intent = params.intent ?? 'request'
    const reply = intent === 'result' || intent === 'blocked' || intent === 'ack'
    const requireReply = params.requireReply ?? !reply
    if (reply && requireReply) throw invalid('Do not request a reply to a receipt or result')
    if (intent !== 'request' && !params.replyTo) throw invalid(`${intent} requires replyTo`)
    if (intent === 'request' && params.replyTo) throw invalid('Use append for follow-up requirements')
    const messageId = keyOf(id, params.requestId)
    const fingerprint = fingerprintOf(params, context)
    const prior = store.records.get(messageId)
    if (prior) {
      guardMessage(ctx, prior)
      assertSameRequest(prior, fingerprint)
      if (context.callerPrincipal && (prior.sentByConversationId || params.targetConversationId && (prior.references || prior.attachments || prior.options?.attachments))) throw forbidden()
      if (!isReply(prior) && !directory.visible(prior)) throw scopeChanged()
      return retry(prior, context)
    }
    const anchor = params.replyTo ? store.resolve(params.replyTo) : undefined
    if (anchor) guardMessage(ctx, anchor)
    const request = anchor && (isReply(anchor) ? store.resolve(anchor.replyTo!) : anchor)
    if (request) {
      guardMessage(ctx, request)
      if (request.intent !== 'request' && request.intent !== 'append' || (reply && anchor !== request)) throw conflict('Select a request or an append')
      if (id !== (reply ? request.targetConversationId : request.replyConversationId)) throw forbidden()
      if (request.delivery === 'queued' || request.delivery === 'failed' && request.inputId) await delivery.confirm(request)
      if (request.delivery !== 'delivered') throw conflict('The referenced message has not been placed')
      if (directory.placement(request.targetConversationId, request.targetScope) === 'moved') throw scopeChanged()
    }
    const target = request ? (reply ? request.replyConversationId : request.targetConversationId) : params.targetConversationId
    if (params.targetConversationId && target !== params.targetConversationId) throw forbidden()
    const input = { ...(!reply && request?.targetScope && { targetScope: request.targetScope }), ...params,
      ...(target && { targetConversationId: target }) }
    validate(input, context)
    const binding = rootBinding(ctx, id)
    if (!binding) throw scopeChanged()
    const { provider, group: origin, scope: sourceScope } = binding
    if (input.expectedScope && !sameScope(input.expectedScope, sourceScope)) throw scopeChanged()
    if (origin.archived) throw new HelmxError('scope_archived', 'Restore the source project first', 409)
    if (!directory.allowed(id, sourceScope) || request && !sameScope(reply ? request.targetScope : request.replyScope, sourceScope)) throw scopeChanged()
    const checks = (input.evidence ?? []).map(item => host.guardConversationAccess(item.conversationId, 'read'))
    const humanEntry = await evidence(ctx, id, input, reply ? request : undefined)
    const human = humanEntry || (context.authKind === 'user' && !context.callerPrincipal) || context.turnInputs?.some(i => i.origin === 'human')
    const sourceInput = turnSource(ctx, context)
    if (intent === 'append' && request && !human && context.turnInputs?.length) {
      const recent = store.related(id).filter(r => r.rootMessageId === request.rootMessageId && r.intent === 'append' && r.sourceConversationId === id)
      if (recent.length >= 4 || recent.some(r => r.text === host.redact(input.text))) throw conflict('Automatic corrections exhausted. Check the remaining obstacle with the user.')
    }
    const parent = sourceInput && store.incoming(id).find(r => r.requireReply && r.inputId && r.inputId === sourceInput.inputId)
    if (sourceInput?.inputId && !reply) for (const row of store.related(id)) {
      if (row.sourceConversationId === id && row.source?.inputId === sourceInput.inputId && row.fingerprint === fingerprint) throw conflict(`Already sent as ${row.messageId}`)
    }
    const material = redactJsonValue(pickDefinedFields(input, 'references', 'evidence', 'title'), v => host.redact(v)) as Pick<Draft, 'references' | 'evidence' | 'title'>
    const draft: Draft = {
      delegation: host.captureDelegation(), messageId, rootMessageId: request?.rootMessageId ?? messageId, fingerprint, intent, sourceConversationId: id, text: host.redact(input.text),
      requireReply, delivery: 'pending', createdAt: store.nextTime(), ...material, ...pickDefinedFields(input, 'sourceEntryId', 'replyTo'),
      ...(sourceInput && { source: sourceInput }), ...(parent && { parentMessageId: parent.messageId }),
      ...(!parent && (request?.userRequested || human) && { userRequested: true }),
      sourceScope, ...(context.conversationId && context.conversationId !== id && { sentByConversationId: context.conversationId }),
      ...(context.files?.length && { needsFiles: true }), options: pickDefinedFields(input, 'workspaceId', 'isolation', 'requiredWorktreeId', 'whenBusy', 'nextTurnModel', 'nextTurnThinkingLevel', 'thinkingLevel', 'attachments'),
    }
    // Pin the originating submission once. A later turn in the same conversation is a different audience.
    if (requireReply && sourceInput?.conversationId === id && sourceInput.requestId && !draft.sentByConversationId &&
        source.status === 'working' && !source.quiet && source.runSubmissionIds?.length) {
      const original = await host.getConversationSubmission(id, sourceInput.requestId)
      if (original?.status === 'placed' && source.runSubmissionIds.includes(original.id)) draft.sourceSubmissionId = original.id
    }
    checkSource()
    for (const check of checks) check()
    if (reply && request && target) {
      if (!request.replyScope) throw scopeChanged()
      if (input.targetScope && !sameScope(input.targetScope, request.replyScope)) throw scopeChanged()
      if (input.isolation || input.requiredWorktreeId || input.whenBusy) throw invalid('Reply delivery is automatic')
      const previous = store.answer(request)
      const duplicate = previous && previous.intent === intent && previous.text === draft.text && keyOf(previous.evidence) === keyOf(draft.evidence)
      const row: Envelope = { ...draft, targetConversationId: target, targetScope: request.replyScope, replyVersion: request.handoffVersion }
      if (intent === 'ack' || request.stoppedWaiting || !request.requireReply || duplicate || previous?.intent === 'result') row.delivery = 'stored'
      guardMessage(ctx, row, 'send')
      if (directory.get(target)) {
        if (row.delivery === 'pending') delivery.guardDelivery(row)
        else host.guardConversationAccess(target, 'send')
      }
      // Only the run consuming this request can supply a model and elapsed time for its report.
      if (row.delivery === 'pending' && context.conversationId === id && source.status === 'working' && source.model &&
          context.turnInputs?.some(input => input.id === request.inputId)) {
        row.report = { model: source.model, thinkingLevel: source.thinkingLevel,
          ...(source.runStartedAt !== undefined && source.runStartedAt <= row.createdAt && { durationMs: row.createdAt - source.runStartedAt }) }
      }
      await store.save(row)
      return retry(row, context)
    }
    guardChain(store, id, target)
    const { existing, destination, defaults, checkDestination } = selectTarget(ctx, input, undefined, provider, origin)
    const checkExisting = existing && guard(ctx, [existing.id, 'send'], [existing.id, 'run'])
    const targetScope = { pluginId: provider.pluginId, id: destination.id }
    if (request && !sameScope(request.targetScope, targetScope)) throw scopeChanged()
    if (!sameScope(targetScope, sourceScope) && context.callerPrincipal && (input.attachments?.length || input.references?.length || context.files?.length)) throw forbidden()
    draft.replyScope = sourceScope
    draft.replyConversationId = id
    draft.handoffVersion = 0
    if (defaults) draft.creation = { projectDefaults: defaults }
    function check() {
      context.signal?.throwIfAborted()
      checkSource(); checkExisting?.()
      for (const verify of checks) verify()
      if (!directory.allowed(id, sourceScope) || scopeProvider(ctx)?.impl !== provider.impl) throw scopeChanged()
      if (topLevel(ctx, id).stateChangeSeq !== source.stateChangeSeq) throw conflict('Sender changed before admission')
      checkDestination(existing?.id)
      assertCanDispatch(ctx, source.id, context.conversationId)
    }
    check()
    const peer = await resolvePeer(ctx, targetScope, destination, source, { ...input, text: draft.text, title: draft.title }, existing,
      init => store.reserve({ ...draft, targetScope }, init, check), context.signal, context.conversationId)
    const row: Envelope = { ...draft, targetScope, targetConversationId: peer.id, environment: { ...conversationEnvironment(peer), ...omitUndefined({ model: input.model && peer.model }) } }
    // A new peer must replace its reservation even if the sender lost access during creation.
    if (existing) check()
    await store.save(row)
    try {
      check()
      Object.assign(row.environment!, await environmentOf(ctx, peer))
      check()
    } catch (error) {
      row.delivery = 'failed'
      row.error = diagnostic(ctx, error)
      await store.save(row)
      throw error
    }
    return retry(row, context)
  }
  return { send, retry }
}
