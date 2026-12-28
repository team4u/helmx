/**
 * builtin:triggers webhook 连接器测试（PluginHost + actions + 公开路由 HTTP 语义 + 并发与安全边界）。
 */
import { test, vi, type TestContext } from 'vitest'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { HelmxError, type ConversationSummary, type ExternalTriggerEnvelope } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { PluginHost, SecretStash, type PluginHostBackend } from '@helmx/kernel'
import { hostBackendStub } from '@helmx/kernel/testing'
import { CredentialService, credentialsPath } from '@helmx/platform'
import { createTriggersPlugin } from '../src/triggers.js'
import { TRIGGERS_PLUGIN_ID, TRIGGER_DEDICATED_TAG, TRIGGER_ISOLATED_TAG, TRIGGER_TAG, webhookSecretKey } from '../src/triggers/contracts.js'
import { STOP_REQUEST_WAIT_MS, WEBHOOK_DEDUP_TTL_MS, WEBHOOK_REPLAY_WINDOW_SECONDS, createWebhookRequestTracker } from '../src/triggers/webhook.js'
import { MemoryDocStore, MemoryKvStore, assertRejectsCode, createTempDir, deferred, makeConversationSummary, useTempDir, waitFor } from './helpers/plugin-test-env.js'

const assertCredentialsMode0600 = async (dataDir: string) => {
  if (process.platform === 'win32') return
  assert.equal((await import('node:fs/promises').then((f) => f.stat(credentialsPath(dataDir)))).mode & 0o777, 0o600)
}

const makeConv = (id: number, over: Partial<ConversationSummary> = {}) => makeConversationSummary({ id, ...over })

async function makeHarness(t: TestContext) {
  const dataDir = createTempDir(t, 'helmx-triggers-test-')
  const docs = new MemoryDocStore()
  const kv = new MemoryKvStore()
  const credentials = new CredentialService(dataDir)
  const stash = new SecretStash()
  const conversations = new Map<number, ConversationSummary>([
    [1, makeConv(1, { tags: ['root'] })],
    [7, makeConv(7, { profileId: 'worker' })],
    [4, makeConv(4, { profileId: 'worker' })],
  ])
  const events: Array<{ type: string; payload: unknown }> = []
  const dispatched: ExternalTriggerEnvelope[] = []
  const profileIds = new Set(['assistant', 'worker', 'watchdog'])
  const ensuredSkills: Array<{ id: string; skillMd: string; references: Record<string, string> }> = []
  let nextId = 100

  const backend = {
    ...hostBackendStub(),
    conversations, events, dispatched, closing: false,
    dispatchGate: null as Promise<void> | null,
    ensuredSkills,
    dispatchTrigger(event: ExternalTriggerEnvelope) {
      dispatched.push(event)
      return backend.dispatchGate !== null ? backend.dispatchGate.then(() => {}) : Promise.resolve()
    },
    createConversation(init: { profileId?: string; title?: string; tags?: string[]; ownedBy?: 'human' | 'helmx' }) {
      const id = nextId++
      const c = makeConv(id, { profileId: init.profileId ?? 'assistant', title: init.title, tags: init.tags ?? [], ownedBy: init.ownedBy ?? 'human', createdAt: id * 1000, updatedAt: id * 1000 })
      conversations.set(id, c)
      return Promise.resolve(c)
    },
    async deleteConversationGuarded(id: number) {
      const conv = conversations.get(id)
      if (!conv) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
      if ((conv.ownedBy ?? 'human') === 'human') throw new HelmxError('ownership_conflict', `human owned: ${id}`, 409)
      conversations.delete(id)
    },
    listConversations(filter?: { profileId?: string; tag?: string; ownedBy?: 'human' | 'helmx'; level?: 'top' | 'all' }) {
      return [...conversations.values()].filter(
        (c) =>
          (filter?.profileId === undefined || c.profileId === filter.profileId) &&
          (filter?.tag === undefined || c.tags.includes(filter.tag)) &&
          (filter?.ownedBy === undefined || (c.ownedBy ?? 'human') === filter.ownedBy) &&
          (filter?.level !== 'top' || c.parentConversationId === undefined),
      )
    },
    getConversation(id: number) {
      const found = conversations.get(id)
      if (!found) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
      return found
    },
    updateConversation: (id: number) => Promise.resolve(backend.getConversation(id)),
    emitEvent: (type: string, payload: unknown) => { events.push({ type, payload }) },
    isClosing: () => backend.closing,
    redact: (text: string) => stash.redact(text),
    skills: { list: async () => [], readFile: async () => { throw new HelmxError('unsupported', 'no skill', 501) }, ensureSkill: async (a: { id: string; skillMd: string; references: Record<string, string> }) => { ensuredSkills.push(a) } },
    secrets: {
      get: (p: string, k: string) => credentials.getPluginSecret(p, k),
      set: (p: string, k: string, v: string) => credentials.setPluginSecret(p, k, v),
      delete: (p: string, k: string) => credentials.deletePluginSecret(p, k),
      addRedaction: (v: string) => stash.addRedaction(v),
    },
    profiles: {
      list: async () => [...profileIds].map((id) => ({ id })),
      get: async (id: string) => (profileIds.has(id) ? { id } : undefined),
      getSystem: async () => { throw new HelmxError('unsupported', 'no getSystem', 501) },
      save: async () => { throw new HelmxError('unsupported', 'no save', 501) },
      directory: async () => { throw new HelmxError('unsupported', 'no directory', 501) },
    },
  }
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: backend as unknown as PluginHostBackend, docs, kv })
  await host.register(createTriggersPlugin())
  t.onTestFinished(() => host.dispose().catch(() => {}))
  return { host, backend, docs, kv, credentials, stash, dataDir }
}

type Harness = Awaited<ReturnType<typeof makeHarness>>
const wh = <T = unknown>(h: Harness, action: string, input: Record<string, unknown> = {}, ctx?: { conversationId?: number }) =>
  h.host.invokeAction(TRIGGERS_PLUGIN_ID, action, input, ctx) as Promise<T>
const rejectsCode = (p: Promise<unknown>, code: string, status?: number) => assertRejectsCode(() => p, code, status)
const WEBHOOK_URL = (id: string) => `/api/plugins/${encodeURIComponent(TRIGGERS_PLUGIN_ID)}/routes/webhook/${encodeURIComponent(id)}`

let seq = 0
const nextDeliveryId = () => `deliv-${++seq}`

function buildAuthHeaders(secret: string | null, rawBytes: Uint8Array, over: { timestamp?: string | null; deliveryId?: string | null; signature?: string | null } = {}): Record<string, string> {
  const headers: Record<string, string> = {}
  const ts = over.timestamp === undefined ? String(Math.floor(Date.now() / 1000)) : over.timestamp
  const deliv = over.deliveryId === undefined ? nextDeliveryId() : over.deliveryId
  if (ts !== null) headers['x-helmx-timestamp'] = ts
  if (deliv !== null) headers['x-helmx-delivery-id'] = deliv
  if (over.signature !== undefined) {
    if (over.signature !== null) headers['x-helmx-signature'] = over.signature
  } else if (secret !== null && ts !== null && deliv !== null) {
    const pre = Buffer.concat([Buffer.from(`${ts}.${deliv}.`, 'utf8'), rawBytes])
    headers['x-helmx-signature'] = `sha256=${createHmac('sha256', secret).update(pre).digest('hex')}`
  }
  return headers
}

const getWebhookRoute = (host: PluginHost) => {
  const route = host.listRoutes().find((r) => r.path.endsWith('/webhook/:id'))
  if (!route) throw new Error('webhook 路由未注册')
  return route
}

function callWebhook(
  host: PluginHost,
  id: string,
  body: string,
  secret: string | null,
  over: { method?: string; rawBytes?: Uint8Array; timestamp?: string | null; deliveryId?: string | null; signature?: string | null } = {},
): Promise<Response> {
  const rawBytes = over.rawBytes ?? new TextEncoder().encode(body)
  const method = over.method ?? 'POST'
  return getWebhookRoute(host).handler(
    new Request(`http://hub${WEBHOOK_URL(id)}`, {
      method,
      headers: buildAuthHeaders(secret, rawBytes, over),
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: over.rawBytes !== undefined ? new Blob([over.rawBytes as BlobPart]) : body }),
      duplex: 'half',
    } as RequestInit),
  ) as Promise<Response>
}

function makePausedStream(bytes: Uint8Array, splitAt: number) {
  const reading = deferred()
  const gate = deferred()
  let sent = false
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        if (!sent) { sent = true; c.enqueue(bytes.slice(0, splitAt)); reading.resolve() }
        else { await gate.promise; c.enqueue(bytes.slice(splitAt)); c.close() }
      },
    },
    { highWaterMark: 0 },
  )
  return { body, reading: reading.promise, release: () => gate.resolve() }
}

// ---------------------------------------------------------------------------
// 组装、CRUD、公开路由与目标模式
// ---------------------------------------------------------------------------

test('工厂注册、webhook CRUD、0600 凭据、stash 脱敏、校验边界与 CredentialService.deletePluginSecret', async (t) => {
  const h = await makeHarness(t)
  assert.ok(h.host.listActions().some((a) => a.id === 'cron_list'))
  const routes = h.host.listRoutes()
  assert.equal(routes.length, 1)
  assert.deepEqual({ method: routes[0]!.method, pub: routes[0]!.public, path: routes[0]!.path }, {
    method: 'POST', pub: true, path: '/api/plugins/builtin%3Atriggers/routes/webhook/:id',
  })
  const actions = h.host.listActions().filter((a) => a.pluginId === TRIGGERS_PLUGIN_ID)
  for (const id of ['webhook_create', 'webhook_delete', 'webhook_list', 'webhook_update']) {
    const a = actions.find((x) => x.id === id)!
    assert.ok(a && a.exposeToPrompt === false)
  }
  const createM = actions.find((a) => a.id === 'webhook_create')!
  assert.deepEqual(createM.scope, { conversationIds: [] })
  assert.equal(createM.promptGuidelines, undefined)
  assert.ok(h.backend.ensuredSkills.some((s) => s.id === 'triggers' && s.skillMd.includes('managedByPlugin: builtin:triggers')))
  const ui = h.host.listUi().filter((u) => u.pluginId === TRIGGERS_PLUGIN_ID)
  // 管理入口只有主屏；原仅含概览与跳转按钮的 settings.panel 与「打开视图」重复，已移除。
  assert.ok(ui.some((u) => u.surface === 'sidebar.item') && !ui.some((u) => u.surface === 'settings.panel'))
  assert.deepEqual((ui.find((u) => u.surface === 'screen')!.spec as { client: unknown }).client, { module: 'manager.tsx', export: 'TriggersManagerScreen' })

  const secret = 's3cret-value-不上-model'
  const created = await wh<{ webhook: { id: string; hasSecret: boolean; createdAt: number } }>(h, 'webhook_create', { id: 'deploy', description: '部署回调', secret })
  assert.ok(created.webhook.id === 'deploy' && created.webhook.hasSecret && Number.isFinite(created.webhook.createdAt) && !JSON.stringify(created).includes(secret))
  assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('deploy')), secret)
  await assertCredentialsMode0600(h.dataDir)
  const docRaw = JSON.stringify(h.host.getPublicDoc(TRIGGERS_PLUGIN_ID, 'webhooks').value)
  assert.ok(!docRaw.includes(secret) && docRaw.includes('deploy') && /"hasSecret"\s*:\s*true/.test(docRaw))
  assert.ok(h.stash.redact(`prefix ${secret} suffix`).includes('[REDACTED]') && h.docs.flushCount >= 1)

  for (const bad of [
    { id: 'bad id', secret: 'x'.repeat(32) }, { id: 'ok', secret: 'a\u0000b' }, { id: 'ok', secret: 'x'.repeat(600) },
    { id: 'ok', secret: 'x'.repeat(32), targetConversationId: 1, profileId: 'worker' },
    { id: 'ok', secret: 'x'.repeat(32), mode: 'dedicated', keepLast: 5 },
    { id: 'ok', secret: 'x'.repeat(32), targetConversationId: Number.MAX_SAFE_INTEGER + 1 },
    { id: 'ok', secret: 'x'.repeat(32), targetConversationId: 0 }, { id: 'ok', secret: 'x'.repeat(32), extra: 1 },
  ]) {
    await rejectsCode(wh(h, 'webhook_create', bad), 'validation_error', 400)
  }
  await rejectsCode(wh(h, 'webhook_create', { id: 'ok', secret: 'x'.repeat(32) }, { conversationId: 1 }), 'conversation_scope_violation', 403)
  await rejectsCode(wh(h, 'webhook_create', { id: 'deploy', secret: 'y'.repeat(32) }), 'webhook_exists', 409)

  await wh(h, 'webhook_create', { id: 'b', secret: 'sb' })
  assert.deepEqual((await wh<{ webhooks: Array<{ id: string }> }>(h, 'webhook_list')).webhooks.map((w) => w.id), ['deploy', 'b'])
  assert.deepEqual(await wh(h, 'webhook_delete', { id: 'deploy' }), { deleted: true })
  assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('deploy')), undefined)
  assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('b')), 'sb')
  assert.equal(h.stash.redact(`val=${secret}`), `val=${secret}`)
  assert.ok(h.stash.redact('val=sb').includes('[REDACTED]'))
  await rejectsCode(wh(h, 'webhook_delete', { id: 'deploy' }), 'not_found', 404)

  // CredentialService.deletePluginSecret 独立校验
  const credDir = useTempDir(t, 'helmx-credentials-del-')
  const svc = new CredentialService(credDir)
  await svc.setPluginSecret('builtin:triggers', 'webhook:a', 'sa')
  await svc.setPluginSecret('builtin:triggers', 'webhook:b', 'sb')
  await svc.setPluginSecret('builtin:other', 'keep', 'sk')
  await svc.deletePluginSecret('builtin:triggers', 'webhook:a')
  await svc.deletePluginSecret('builtin:triggers', 'webhook:a')
  assert.deepEqual([await svc.getPluginSecret('builtin:triggers', 'webhook:a'), await svc.getPluginSecret('builtin:triggers', 'webhook:b'), await svc.getPluginSecret('builtin:other', 'keep')], [undefined, 'sb', 'sk'])
  await svc.deletePluginSecret('builtin:triggers', 'webhook:b')
  const raw = JSON.parse(readFileSync(credentialsPath(credDir), 'utf8')) as { pluginSecrets: Record<string, Record<string, string>> }
  assert.equal(raw.pluginSecrets['builtin:triggers'], undefined)
  assert.match(raw.pluginSecrets['builtin:other']!['keep']!, /^helmx:v1:/)
  assert.equal(await svc.getPluginSecret('builtin:other', 'keep'), 'sk')
  await assertCredentialsMode0600(credDir)
})

test('公开路由：HTTP 语义、body 限流/UTF-8、关闭态、isolated/dedicated 模式与双向切换标签隔离', async (t) => {
  const h = await makeHarness(t)
  await wh(h, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  const route = getWebhookRoute(h.host)

  assert.equal((await callWebhook(h.host, 'hook', 'hello', null)).status, 401)
  const badRes = await callWebhook(h.host, 'hook', 'hello', null, { signature: 'sha256=' + '0'.repeat(64) })
  const missing = await callWebhook(h.host, 'ghost', 'hello', 'topsecret')
  assert.deepEqual([badRes.status, missing.status], [401, 401])
  assert.deepEqual(await missing.json(), await badRes.json())

  const okId = nextDeliveryId()
  const ok = await callWebhook(h.host, 'hook', 'hello raw body', 'topsecret', { deliveryId: okId })
  assert.equal(ok.status, 202)
  assert.deepEqual(await ok.json(), { accepted: true })
  const env = h.backend.dispatched[0]!
  assert.deepEqual({ id: env.id, source: env.source, text: env.text, whenBusy: env.whenBusy }, { id: `webhook:hook:${okId}`, source: 'webhook:hook', text: 'hello raw body', whenBusy: 'followUp' })
  const createdConv = h.backend.conversations.get(env.targetConversationId)!
  assert.deepEqual({ ownedBy: createdConv.ownedBy, tags: createdConv.tags }, { ownedBy: 'helmx', tags: [TRIGGER_TAG, 'webhook:hook', TRIGGER_ISOLATED_TAG] })

  // UTF-8 & invalid UTF-8 400
  assert.equal((await callWebhook(h.host, 'hook', '你好 webhook中文载荷', 'topsecret')).status, 202)
  assert.equal(h.backend.dispatched[1]!.text, '你好 webhook中文载荷')
  const badUtf8 = await callWebhook(h.host, 'hook', '', 'topsecret', { rawBytes: new Uint8Array([...new TextEncoder().encode('ok:'), 0xff, 0xfe]) })
  assert.deepEqual({ st: badUtf8.status, code: (await badUtf8.json()).error.code }, { st: 400, code: 'invalid_body' })

  // 413 流式超限 & content-length 预检 & GET 404
  const c1 = new Uint8Array(200 * 1024).fill(0x61)
  const streamed = new Request(`http://hub${WEBHOOK_URL('hook')}`, {
    method: 'POST', headers: buildAuthHeaders(null, c1, { signature: 'sha256=' + '0'.repeat(64) }),
    body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(c1); c.enqueue(new Uint8Array(100 * 1024).fill(0x62)) } }),
    duplex: 'half',
  } as RequestInit)
  assert.equal((await (route.handler(streamed) as Promise<Response>)).status, 413)
  assert.equal((await (route.handler(new Request(`http://hub${WEBHOOK_URL('hook')}`, {
    method: 'POST', headers: { ...buildAuthHeaders(null, new TextEncoder().encode('x'), { signature: 'sha256=' + '0'.repeat(64) }), 'content-length': String(300 * 1024) }, body: 'x',
  })) as Promise<Response>)).status, 413)
  assert.equal((await callWebhook(h.host, 'hook', '', 'topsecret', { method: 'GET' })).status, 404)

  // targetConversationId / closing 409 / missing target 404
  await wh(h, 'webhook_create', { id: 'direct', secret: 'topsecret', targetConversationId: 7, replyToConversationId: 5 })
  assert.equal((await callWebhook(h.host, 'direct', '{"replyToConversationId":6}', 'topsecret')).status, 202)
  assert.equal(h.backend.dispatched.at(-1)!.replyToConversationId, 5)
  assert.equal(h.backend.dispatched.at(-1)!.targetConversationId, 7)
  h.backend.closing = true
  assert.equal((await callWebhook(h.host, 'direct', 'payload', 'topsecret')).status, 409)
  h.backend.closing = false
  await wh(h, 'webhook_create', { id: 'gone', secret: 'topsecret', targetConversationId: 999 })
  assert.equal((await callWebhook(h.host, 'gone', 'payload', 'topsecret')).status, 404)

  // dedicated 复用 + isolated keepLast 保留 error + ghost profile 400
  await wh(h, 'webhook_create', { id: 'to-worker', secret: 'topsecret', mode: 'dedicated', profileId: 'worker' })
  assert.equal((await callWebhook(h.host, 'to-worker', 'p1', 'topsecret')).status, 202)
  const dedId = h.backend.dispatched.at(-1)!.targetConversationId
  assert.ok(dedId >= 100 && h.backend.conversations.get(dedId)!.ownedBy === 'helmx' && h.backend.conversations.get(dedId)!.profileId === 'worker')
  assert.equal((await callWebhook(h.host, 'to-worker', 'p2', 'topsecret')).status, 202)
  assert.equal(h.backend.dispatched.at(-1)!.targetConversationId, dedId)
  await h.backend.deleteConversationGuarded(dedId)
  assert.equal((await callWebhook(h.host, 'to-worker', 'p3', 'topsecret')).status, 202)
  const rebuilt = h.backend.getConversation(h.backend.dispatched.at(-1)!.targetConversationId)
  assert.notEqual(rebuilt.id, dedId)
  assert.equal(rebuilt.profileId, 'worker')
  assert.deepEqual(rebuilt.tags, [TRIGGER_TAG, 'webhook:to-worker', TRIGGER_DEDICATED_TAG])

  await wh(h, 'webhook_create', { id: 'to-watchdog', secret: 'topsecret', mode: 'isolated', profileId: 'watchdog', keepLast: 2 })
  const ids: number[] = []
  for (const [body, status] of [['a', 'done'], ['b', 'error'], ['c', 'done'], ['d', undefined]] as const) {
    assert.equal((await callWebhook(h.host, 'to-watchdog', body, 'topsecret')).status, 202)
    const id = h.backend.dispatched.at(-1)!.targetConversationId
    ids.push(id)
    if (status) h.backend.conversations.get(id)!.status = status
  }
  assert.deepEqual(ids.map((id) => h.backend.conversations.has(id)), [false, true, true, true])
  await rejectsCode(wh(h, 'webhook_create', { id: 'to-ghost', secret: 'topsecret', profileId: 'ghost' }), 'validation_error', 400)

  // 双向切换回归：isolated 与 dedicated 标签独立不互删/误复用
  const s = 'whsec-mode-isolation-tags'
  await wh(h, 'webhook_create', { id: 'sw', secret: s, mode: 'isolated', profileId: 'worker', keepLast: 1 })
  await callWebhook(h.host, 'sw', 'iso-1', s)
  const iso1 = h.backend.dispatched.at(-1)!.targetConversationId
  assert.deepEqual(h.backend.conversations.get(iso1)!.tags, [TRIGGER_TAG, 'webhook:sw', TRIGGER_ISOLATED_TAG])
  h.backend.conversations.get(iso1)!.status = 'done'
  await callWebhook(h.host, 'sw', 'iso-2', s)
  const iso2 = h.backend.dispatched.at(-1)!.targetConversationId
  h.backend.conversations.get(iso2)!.status = 'done'
  assert.equal(h.backend.conversations.has(iso1), false)

  await wh(h, 'webhook_update', { id: 'sw', mode: 'dedicated' })
  await callWebhook(h.host, 'sw', 'ded-1', s)
  const swDed = h.backend.dispatched.at(-1)!.targetConversationId
  assert.ok(swDed !== iso2)
  assert.deepEqual(h.backend.conversations.get(swDed)!.tags, [TRIGGER_TAG, 'webhook:sw', TRIGGER_DEDICATED_TAG])
  h.backend.conversations.get(swDed)!.status = 'done'

  const rawDoc = h.docs.store.get('builtin:triggers:webhooks') as { webhooks: Array<Record<string, unknown>> }
  const idx = rawDoc.webhooks.findIndex((w) => w.id === 'sw')
  rawDoc.webhooks[idx] = { ...rawDoc.webhooks[idx]!, dedicatedConversationId: iso2 }
  h.docs.store.set('builtin:triggers:webhooks', rawDoc)
  await callWebhook(h.host, 'sw', 'ded-2', s)
  assert.equal(h.backend.dispatched.at(-1)!.targetConversationId, swDed)

  await wh(h, 'webhook_update', { id: 'sw', mode: 'isolated', keepLast: 1 })
  await callWebhook(h.host, 'sw', 'iso-3', s)
  h.backend.conversations.get(h.backend.dispatched.at(-1)!.targetConversationId)!.status = 'done'
  await callWebhook(h.host, 'sw', 'iso-4', s)
  assert.deepEqual([h.backend.conversations.has(iso2), h.backend.conversations.has(swDed)], [false, true])
})

test('doc 损坏 500、secret 缺失 500、安全边界（非法输入零 secrets.get）与防重放/幂等/KV 持久化', async (t) => {
  // 1. doc 损坏与缺失 secret
  const h = await makeHarness(t)
  const key = 'builtin:triggers:webhooks'
  const base = { id: 'x', rev: 'rev-1', hasSecret: true, createdAt: 1 }
  const isolated = { ...base, mode: 'isolated' }
  const badEntries = [
    { ...isolated, id: 'hook', secret: 'leak' },
    { id: 'old-rev', hasSecret: true, mode: 'isolated', createdAt: 1 },
    { id: 'old', rev: 'rev-1', createdAt: 1 },
    { ...isolated, hasSecret: false },
    { ...base, targetConversationId: 1, targetProfileId: 'worker' },
    { ...isolated, targetConversationId: 1 },
    base,
    { ...isolated, description: 'd'.repeat(501) },
    { ...isolated, profileId: '' },
  ]
  await wh(h, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  h.docs.store.set(key, { webhooks: [badEntries[0]] })
  assert.equal((await callWebhook(h.host, 'hook', 'p', 'topsecret')).status, 500)
  for (const entry of badEntries) {
    h.docs.store.set(key, { webhooks: [entry] })
    await rejectsCode(wh(h, 'webhook_list'), 'triggers_doc_corrupt', 500)
  }
  h.docs.store.set(key, { webhooks: [{ id: 'ok', rev: 'rev-1', hasSecret: true, mode: 'isolated', createdAt: 1 }] })
  assert.equal((await wh<{ webhooks: Array<{ id: string }> }>(h, 'webhook_list')).webhooks[0]!.id, 'ok')

  await wh(h, 'webhook_create', { id: 'missing-sec', secret: 'topsecret' })
  await h.credentials.deletePluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('missing-sec'))
  const missRes = await callWebhook(h.host, 'missing-sec', 'p', 'topsecret')
  assert.deepEqual({ st: missRes.status, code: (await missRes.json()).error.code }, { st: 500, code: 'webhook_secret_missing' })

  // 2. 安全边界：格式/时间戳/deliveryId/未知或非法 ID 零 secrets.get
  await wh(h, 'webhook_create', { id: 'known', secret: 'topsecret' })
  const route = getWebhookRoute(h.host)
  let secretGets = 0
  const origGet = h.backend.secrets.get.bind(h.backend.secrets)
  h.backend.secrets.get = async (p, k) => { secretGets += 1; return origGet(p, k) }
  const sendRaw = async (suffix: string, headers: Record<string, string | undefined> = {}) => {
    const clean = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined)) as Record<string, string>
    const res = await (route.handler(new Request(`http://hub/api/plugins/${encodeURIComponent(TRIGGERS_PLUGIN_ID)}/routes/webhook/${suffix}`, { method: 'POST', headers: clean, body: 'probe' })) as Promise<Response>)
    return { status: res.status, body: await res.json() }
  }
  // Crossing a second changes a +301s rejection into a valid +300s request.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T12:00:00.000Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const nowTs = String(Math.floor(Date.now() / 1000))
  const wrongSig = `sha256=${'0'.repeat(64)}`
  const base401 = await sendRaw('known')
  assert.deepEqual({ st: base401.status, code: base401.body.error.code }, { st: 401, code: 'unauthorized' })
  const probe = (id: string, delivery: string) => sendRaw(id, { ...headers, 'x-helmx-delivery-id': delivery })
  const headers = { 'x-helmx-signature': wrongSig, 'x-helmx-timestamp': nowTs, 'x-helmx-delivery-id': 'd1' }
  for (const [field, invalid] of [
    ['x-helmx-signature', ['', 'sha256=deadbeef', `md5=${'a'.repeat(64)}`, `sha256=${'g'.repeat(64)}`]],
    ['x-helmx-timestamp', [undefined, '', 'not-a-num', '-1', '01234', String(Number(nowTs) - 301), String(Number(nowTs) + 301)]],
    ['x-helmx-delivery-id', [undefined, '', 'has space', 'bad/slash', 'x'.repeat(129)]],
  ] as const) {
    for (const value of invalid) {
      assert.deepEqual(await sendRaw('known', { ...headers, [field]: value }), base401, `${field}=${value}`)
      assert.equal(secretGets, 0, `${field}=${value}`)
    }
  }
  assert.deepEqual(await probe('ghost-endpoint', 'd-g'), base401)
  assert.deepEqual(await probe('bad.id!', 'd-i'), base401)
  const badEnc = await probe('%E0%A4%A', 'd-e')
  assert.deepEqual({ st: badEnc.status, code: badEnc.body.error.code, gets: secretGets }, { st: 400, code: 'invalid_path_encoding', gets: 0 })
  assert.deepEqual(await probe('known', 'd-w'), base401)
  assert.equal(secretGets, 1)

  // 3. 重放窗口 ±300s、TTL 幂等、失败不污染、A6 脱敏与重启 KV 去重
  const h2 = await makeHarness(t)
  const secret = 'whsec-replay-idempotency'
  const leaked = 'sk-<secret>&token'
  const relRed = h2.stash.addRedaction(leaked)
  let host2: PluginHost | undefined
  try {
    await wh(h2, 'webhook_create', { id: 'hook-a', secret, description: `desc ${leaked} ok` })
    await wh(h2, 'webhook_create', { id: 'hook-b', secret })
    assert.equal(JSON.stringify(h2.host.getPublicDoc(TRIGGERS_PLUGIN_ID, 'webhooks').value).includes(leaked), false)
    assert.equal((await wh<{ webhook: { description?: string } }>(h2, 'webhook_update', { id: 'hook-a', description: `upd ${leaked} ok` })).webhook.description, 'upd [REDACTED] ok')

    async function deliver(host: PluginHost, id: string, body: string, timestamp: string, expectedCount: number, deliveryId = 'evt_123:abc', status = 202) {
      const res = await callWebhook(host, id, body, secret, { timestamp, deliveryId })
      assert.equal(res.status, status, body)
      assert.equal(h2.backend.dispatched.length, expectedCount, body)
    }
    const nowSec = Math.floor(Date.now() / 1000)
    const legacySig = `sha256=${createHmac('sha256', secret).update(new TextEncoder().encode('hello')).digest('hex')}`
    assert.equal((await (getWebhookRoute(h2.host).handler(new Request(`http://hub${WEBHOOK_URL('hook-a')}`, { method: 'POST', headers: { 'x-helmx-signature': legacySig }, body: 'hello' })) as Promise<Response>)).status, 401)
    assert.equal((await callWebhook(h2.host, 'hook-a', 'hello', null, { timestamp: String(nowSec), deliveryId: 'leg-1', signature: legacySig })).status, 401)

    for (const [off, exp] of [[-WEBHOOK_REPLAY_WINDOW_SECONDS, 202], [WEBHOOK_REPLAY_WINDOW_SECONDS, 202], [-WEBHOOK_REPLAY_WINDOW_SECONDS - 1, 401], [WEBHOOK_REPLAY_WINDOW_SECONDS + 1, 401]] as const) {
      assert.equal((await callWebhook(h2.host, 'hook-a', `edge-${off}`, secret, { timestamp: String(nowSec + off) })).status, exp)
    }
    assert.equal(h2.backend.dispatched.length, 2)

    await deliver(h2.host, 'hook-a', `payload ${leaked} end`, String(nowSec), 3)
    assert.equal(h2.backend.dispatched.at(-1)!.text, 'payload [REDACTED] end')
    assert.match(h2.backend.dispatched.at(-1)!.requestId ?? '', new RegExp(`^trigger:webhook:hook-a:[^:]+:${nowSec}:evt_123:abc$`))
    await deliver(h2.host, 'hook-a', 'retry', String(nowSec + 10), 3)
    await deliver(h2.host, 'hook-b', 'other', String(nowSec), 4)

    // disable/enable + 新宿主重启仍拦截重放
    await h2.host.disable(TRIGGERS_PLUGIN_ID, { force: true })
    await h2.host.enable(TRIGGERS_PLUGIN_ID)
    await deliver(h2.host, 'hook-a', 'after-toggle', String(nowSec + 5), 4)

    await h2.host.dispose()
    host2 = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir: h2.dataDir, host: h2.backend as unknown as PluginHostBackend, docs: h2.docs, kv: h2.kv })
    await host2.register(createTriggersPlugin())
    await deliver(host2, 'hook-a', 'after-restart', String(nowSec + 15), 4)

    // 过期释放 + 失败不污染 + 删建释放
    vi.advanceTimersByTime(WEBHOOK_DEDUP_TTL_MS + 1)
    const ts2 = String(Math.floor(Date.now() / 1000))
    await deliver(host2, 'hook-a', 'after-ttl', ts2, 5)
    h2.backend.closing = true
    await deliver(host2, 'hook-a', 'err', ts2, 5, 'evt_err', 409)
    h2.backend.closing = false
    await deliver(host2, 'hook-a', 'err', ts2, 6, 'evt_err')

    await host2.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_delete', { id: 'hook-a' })
    await host2.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook-a', secret, mode: 'dedicated', description: 'recreated' })
    await deliver(host2, 'hook-a', 'recreated', ts2, 7)
  } finally {
    relRed()
    await host2?.dispose()
  }
})

// ---------------------------------------------------------------------------
// 并发、停用门禁、update/delete 回滚与 tracker
// ---------------------------------------------------------------------------

test('停用门禁、在途并发（删除/重建/更新 rev/body 读取/stop 有界等待）与 webhook_update 模式边界', async (t) => {
  // 1. 停用门禁与旧 handler 409
  const h = await makeHarness(t)
  await wh(h, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  const gate1 = deferred()
  h.backend.dispatchGate = gate1.promise
  const staleHandler = getWebhookRoute(h.host).handler
  const p1 = callWebhook(h.host, 'hook', 'blocked', 'topsecret')
  await waitFor(() => h.backend.dispatched.length > 0)
  await rejectsCode(h.host.disable(TRIGGERS_PLUGIN_ID), 'plugin_has_live_tasks', 409)
  gate1.resolve()
  assert.equal((await p1).status, 202)

  await h.host.disable(TRIGGERS_PLUGIN_ID, { force: true })
  assert.equal(h.stash.redact('x topsecret y'), 'x topsecret y')
  const stale = (await staleHandler(new Request(`http://hub${WEBHOOK_URL('hook')}`, { method: 'POST', headers: buildAuthHeaders('topsecret', new TextEncoder().encode('after')), body: 'after', duplex: 'half' } as RequestInit))) as Response
  assert.deepEqual({ st: stale.status, code: (await stale.json()).error.code }, { st: 409, code: 'plugin_disabled' })

  await h.host.enable(TRIGGERS_PLUGIN_ID)
  assert.ok(h.stash.redact('x topsecret y').includes('[REDACTED]'))
  const gate2 = deferred()
  h.backend.dispatchGate = gate2.promise
  const p2 = callWebhook(h.host, 'hook', 'after-enable', 'topsecret')
  await waitFor(() => h.backend.dispatched.length >= 2)
  await wh(h, 'webhook_delete', { id: 'hook' })
  gate2.resolve()
  assert.equal((await p2).status, 202)
  assert.equal((await callWebhook(h.host, 'hook', 'after-delete', 'topsecret')).status, 401)
  h.backend.dispatchGate = null

  // 2. 读取 body 期间 delete/recreate/update 端点
  for (const [mode, expStatus] of [['delete', 404], ['recreate', 409], ['update', 409]] as const) {
    const hCase = await makeHarness(t)
    await wh(hCase, 'webhook_create', { id: 'hook', secret: 'old-secret' })
    const bytes = new TextEncoder().encode('inflight payload')
    const { body, reading, release } = makePausedStream(bytes, 2)
    const pending = Promise.resolve(getWebhookRoute(hCase.host).handler(new Request(`http://hub${WEBHOOK_URL('hook')}`, { method: 'POST', headers: buildAuthHeaders('old-secret', bytes), body, duplex: 'half' } as RequestInit)))
    try {
      await reading
      if (mode === 'update') await wh(hCase, 'webhook_update', { id: 'hook', targetConversationId: 7 })
      else {
        await wh(hCase, 'webhook_delete', { id: 'hook' })
        if (mode === 'recreate') await wh(hCase, 'webhook_create', { id: 'hook', secret: 'new-secret' })
      }
      release()
      const res = await pending
      assert.equal(res.status, expStatus)
      assert.equal(hCase.backend.dispatched.length, 0)
      if (mode === 'update') {
        assert.equal((await res.json()).error.code, 'webhook_changed')
        assert.equal((await callWebhook(hCase.host, 'hook', 'fresh', 'old-secret')).status, 202)
        assert.equal(hCase.backend.dispatched.at(-1)!.targetConversationId, 7)
      }
    } finally { release(); await pending }
  }

  // 3. body 读取阶段 409 + stop 有界等待 unconverged
  const hBody = await makeHarness(t)
  await wh(hBody, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  const releaseBody = deferred()
  const staleBodyHandler = getWebhookRoute(hBody.host).handler
  const inflight = staleBodyHandler(new Request(`http://hub${WEBHOOK_URL('hook')}`, {
    method: 'POST', headers: buildAuthHeaders(null, new TextEncoder().encode('partial-tail'), { signature: 'sha256=' + '0'.repeat(64) }),
    body: new ReadableStream<Uint8Array>({ async start(c) { c.enqueue(new TextEncoder().encode('partial')); await releaseBody.promise; c.enqueue(new TextEncoder().encode('-tail')); c.close() } }),
    duplex: 'half',
  } as RequestInit)) as Promise<Response>
  await rejectsCode(hBody.host.disable(TRIGGERS_PLUGIN_ID), 'plugin_has_live_tasks', 409)
  releaseBody.resolve()
  assert.equal((await inflight).status, 401)
  await hBody.host.disable(TRIGGERS_PLUGIN_ID, { force: true })
  assert.equal(((await staleBodyHandler(new Request(`http://hub${WEBHOOK_URL('hook')}`, { method: 'POST', headers: buildAuthHeaders('topsecret', new TextEncoder().encode('x')), body: 'x', duplex: 'half' } as RequestInit))) as Response).status, 409)

  const hSlow = await makeHarness(t)
  await wh(hSlow, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  void (getWebhookRoute(hSlow.host).handler(new Request(`http://hub${WEBHOOK_URL('hook')}`, {
    method: 'POST', headers: buildAuthHeaders(null, new TextEncoder().encode('partial'), { signature: 'sha256=' + '0'.repeat(64) }),
    body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('partial')) } }),
    duplex: 'half',
  } as RequestInit)) as Promise<Response>)
  await rejectsCode(hSlow.host.disable(TRIGGERS_PLUGIN_ID), 'plugin_has_live_tasks', 409)
  const errors: string[] = []
  const origErr = console.error
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')) }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const disposing = hSlow.host.dispose()
    await new Promise<void>((r) => setImmediate(r))
    vi.advanceTimersByTime(STOP_REQUEST_WAIT_MS)
    await disposing
  } finally { vi.useRealTimers(); console.error = origErr }
  assert.ok(errors.some((l) => l.includes('unconverged')))

  // 4. webhook_update / delete flush 回滚 & 模式切换 & 校验边界
  const hUpd = await makeHarness(t)
  const sec = 'whsec-immutable-update'
  const created = await wh<{ webhook: { rev: string; createdAt: number; hasSecret: boolean } }>(hUpd, 'webhook_create', { id: 'deploy', secret: sec, description: '初始', mode: 'isolated', profileId: 'worker', keepLast: 4 })
  const upd = (patch: Record<string, unknown>, ctx?: { conversationId?: number }) =>
    wh<{ webhook: Record<string, unknown> }>(hUpd, 'webhook_update', { id: 'deploy', ...patch }, ctx).then((r) => r.webhook)
  const u1 = await upd({ description: 'agent updated' }, { conversationId: 1 })
  assert.ok(u1.rev !== created.webhook.rev && u1.createdAt === created.webhook.createdAt && u1.description === 'agent updated' && u1.hasSecret === true)
  assert.equal('description' in (await upd({ description: '' })), false)

  const prevFlush = hUpd.docs.flush.bind(hUpd.docs)
  hUpd.docs.flush = async () => { throw new HelmxError('store_flush_failed', 'flush boom', 500) }
  await rejectsCode(wh(hUpd, 'webhook_update', { id: 'deploy', description: 'rollback' }), 'store_flush_failed', 500)
  await rejectsCode(wh(hUpd, 'webhook_delete', { id: 'deploy' }), 'store_flush_failed', 500)
  hUpd.docs.flush = prevFlush
  assert.equal((await callWebhook(hUpd.host, 'deploy', 'still active', sec)).status, 202)

  const ded1 = await upd({ mode: 'dedicated' })
  assert.deepEqual({ mode: ded1.mode, profileId: ded1.profileId, keepLast: ded1.keepLast }, { mode: 'dedicated', profileId: 'worker', keepLast: undefined })
  await callWebhook(hUpd.host, 'deploy', 'm1', sec)
  const ded1Id = hUpd.backend.dispatched.at(-1)!.targetConversationId
  assert.equal((await upd({ description: 'watch' })).dedicatedConversationId, ded1Id)
  const chgProf = await upd({ profileId: 'watchdog' })
  assert.deepEqual({ profileId: chgProf.profileId, ded: chgProf.dedicatedConversationId }, { profileId: 'watchdog', ded: undefined })
  await callWebhook(hUpd.host, 'deploy', 'm2', sec)
  assert.notEqual(hUpd.backend.dispatched.at(-1)!.targetConversationId, ded1Id)

  for (const [inp, code, st] of [
    [{ id: 'deploy', description: 'x', secret: 'hijack' }, 'validation_error', 400],
    [{ id: 'deploy' }, 'validation_error', 400],
    [{ id: 'missing', description: 'x' }, 'not_found', 404],
    [{ id: 'deploy', targetConversationId: 1, mode: 'isolated' }, 'validation_error', 400],
    [{ id: 'deploy', keepLast: 3 }, 'validation_error', 400],
    [{ id: 'deploy', profileId: 'ghost' }, 'validation_error', 400],
  ] as const) {
    await rejectsCode(wh(hUpd, 'webhook_update', inp), code, st)
  }
  assert.equal((await upd({ mode: 'isolated' })).keepLast, 10)
  assert.equal((await upd({ targetConversationId: 7 })).mode, undefined)
  assert.equal((await upd({ profileId: 'worker' })).mode, 'isolated')
})

for (const firstFails of [false, true]) test(`同一代次并发重投仅在首次失败后重试 (firstFails=${firstFails})`, async t => {
  const h = await makeHarness(t)
  await wh(h, 'webhook_create', { id: 'replay', secret: 'replay-secret', targetConversationId: 7 })
  const gate = deferred<void>()
  h.backend.dispatchGate = gate.promise
  const send = () => callWebhook(h.host, 'replay', 'same', 'replay-secret', { deliveryId: 'same-id' })
  const first = send()
  await waitFor(() => h.backend.dispatched.length === 1)
  const readSecret = h.backend.secrets.get
  let reads = 0
  h.backend.secrets.get = async (plugin, key) => {
    const value = await readSecret(plugin, key)
    reads++
    return value
  }
  const pending = [send(), send()]
  // Both duplicates must reach the pre-dispatch secret recheck before the owner settles.
  await waitFor(() => reads === 4)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.backend.dispatched.length, 1)
  h.backend.dispatchGate = null
  if (firstFails) gate.reject(new Error('delivery interrupted'))
  else gate.resolve()
  assert.deepEqual((await Promise.all([first, ...pending])).map(r => r.status), [firstFails ? 500 : 202, 202, 202])
  assert.equal(h.backend.dispatched.length, firstFails ? 2 : 1)
})

test('createWebhookRequestTracker：同步/异步抛错不泄漏 activeCount/liveTasks 且正确唤醒 waitForIdle', async () => {
  let active = true
  const tracker = createWebhookRequestTracker(() => active)
  let syncP!: Promise<unknown>
  assert.doesNotThrow(() => { syncP = tracker.track(() => { throw new Error('sync boom') }) })
  await assert.rejects(syncP, /sync boom/)
  assert.deepEqual({ count: tracker.activeCount(), live: tracker.liveTasks() }, { count: 0, live: [] })

  await assert.rejects(() => tracker.track(async () => { assert.equal(tracker.activeCount(), 1); assert.deepEqual(tracker.liveTasks(), ['webhook:inflight:1']); throw new Error('async boom') }), /async boom/)
  assert.equal(tracker.activeCount(), 0)

  const gate = deferred<string>()
  const inflight = tracker.track(() => gate.promise)
  await assert.rejects(() => tracker.track(() => { assert.equal(tracker.activeCount(), 2); throw new Error('concurrent sync boom') }), /concurrent sync boom/)
  assert.deepEqual({ count: tracker.activeCount(), live: tracker.liveTasks() }, { count: 1, live: ['webhook:inflight:1'] })

  active = false
  assert.deepEqual(tracker.liveTasks(), [])
  const waiting = tracker.waitForIdle(5_000)
  gate.resolve('ok')
  assert.equal(await inflight, 'ok')
  assert.deepEqual(await waiting, { drained: true, remaining: 0 })
  assert.equal(tracker.activeCount(), 0)
})
