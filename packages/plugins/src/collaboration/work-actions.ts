import {
  contextReferenceKey, HelmxError,
  isConversationArchived,
  type ConversationWithdrawResponse,
  type ConversationSubmissionInfo,
  type ContextReference,
  pickDefinedFields,
  s,
  type HelmxPluginContext,
  type Infer,
  type PluginActionContext,
} from '@helmx/protocol'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID,
  WORK_BINDING_CAPABILITY_ID,
  type ConversationActivityCapability,
  type WorkBindingCapability,
} from '../contracts.js'
import { compactOneLine } from '../search-utils.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { isConsultation } from '../projects/visibility.js'
import { hiddenMembership, sameScope, scopeProvider } from './contracts.js'
import { active, clearWaitAndPause, clearWake, deliveryFailure, keyOf, latestReport, parentLink, submissionKey, unfinished, type Dispatch, type createLedger, type Wake } from './dispatch-ledger.js'
import { dispatchDiagnostic } from './dispatch-actions.js'
import { recordSubmission, type createDispatchProgress } from './dispatch-progress.js'
import { caller, memberId, topLevel } from './member.js'
import { mutation, retryNotification, workCreate, workId, workUpdate, workView, type WorkChange, type WorkUpdate } from './work-contracts.js'
import { assertRevision, invalidWork, workExecutions, type createWorkIndex } from './work-index.js'
import { createWorkWaits, waitDependencies, workWaitSchema } from './work-wait.js'
import { recordReview, registerWorkReplies } from './work-reply.js'
import { readEntry } from './anchors.js'
import { assertOnline, environmentOf, verifyEnvironment } from './dispatch-target.js'

const publishInput = s.object({
  workIds: s.array(workId, { minItems: 1, maxItems: 50, uniqueItems: true }),
  needsUser: s.optional(s.literal(true)),
})
const waitInput = s.object({ ...mutation, wait: workWaitSchema })
type WaitInput = Infer<typeof waitInput>
type Ledger = ReturnType<typeof createLedger>
type Index = ReturnType<typeof createWorkIndex>
const conflict = () => new HelmxError('request_id_conflict', 'This request ID was already used with different parameters', 409)
export function workReferences(...sets: (readonly ContextReference[] | undefined)[]) {
  const records = new Map<string, ContextReference>()
  for (const refs of sets) for (const ref of refs ?? []) records.set(contextReferenceKey(ref), ref)
  return [...records.values()]
}

export function provenance(context: PluginActionContext) {
  const inputs = context.turnInputs?.filter(i => i.origin === 'human') ?? []
  return inputs.length ? { inputIds: inputs.map(i => i.id) } : {}
}

export function registerWorkActions(
  ctx: HelmxPluginContext,
  ledger: Ledger,
  index: Index,
  ports: {
    exclusive<T>(fn: () => Promise<T>, recovery?: boolean): Promise<T>
    running(): boolean
    closeTask(task: Dispatch): Promise<void>
    onSubmission: ReturnType<typeof createDispatchProgress>['onSubmission']
    changed(id: string): void
    allowed(task: Dispatch): boolean
    ownerBinding(id: number): Omit<NonNullable<Dispatch['takeover']>, 'version'> | undefined
    handoffEffects(id: string, worker: number, commit: () => Promise<void>): Promise<void>
    track(task: Dispatch): Promise<void>
    drain(task: Dispatch): Promise<void>
    verifyReports(task: Dispatch): Promise<void>
    uncertain(id: string): boolean
    cancelEffect(id: string): Promise<void>
  },
) {
  const { host } = ctx
  const { exclusive, changed, allowed, track, drain } = ports
  ctx.provide<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID, {
    resolve: index.binding,
    settlement(actor, id, revision) {
      const task = ledger.records.get(id)
      if (!task || task.revision !== revision || actor !== task.targetConversationId || !active(task) || !allowed(task) || task.waiting)
        return 'retain'
      return task.local && actor === index.ownerOf(task) ? 'direct' : 'internal'
    },
  })
  // The caller can regenerate a request ID after a lost tool result. Only the host can identify the same human input.
  function assertNewRequest(source: number, fingerprint: string, context: PluginActionContext) {
    const { inputIds } = provenance(context)
    if (!inputIds) return
    for (const task of ledger.open) {
      if (task.sourceConversationId !== source || task.fingerprint !== fingerprint) continue
      if (task.inputIds?.length === inputIds.length && inputIds.every((id, i) => task.inputIds?.[i] === id)) {
        throw invalidWork(`This input already has work ${task.dispatchId}. Inspect that work and reuse the original requestId on retry.`, 'work_already_registered')
      }
    }
  }
  function validateParent(parentId: string | undefined, source: number, target?: number) {
    const parent = parentId ? index.resolve(parentId) : undefined
    if (parent) index.check(parent, parent.revision, source)
    if (target === undefined) return parent
    // Follow immutable delegation ancestry even after an explicit handover.
    const upstream = new Set([source])
    for (const current of upstream) {
      if (current === target) throw invalidWork('Delegation would return to an upstream worker', 'work_cycle')
      for (const t of ledger.byTarget.get(current) ?? []) {
        if (!unfinished(t)) continue
        upstream.add(t.sourceConversationId)
        for (const ancestor of t.parentSources ?? []) upstream.add(ancestor)
        const owner = index.ownerOf(t)
        if (owner !== undefined) upstream.add(owner)
      }
    }
    return parent
  }
  function children(t: Dispatch) {
    return [...ledger.open].filter(v => v.parentWorkId === t.dispatchId)
  }
  function assertNoCycle(t: Dispatch, input: WaitInput) {
    const pending = new Set(waitDependencies(input.wait))
    for (const id of pending) {
      if (id === t.dispatchId) throw invalidWork('Cyclic wait', 'work_cycle')
      const item = index.resolve(id)
      if (!allowed(item) || item.state === 'closed') throw invalidWork('Dependency unavailable')
      if (item.waiting) for (const nested of waitDependencies(item.waiting.wait)) pending.add(nested)
      for (const child of children(item)) pending.add(child.dispatchId)
    }
  }
  const waits = createWorkWaits(ctx, {
    list: () =>
      Array.from(ledger.open).flatMap(t =>
        t.waiting && !t.paused && !t.stopping && allowed(t)
          ? [{ workId: t.dispatchId, revision: t.revision, targetConversationId: t.targetConversationId, ...t.waiting }]
          : [],
      ),
    dependency: id => {
      const t = ledger.records.get(id)
      return !t || t.state === 'closed' ? 'unavailable' : t.decision ? 'completed' : 'pending'
    },
    wake: (id, revision, reason) =>
      exclusive(async () => {
        const t = ledger.records.get(id)
        if (!t?.waiting || !active(t) || revision !== t.revision || !allowed(t)) return
        const next = { ...t }
        delete next.waiting
        await schedule(next, 'wait', host.redact(reason))
      }, true),
  })
  async function save(t: Dispatch) {
    t.updatedAt = Date.now()
    await ledger.save(t)
    changed(t.dispatchId)
    waits.refresh()
  }
  async function schedule(t: Dispatch, reason: Wake['reason'], text?: string) {
    const recipient = t.targetConversationId
    t.wake = { key: `work:${keyOf(t.dispatchId, t.revision, reason, t.lastCommand?.key, recipient)}`, reason, recipient, ...(text && { text }) }
    await save(t)
    await flush(index.resolve(t.dispatchId))
  }
  const flushing = new Set<string>()
  async function flush(t: Dispatch) {
    const wake = t.wake
    if (!wake || !unfinished(t) || t.paused || t.stopping || !allowed(t) || flushing.has(wake.key)) return
    const id = wake.recipient
    flushing.add(wake.key)
    try {
      const target = topLevel(ctx, id)
      let receipt = await host.getConversationSubmission(id, wake.key)
      if (!receipt) {
        if (wake.queued) throw invalidWork('Missing queued notification receipt. Inspect before continuing.')
        if (target.pendingAskCount || target.status === 'blocked') return
        const busy = target.status === 'working'
        if (busy && wake.reason !== 'amend') return
        const steer = busy && !!target.runSubmissionId && target.runSubmissionId === t.submissionId
        assertOnline(ctx, target.nodeId ?? 'local')
        const recheckEnvironment = await verifyEnvironment(ctx, t, target)
        if (!allowed(t)) throw invalidWork('Work scope unavailable')
        const content = wake.text ?? (wake.reason === 'amend' ? t.lastCommand?.change.text : undefined) ?? t.requirement ?? t.text
        await host.deliverAgentReport(
          id,
          `[Work ${t.dispatchId} revision ${t.revision} · ${wake.reason}]\n${content}\nRead the original brief and all changes via dispatches before acting. Do not repeat unconfirmed external actions.`,
          {
            requestId: wake.key,
            assertBeforeCommit: () => {
              if (!allowed(t)) throw invalidWork('Work scope unavailable')
              recheckEnvironment(topLevel(ctx, id))
            },
            ...(wake.reason === 'nudge' && { quiet: true }),
            whenPendingAsk: 'reject',
            whenBusy: steer ? 'steer' : busy ? 'followUp' : 'reject',
            expectedStateSeq: target.stateChangeSeq,
            meta: { renderer: 'collaboration:work', workId: t.dispatchId, revision: t.revision, reason: wake.reason },
          },
        )
        receipt = await host.getConversationSubmission(id, wake.key)
      }
      if (!receipt) throw invalidWork('Work notification not placed. Inspect before continuing.')
      await confirmWake(t, wake, receipt)
    } catch (e) {
      if (t.wake !== wake) throw e
      const error = dispatchDiagnostic(ctx, e)
      const issue = deliveryFailure(wake.issue, t.revision, wake.reason, error)
      const failed = { ...t, wake: { ...wake, issue } }
      if (wake.issue?.error === error) await ledger.save(failed)
      else await save(failed)
    } finally {
      flushing.delete(wake.key)
    }
  }
  async function confirmWake(t: Dispatch, wake: Wake, receipt: ConversationSubmissionInfo) {
    if (receipt.unplaced) return ports.closeTask(t)
    if (receipt.status === 'queued') {
      ledger.queued.add(t)
      if (!wake.queued) await save({ ...t, wake: { ...wake, queued: true } })
      return
    }
    const id = wake.recipient
    const priorInputs = []
    for (const prior of inputsOf(t)) {
      if (prior.key === wake.key) continue
      const prev = await host.getConversationSubmission(id, prior.key)
      if (prev?.status === 'queued' || prev?.status === 'placed') priorInputs.push(prior)
    }
    const next = { ...t, priorInputs, inputKey: wake.key }
    recordSubmission(next, receipt)
    clearWake(next, 'delivered')
    await save(next)
    ports.onSubmission(t, receipt)
  }
  function inputsOf(t: Dispatch) {
    return [...(t.priorInputs ?? []), ...(t.submissionId ? [{ key: submissionKey(t), id: t.submissionId }] : [])]
  }
  async function withdraw(t: Dispatch, abort: boolean, actor?: number) {
    const id = t.targetConversationId
    if (!getConversationOrUndefined(host, id)) return
    const keys = new Set(inputsOf(t).map(i => i.key))
    if (t.wake) keys.add(t.wake.key)
    for (const key of keys) {
      let sub = await host.getConversationSubmission(id, key)
      if (!sub && key === t.wake?.key) continue
      if (!sub) throw invalidWork('Missing admission receipt. Inspect the worker before retrying.')
      if (sub.status === 'queued') {
        const result = (await host.invokeAction('core:conversations', 'withdraw', {
          conversationId: id,
          submissionId: sub.id,
        })) as ConversationWithdrawResponse
        if (result.status === 'withdrawn') continue
        sub = await host.getConversationSubmission(id, key)
        if (!sub || sub.status === 'queued') throw invalidWork('Withdrawal could not be confirmed')
      }
      if (!abort || sub.status !== 'placed') continue
      const worker = topLevel(ctx, id)
      if (worker.status !== 'working' && worker.status !== 'blocked') continue
      if (actor === id) throw new HelmxError('self_mutation_forbidden', 'Cannot abort your own executing conversation', 409)
      if (worker.runSubmissionId !== sub.id) throw invalidWork('Shared execution cannot be stopped safely. Inspect the target first.')
      await host.abortAgentSubmission(id, key, worker.stateChangeSeq)
    }
  }
  // Check the entire dependency tree before persisting any stop intent or withdrawing inputs.
  function assertStoppable(t: Dispatch, cancel: boolean, actor?: number) {
    const worker = getConversationOrUndefined(host, t.targetConversationId)
    if (!cancel && (t.state !== 'pending' || t.stopping?.cancel || !worker))
      throw invalidWork('Only work with an available execution conversation can be paused')
    if (actor === t.targetConversationId && worker?.runSubmissionId && inputsOf(t).some(input => input.id === worker.runSubmissionId)) {
      throw new HelmxError('self_mutation_forbidden', 'Cannot abort your own executing conversation', 409)
    }
    for (const child of children(t)) {
      if (!cancel && child.paused) continue
      if (!allowed(child) || index.ownerOf(child) !== t.targetConversationId || ports.uncertain(child.dispatchId))
        throw invalidWork('A dependent work item needs separate verification')
      assertStoppable(child, cancel, actor)
    }
  }
  async function stop(t: Dispatch, cancel: boolean, actor?: number) {
    const revision = t.stopping?.revision ?? t.revision
    t.stopping = { revision, cancel }
    await save(t)
    try {
      for (const child of children(t)) {
        if (!cancel && child.paused) continue
        if (!allowed(child) || index.ownerOf(child) !== t.targetConversationId || ports.uncertain(child.dispatchId))
          throw invalidWork('A dependent work item needs separate verification')
        const next = { ...child }
        await stop(next, cancel, actor)
        if (!cancel) next.pausedBy = t.dispatchId
        next.revision++
        await save(next)
        await track(child)
        await drain(child)
      }
      await ports.cancelEffect(t.dispatchId)
      await withdraw(t, true, actor)
      clearWake(t)
      const targets = new Set([t.targetConversationId])
      for (const { impl } of ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)) {
        const revs = new Set(
          impl
            .active(targets)
            .filter(a => a.execution.workId === t.dispatchId)
            .map(a => a.execution.revision ?? revision),
        )
        revs.add(revision)
        for (const rev of revs) await impl.abortWork?.(t.dispatchId, rev)
      }
      const missing: string[] = []
      const live = workExecutions(ctx, targets, missing).has(t.dispatchId)
      const current = getConversationOrUndefined(host, t.targetConversationId)
      if (!cancel && !current) throw invalidWork('The execution conversation was deleted before the pause completed')
      if (live || missing.length || (t.submissionId && current?.runSubmissionId === t.submissionId))
        throw invalidWork('Unable to verify stop. Recheck before resuming.')
      if (cancel) {
        t.state = 'closed'
        clearWaitAndPause(t)
      } else t.paused = true
      delete t.stopping
      ledger.unwatch(index.resolve(t.dispatchId))
    } catch (e) {
      t.stopping = { revision, cancel, error: host.redact(String(e)).slice(0, 300) }
      await save(t)
      throw e
    }
  }
  async function resumeChildren(parent: Dispatch) {
    for (const child of children(parent)) {
      if (child.pausedBy !== parent.dispatchId) continue
      if (!allowed(child) || index.ownerOf(child) !== parent.targetConversationId) throw invalidWork('The owner of a paused child changed')
      const next = { ...child, revision: child.revision + 1 }
      delete next.paused
      delete next.pausedBy
      await resumeChildren(next)
      if (next.waiting) await save(next)
      else await schedule(next, 'resume')
    }
  }
  async function apply(input: WorkUpdate | WaitInput, context: PluginActionContext) {
    const takeover = 'operation' in input && input.operation === 'takeover'
    if (takeover && context.callerPrincipal) throw new HelmxError('forbidden', 'Scoped callers cannot transfer responsibility for work', 403)
    const participant = memberId(input.conversationId, context)
    topLevel(ctx, participant)
    const actor = caller(context.conversationId ?? participant, context)
    const current = index.resolve(input.workId)
    const operation = 'wait' in input ? 'wait' : input.operation
    const text = 'text' in input ? input.text?.trim() : undefined
    const message = 'userMessage' in input ? input.userMessage?.trim() : undefined
    if (message && !['accept', 'pause', 'cancel'].includes(operation)) throw invalidWork('A public message requires accept, pause or cancel')
    const key = `${current.dispatchId}:${keyOf(participant, input.requestId)}`
    const fingerprint = keyOf(
      participant,
      input.expectedRevision,
      operation,
      text,
      message,
      'reportId' in input && input.reportId,
      takeover && input.expectedOwnerConversationId,
      takeover && input.expectedOwnerVersion,
      takeover && input.expectedOwnerScope?.pluginId,
      takeover && input.expectedOwnerScope?.id,
      'wait' in input && input.wait,
    )
    const cached = ledger.command(key)
    if (cached) {
      if (cached.fingerprint !== fingerprint) throw conflict()
      return index.view(current)
    }
    assertRevision(current, input.expectedRevision)
    if (takeover && unfinished(current)) await ports.verifyReports(current)
    const t = { ...current }
    if (!unfinished(t) || !allowed(t)) throw invalidWork('Work is closed or unavailable')
    const owner = index.ownerOf(t)
    if (!takeover && t.stopping && operation !== (t.stopping.cancel ? 'cancel' : 'pause')) throw invalidWork('Resolve the pending stop before other changes')
    if (ports.uncertain(t.dispatchId) && operation !== 'cancel') throw invalidWork('Verify the external outcome before changing this work')
    const worker = participant === t.targetConversationId
    const owns = participant === owner
    if (!takeover && !owns && (!worker || (t.takeover && operation !== 'wait'))) {
      throw new HelmxError('conversation_scope_violation', 'Only the responsible conversations can change work', 403)
    }
    delete t.review
    if (owns && actor === owner && ['accept', 'pause', 'cancel'].includes(operation)) recordReview(t, actor, context, message && host.redact(message))
    if (takeover) {
      const version = t.takeover?.version ?? 0
      if (input.expectedOwnerConversationId !== (owner ?? null) || input.expectedOwnerVersion !== version)
        throw invalidWork('Work owner changed. Refresh before taking over.', 'work_owner_conflict')
      if (owns) throw invalidWork('This conversation already owns the work')
      const binding = ports.ownerBinding(participant)
      if (!binding) {
        throw new HelmxError('conversation_scope_violation', 'Choose an active top-level conversation with verified membership', 403)
      }
      if (!index.canTransfer(t, owner)) {
        throw invalidWork('Resolve outstanding receipts before transferring responsibility')
      }
      if (!sameScope(binding.scope, input.expectedOwnerScope))
        throw invalidWork('The selected conversation changed projects. Review its new scope.', 'work_owner_conflict')
      // A handoff replaces lastCommand, never the content of an outstanding amendment.
      if (t.wake?.reason === 'amend' && !t.wake.text) t.wake = { ...t.wake, text: t.lastCommand?.change.text }
      t.takeover = { ...binding, version: version + 1 }
    } else if (operation === 'accept') {
      if (!t.local && actor === t.targetConversationId && context.authKind !== 'user') {
        throw new HelmxError('self_mutation_forbidden', 'The executing conversation cannot accept its own delegated work', 409)
      }
      const report = latestReport(t)
      if (
        !owns ||
        !report ||
        report.kind !== 'result' ||
        !('reportId' in input) ||
        input.reportId !== report.reportId ||
        report.delivery === 'pending' ||
        t.paused
      )
        throw invalidWork('This report is not ready for acceptance')
      const missing: string[] = []
      const runs = workExecutions(ctx, new Set([t.targetConversationId]), missing)
      if (missing.length) throw invalidWork(`Cannot verify active executions: ${missing.join(', ')}`)
      if (children(t).length || runs.has(t.dispatchId) || index.view(t).ask) throw invalidWork('Related work is still running')
      t.decision = { actor, reportId: report.reportId, revision: t.revision, at: Date.now(), reason: host.redact(text ?? '') }
      clearWake(t)
    } else if (operation === 'cancel' || operation === 'pause') {
      if (operation === 'cancel' && !owns) throw invalidWork('Only the owner can cancel work')
      if (operation === 'pause' && t.paused) throw invalidWork('Already paused')
      const stopCaller = context.authKind === 'user' ? undefined : context.conversationId
      assertStoppable(t, operation === 'cancel', stopCaller)
      await stop(t, operation === 'cancel', stopCaller)
    } else if ('wait' in input) {
      if (!worker || !active(t) || t.waiting || t.wake) throw invalidWork('Only active work can start waiting')
      assertNoCycle(t, input)
      t.waiting = { wait: input.wait, since: Date.now() }
    } else {
      if (!getConversationOrUndefined(host, t.targetConversationId)) throw invalidWork('The execution conversation was deleted')
      if (t.pausedBy) throw invalidWork('Resume the parent work item first')
      if (operation === 'resume' && !t.paused) throw invalidWork('Only paused work can resume')
      if (operation === 'amend' && (!text || t.paused)) throw invalidWork('An active work item requires a nonempty amendment')
      if (t.state !== 'pending' || t.wake) throw invalidWork('Resolve the pending submission before changing the work')
      if (operation === 'resume') await resumeChildren(t)
      delete t.paused
      if (operation === 'amend') {
        t.requirement = compactOneLine(host.redact(text!), 220)
        t.references = workReferences(t.references, context.turnReferences)
        delete t.waiting
      }
    }
    if (operation !== 'accept' && operation !== 'wait' && operation !== 'takeover') t.revision++
    const inputs = provenance(context)
    if (operation === 'amend' || operation === 'wait') {
      const fresh = inputs.inputIds?.some(id => !t.inputIds?.includes(id) && !t.lastCommand?.change.inputIds?.includes(id))
      if (fresh || (!context.turnInputs?.length && !context.callerPrincipal)) delete t.automaticChanges
      else {
        const progress = keyOf(operation, text, 'wait' in input && input.wait, latestReport(t)?.evidence, latestReport(t)?.summary)
        const recent = t.automaticChanges ?? []
        if (recent.includes(progress) || recent.length >= 4)
          throw invalidWork('Automatic changes exhausted. Check new evidence or ask for a decision.', 'work_progress_required')
        t.automaticChanges = [...recent, progress]
      }
    }
    const change: WorkChange = {
      operation,
      revision: t.revision,
      text: host.redact(text || operation),
      createdAt: Math.max(Date.now(), (t.lastCommand?.change.createdAt ?? 0) + 1),
      actor,
      ...inputs,
    }
    t.lastCommand = { key, fingerprint, change }
    if (operation === 'amend') await ports.cancelEffect(t.dispatchId)
    if (operation === 'amend' && context.conversationId === t.targetConversationId && context.turnInputs?.length) {
      // The executing conversation already received this change. Never echo it into a second turn.
      delete t.turnEnded
      await save(t)
    } else if ((operation === 'amend' || operation === 'resume') && !t.waiting) {
      await schedule(t, operation)
    } else if (takeover && t.local && !current.takeover) {
      await ports.handoffEffects(t.dispatchId, t.targetConversationId, () => save(t))
    } else await save(t)
    const committed = index.resolve(t.dispatchId)
    await track(committed)
    if (t.decision || t.state === 'closed') changed(t.dispatchId)
    await drain(committed)
    return index.view(committed)
  }
  const publish = registerWorkReplies(ctx, ledger, index, ports.running)
  ctx.action({
    id: 'work_publish',
    exposeToPrompt: false,
    inputSchema: publishInput,
    outputSchema: s.object({ published: s.literal(true) }),
    description:
      'Replace the automatic conclusion with your final reply. Include all accepted workIds from this review, verified outcomes and links. For a real user decision or final failure on blocked or uncertain work, set needsUser=true and explain the cause and next step. Never repeat a pending ask, internal progress or rework.',
    handler({ workIds, needsUser }: Infer<typeof publishInput>, context) {
      return publish(workIds, caller(undefined, context), context, needsUser)
    },
  })
  ctx.action({
    id: 'work_update',
    exposeToPrompt: false,
    description:
      'Change assigned work using its current revision. Amend for corrections or rework, accept the exact verified reportId, pause, resume or cancel. In quiet review include userMessage with the public outcome on accept, or the reason and next step on pause/cancel when user action is needed. Set conversationId to the responsible participant. For takeover set it to the new owner and pass expectedOwnerScope (null if independent). Pin the current owner with expectedOwnerConversationId (null if unassigned) and expectedOwnerVersion. Use a stable requestId.',
    inputSchema: workUpdate,
    outputSchema: workView,
    handler: (input: WorkUpdate, context) => exclusive(() => apply(input, context)),
  })
  ctx.action({
    id: 'work_retry_notification', exposeToPrompt: false,
    description: 'Recheck a failed work notification and retry with its original delivery key. Never reruns the work or changes the revision.',
    inputSchema: retryNotification, outputSchema: workView,
    handler: (input: Infer<typeof retryNotification>, context) => exclusive(async () => {
      const participant = memberId(input.conversationId, context)
      topLevel(ctx, participant)
      const task = index.resolve(input.workId)
      assertRevision(task, input.expectedRevision)
      if (participant !== index.ownerOf(task) && participant !== task.targetConversationId) throw invalidWork('Only a participant may retry delivery')
      if (!unfinished(task) || task.paused || task.stopping || !allowed(task) || index.view(task).notification?.id !== input.notificationId)
        throw invalidWork('Notification changed or no longer pending')
      if (task.wake) await flush(task)
      else await drain(task)
      return index.view(task)
    }),
  })
  ctx.action({
    id: 'work_wait',
    exposeToPrompt: false,
    description:
      'Persist a condition for active work and return. Do not poll. On wake, recheck the actual condition and authority before acting.',
    inputSchema: waitInput,
    outputSchema: workView,
    handler: (input: WaitInput, context) => exclusive(() => apply(input, context)),
  })
  ctx.action({
    id: 'work_create',
    exposeToPrompt: false,
    description:
      'Record a local commitment before promising later follow-up, waiting or verification. First look for matching work. Reuse open work for corrections. Ordinary replies and one-off executions need no record. Use dispatch alone for a peer assignment. Retry with the same requestId.',
    inputSchema: workCreate,
    outputSchema: workView,
    handler: (input: Infer<typeof workCreate>, context) =>
      exclusive(async () => {
        const id = memberId(input.conversationId, context)
        const actor = topLevel(ctx, id)
        if (isConsultation(actor)) throw invalidWork('A temporary consultation cannot own ongoing work.', 'consult_transient')
        const dispatchId = keyOf(id, input.requestId)
        const fingerprint = keyOf('local', input.title, input.text, input.parentWorkId, input.sourceEntryId)
        const previous = ledger.records.get(dispatchId)
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw conflict()
          return index.view(previous)
        }
        assertNewRequest(id, fingerprint, context)
        if (input.sourceEntryId) await readEntry(ctx, id, input.sourceEntryId)
        const parent = validateParent(input.parentWorkId, id)
        const provider = scopeProvider(ctx)
        const group = provider?.impl.resolve(id)
        if (!input.title.trim()) throw new HelmxError('validation_error', 'A title is required', 400)
        if (group?.archived || isConversationArchived(actor) || (!provider && hiddenMembership(ctx, id)))
          throw invalidWork('Scope unavailable or archived')
        const now = Date.now()
        const task: Dispatch = {
          dispatchId,
          fingerprint,
          local: true,
          sourceConversationId: id,
          targetConversationId: id,
          revision: 1,
          state: 'pending',
          createdAt: now,
          updatedAt: now,
          text: host.redact(input.text.trim()),
          title: host.redact(input.title.trim()),
          environment: await environmentOf(ctx, actor),
          reports: [],
          ...provenance(context),
          ...parentLink(parent), ...pickDefinedFields(input, 'sourceEntryId'),
          ...(group && provider ? { scope: { pluginId: provider.pluginId, id: group.id } } : { independent: true }),
          references: workReferences(context.turnReferences, parent?.references),
        }
        await save(task)
        return index.view(task)
      }),
  })
  return { assertNewRequest, validateParent, waits, flush, confirmWake, schedule, children, withdraw }
}
