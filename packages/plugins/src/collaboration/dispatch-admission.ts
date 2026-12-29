import { createHash, randomUUID } from 'node:crypto'
import { HelmxError, isJsonObject, omitUndefined, pickDefinedFields, type ConversationSummary, type HelmxPluginContext, type PluginActionContext } from '@helmx/protocol'
import { readDraftFiles, saveDraftFiles } from '../draft-input.js'
import { hiddenMembership, matchesSourceScope, sameScope, scopeProvider } from './contracts.js'
import { dispatchDiagnostic, dispatchMeta, requestConflict, type DispatchInput } from './dispatch-actions.js'
import { identity, keyOf, parentLink, status, submissionKey, type Dispatch, type DispatchLedger, type Draft } from './dispatch-ledger.js'
import type { DispatchScope } from './dispatch-scope.js'
import { assertActive, assertAvailable, assertCanDispatch, assertFreshPeer, assertOnline, bindPeer, environmentOf, isolatePeer, resolvePeer, scopeChanged, selectTarget, verifyDispatchEnvironment } from './dispatch-target.js'
import { memberId, topLevel } from './member.js'
import { provenance, workReferences, type registerWorkActions } from './work-actions.js'
import { invalidWork, type createWorkIndex } from './work-index.js'

const guidance = 'Report verified outcomes as result with evidence and the current revision. Report only concrete unresolved obstacles as blocked. Never report back on a report.'
const closed = () => new HelmxError('dispatch_closed', 'This request has already been closed', 409)

const derivedTitleLimit = 24
function deriveWorkTitle(text: string) {
  const plain = text.replace(/```[\s\S]*?```/g, ' ').replace(/`/g, '')
    .replace(/\[Dispatch from #\d+\]/gi, '')
    .replace(/(?:\b(?:dispatch|work)\s*id\s*[:=]?\s*)?\b[a-f\d]{32}\b/gi, '')
    .replace(/(?:委托\s*)?#\d+(?:\s*·\s*[a-f\d]{6})?/gi, '')
  for (const part of plain.split(/[\r\n，。！？；,!?;]|\.(?=\s|$)/)) {
    const goal = part.replace(/^[\s#>*-]+/, '')
      .replace(/^(?:任务|目标|要求|task|goal)\s*[:：]\s*/i, '')
      .replace(/^(?:请(?!求|假)(?:帮我|你)?|帮我|please\s+)/i, '')
      .replace(/\s+/g, ' ').trim()
    if (!/\p{L}/u.test(goal)) continue
    const chars = Array.from(goal)
    if (chars.length <= derivedTitleLimit) return goal
    const prefix = chars.slice(0, derivedTitleLimit - 1).join('')
    const short = /\w/.test(chars[derivedTitleLimit - 1]!) ? prefix.replace(/\s+\w+$/, '') : prefix
    return `${short.trimEnd()}…`
  }
  return '委托工作'
}

function fingerprintOf(input: DispatchInput, context: PluginActionContext) {
  return keyOf(input.parentWorkId, input.targetScope?.pluginId, input.targetScope?.id, input.targetConversationId,
    input.title, input.workspaceId, input.profileId, input.text, input.whenBusy, input.isolation, input.sourceEntryId,
    input.nodeId, input.cwd, input.model, input.thinkingLevel, input.nextTurnModel, input.nextTurnThinkingLevel, input.attachments,
    context.files?.map(f => [f.name, f.mimeType, createHash('sha256').update(f.bytes).digest('hex')]),
    input.references?.map(r => [r.provider, r.id, r.label, r.hint, r.icon, r.target, r.quote?.text, r.quote?.sourceProvider, r.quote?.conversationId]),
    input.expectedScope === undefined ? undefined : [input.expectedScope?.pluginId, input.expectedScope?.id])
}

function dispatchRequest(ctx: HelmxPluginContext, ledger: DispatchLedger, params: DispatchInput, context: PluginActionContext) {
  const input = { ...params, whenBusy: params.whenBusy ?? 'followUp', isolation: params.isolation ?? 'inherit' }
  const sourceConversationId = memberId(input.sourceConversationId, context)
  const source = topLevel(ctx, sourceConversationId)
  const provider = scopeProvider(ctx)
  const origin = provider?.impl.resolve(source.id)
  assertActive(source)
  if (origin?.archived) throw new HelmxError('scope_archived', 'Restore the archived scope before dispatching', 409)
  if (provider?.impl.rootScopeId(source.id) !== origin?.id || (!provider && hiddenMembership(ctx, source.id))) throw scopeChanged()
  if (!matchesSourceScope(ctx, source.id, input.expectedScope, provider, origin)) throw scopeChanged()
  const assertSource = () => {
    const current = scopeProvider(ctx)
    const group = current?.impl.resolve(source.id)
    const sender = topLevel(ctx, source.id)
    assertActive(sender)
    if (current?.impl !== provider?.impl || current?.impl.rootScopeId(source.id) !== origin?.id || group?.id !== origin?.id || group?.archived || (!current && hiddenMembership(ctx, source.id))) throw scopeChanged()
    if (sender.stateChangeSeq !== source.stateChangeSeq) {
      throw new HelmxError('conversation_state_conflict', 'Source changed during dispatch preparation', 409)
    }
  }
  const dispatchId = keyOf(source.id, input.requestId ?? context.callId ?? randomUUID())
  const fingerprint = fingerprintOf(input, context)
  return { source, provider, origin, assertSource, input, context, dispatchId, fingerprint, previous: ledger.records.get(dispatchId) }
}

type DispatchRequest = ReturnType<typeof dispatchRequest>

function planDispatch(
  ctx: HelmxPluginContext, ledger: DispatchLedger, index: ReturnType<typeof createWorkIndex>, work: ReturnType<typeof registerWorkActions>,
  { source, provider, origin, assertSource, input, context, dispatchId, fingerprint, previous }: DispatchRequest,
) {
  const { host } = ctx
  if (previous?.takeover || previous?.stopping) throw invalidWork('A transferred or stopping dispatch cannot be submitted again')
  assertSource()
  const { existing, destination, defaults, checkDestination } = selectTarget(ctx, input, previous, provider, origin)
  if (existing?.id === source.id) throw new HelmxError('validation_error', 'Dispatch requires a different target conversation', 400)
  const bound = context.conversationId === source.id ? index.boundTask(source.id, context.turnInputs?.map(i => i.id), input.parentWorkId) : undefined
  if (bound && input.parentWorkId && input.parentWorkId !== bound.dispatchId) throw invalidWork('Parent does not match the assigned input')
  const parent = work.validateParent(input.parentWorkId ?? bound?.dispatchId, source.id, existing?.id)
  if (existing && previous) verifyDispatchEnvironment(previous, existing)
  const shared = destination?.id === origin?.id ? origin : undefined
  const scope = shared && provider ? { pluginId: provider.pluginId, id: shared.id } : undefined
  const sourceScope = !scope && provider && origin ? { pluginId: provider.pluginId, id: origin.id } : undefined
  const targetScope = !scope && provider && destination ? { pluginId: provider.pluginId, id: destination.id } : undefined
  if (previous && (!sameScope(scope, previous.scope) || !sameScope(sourceScope, previous.sourceScope) || !sameScope(targetScope, previous.targetScope))) {
    throw scopeChanged()
  }
  if (targetScope && context.callerPrincipal && (input.attachments?.length || input.references?.length || context.files?.length)) {
    throw new HelmxError('conversation_scope_violation', 'Scoped callers cannot share materials across projects.', 403)
  }
  const independent = !!provider && !origin && !destination
  const text = host.redact(input.text)
  const title = input.title?.trim()
  const draft: Draft = {
    ...(!existing && { creation: {
      ...(destination && { bindingPending: true as const }),
      ...(defaults && { projectDefaults: defaults, ...pickDefinedFields(input, 'workspaceId') }),
    } }),
    ...(input.sourceEntryId && { sourceEntryId: input.sourceEntryId }),
    ...(independent && { independent: true }),
    ...(scope && { scope }), dispatchId, fingerprint, sourceConversationId: source.id,
    ...(context.conversationId !== undefined && context.conversationId !== source.id && { dispatchedByConversationId: context.conversationId }),
    createdAt: Date.now(), updatedAt: Date.now(), text, state: 'preparing', revision: 1,
    ...(title && { named: true }),
    title: title ? host.redact(title) : deriveWorkTitle(text), ...provenance(context),
    ...(sourceScope && { sourceScope }), ...(targetScope && { targetScope }),
    ...parentLink(parent),
    // Launch approval provenance stays internal. Only explicitly shared draft references go to the peer.
    references: workReferences(context.turnReferences, parent?.references, input.references),
  }
  const checkCreation = () => {
    context.signal?.throwIfAborted()
    assertSource()
    checkDestination()
    assertCanDispatch(ctx, source.id, context.conversationId)
  }
  const resolve = (target?: ConversationSummary) => resolvePeer(ctx, destination, source, { ...input, title: draft.title }, target,
    init => ledger.createPeer(draft, init, checkCreation), context.signal, context.conversationId)
  // Check the snapshot before every mutation and again after reading source files.
  function checkTarget(task: Dispatch, target: ConversationSummary) {
    context.signal?.throwIfAborted()
    assertSource()
    const current = topLevel(ctx, target.id)
    assertActive(current)
    checkDestination(target.id)
    if (task.creation) assertFreshPeer(current)
    if (current.stateChangeSeq !== target.stateChangeSeq) {
      throw new HelmxError('conversation_state_conflict', 'Conversation changed during dispatch preparation', 409)
    }
    assertCanDispatch(ctx, source.id, context.conversationId)
    verifyDispatchEnvironment(task, current)
    assertAvailable(current, input.whenBusy === 'reject')
    assertOnline(ctx, current.nodeId ?? 'local')
    return current
  }
  return { draft, existing, destination, checkCreation, checkDestination, checkTarget, resolve }
}

async function sendToPeer(
  ctx: HelmxPluginContext, ledger: DispatchLedger, task: Dispatch, peer: ConversationSummary,
  { source, assertSource, input, context, dispatchId }: DispatchRequest,
  { checkCreation, checkTarget, checkDestination, destination, resolve }: ReturnType<typeof planDispatch>,
) {
  const { host } = ctx
  if (task.creation?.bindingPending) {
    checkCreation()
    await bindPeer(ctx, ledger, task)
  }
  let target = peer
  if (input.thinkingLevel !== undefined && task.environment.thinkingLevel === undefined) {
    checkTarget(task, peer)
    target = await host.updateConversation(peer.id, { thinkingLevel: input.thinkingLevel })
    task.environment.thinkingLevel = target.thinkingLevel
  }
  if (input.isolation === 'worktree') {
    checkTarget(task, target)
    const isolated = await isolatePeer(ctx, target, context.signal)
    task.worktreeId = isolated.worktreeId
    target = isolated.target
    task.environment.cwd = target.cwd
  }
  if ((input.attachments?.length || context.files?.length) && !task.attachmentIds) {
    checkTarget(task, target)
    const files = await readDraftFiles(ctx, source.id, input.attachments, context.files)
    checkTarget(task, target)
    task.attachmentIds = await saveDraftFiles(ctx, target.id, files)
  }
  task.state = 'sending'
  delete task.error
  await ledger.save(task)
  if (destination) {
    // Revalidate the effective directory (including host defaults), profile and
    // restriction after creation, configuration and any worktree attachment.
    await resolve(target)
  }
  const current = checkTarget(task, target)
  const opts = {
    ...omitUndefined({
      attachments: task.attachmentIds, references: input.references,
      model: input.nextTurnModel, thinkingLevel: input.nextTurnThinkingLevel,
    }),
    requestId: submissionKey(task), meta: dispatchMeta(task), whenBusy: input.whenBusy,
    ...(input.targetConversationId && { preserveTitle: true }),
    assertBeforeCommit: (): undefined => {
      assertSource()
      checkDestination(current.id)
      assertActive(topLevel(ctx, current.id))
    },
    whenPendingAsk: 'reject' as const, expectedStateSeq: current.stateChangeSeq,
  }
  const sender = task.dispatchedByConversationId === undefined ? `#${source.id}`
    : `#${task.dispatchedByConversationId} on behalf of #${source.id}`
  await host.deliverAgentReport(target.id, `[Dispatch from ${sender}]\n${task.text}\n\nDispatch ID ${dispatchId}, revision ${task.revision}. ${guidance}`, opts)
}

export function createDispatchAdmission(ctx: HelmxPluginContext, ledger: DispatchLedger, deps: {
  directory: DispatchScope
  index: ReturnType<typeof createWorkIndex>
  work: ReturnType<typeof registerWorkActions>
  confirm(task: Dispatch): Promise<boolean>
  changed(id: string): void
}) {
  const { host } = ctx
  const { directory, index, work, confirm, changed } = deps
  function receipt(task: Dispatch) {
    if (task.state === 'closed') throw closed()
    return { ...identity(task), revision: task.revision, next: index.view(task).next }
  }

  return async function dispatch(input: DispatchInput, context: PluginActionContext) {
    const request = dispatchRequest(ctx, ledger, input, context)
    const { source, provider, origin, dispatchId, fingerprint, previous } = request
    if (previous && previous.fingerprint !== fingerprint) throw requestConflict()
    if (previous?.takeover && !matchesSourceScope(ctx, source.id, previous.scope ?? previous.sourceScope ?? null, provider, origin)) throw scopeChanged()
    if (previous?.state === 'closed' && directory.placement(previous) === 'moved') throw scopeChanged()
    if (previous && (previous.state === 'closed' || !directory.exists(previous.targetConversationId))) {
      throw closed()
    }
    let humanSource = context.authKind === 'user' && !context.callerPrincipal
    if (input.sourceEntryId !== undefined && !previous) {
      const entry = await host.invokeAction('core:conversations', 'entry', { conversationId: source.id, entryId: input.sourceEntryId })
      if (isJsonObject(entry) && entry.kind === 'helmx.input' && isJsonObject(entry.data) && entry.data.origin === 'human') humanSource = true
    }
    assertCanDispatch(ctx, source.id, context.conversationId)
    if (previous && (previous.state === 'pending' || await confirm(previous))) {
      if (status(previous) === 'closed') throw closed()
      topLevel(ctx, previous.targetConversationId)
      if (input.expectedScope !== undefined) {
        request.assertSource()
        selectTarget(ctx, input, previous, provider, origin)
      }
      if (input.targetScope && (!directory.allowed(previous) || !sameScope(previous.scope ?? previous.targetScope, input.targetScope))) throw scopeChanged()
      return receipt(previous)
    }

    if (!previous) work.assertNewRequest(source.id, fingerprint, context)
    const plan = planDispatch(ctx, ledger, index, work, request)
    const { draft, existing, resolve } = plan
    if (!draft.parentWorkId && (humanSource || draft.inputIds?.length)) draft.userRequested = true
    const peer = await resolve(existing)
    const task: Dispatch = previous ?? { ...draft, targetConversationId: peer.id, environment: await environmentOf(ctx, peer), reports: [] }
    // A tier resolves to a concrete model. Compare the host's snapshot on retries, never the tier name.
    if (input.model !== undefined) task.environment.model ??= peer.model
    if (!draft.independent) delete task.independent
    if (!existing) await ledger.save(task)

    try {
      await sendToPeer(ctx, ledger, task, peer, request, plan)
      if (!await confirm(task)) throw new HelmxError('dispatch_not_admitted', `No submission recorded for dispatch ${dispatchId}`, 409)
    } catch (error) {
      if (task.state === 'sending' && await confirm(task)) return receipt(task)
      if (task.state !== 'pending' && status(task) !== 'closed') {
        task.state = 'failed'
        task.error = dispatchDiagnostic(ctx, error)
        await ledger.save(task)
      }
      throw error
    } finally { if (task.state === 'failed' || task.state === 'sending') changed(task.dispatchId) }
    return receipt(task)
  }
}
