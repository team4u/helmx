import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, s, type ConversationActionGuardCapability, type PluginActionContext, type PluginDefinition,
} from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as owner } from '../src/collaboration/contracts.js'
import { registerEffects, EFFECT_CAPABILITY_ID, type EffectProvider } from '../src/collaboration/effects.js'
import { assertRejectsCode, deferred, openMinimalRuntime, useTempDir as tempDir, waitFor } from './helpers/plugin-test-env.js'

const pluginId = 'test:outbox'
const input = { to: 'lin@example.com', days: 7 }
const draft = { requestId: 'quote', pluginId, actionId: 'send', input }
type Result = { status: string; askId: string; receiptId?: string; issue?: string }

async function setup(t: TestContext, bind = false) {
  const dataDir = tempDir(t, 'effects-')
  const submitted: { askId: string; params: unknown; context: PluginActionContext }[] = []
  const checked: string[] = []
  const options = { guarded: '', account: 'A', conversationId: 0 }
  const adapter: EffectProvider = {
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
          resource: bind ? { kind: 'outbox', tick: 'write', resolve: () => [{ provider: pluginId, kind: 'outbox', id: options.account }] } : undefined,
          id, description: 'Local test only', scope: id === 'scoped' ? { tags: ['other'] } : undefined,
          visibility: id === 'private' ? 'internal' : id === 'ui' ? 'ui' : 'public',
          inputSchema: id === 'password' ? s.object({ to: s.string({ format: 'password' }) }) : s.object({ to: s.string(), days: s.integer() }),
          outputSchema: s.object({}), handler() { assert.fail('No proxy invocation') },
        })
        if (id !== 'ordinary') ctx.provide(EFFECT_CAPABILITY_ID, id === 'send' ? adapter : { ...adapter, actionId: id })
      }
    },
  }, { id: owner, definePlugin: registerEffects }]
  async function boot() {
    const { kernel, close } = await openMinimalRuntime(plugins, { t, dataDir })
    options.conversationId ||= (await kernel.conversations.createConversation({})).id
    const { conversationId } = options
    const { plugins: host, asks } = kernel
    const submit = (extra: object = {}, signal?: AbortSignal) => host.invokeAction(owner, 'effect', { ...draft, ...extra }, { conversationId, signal }, { surface: 'run_action' }) as Promise<Result>
    const lookup = (askId: string) => host.invokeAction(owner, 'effect_check', { askId }, { conversationId }) as Promise<Result>
    const list = async () => (await host.invokeAction(owner, 'effects', {}, { conversationId }) as { items: Result[] }).items
    const cancel = (askId: string) => host.invokeAction(owner, 'effect_cancel', { askId }, { conversationId }) as Promise<Result>
    async function pending() {
      await waitFor(() => asks.listPendingByConversation(conversationId).length === 1)
      return asks.listPendingByConversation(conversationId)[0]!
    }
    async function answer(decision = 'approve') {
      const { id, expectedStateSeq } = await pending()
      await asks.answerAsk(id, { decision, answers: {}, expectedStateSeq })
      return id
    }
    return { kernel, host, close, conversationId, submit, list, lookup, cancel, pending, answer }
  }
  return { ...await boot(), dataDir, boot, submitted, options, adapter, checked }
}

test('effect pins a real approval and caller, blocks self-approval, duplicate submissions and parameter substitution', async t => {
  const f = await setup(t)
  const mutable = structuredClone(input)
  const pending = f.submit({ input: mutable })
  const ask = await f.pending()
  assert.equal(ask.kind, 'approval')
  assert.equal(ask.ownerPluginId, owner)
  assert.equal(ask.cancelOnRestart, true)
  assert.deepEqual(JSON.parse(String(ask.description)), { conversationId: f.conversationId, requestId: 'quote', pluginId, actionId: 'send', target: 'A/lin@example.com', input })
  const answer = { id: ask.id, expectedStateSeq: ask.expectedStateSeq, decision: 'approve', answers: {} }
  await assertRejectsCode(() => f.host.invokeAction('core:asks', 'answer', answer, { conversationId: f.conversationId }, { surface: 'run_action' }), 'self_mutation_forbidden')
  await assertRejectsCode(() => f.host.invokeAction('core:asks', 'answer', { ...answer, expectedStateSeq: ask.expectedStateSeq! + 10 }), 'ask_state_conflict')
  await assertRejectsCode(() => f.host.invokeAction('core:asks', 'answer', { ...answer, answers: { to: 'other@example.com' } }), 'validation_error')
  mutable.to = 'other@example.com'
  assert.equal((await f.submit()).askId, ask.id)
  await assertRejectsCode(() => f.submit({ input: mutable }), 'request_id_conflict')
  await assertRejectsCode(() => f.submit({ requestId: 'second' }), 'effect_pending')
  assert.equal(f.submitted.length, 0)
  await f.answer()
  const first = await pending
  assert.equal(first.status, 'confirmed')
  assert.equal(first.receiptId, 'out-1')
  assert.equal(typeof f.submitted[0]?.context.assertResourceAccess, 'function')
  assert.deepEqual(f.submitted.map(({ context: { assertResourceAccess: _guard, ...context }, ...item }) => ({ ...item, context })),
    [{ askId: ask.id, params: input, context: { conversationId: f.conversationId } }])
  await assertRejectsCode(() => f.host.invokeAction('core:asks', 'answer', answer), 'ask_already_settled')
  assert.deepEqual(await f.submit({ input: { days: 7, to: input.to } }), first)
  assert.deepEqual(await f.submit({ requestId: 'replay' }), first)
  assert.deepEqual(await f.lookup(ask.id), first)
  assert.equal(f.submitted.length, 1)
  assert.deepEqual(f.checked, [])
})

test('a reused request ID stays bound to the original receipt across restart and account changes', async t => {
  const f = await setup(t)
  const pending = f.submit({ requestId: 'A' })
  await f.answer()
  const first = await pending
  assert.equal(first.status, 'confirmed')
  const aliases = await Promise.all(['B', 'C', 'B'].map(requestId => f.submit({ requestId })))
  assert.deepEqual(aliases, [first, first, first])
  await f.close()

  f.options.account = 'other'
  const h = await f.boot()
  const approve = vi.spyOn(h.kernel.asks, 'createAsk').mockRejectedValue(new Error('Unexpected second approval'))
  assert.deepEqual(await h.submit({ requestId: 'B' }), first)
  assert.deepEqual(await h.submit({ requestId: 'C', input: { days: 7, to: input.to } }), first)
  await assertRejectsCode(() => h.submit({ requestId: 'B', input: { ...input, days: 14 } }), 'request_id_conflict')
  await assertRejectsCode(() => h.submit({ requestId: 'B', actionId: 'ordinary' }), 'request_id_conflict')
  assert.equal(approve.mock.calls.length, 0)
  assert.deepEqual(await h.list(), [first])
  assert.deepEqual(await h.lookup(first.askId), first)
  approve.mockRestore()
  const fresh = h.submit({ requestId: 'fresh' })
  assert.notEqual(await h.answer('decline'), first.askId)
  assert.equal((await fresh).status, 'declined')
  assert.equal(f.submitted.length, 1)
  assert.deepEqual(f.checked, [])
})

test('a new receipt alias is checked against the provider and cannot report success before persistence', async t => {
  const f = await setup(t)
  const pending = f.submit()
  await f.answer()
  const first = await pending
  const alias = { requestId: 'reuse' }
  f.options.guarded = 'run_action'
  await assertRejectsCode(() => f.submit(alias), 'guard_denied')
  f.options.guarded = ''
  const flush = vi.spyOn(f.kernel.sessionDocStore, 'flush').mockRejectedValue(new Error('flush failed'))
  try {
    await assert.rejects(f.submit(alias), /flush failed/)
    await assert.rejects(f.submit(alias), /flush failed/)
  } finally { flush.mockRestore() }
  assert.deepEqual(await f.submit(alias), first)
  assert.deepEqual(await f.list(), [first])
  assert.equal(f.submitted.length, 1)
})

test('remote effect stores receipts on the selected conversation and binds approval and execution to the real caller', async t => {
  const f = await setup(t)
  const { id: actor } = await f.kernel.conversations.createConversation({})
  const target = { conversationId: f.conversationId }
  const pending = f.host.invokeAction(owner, 'effect', { ...draft, ...target }, { conversationId: actor }, { surface: 'run_action' })
  await waitFor(() => f.kernel.asks.listPendingByConversation(actor).length === 1)
  const ask = f.kernel.asks.listPendingByConversation(actor)[0]!
  assert.equal(JSON.parse(String(ask.description)).conversationId, target.conversationId)
  assert.deepEqual(f.kernel.asks.listPendingByConversation(target.conversationId), [])
  const answer = { id: ask.id, expectedStateSeq: ask.expectedStateSeq, decision: 'approve', answers: {} }
  await assertRejectsCode(() => f.host.invokeAction('core:asks', 'answer', answer, { conversationId: actor }, { surface: 'run_action' }), 'self_mutation_forbidden')
  await f.kernel.asks.answerAsk(ask.id, { decision: answer.decision, answers: {}, expectedStateSeq: ask.expectedStateSeq })
  const effect = await pending
  assert.equal(f.submitted[0]?.context.conversationId, actor)
  assert.deepEqual(await f.list(), [effect])
  assert.deepEqual(await f.host.invokeAction(owner, 'effects', { ...target }, { conversationId: actor }), { items: [effect] })
})

test('回执复核原提供方实例，审批后撤写不能执行，撤读不能查询或重放', async t => {
  const f = await setup(t, true)
  const dir = join(f.dataDir, 'resource-access')
  mkdirSync(dir, { recursive: true })
  const restrict = (role: string) => writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{
    id: `agent:${f.conversationId}`, groups: [], grants: [
      { scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Admin' },
      { scope: { provider: pluginId, kind: 'outbox', id: 'A' }, role },
    ],
  }] }))
  restrict('Editor')
  const pending = f.submit()
  await f.pending()
  restrict('Viewer')
  const denied = assert.rejects(pending, { code: 'resource_forbidden' })
  await f.answer()
  await denied
  assert.equal(f.submitted.length, 0)
  restrict('Editor')
  const next = f.submit({ requestId: 'confirmed' })
  await f.answer()
  const receipt = await next
  assert.equal(receipt.status, 'confirmed')
  f.options.account = 'B'
  restrict('None')
  assert.deepEqual(await f.list(), [])
  await assert.rejects(f.lookup(receipt.askId), { code: 'resource_forbidden' })
  await assert.rejects(f.submit({ requestId: 'confirmed' }), { code: 'resource_forbidden' })
  restrict('Viewer')
  assert.deepEqual(await f.lookup(receipt.askId), receipt)
  assert.equal(f.submitted.length, 1)
})

test('decline, abort, guard or account changes invalidate the old approval before execution', async t => {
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
  for (const code of ['guard_denied', 'effect_changed']) {
    const result = f.submit({ requestId: code })
    await f.pending()
    if (code === 'guard_denied') f.options.guarded = 'run_action'
    if (code === 'effect_changed') f.options.account = 'B'
    const rejected = assertRejectsCode(() => result, code)
    await f.answer()
    await rejected
    f.options.guarded = ''
  }
  assert.equal(f.submitted.length, 0)
  const disabled = f.submit({ requestId: 'disabled' })
  await f.pending()
  await f.host.disable(pluginId)
  const unavailable = assertRejectsCode(() => disabled, 'effect_unavailable')
  await f.answer()
  await unavailable
  await f.host.enable(pluginId)
  assert.equal(f.submitted.length, 0)
  const modified = f.submit({ requestId: 'new', input: { ...input, days: 14 } })
  const id = await f.answer()
  assert.equal((await modified).askId, id)
  assert.equal(f.submitted.length, 1)
  assert.deepEqual(f.submitted[0]!.params, { ...input, days: 14 })
})

test('only explicit public non-secret providers can participate, with host validation and no scoped-token delegation', async t => {
  const f = await setup(t)
  for (const actionId of ['ordinary', 'ui', 'private']) await assertRejectsCode(() => f.submit({ actionId }), 'effect_unavailable')
  await assertRejectsCode(() => f.submit({ pluginId: 'core:asks', actionId: 'answer' }), 'effect_unavailable')
  await assertRejectsCode(() => f.submit({ actionId: 'password' }), 'forbidden')
  await assertRejectsCode(() => f.submit({ actionId: 'scoped' }), 'conversation_scope_violation')
  f.options.guarded = 'plugin'
  await assertRejectsCode(() => f.submit(), 'guard_denied')
  f.options.guarded = ''
  const dispose = f.kernel.stash.addRedaction(input.to)
  try { await assertRejectsCode(() => f.submit(), 'validation_error') } finally { dispose() }
  await assert.rejects(() => f.submit({ input: { wrong: true } }))
  await assertRejectsCode(() => f.host.invokeAction(owner, 'effect', draft, { conversationId: f.conversationId }, {
    surface: 'http', authKind: 'process', callerPrincipal: 'plugin:test:restricted',
  }), 'forbidden')
  assert.deepEqual(await f.list(), [])
  assert.equal(f.kernel.asks.listAsks().length, 0)
})

test('lost response survives restart and plugin disable. Only a matching external receipt resolves uncertainty', async t => {
  const f = await setup(t)
  const started = deferred<void>()
  const finish = deferred<void>()
  const send = f.adapter.execute
  f.adapter.execute = async (...args) => { await send(...args); started.resolve(); await finish.promise; throw new Error('disconnected') }
  const pending = f.submit()
  const id = await f.answer()
  await started.promise
  try {
    await assertRejectsCode(() => f.cancel(id), 'effect_submitted')
    assert.equal((await f.list())[0]?.status, 'uncertain')
    await assertRejectsCode(() => f.host.disable(owner, { force: true }), 'plugin_has_live_tasks')
    await assertRejectsCode(() => f.lookup(id), 'effect_pending')
  } finally { finish.resolve() }
  const unknown = await pending
  assert.equal(unknown.status, 'uncertain')
  assert.equal(unknown.issue, 'provider_error')
  const stored = { ...unknown }
  delete stored.issue
  await f.close()
  const h = await f.boot()
  assert.deepEqual(await h.submit(), stored)
  await assertRejectsCode(() => h.submit({ requestId: 'again' }), 'effect_pending')
  await assertRejectsCode(() => h.submit({ requestId: 'again', input: { ...input, days: 10 } }), 'effect_pending')
  await h.host.disable(pluginId)
  await assertRejectsCode(() => h.lookup(id), 'effect_unavailable')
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
  assert.equal(f.submitted.length, 1)
  await h.close()
  const last = await f.boot()
  assert.equal((await last.submit()).receiptId, 'external-42')
  assert.equal(f.submitted.length, 1)
})

test('deleting a conversation drops its private records, even while collaboration is disabled', async t => {
  for (const disabled of [true, false]) {
    const f = await setup(t)
    f.adapter.execute = async () => undefined
    const pending = f.submit()
    await f.answer()
    assert.equal((await pending).status, 'uncertain')
    if (disabled) await f.host.disable(owner)
    await f.kernel.conversations.deleteConversation(f.conversationId)
    assert.equal(f.kernel.sessionDocStore.get(owner, 'effects', f.conversationId), undefined)
    if (disabled) await f.host.enable(owner)
    await assertRejectsCode(f.list, 'not_found')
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
      const history = JSON.parse(store.get(owner, 'effects', f.conversationId)!) as Result[]
      if (history.at(-1)?.status === failure) throw new Error('flush failed')
      await flush()
    }
    try {
      const rejected = assert.rejects(result, /flush failed/)
      await f.answer()
      await rejected
    } finally { store.flush = flush }
    const submitted = failure === 'confirmed'
    assert.equal(f.submitted.length, Number(submitted))
    assert.equal((await f.list()).at(-1)?.status, submitted ? 'uncertain' : 'superseded')
  }
  const askId = f.submitted[0]!.askId
  await assert.rejects(() => f.host.invokeAction(owner, 'effect_check', { askId, receiptId: 'invented' }, { conversationId: f.conversationId }))
  await assertRejectsCode(() => f.submit({ requestId: 'retry' }), 'effect_pending')
  f.adapter.lookup = async id => ({ askId: id, receiptId: 'verified' })
  assert.equal((await f.lookup(askId)).status, 'confirmed')
})

test('advancing the approval conversation supersedes even a correctly stamped late answer', async t => {
  const f = await setup(t)
  const pending = f.submit()
  const { id, expectedStateSeq } = await f.pending()
  await f.kernel.conversations.updateConversation(f.conversationId, { title: 'changed while waiting' })
  await assertRejectsCode(() => f.kernel.asks.answerAsk(id, { decision: 'approve', answers: {}, expectedStateSeq }), 'ask_state_conflict')
  assert.equal((await pending).status, 'superseded')
  assert.equal((await f.submit()).status, 'superseded')
  assert.equal(f.submitted.length, 0)
})

test('revoking one pending approval is idempotent and cannot revoke its successor', async t => {
  const f = await setup(t)
  const pending = f.submit()
  const { id, expectedStateSeq } = await f.pending()
  const cancelled = await f.cancel(id)
  assert.equal(cancelled.status, 'superseded')
  assert.deepEqual(await pending, cancelled)
  assert.deepEqual(await f.submit(), cancelled)
  assert.deepEqual(f.kernel.asks.listPendingByConversation(f.conversationId), [])
  await assertRejectsCode(() => f.kernel.asks.answerAsk(id, { decision: 'approve', answers: {}, expectedStateSeq }), 'ask_already_settled')
  const next = f.submit({ requestId: 'fresh' })
  await f.pending()
  assert.deepEqual(await f.cancel(id), cancelled)
  const approved = await f.answer()
  assert.equal((await next).status, 'confirmed')
  assert.deepEqual(f.submitted.map(item => item.askId), [approved])
})

test('independent conversations have separate approval and uncertain receipt histories', async t => {
  const f = await setup(t)
  const { id } = await f.kernel.conversations.createConversation({})
  f.adapter.execute = async () => undefined
  const pending = f.submit()
  const askId = await f.answer()
  assert.equal((await pending).status, 'uncertain')
  await assertRejectsCode(() => f.host.invokeAction(owner, 'effect_check', { askId, conversationId: id }), 'not_found')
  const next = f.host.invokeAction(owner, 'effect', { ...draft, conversationId: id }) as Promise<Result>
  await waitFor(() => f.kernel.asks.listPendingByConversation(id).length === 1)
  const ask = f.kernel.asks.listPendingByConversation(id)[0]!
  await f.kernel.asks.answerAsk(ask.id, { decision: 'decline', expectedStateSeq: ask.expectedStateSeq, answers: {} })
  assert.equal((await next).status, 'declined')
  assert.deepEqual(await f.list(), [await pending])
})
