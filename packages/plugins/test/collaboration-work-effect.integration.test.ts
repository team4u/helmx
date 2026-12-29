import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, s, type ConversationActionGuardCapability, type PluginActionContext, type PluginDefinition,
} from '@helmx/protocol'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createCollaborationPlugin } from '../src/collaboration.js'
import type { WorkSummary } from '../src/collaboration/work-contracts.js'
import { COLLABORATION_PLUGIN_ID as owner } from '../src/collaboration/contracts.js'
import { registerWorkEffects, WORK_EFFECT_CAPABILITY_ID, type WorkEffectProvider } from '../src/collaboration/work-effect.js'
import { assertRejectsCode, deferred, openMinimalRuntime, useTempDir as tempDir, waitFor } from './helpers/plugin-test-env.js'

const workId = 'a'.repeat(32)
const pluginId = 'test:outbox'
const input = { to: 'lin@example.com', days: 7 }
const draft = { workId, requestId: 'quote', expectedRevision: 1, pluginId, actionId: 'send', input }
type Result = { status: string; askId: string; receiptId?: string; issue?: string }

async function setup(t: TestContext) {
  const dataDir = tempDir(t, 'work-effects-')
  const submitted: { askId: string; params: unknown; context: PluginActionContext }[] = []
  const checked: string[] = []
  const changes: string[] = []
  const options = { revision: 1, guarded: '', account: 'A', conversationId: 0 }
  let effects!: ReturnType<typeof registerWorkEffects>
  const adapter: WorkEffectProvider = {
    actionId: 'send', target: params => `${options.account}/${params['to']}`,
    async execute(askId, params, context) {
      submitted.push({ askId, params, context })
      return { askId, receiptId: 'out-1' }
    },
    async lookup(askId) { checked.push(askId); return undefined },
  }
  const plugins: PluginDefinition[] = [{
    id: pluginId, definePlugin(ctx) {
      ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
        assertActionAllowed({ conversationId, pluginId: target, actionId, surface }) {
          if (options.guarded === surface && target === pluginId && actionId === 'send' && conversationId === options.conversationId) {
            throw new HelmxError('guard_denied', 'Writes blocked', 403)
          }
        },
      })
      for (const id of ['send', 'ordinary', 'private', 'ui', 'password', 'scoped']) {
        ctx.action({
          id, description: 'Local test only', scope: id === 'scoped' ? { tags: ['other'] } : undefined,
          visibility: id === 'private' ? 'internal' : id === 'ui' ? 'ui' : 'public',
          inputSchema: id === 'password' ? s.object({ to: s.string({ format: 'password' }) }) : s.object({ to: s.string(), days: s.integer() }),
          outputSchema: s.object({}), handler() { assert.fail('No proxy invocation') },
        })
        if (id !== 'ordinary') ctx.provide(WORK_EFFECT_CAPABILITY_ID, id === 'send' ? adapter : { ...adapter, actionId: id })
      }
    },
  }, {
    id: owner, definePlugin(ctx) {
      effects = registerWorkEffects(ctx, {
        delegatedWorker: () => undefined, canInspect: () => false,
        check(work, revision, id) {
          if (work !== workId || options.revision !== revision || options.conversationId !== id) throw new HelmxError('stale_work', 'Work changed', 409)
        },
        changed(value) { changes.push(value) },
      })
    },
  }]
  async function boot() {
    const { kernel, close } = await openMinimalRuntime(plugins, { t, dataDir })
    options.conversationId ||= (await kernel.conversations.createConversation({})).id
    const { conversationId } = options
    const { plugins: host, asks } = kernel
    const submit = (extra: object = {}, signal?: AbortSignal) => host.invokeAction(owner, 'work_effect', { ...draft, ...extra }, { conversationId, signal }, { surface: 'run_action' }) as Promise<Result>
    const lookup = (askId: string) => host.invokeAction(owner, 'work_effect_check', { workId, askId }, { conversationId }) as Promise<Result>
    const list = async () => (await host.invokeAction(owner, 'work_effects', { workId }, { conversationId }) as { items: Result[] }).items
    async function pending() {
      await waitFor(() => asks.listPendingByConversation(conversationId).length === 1)
      return asks.listPendingByConversation(conversationId)[0]!
    }
    async function answer(decision = 'approve') {
      const { id, expectedStateSeq } = await pending()
      await asks.answerAsk(id, { decision, answers: {}, expectedStateSeq })
      return id
    }
    return { kernel, host, close, conversationId, submit, list, lookup, pending, answer }
  }
  return { ...await boot(), boot, cancelPending: () => effects.cancelPending(workId), changes, submitted, options, adapter, checked, uncertain: () => effects.uncertain(workId) }
}

test('work effect pins a real approval and caller, blocks self-approval, duplicate submissions and parameter substitution', async t => {
  const f = await setup(t)
  const mutable = structuredClone(input)
  const pending = f.submit({ input: mutable })
  const ask = await f.pending()
  assert.equal(ask.kind, 'approval')
  assert.equal(ask.ownerPluginId, owner)
  assert.equal(ask.cancelOnRestart, true)
  assert.deepEqual(JSON.parse(String(ask.description)), { workId, revision: 1, requestId: 'quote', pluginId, actionId: 'send', target: 'A/lin@example.com', input })
  const answer = { id: ask.id, expectedStateSeq: ask.expectedStateSeq, decision: 'approve', answers: {} }
  await assertRejectsCode(() => f.host.invokeAction('core:asks', 'answer', answer, { conversationId: f.conversationId }, { surface: 'run_action' }), 'self_mutation_forbidden')
  await assertRejectsCode(() => f.host.invokeAction('core:asks', 'answer', { ...answer, expectedStateSeq: ask.expectedStateSeq! + 10 }), 'ask_state_conflict')
  await assertRejectsCode(() => f.host.invokeAction('core:asks', 'answer', { ...answer, answers: { to: 'other@example.com' } }), 'validation_error')
  mutable.to = 'other@example.com'
  assert.equal((await f.submit()).askId, ask.id)
  await assertRejectsCode(() => f.submit({ input: mutable }), 'request_id_conflict')
  await assertRejectsCode(() => f.submit({ requestId: 'second' }), 'work_effect_pending')
  assert.equal(f.submitted.length, 0)
  await f.answer()
  const first = await pending
  assert.equal(first.status, 'confirmed')
  assert.equal(first.receiptId, 'out-1')
  assert.deepEqual(f.submitted, [{ askId: ask.id, params: input, context: { conversationId: f.conversationId } }])
  await assertRejectsCode(() => f.host.invokeAction('core:asks', 'answer', answer), 'ask_already_settled')
  assert.deepEqual(await f.submit({ input: { days: 7, to: input.to } }), first)
  assert.deepEqual(await f.submit({ requestId: 'replay' }), first)
  assert.deepEqual(await f.lookup(ask.id), first)
  assert.equal(f.submitted.length, 1)
  assert.deepEqual(f.checked, [])
  assert.equal(f.uncertain(), false)
})

test('remote work effect stores receipts on the worker and binds approval and execution to the real caller', async t => {
  const f = await setup(t)
  const { id: actor } = await f.kernel.conversations.createConversation({})
  const target = { conversationId: f.conversationId }
  const pending = f.host.invokeAction(owner, 'work_effect', { ...draft, ...target }, { conversationId: actor }, { surface: 'run_action' })
  await waitFor(() => f.kernel.asks.listPendingByConversation(actor).length === 1)
  const ask = f.kernel.asks.listPendingByConversation(actor)[0]!
  assert.equal(JSON.parse(String(ask.description)).workerConversationId, target.conversationId)
  assert.deepEqual(f.kernel.asks.listPendingByConversation(target.conversationId), [])
  const answer = { id: ask.id, expectedStateSeq: ask.expectedStateSeq, decision: 'approve', answers: {} }
  await assertRejectsCode(() => f.host.invokeAction('core:asks', 'answer', answer, { conversationId: actor }, { surface: 'run_action' }), 'self_mutation_forbidden')
  await f.kernel.asks.answerAsk(ask.id, { decision: answer.decision, answers: {}, expectedStateSeq: ask.expectedStateSeq })
  const effect = await pending
  assert.equal(f.submitted[0]?.context.conversationId, actor)
  assert.deepEqual(await f.list(), [effect])
  assert.deepEqual(await f.host.invokeAction(owner, 'work_effects', { workId, ...target }, { conversationId: actor }), { items: [effect] })
})

test('decline, abort, revised work, guard or account changes invalidate the old approval before execution', async t => {
  const f = await setup(t)
  const declined = f.submit()
  await f.answer('decline')
  assert.equal((await declined).status, 'declined')
  assert.equal((await f.submit()).status, 'declined')
  const controller = new AbortController()
  const aborted = f.submit({ requestId: 'abort' }, controller.signal)
  await f.pending()
  controller.abort()
  assert.equal((await aborted).status, 'superseded')
  for (const code of ['guard_denied', 'work_effect_changed', 'stale_work']) {
    const result = f.submit({ requestId: code })
    await f.pending()
    if (code === 'guard_denied') f.options.guarded = 'run_action'
    if (code === 'work_effect_changed') f.options.account = 'B'
    if (code === 'stale_work') f.options.revision++
    const rejected = assertRejectsCode(() => result, code)
    await f.answer()
    await rejected
    f.options.guarded = ''
  }
  assert.equal(f.submitted.length, 0)
  assert.equal(f.uncertain(), false)
  const disabled = f.submit({ requestId: 'disabled', expectedRevision: 2 })
  await f.pending()
  await f.host.disable(pluginId)
  const unavailable = assertRejectsCode(() => disabled, 'work_effect_unavailable')
  await f.answer()
  await unavailable
  await f.host.enable(pluginId)
  assert.equal(f.submitted.length, 0)
  const revision = f.submit({ requestId: 'new', expectedRevision: 2, input: { ...input, days: 14 } })
  const id = await f.answer()
  assert.equal((await revision).askId, id)
  assert.equal(f.submitted.length, 1)
  assert.deepEqual(f.submitted[0]!.params, { ...input, days: 14 })
})

test('only explicit public non-secret providers can participate, with host validation and no scoped-token delegation', async t => {
  const f = await setup(t)
  for (const actionId of ['ordinary', 'ui', 'private']) await assertRejectsCode(() => f.submit({ actionId }), 'work_effect_unavailable')
  await assertRejectsCode(() => f.submit({ pluginId: 'core:asks', actionId: 'answer' }), 'work_effect_unavailable')
  await assertRejectsCode(() => f.submit({ actionId: 'password' }), 'forbidden')
  const other = await f.kernel.conversations.createConversation({})
  await assertRejectsCode(() => f.submit({ conversationId: other.id }), 'stale_work')
  await assertRejectsCode(() => f.submit({ actionId: 'scoped' }), 'conversation_scope_violation')
  f.options.guarded = 'plugin'
  await assertRejectsCode(() => f.submit(), 'guard_denied')
  f.options.guarded = ''
  const dispose = f.kernel.stash.addRedaction(input.to)
  try { await assertRejectsCode(() => f.submit(), 'validation_error') } finally { dispose() }
  await assert.rejects(() => f.submit({ input: { wrong: true } }))
  await assertRejectsCode(() => f.host.invokeAction(owner, 'work_effect', draft, { conversationId: f.conversationId }, {
    surface: 'http', authKind: 'process', callerPrincipal: 'plugin:test:restricted',
  }), 'forbidden')
  assert.deepEqual(await f.list(), [])
  assert.equal(f.kernel.asks.listAsks().length, 0)
})

test('lost response survives restart and plugin disable. Only a matching external receipt unblocks the work', async t => {
  const f = await setup(t)
  const started = deferred<void>()
  const finish = deferred<void>()
  const send = f.adapter.execute
  f.adapter.execute = async (...args) => { await send(...args); started.resolve(); await finish.promise; throw new Error('disconnected') }
  const pending = f.submit()
  const id = await f.answer()
  await started.promise
  try {
    assert.equal(f.uncertain(), true)
    assert.equal((await f.list())[0]?.status, 'uncertain')
    await assertRejectsCode(() => f.host.disable(owner, { force: true }), 'plugin_has_live_tasks')
    await assertRejectsCode(() => f.lookup(id), 'work_effect_pending')
  } finally { finish.resolve() }
  const unknown = await pending
  assert.equal(unknown.status, 'uncertain')
  assert.equal(unknown.issue, 'provider_error')
  const stored = { ...unknown }
  delete stored.issue
  await f.close()
  const h = await f.boot()
  assert.equal(f.uncertain(), true)
  assert.deepEqual(await h.submit(), stored)
  f.options.revision++
  await assertRejectsCode(() => h.submit({ requestId: 'again', expectedRevision: 2 }), 'work_effect_pending')
  await h.host.disable(pluginId)
  await assertRejectsCode(() => h.lookup(id), 'work_effect_unavailable')
  await h.host.enable(pluginId)
  f.options.guarded = 'plugin'
  await assertRejectsCode(() => h.lookup(id), 'guard_denied')
  f.options.guarded = ''
  assert.deepEqual(await h.lookup(id), stored)
  assert.deepEqual(f.checked, [id])
  f.adapter.lookup = async () => ({ askId: 'another', receiptId: 'wrong' })
  assert.deepEqual(await h.lookup(id), { ...stored, issue: 'invalid_receipt' })
  f.adapter.lookup = async () => ({ askId: id, receiptId: 'external-42' })
  assert.equal((await h.lookup(id)).receiptId, 'external-42')
  assert.equal(f.uncertain(), false)
  assert.equal(f.submitted.length, 1)
  assert.ok(f.changes.includes(workId))
  await h.close()
  const last = await f.boot()
  assert.equal((await last.submit()).receiptId, 'external-42')
  assert.equal(f.submitted.length, 1)
})

test('deleting a local work session drops its private records, even while collaboration is disabled', async t => {
  for (const disabled of [true, false]) {
    const f = await setup(t)
    f.adapter.execute = async () => undefined
    const pending = f.submit()
    await f.answer()
    assert.equal((await pending).status, 'uncertain')
    if (disabled) await f.host.disable(owner)
    await f.kernel.conversations.deleteConversation(f.conversationId)
    assert.equal(f.kernel.sessionDocStore.get(owner, 'work-effects', f.conversationId), undefined)
    if (disabled) await f.host.enable(owner)
    await waitFor(() => !f.uncertain())
    await f.close()
  }
})

test('the durable submission boundary and the receipt flush fail closed on either side of execution', async t => {
  const f = await setup(t)
  const store = f.kernel.sessionDocStore
  const flush = store.flush
  for (const failure of ['uncertain', 'confirmed']) {
    const result = f.submit({ requestId: failure })
    await f.pending()
    store.flush = async () => {
      const history = JSON.parse(store.get(owner, 'work-effects', f.conversationId)!) as Result[]
      if (history.at(-1)?.status === failure) throw new Error('flush failed')
      await flush()
    }
    try {
      const rejected = assert.rejects(result, /flush failed/)
      await f.answer()
      await rejected
    } finally { store.flush = flush }
    const submitted = failure === 'confirmed'
    assert.equal(f.uncertain(), submitted)
    assert.equal(f.submitted.length, Number(submitted))
    assert.equal((await f.list()).at(-1)?.status, submitted ? 'uncertain' : 'superseded')
  }
  const askId = f.submitted[0]!.askId
  await assert.rejects(() => f.host.invokeAction(owner, 'work_effect_check', { workId, askId, receiptId: 'invented' }, { conversationId: f.conversationId }))
  assert.equal(f.uncertain(), true)
  f.adapter.lookup = async id => ({ askId: id, receiptId: 'verified' })
  assert.equal((await f.lookup(askId)).status, 'confirmed')
  assert.equal(f.uncertain(), false)
})

async function pendingWorkEffect(t: TestContext, execute: WorkEffectProvider['execute'], local = false) {
  const plugin: PluginDefinition = {
    id: pluginId, definePlugin(ctx) {
      ctx.action({ id: 'send', description: 'Send', inputSchema: s.anyObject(), outputSchema: s.object({}),
        handler() { assert.fail('Use the approval provider') } })
      ctx.provide<WorkEffectProvider>(WORK_EFFECT_CAPABILITY_ID, {
        actionId: 'send', target: () => 'recipient', execute,
        async lookup(askId) { return { askId, receiptId: 'verified' } },
      })
    },
  }
  const dataDir = tempDir(t, 'work-stop-effects-')
  const boot = () => openMinimalRuntime([createCollaborationPlugin(), plugin], { t, dataDir })
  const { kernel: { plugins, conversations, asks }, faux, close } = await boot()
  const source = (await conversations.createConversation({})).id
  const worker = local ? source : (await conversations.createConversation({})).id
  faux.setResponses([fauxAssistantMessage('Checking')])
  const { workId } = (local
    ? await plugins.invokeAction(owner, 'work_create', { conversationId: worker, title: 'Quote', text: 'Quote', requestId: 'quote' })
    : await plugins.invokeAction(owner, 'dispatch', { sourceConversationId: source, targetConversationId: worker, text: 'Quote', requestId: 'quote' })) as WorkSummary
  await conversations.waitForIdle(worker)
  const effect = { ...draft, workId, conversationId: worker }
  const pending = plugins.invokeAction(owner, 'work_effect', effect) as Promise<Result>
  await waitFor(() => asks.listPendingByConversation(worker).length === 1)
  const ask = asks.listPendingByConversation(worker)[0]!
  const command = { workId, conversationId: source, requestId: 'stop', expectedRevision: 1, expectedOwnerVersion: 0 }
  return { worker, plugins, asks, ask, pending, close, boot, effect, command }
}

for (const operation of ['cancel', 'stop_waiting']) test(`${operation} 拒绝在途外部操作，允许结束未知回执的跟进且保留防重和查证`, async t => {
  const started = deferred<void>(), finish = deferred<void>()
  const sent: string[] = []
  const { worker, plugins, asks, ask, pending, close, boot, effect, command } = await pendingWorkEffect(t, async askId => {
    sent.push(askId)
    started.resolve()
    await finish.promise
    return undefined
  })
  const { id: askId, expectedStateSeq } = ask
  const { workId, conversationId: source } = command
  const stop = { ...command, operation }
  const detail = () => plugins.invokeAction(owner, 'work_detail', { workId, range: 'global' }) as Promise<WorkSummary>
  await asks.answerAsk(askId, { decision: 'approve', answers: {}, expectedStateSeq })
  await started.promise
  try {
    assert.deepEqual((await detail()).operations, [])
    await assertRejectsCode(() => plugins.invokeAction(owner, 'work_update', stop), 'work_conflict')
  } finally { finish.resolve() }
  assert.equal((await pending).status, 'uncertain')
  const unknown = await detail()
  assert.equal(unknown.phase, 'uncertain')
  assert.deepEqual(unknown.operations.sort(), ['cancel', 'stop_waiting'])
  await assertRejectsCode(() => plugins.invokeAction(owner, 'report', {
    workId, revision: 1, conversationId: worker, kind: 'result', summary: 'sent',
  }), 'work_conflict')
  await assertRejectsCode(() => plugins.invokeAction(owner, 'work_update', {
    ...stop, operation: 'takeover', conversationId: worker, expectedOwnerConversationId: source, expectedOwnerScope: null,
  }), 'work_conflict')
  const stopped = await plugins.invokeAction(owner, 'work_update', stop) as WorkSummary
  assert.equal(stopped.phase, 'cancelled')
  assert.equal(stopped.stoppedWaiting, operation === 'stop_waiting' ? true : undefined)
  await close()
  const next = await boot()
  const host = next.kernel.plugins
  assert.equal((await host.invokeAction(owner, 'work_effect', effect) as Result).status, 'uncertain')
  await assertRejectsCode(() => host.invokeAction(owner, 'work_effect', { ...effect, requestId: 'again' }), 'work_effect_pending')
  assert.equal((await host.invokeAction(owner, 'work_effect_check', { workId, conversationId: worker, askId }) as Result).receiptId, 'verified')
  await assertRejectsCode(() => host.invokeAction(owner, 'work_effect', { ...effect, requestId: 'again', expectedRevision: stopped.revision }), 'work_conflict')
  assert.deepEqual(sent, [askId])
  await next.close()
})

test('本地工作重启后可取消未知结果，保留历史回执', async t => {
  const { asks, ask, pending, close, boot, command, effect } = await pendingWorkEffect(t, async () => undefined, true)
  await asks.answerAsk(ask.id, { decision: 'approve', answers: {}, expectedStateSeq: ask.expectedStateSeq })
  assert.equal((await pending).status, 'uncertain')
  await close()
  const next = await boot()
  const host = next.kernel.plugins
  await assertRejectsCode(() => host.invokeAction(owner, 'work_update', { ...command, operation: 'stop_waiting' }), 'work_conflict')
  const stopped = await host.invokeAction(owner, 'work_update', { ...command, operation: 'cancel' }) as WorkSummary
  assert.equal(stopped.phase, 'cancelled')
  assert.equal((await host.invokeAction(owner, 'work_effect', effect) as Result).askId, ask.id)
  await next.close()
})

test('停止等待撤销尚未提交的外部审批，原卡片不能再执行', async t => {
  const { plugins, asks, worker, ask, pending, command } = await pendingWorkEffect(t, async () => assert.fail('Approval revoked'))
  try {
    const stopped = await plugins.invokeAction(owner, 'work_update', { ...command, operation: 'stop_waiting' }) as WorkSummary
    assert.equal(stopped.stoppedWaiting, true)
    assert.equal(asks.listPendingByConversation(worker).length, 0)
    assert.equal((await pending).status, 'superseded')
  } finally {
    if (asks.listPendingByConversation(worker).length) await asks.answerAsk(ask.id, { decision: 'decline', answers: {}, expectedStateSeq: ask.expectedStateSeq })
    await pending
  }
})

test('停止工作只撤销尚未提交的外部审批',async t => {
  const f = await setup(t)
  const submit = f.submit()
  const original = await f.pending()
  await f.cancelPending()
  assert.equal((await submit).status,'superseded')
  assert.equal(f.kernel.asks.listPendingByConversation(f.conversationId).length,0)
  assert.equal((await f.list())[0]?.askId,original.id)
  assert.equal(f.submitted.length,0)
})


for (const local of [false, true]) test(`${local ? '已交接的本地工作' : '委托'}删除执行会话后保留未知回执，负责人只可查证，责任会话删除后回收`, async t => {
  for (const disabled of [false, true]) {
    const dataDir = tempDir(t, 'work-delegated-effects-')
    const sent: string[] = []
    const checked: string[] = []
    const plugin: PluginDefinition = {
      id: pluginId, definePlugin(ctx) {
        ctx.action({ id: 'send', description: 'Send', inputSchema: s.anyObject(), outputSchema: s.object({}),
          handler() { assert.fail('Use the approval provider') } })
        ctx.provide<WorkEffectProvider>(WORK_EFFECT_CAPABILITY_ID, {
          actionId: 'send', target: () => 'recipient',
          async execute(askId, params) {
            sent.push(askId)
            return params['days'] === 3 ? { askId, receiptId: 'first' } : undefined
          },
          async lookup(askId) { checked.push(askId); return { askId, receiptId: 'confirmed' } },
        })
      },
    }
    const boot = () => openMinimalRuntime([createCollaborationPlugin(), plugin], { t, dataDir })
    const { kernel, faux, close } = await boot()
    const { conversations, plugins, asks } = kernel
    const source = (await conversations.createConversation({})).id
    const worker = (await conversations.createConversation({})).id
    const other = (await conversations.createConversation({})).id
    faux.setResponses([fauxAssistantMessage('Checking')])
    const workId = local
      ? (await plugins.invokeAction(owner, 'work_create', { title: 'Quote', text: 'Quote', requestId: 'quote' }, { conversationId: worker }) as WorkSummary).workId
      : (await plugins.invokeAction(owner, 'dispatch', {
          sourceConversationId: source, targetConversationId: worker, text: 'Quote', requestId: 'quote',
        }) as { workId: string }).workId
    await conversations.waitForIdle(worker)
    const transfer = (from: number, to: number) => plugins.invokeAction(owner, 'work_update', {
      workId, requestId: 'transfer', expectedRevision: 1, operation: 'takeover',
      expectedOwnerConversationId: from, conversationId: to, expectedOwnerScope: null, expectedOwnerVersion: local && from === source ? 1 : 0,
    }, {}, { surface: 'http', authKind: 'user' })
    let firstId: string | undefined
    if (local) {
      const first = { ...draft, requestId: 'first', workId, input: { ...input, days: 3 } }
      const initial = plugins.invokeAction(owner, 'work_effect', first, { conversationId: worker }) as Promise<Result>
      await waitFor(() => asks.listPendingByConversation(worker).length === 1)
      const ask = asks.listPendingByConversation(worker)[0]!
      await asks.answerAsk(ask.id, { decision: 'approve', answers: {}, expectedStateSeq: ask.expectedStateSeq })
      assert.equal((await initial).receiptId, 'first')
      firstId = ask.id
      await transfer(worker, source)
      const history = await plugins.invokeAction(owner, 'work_effects', { workId }, { conversationId: worker }) as { items: Result[] }
      assert.equal(history.items[0]?.askId, firstId)
      assert.equal((await plugins.invokeAction(owner, 'work_effect', first, { conversationId: worker }) as Result).receiptId, 'first')
    }
    const pending = plugins.invokeAction(owner, 'work_effect', { ...draft, workId }, { conversationId: worker }) as Promise<Result>
    await waitFor(() => asks.listPendingByConversation(worker).length === 1)
    await assertRejectsCode(() => transfer(source, other), 'work_conflict')
    const { id: askId, expectedStateSeq } = asks.listPendingByConversation(worker)[0]!
    const readDetail = () => plugins.invokeAction(owner, 'work_detail', { workId, range: 'global' }) as Promise<WorkSummary>
    const waiting = await readDetail()
    assert.equal(waiting.phase, 'waiting')
    assert.deepEqual(waiting.ask, { conversationId: worker, askId })
    await asks.answerAsk(askId, { decision: 'approve', answers: {}, expectedStateSeq })
    assert.equal((await pending).status, 'uncertain')
    assert.equal((await readDetail()).ask, undefined)
    await assertRejectsCode(() => transfer(source, other), 'work_conflict')
    if (disabled) await plugins.disable(owner)
    await conversations.deleteConversation(worker)
    await close()
    const next = await boot()
    const host = next.kernel.plugins
    if (disabled) await host.enable(owner)
    const read = async () => (await host.invokeAction(owner, 'work', { conversationId: source }) as { items: WorkSummary[] }).items
    assert.equal((await read())[0]?.phase, 'uncertain')
    const lookup = (conversationId: number, id = askId) => host.invokeAction(owner, 'work_effect_check', { workId, askId: id, conversationId }) as Promise<Result>
    await assertRejectsCode(() => host.invokeAction(owner, 'work_effect_check', { workId, askId, conversationId: worker },
      { conversationId: other }, { surface: 'run_action' }), 'not_found')
    assert.equal((await lookup(other)).receiptId, 'confirmed')
    const history = await host.invokeAction(owner, 'work_effects', { workId, conversationId: source }) as { items: Result[] }
    assert.equal(history.items.find(row => row.status === 'confirmed' && row.askId === askId)?.receiptId, 'confirmed')
    if (firstId) assert.equal((await lookup(source, firstId)).receiptId, 'first')
    assert.equal((await lookup(source)).receiptId, 'confirmed')
    assert.equal((await lookup(source)).receiptId, 'confirmed')
    assert.deepEqual(sent, firstId ? [firstId, askId] : [askId])
    assert.deepEqual(checked, [askId])
    assert.equal((await read())[0]?.phase, 'blocked')
    const cancel = { operation: 'cancel', workId, expectedOwnerVersion: local ? 1 : 0, expectedRevision: 1, conversationId: source, requestId: 'cancel' }
    await host.invokeAction(owner, 'work_update', cancel)
    assert.deepEqual(await read(), [])
    assert.equal((await lookup(source)).receiptId, 'confirmed')
    assert.equal((await host.invokeAction(owner, 'work_update', cancel) as WorkSummary).phase, 'cancelled')
    if (disabled) await host.disable(owner)
    await next.kernel.conversations.deleteConversation(source)
    if (disabled) await host.enable(owner)
    await waitFor(() => !next.kernel.kvStore.get(owner, 'work', workId))
    for (const id of sent) assert.equal(next.kernel.kvStore.get(owner, 'dispatch-effects', `${workId}:${id}`), undefined)
    await next.close()
  }
})
