import {
  HelmxError, isConversationArchived, pickDefinedFields, s, type HelmxPluginContext, type Infer, type PluginActionContext,
} from '@helmx/protocol'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, WORK_BINDING_CAPABILITY_ID, type ConversationActivityCapability, type WorkBindingCapability } from '../contracts.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { hiddenMembership, scopeProvider } from './contracts.js'
import { active, keyOf, latestReport, submissionKey, unfinished, type Dispatch, type createLedger, type Wake } from './dispatch-ledger.js'
import { caller, topLevel } from './member.js'
import { mutation, workCreate, workId, workUpdate, workView, type WorkChange, type WorkUpdate } from './work-contracts.js'
import { assertRevision, invalidWork, workExecutions, type createWorkIndex } from './work-index.js'
import { createWorkWaits, waitDependencies, workWaitSchema } from './work-wait.js'
import { readEntry } from './anchors.js'
import { assertOnline } from './dispatch-target.js'

const publishInput = s.object({workIds:s.array(workId,{minItems:1,maxItems:50,uniqueItems:true})})
const waitInput = s.object({ ...mutation, wait: workWaitSchema })
type WaitInput = Infer<typeof waitInput>
type Ledger = ReturnType<typeof createLedger>
type Index = ReturnType<typeof createWorkIndex>
const conflict = () => new HelmxError('request_id_conflict', 'This request ID was already used with different parameters', 409)
export function provenance(context: PluginActionContext) {
  const inputs = context.turnInputs?.filter(i => i.origin === 'human') ?? []
  return inputs.length ? { inputIds: inputs.map(i => i.id) } : {}
}

export function registerWorkActions(ctx: HelmxPluginContext, ledger: Ledger, index: Index, ports: {
  exclusive<T>(fn: () => Promise<T>, recovery?: boolean): Promise<T>
  changed(id: string): void
  allowed(task: Dispatch): boolean
  track(task: Dispatch, admitted?: boolean): Promise<void>
  drain(task: Dispatch): Promise<void>
  uncertain(id: string): boolean
  verifyEnvironment(task: Dispatch, target: ReturnType<typeof topLevel>): void
}) {
  const { host } = ctx
  const { exclusive, changed, allowed, track, drain } = ports
  ctx.provide<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID, { resolve: index.binding })
  function validateParent(parentId: string | undefined, source: number, target?: number) {
    const parent = parentId ? index.resolve(parentId) : undefined
    if (parent) index.check(parent,parent.revision,source)
    if (target === undefined) return parent
    const visited = new Set<number>([target])
    const queue = [target]
    // Independent peer conversations are roots. Their execution depth cannot detect a delegation cycle.
    for (const current of queue) {
      if (current === source) throw invalidWork('Delegation would return to an upstream worker', 'work_cycle')
      for (const t of ledger.open) if (!t.local && index.ownerOf(t) === current && !visited.has(t.targetConversationId)) {
        queue.push(t.targetConversationId)
        visited.add(t.targetConversationId)
      }
    }
    return parent
  }
  function children(t: Dispatch) { return [...ledger.open].filter(v => v.parentWorkId === t.dispatchId) }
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
    list: () => Array.from(ledger.open).flatMap(t => t.waiting && !t.paused && !t.stopping && allowed(t)
      ? [{ workId: t.dispatchId, revision: t.revision, targetConversationId: t.targetConversationId, ...t.waiting }] : []),
    completed: id => !!ledger.records.get(id)?.decision,
    wake: (id, revision, reason) => exclusive(async () => {
      const t = ledger.records.get(id)
      if (!t?.waiting || !active(t) || revision !== t.revision || !allowed(t)) return
      delete t.waiting
      await schedule(t, 'wait', host.redact(reason))
    },true),
  })
  async function save(t: Dispatch) {
    t.updatedAt = Date.now()
    await ledger.save(t)
    changed(t.dispatchId)
    waits.refresh()
  }
  async function schedule(t: Dispatch, reason: Wake['reason'], text: string, recipient = t.targetConversationId) {
    t.wake = { key: `work:${keyOf(t.dispatchId,t.revision,reason,t.lastCommand?.key,recipient)}`, reason, recipient, text }
    await save(t)
    await flush(t)
  }
  const flushing = new Set<string>()
  async function flush(t: Dispatch) {
    const wake = t.wake
    if (!wake || !unfinished(t) || t.paused || t.stopping || !allowed(t) || flushing.has(wake.key)) return
    const id = wake.recipient
    if (wake.reason === 'review' && index.ownerOf(t) !== id) return
    flushing.add(wake.key)
    try {
      const target = topLevel(ctx,id)
      let receipt = await host.getConversationSubmission(id,wake.key)
      if (!receipt) {
        if (target.pendingAskCount || target.status === 'blocked') return
        const busy = target.status === 'working'
        if (busy && wake.reason !== 'amend') return
        const steer = busy && !!target.runSubmissionId && target.runSubmissionId === t.submissionId
        assertOnline(ctx,target.nodeId ?? 'local')
        if (id === t.targetConversationId) ports.verifyEnvironment(t,target)
        if (!allowed(t)) throw invalidWork('Work scope unavailable')
        await host.deliverAgentReport(id, `[Work ${t.dispatchId} revision ${t.revision} · ${wake.reason}]\n${wake.text}\nRead the current work before acting. Do not repeat unconfirmed external actions.`, {
          requestId: wake.key, whenPendingAsk: 'reject', whenBusy: steer ? 'steer' : busy ? 'followUp' : 'reject', expectedStateSeq: target.stateChangeSeq,
          meta: {renderer:'collaboration:work', workId:t.dispatchId, revision:t.revision, reason:wake.reason},
        })
        receipt = await host.getConversationSubmission(id,wake.key)
      }
      if (!receipt || receipt.unplaced) throw invalidWork('Work notification not placed. Inspect before continuing.')
      if (wake.reason !== 'review') {
        t.inputKey = wake.key
        t.submissionId = receipt.id
        delete t.progressDue
        delete t.turnEnded
        if (receipt.status === 'done') t.turnEnded = true
        if (receipt.status === 'queued') ledger.queued.add(t)
      }
      delete t.wake
      await save(t)
    } catch(e) {
      const diagnostic = host.redact(String(e)).slice(0,300)
      if (t.wake && wake.error !== diagnostic) { wake.error = diagnostic; await save(t) }
    } finally { flushing.delete(wake.key) }
  }
  async function stop(t: Dispatch, cancel: boolean, actor: number, bound: boolean) {
    const w = getConversationOrUndefined(host,t.targetConversationId)
    const sub = w && t.submissionId ? await host.getConversationSubmission(w.id,submissionKey(t)) : undefined
    const abortRoot = w && (w.status === 'working' || w.status === 'blocked') && !!w.runSubmissionId && w.runSubmissionId === t.submissionId
    if (abortRoot && bound && w.id === actor) throw new HelmxError('self_mutation_forbidden','Cannot abort your own executing conversation',409)
    if (sub?.status === 'placed' && !abortRoot && !t.turnEnded && w && (w.status === 'working' || w.status === 'blocked')) throw invalidWork('Shared execution cannot be stopped safely. Inspect the target first.')
    const unfinishedChildren = children(t)
    if (unfinishedChildren.length) throw invalidWork('Resolve or stop related child work before closing this item')
    const revision = t.stopping?.revision ?? t.revision
    t.stopping = {revision,cancel}
    delete t.wake
    await save(t)
    try {
      if (sub?.status === 'queued') await host.invokeAction('core:conversations','withdraw',{conversationId:t.targetConversationId,submissionId:sub.id})
      if (abortRoot) await host.abortAgentSubmission(w.id,submissionKey(t),w.stateChangeSeq)
      const targets = new Set([t.targetConversationId])
      for (const {impl} of ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)) {
        const revs = new Set(impl.active(targets).filter(a => a.execution.workId === t.dispatchId).map(a => a.execution.revision ?? revision))
        revs.add(revision)
        for (const rev of revs) await impl.abortWork?.(t.dispatchId,rev)
      }
      const missing: string[] = []
      const live = workExecutions(ctx,targets,missing).has(t.dispatchId)
      const current = getConversationOrUndefined(host,t.targetConversationId)
      if (live || missing.length || (t.submissionId && current?.runSubmissionId === t.submissionId)) throw invalidWork('Unable to verify stop. Recheck before resuming.')
      if (cancel) { t.state='closed'; delete t.waiting; delete t.paused }
      else t.paused = true
      delete t.stopping
      ledger.unwatch(t)
    } catch(e) {
      t.stopping = {revision,cancel,error:host.redact(String(e)).slice(0,300)}
      await save(t)
      throw e
    }
  }
  async function apply(input: WorkUpdate | WaitInput, context: PluginActionContext) {
    const actor = caller(input.conversationId,context)
    topLevel(ctx,actor)
    const t = index.resolve(input.workId)
    const owner = index.ownerOf(t)
    const operation = 'wait' in input ? 'wait' : input.operation
    const text = 'text' in input ? input.text?.trim() : undefined
    const key = `${t.dispatchId}:${keyOf(actor,input.requestId)}`
    const fingerprint = keyOf(actor,input.expectedRevision,operation,text,'reportId' in input && input.reportId,'wait' in input && input.wait)
    const cached = ledger.command(key)
    if (cached) {
      if (cached.fingerprint !== fingerprint) throw conflict()
      return index.view(t)
    }
    assertRevision(t,input.expectedRevision)
    if (!unfinished(t) || !allowed(t)) throw invalidWork('Work is closed or unavailable')
    if (t.stopping && operation !== (t.stopping.cancel ? 'cancel' : 'pause')) throw invalidWork('Resolve the pending stop before other changes')
    if (ports.uncertain(t.dispatchId) && operation !== 'cancel') throw invalidWork('Verify the external outcome before changing this work')
    const worker = actor === t.targetConversationId
    const owns = actor === owner
    if (!owns && !worker) throw new HelmxError('conversation_scope_violation','Only the responsible conversations can change work',403)
    if (operation === 'takeover') {
      if (owner || !worker || context.authKind !== 'user') throw invalidWork('A human may take over orphaned work at its target')
      t.takeover = actor
    } else if (operation === 'accept') {
      const report = latestReport(t)
      if (!owns || !report || report.kind !== 'result' || !('reportId' in input) || input.reportId !== report.reportId || report.delivery === 'pending' || t.paused) throw invalidWork('This report is not ready for acceptance')
      if (children(t).length || index.view(t).runIds?.length) throw invalidWork('Related work is still running')
      t.decision = {actor,reportId:report.reportId,revision:t.revision,at:Date.now(),reason:host.redact(text ?? '')}
      delete t.wake
    } else if (operation === 'cancel' || operation === 'pause') {
      if (operation === 'cancel' && !owns) throw invalidWork('Only the owner can cancel work')
      if (t.paused && operation === 'pause') throw invalidWork('Already paused')
      await stop(t,operation==='cancel',actor,context.authKind !== 'user' && context.conversationId !== undefined)
    } else if ('wait' in input) {
      if (!worker || !active(t) || t.waiting || t.wake) throw invalidWork('Only active work can start waiting')
      assertNoCycle(t,input)
      t.waiting = {wait:input.wait,since:Date.now()}
    } else {
      if (operation === 'resume' && !t.paused) throw invalidWork('Only paused work can resume')
      if (operation === 'amend' && (!text || t.paused)) throw invalidWork('An active work item requires a nonempty amendment')
      if (t.state !== 'pending' || t.wake) throw invalidWork('Resolve the pending submission before changing the work')
      delete t.paused
      if (operation === 'amend') {
        t.requirement = host.redact(text!)
        delete t.waiting
      }
    }
    if (operation !== 'accept' && operation !== 'wait' && operation !== 'takeover') t.revision++
    const change: WorkChange = {operation,revision:t.revision,text:host.redact(text || operation),createdAt:Math.max(Date.now(),(t.lastCommand?.change.createdAt ?? 0)+1),actor,...provenance(context)}
    t.lastCommand = {key,fingerprint,change}
    if (operation === 'amend' && worker && context.turnInputs?.length) {
      // The executing conversation already received this change. Never echo it into a second turn.
      delete t.turnEnded
      await save(t)
    } else if ((operation === 'amend' || operation === 'resume') && !t.waiting) {
      await schedule(t,operation,text ?? t.requirement ?? t.text)
    } else await save(t)
    await track(t)
    if (t.decision || t.state === 'closed') changed(t.dispatchId)
    await drain(t)
    return index.view(t)
  }
  ctx.action({
    id:'work_publish', inputSchema:publishInput, outputSchema:s.object({published:s.literal(true)}),
    description:'During internal review, make the final reply visible for accepted outcomes or a real decision needed from the user. Combine related outcomes. Omit for internal progress or rework.',
    handler({workIds}:Infer<typeof publishInput>,context) {
      const actor = caller(undefined,context)
      for (const id of workIds) {
        const task = index.resolve(id)
        const {phase,ownerConversationId} = index.view(task)
        if (actor !== ownerConversationId || !['completed','blocked','uncertain','cancelled'].includes(phase)) throw invalidWork('Review and accept results before publishing')
      }
      if (!context.publishTurnReply) throw invalidWork('No current model turn to publish')
      context.publishTurnReply()
      return {published:true as const}
    },
  })
  ctx.action({ id:'work_update', description:'Change assigned work using its current revision. Amend for corrections or rework, accept the exact verified reportId, pause, resume, cancel or explicitly take over orphaned work. Use a stable requestId.',inputSchema:workUpdate,outputSchema:workView,
    handler:(input:WorkUpdate,context) => exclusive(() => apply(input,context)) })
  ctx.action({ id:'work_wait', description:'Persist a condition for active work and return. Do not poll. On wake, recheck the actual condition and authority before acting.',inputSchema:waitInput,outputSchema:workView,
    handler:(input:WaitInput,context) => exclusive(() => apply(input,context)) })
  ctx.action({ id:'work_create', description:'Record a commitment the current conversation owns across turns. For independent peer work use dispatch instead. Use a stable requestId.',inputSchema:workCreate,outputSchema:workView,
    handler:(input:Infer<typeof workCreate>,context) => exclusive(async () => {
      const id = caller(input.conversationId,context)
      const actor = topLevel(ctx,id)
      const dispatchId = keyOf(id,input.requestId)
      const fingerprint = keyOf('local',input.title,input.text,input.parentWorkId,input.sourceEntryId)
      const previous = ledger.records.get(dispatchId)
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw conflict()
        return index.view(previous)
      }
      if (input.sourceEntryId) await readEntry(ctx,id,input.sourceEntryId)
      const parent = validateParent(input.parentWorkId,id)
      const provider = scopeProvider(ctx)
      const group = provider?.impl.resolve(id)
      if (!input.title.trim()) throw new HelmxError('validation_error','A title is required',400)
      if (group?.archived || isConversationArchived(actor) || (!provider && hiddenMembership(ctx,id))) throw invalidWork('Scope unavailable or archived')
      const now = Date.now()
      const task: Dispatch = {
        dispatchId, fingerprint, local:true, sourceConversationId:id, targetConversationId:id, revision:1,
        state:'pending', route:'source', createdAt:now, updatedAt:now, text:host.redact(input.text.trim()),title:host.redact(input.title.trim()),
        environment:{profileId:actor.profileId,nodeId:actor.nodeId??'local',cwd:actor.cwd},reports:[],
        ...provenance(context), ...pickDefinedFields(input,'parentWorkId','sourceEntryId'),
        ...(group && provider ? {scope:{pluginId:provider.pluginId,id:group.id}} : {independent:true}),
        references:[...context.turnReferences ?? [],...parent?.references ?? []],
      }
      await save(task)
      return index.view(task)
    }) })
  return { validateParent, waits, flush, schedule, children }
}
