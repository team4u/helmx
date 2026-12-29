/**
 * 初始会话可删除与显式触发器投递端到端验证。
 */
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'vitest'
import { createHubTestApp, isHelmxErr, openHubTestEnv, useTempDir, type HubTestApp } from './helpers/hub-test-env.js'

const initialConvOf = (app: HubTestApp) => {
  const c = app.kernel.conversations.listConversations().find((x) => x.profileId === 'assistant' && x.parentConversationId === undefined)
  assert.ok(c)
  return c
}

test('删除初始人类会话成功且重启不复活，零会话下仍可新建', async (t) => {
  const dir = join(useTempDir(t, 'helmx-initial-del-'), 'restart')
  const first = await createHubTestApp({ builtinFactories: [], dataDir: dir, cwd: dir })
  const initial = initialConvOf(first.app)
  try {
    await first.kernel.conversations.deleteConversation(initial.id)
    assert.equal(first.kernel.conversations.listConversations().some((c) => c.id === initial.id), false)
  } finally { await first.app.close() }

  const second = await createHubTestApp({ builtinFactories: [], dataDir: dir, cwd: dir })
  try {
    assert.deepEqual(second.kernel.conversations.listConversations(), [])
    assert.equal(typeof (await second.kernel.conversations.createConversation({ title: 'new', profileId: 'assistant' })).id, 'number')
  } finally { await second.app.close() }
})

test('HTTP 删除、受管保护与触发器路由契约（目标删除后 404，不建会话、不改投）', async () => {
  const env = await openHubTestEnv({ transport: 'http', builtinFactories: [], prefix: 'helmx-initial-http-' })
  try {
    const initial = initialConvOf(env.app)
    const release = env.kernel.ownership.manage(initial.id, 'test:owner')
    await assert.rejects(() => env.kernel.conversations.deleteConversation(initial.id), isHelmxErr('conversation_managed_by_plugin'))
    release()

    const event = { id: 'evt-1', source: 'cron:test', targetConversationId: initial.id, text: 'explicit target event', createdAt: Date.now() }
    env.faux.setResponses([fauxAssistantMessage('explicit reply')])
    await env.kernel.triggers.dispatchTrigger(event)
    await env.kernel.conversations.waitForIdle(initial.id)
    assert.ok((await env.kernel.conversations.getConversationDetail(initial.id, { limit: 10 })).entries.some((e) => e.kind === 'helmx.input' && JSON.stringify(e.data).includes(event.text)))

    assert.equal((await env.call('DELETE', `/api/conversations/${initial.id}`)).status, 200)
    assert.equal((await env.call('GET', `/api/conversations/${initial.id}`)).status, 404)
    await assert.rejects(env.kernel.triggers.dispatchTrigger({ ...event, id: 'evt-2' }), isHelmxErr('not_found', 404))
    assert.deepEqual(env.kernel.conversations.listConversations(), [])

    const other = await env.kernel.conversations.createConversation({ title: 'other', profileId: 'assistant' })
    await assert.rejects(env.kernel.triggers.dispatchTrigger({ ...event, id: 'evt-3', source: 'webhook:stale' }), isHelmxErr('not_found', 404))
    assert.equal((await env.kernel.conversations.getConversationDetail(other.id, { limit: 10 })).entries.some((e) => e.kind === 'helmx.input'), false)
  } finally { await env.close() }
})
