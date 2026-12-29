import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createHubHandler } from '@helmx/hub-http'
import { CORE_CONVERSATION_GROUPS, createCoreRpcClient, type ConversationInput } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { test } from 'vitest'
import { openHubTestEnv, useTempDir } from './helpers/hub-test-env.js'

async function boot(dataDir: string) {
  const env = await openHubTestEnv({ dataDir, transport: 'handler', builtinFactories: [] })
  const handle = createHubHandler(env.kernel)
  const client = (token = env.token) => createCoreRpcClient({
    baseUrl: 'http://localhost', getToken: () => token, fetch: (url, init) => handle(new Request(url, init)),
  })
  return { ...env, client, rpc: client() }
}

const conflict = { code: 'request_id_conflict', status: 409 }
const uncertain = { code: 'request_id_uncertain', status: 409 }

test('concurrent user requests replay the original creation and admission before CAS, including after restart', async t => {
  const dir = useTempDir(t, 'helmx-request-replay-')
  let env = await boot(dir)
  t.onTestFinished(() => env.close())
  const init = { requestId: randomUUID(), title: 'Original' }
  const create = () => env.rpc.call('conversations.create', init)
  const [created, duplicate] = await Promise.all([create(), create()])
  assert.deepEqual(duplicate, created)
  const { id, stateChangeSeq } = created
  await assert.rejects(env.rpc.call('conversations.create', { ...init, title: 'Different' }), conflict)
  const inputs: ConversationInput[] = []
  await env.kernel.plugins.register({ id: 'test:requests', definePlugin(ctx) {
    ctx.hook.onInput(({ input }) => { inputs.push(input) })
  } })
  const meta = { [CORE_CONVERSATION_GROUPS]: { scopeId: null }, custom: { a: 1, b: 2 } }
  const body = { requestId: randomUUID(), conversationId: id, text: 'First prompt', expectedStateSeq: stateChangeSeq, meta }
  const send = () => env.rpc.call('conversations.send', body)
  env.faux.setResponses([fauxAssistantMessage('First answer')])
  const verify = () => env.rpc.call('conversations.send', { ...body, verifyOnly: true })
  await assert.rejects(verify(), { status: 404, code: 'request_id_missing' })
  assert.equal(inputs.length, 0)
  const [admission, other] = await Promise.all([send(), send()])
  assert.deepEqual(await verify(), admission)
  assert.equal(admission.status, 'accepted')
  assert.deepEqual(other, admission)
  const answer = await env.rpc.call('conversations.send', { ...body, wait: true, meta: { ...meta, custom: { b: 2, a: 1 } } })
  assert.ok(answer.status === 'completed' && answer.submissionId === admission.submissionId && answer.text === 'First answer')
  assert.equal(inputs.length, 1)
  assert.equal(inputs[0]?.origin, 'human')
  assert.equal(inputs[0]?.channel, undefined)
  assert.notEqual(inputs[0]?.id, body.requestId)
  const process = env.kernel.processTokens.createProcessToken()
  try { await assert.rejects(env.client(process.token).call('conversations.send', body), conflict) }
  finally { process.dispose() }
  for (const change of [{ text: 'changed' }, { conversationId: 1 }, { meta: {} }, { expectedStateSeq: 0 }, { whenBusy: 'reject' as const }]) {
    await assert.rejects(env.rpc.call('conversations.send', { ...body, ...change }), conflict)
  }
  await env.kernel.conversations.waitForIdle(id)
  await env.kernel.conversations.updateConversation(id, { title: 'Renamed' })
  await env.close()
  env = await boot(dir)
  assert.deepEqual(await create(), created)
  assert.deepEqual(await send(), admission)
  assert.deepEqual(await env.rpc.call('conversations.send', { ...body, wait: true }), answer)
  await env.kernel.conversations.deleteConversation(id)
  await assert.rejects(create(), { status: 404 })
  await assert.rejects(send(), { status: 404 })
  await assert.rejects(verify(), { status: 404 })
})

test('interruption between side effect and receipt recovers only a proven submission and never repeats a hook', async t => {
  const dir = useTempDir(t, 'helmx-request-interrupted-')
  let env = await boot(dir)
  t.onTestFinished(() => env.close())
  const init = { requestId: randomUUID() }
  const { id } = await env.rpc.call('conversations.create', init)
  const unbound = { requestId: randomUUID(), parentConversationId: id }
  const child = await env.rpc.call('conversations.create', unbound)
  const send = (requestId: string, text: string) => env.rpc.call('conversations.send', { conversationId: id, requestId, text })
  const handled = randomUUID(), accepted = randomUUID()
  let hooks = 0
  await env.kernel.plugins.register({ id: 'test:handle', definePlugin(ctx) {
    ctx.hook.onInput(({ input }) => {
      hooks++
      if (input.text === 'consumed') return { action: 'handled', result: 'ok' }
    })
  } })
  assert.deepEqual(await send(handled, 'consumed'), { status: 'handled' })
  assert.deepEqual(await send(handled, 'consumed'), { status: 'handled' })
  assert.equal(hooks, 1)
  env.faux.setResponses([fauxAssistantMessage('done')])
  const admission = await send(accepted, 'original prompt')
  await env.kernel.conversations.waitForIdle(id)
  await env.close()
  const db = new DatabaseSync(join(dir, 'state.sqlite'))
  try {
    const stored = JSON.stringify(db.prepare('SELECT * FROM helmx_conversation_requests').all())
    for (const raw of [accepted, handled, 'original prompt', 'consumed']) assert.ok(!stored.includes(raw))
    db.exec('UPDATE helmx_conversation_requests SET result_json = NULL')
    db.prepare('UPDATE helmx_conversation_requests SET conversation_id = NULL WHERE conversation_id = ?').run(child.id)
  } finally { db.close() }
  env = await boot(dir)
  assert.equal((await env.rpc.call('conversations.create', init)).id, id)
  await assert.rejects(env.rpc.call('conversations.create', unbound), uncertain)
  await assert.rejects(send(handled, 'consumed'), uncertain)
  await assert.rejects(send(handled, 'changed'), conflict)
  assert.deepEqual(await send(accepted, 'original prompt'), admission)
})

test('deletion while a handled hook is running also invalidates concurrent receipt readers', async t => {
  const env = await boot(useTempDir(t, 'helmx-request-delete-'))
  t.onTestFinished(() => env.close())
  const { id } = await env.rpc.call('conversations.create', {})
  const started = deferred<void>(), resume = deferred<void>()
  await env.kernel.plugins.register({ id: 'test:pause', definePlugin(ctx) {
    ctx.hook.onInput(async () => {
      started.resolve()
      await resume.promise
      return { action: 'handled', result: 'ok' }
    })
  } })
  const body = { conversationId: id, requestId: randomUUID(), text: 'pause' }
  const first = assert.rejects(env.rpc.call('conversations.send', body), { status: 404 })
  await started.promise
  try {
    await env.kernel.conversations.deleteConversation(id)
    const check = assert.rejects(env.rpc.call('conversations.send', { ...body, verifyOnly: true }), { status: 404 })
    resume.resolve()
    await Promise.all([first, check])
  } finally { resume.resolve() }
})

test('requestId is a bounded identifier available only on create and send', async t => {
  const env = await boot(useTempDir(t, 'helmx-request-validation-'))
  t.onTestFinished(() => env.close())
  for (const requestId of ['', ' ', 7, 'a'.repeat(129)]) {
    assert.equal((await env.call('POST', '/api/conversations', { requestId })).status, 400)
    assert.equal((await env.call('POST', '/api/conversations/1/input', { requestId, text: 'x' })).status, 400)
  }
  assert.equal((await env.call('POST', '/api/conversations/1/rewrite', { requestId: randomUUID(), text: 'x', expectedStateSeq: 1, entryId: 1 })).status, 400)
})
