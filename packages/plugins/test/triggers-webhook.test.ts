/**
 * builtin:triggers webhook 连接器测试（不依赖 cron 模块）。
 * runner: tsx --test；每项显式 timeout: 60_000 防死锁。
 *
 * 覆盖：PluginHost 真实注册 + actions 调用 + 公开路由 HTTP 语义 +
 * secret 持久化与脱敏 + 目标解析（conversationId 优先 / profileId 最低 ID /
 * profileId 不存在拒绝）+ 会话上下文拒绝 + isClosing 拒绝 + doc 损坏报错。
 * cron 调度使用工厂真实注册路径；本文件聚焦 webhook 与投递契约。
 */
import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { HelmxError, type ConversationSummary, type ExternalTriggerEnvelope } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { PluginHost, SecretStash, type PluginHostBackend } from '@helmx/kernel'
import { hostBackendStub } from '@helmx/kernel/testing'
import { CredentialService, credentialsPath } from '@helmx/platform'
import { createTriggersPlugin } from '../src/triggers.js'
import { TRIGGERS_PLUGIN_ID, TRIGGER_DEDICATED_TAG, TRIGGER_ISOLATED_TAG, TRIGGER_TAG, webhookSecretKey } from '../src/triggers/contracts.js'
import { STOP_REQUEST_WAIT_MS, WEBHOOK_DEDUP_TTL_MS, WEBHOOK_REPLAY_WINDOW_SECONDS, createWebhookRequestTracker } from '../src/triggers/webhook.js'
import { MemoryDocStore, MemoryKvStore, makeConversationSummary } from './helpers/plugin-test-env.js'

async function assertCredentialsMode0600(dataDir: string): Promise<void> {
  if (process.platform === 'win32') return
  const mode = (await import('node:fs/promises').then((f) => f.stat(credentialsPath(dataDir)))).mode & 0o777
  assert.equal(mode, 0o600)
}

const makeConversation = (id: number, over: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversationSummary({ id, ...over })

interface FakeBackend extends PluginHostBackend {
  conversations: Map<number, ConversationSummary>
  events: Array<{ type: string; payload: unknown }>
  dispatched: ExternalTriggerEnvelope[]
  closing: boolean
  secretsStore: Map<string, string>
  profileIds: Set<string>
  dispatchGate: Promise<void> | null
  ensuredSkills: Array<{ id: string; skillMd: string; references: Record<string, string> }>
}

function makeFakeBackend(credentials: CredentialService, stash: SecretStash, closing = false): FakeBackend {
  const conversations = new Map<number, ConversationSummary>([
    [1, makeConversation(1, { tags: ['root'] })],
    [7, makeConversation(7, { profileId: 'worker' })],
    [4, makeConversation(4, { profileId: 'worker' })],
  ])
  const events: Array<{ type: string; payload: unknown }> = []
  const dispatched: ExternalTriggerEnvelope[] = []
  const secretsStore = new Map<string, string>()
  const profileIds = new Set(['assistant', 'worker', 'watchdog'])
  const ensuredSkills: Array<{ id: string; skillMd: string; references: Record<string, string> }> = []
  let nextId = 100

  const backend: FakeBackend = {
    ...hostBackendStub(),
    conversations,
    events,
    dispatched,
    closing,
    secretsStore,
    profileIds,
    dispatchGate: null,
    ensuredSkills,
    dispatchTrigger(event) {
      dispatched.push(event)
      return backend.dispatchGate !== null ? backend.dispatchGate.then(() => {}) : Promise.resolve()
    },
    createConversation(init) {
      const id = nextId++
      const created = makeConversation(id, {
        profileId: init.profileId ?? 'assistant',
        title: init.title,
        tags: init.tags ?? [],
        ownedBy: init.ownedBy ?? 'human',
        createdAt: id * 1000,
        updatedAt: id * 1000,
      })
      conversations.set(created.id, created)
      return Promise.resolve(created)
    },
    async deleteConversationGuarded(id) {
      const conv = conversations.get(id)
      if (!conv) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
      if ((conv.ownedBy ?? 'human') === 'human') throw new HelmxError('ownership_conflict', `human owned: ${id}`, 409)
      conversations.delete(id)
    },
    listConversations(filter) {
      return [...conversations.values()].filter(
        (c) =>
          (filter?.profileId === undefined || c.profileId === filter.profileId) &&
          (filter?.tag === undefined || c.tags.includes(filter.tag)) &&
          (filter?.ownedBy === undefined || (c.ownedBy ?? 'human') === filter.ownedBy) &&
          (!filter?.topLevelOnly || c.parentConversationId === undefined),
      )
    },
    getConversation(id) {
      const found = conversations.get(id)
      if (!found) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
      return found
    },
    updateConversation: (id) => Promise.resolve(backend.getConversation(id)),
    emitEvent: (type, payload) => { events.push({ type, payload }) },
    isClosing: () => backend.closing,
    redact: (text) => stash.redact(text),
    redactText: (text) => stash.redact(text),
    skills: {
      list: async () => [],
      readFile: async () => { throw new HelmxError('unsupported', '本 fixture 无技能', 501) },
      directory: async (id) => `/tmp/triggers-fixture-skills/${id}`,
      ensureSkill: async (asset) => { ensuredSkills.push(asset) },
    },
    secrets: {
      get: (pluginId, key) => credentials.getPluginSecret(pluginId, key),
      set: async (pluginId, key, value) => {
        await credentials.setPluginSecret(pluginId, key, value)
        secretsStore.set(`${pluginId}:${key}`, value)
      },
      delete: async (pluginId, key) => {
        await credentials.deletePluginSecret(pluginId, key)
        secretsStore.delete(`${pluginId}:${key}`)
      },
      addRedaction: (value) => {
        const release = stash.addRedaction(value)
        return () => release()
      },
    },
    profiles: {
      list: async () => [...profileIds].map((id) => ({ id })),
      get: async (id) => (profileIds.has(id) ? { id } : undefined),
      getSystem: async () => { throw new HelmxError('unsupported', 'no getSystem', 501) },
      save: async () => { throw new HelmxError('unsupported', 'no save', 501) },
      directory: async () => { throw new HelmxError('unsupported', 'no directory', 501) },
    },
  }
  return backend
}

interface Harness {
  host: PluginHost
  backend: FakeBackend
  docs: MemoryDocStore
  kv: MemoryKvStore
  credentials: CredentialService
  stash: SecretStash
  dataDir: string
}

async function makeHarness(over: Partial<{ closing: boolean }> = {}): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-triggers-test-'))
  const docs = new MemoryDocStore()
  const kv = new MemoryKvStore()
  const credentials = new CredentialService(dataDir)
  const stash = new SecretStash()
  const backend = makeFakeBackend(credentials, stash, over.closing ?? false)
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs, kv })
  await host.register(createTriggersPlugin())
  return { host, backend, docs, kv, credentials, stash, dataDir }
}

async function withHarness(fn: (h: Harness) => Promise<void>, over: Partial<{ closing: boolean }> = {}): Promise<void> {
  const h = await makeHarness(over)
  try { await fn(h) } finally {
    await h.host.dispose()
    rmSync(h.dataDir, { recursive: true, force: true })
  }
}

const wh = <T = unknown>(h: Harness, action: string, input: Record<string, unknown> = {}, ctx?: { conversationId?: number }) =>
  h.host.invokeAction(TRIGGERS_PLUGIN_ID, action, input, ctx) as Promise<T>

const rejectsCode = (promise: Promise<unknown>, code: string, status?: number) =>
  assert.rejects(
    promise,
    (err: unknown) => err instanceof HelmxError && err.code === code && (status === undefined || err.status === status),
  )

const WEBHOOK_URL = (id: string): string =>
  `/api/plugins/${encodeURIComponent(TRIGGERS_PLUGIN_ID)}/routes/webhook/${encodeURIComponent(id)}`

let webhookDeliverySeq = 0
const nextDeliveryId = (): string => `deliv-${++webhookDeliverySeq}`

function buildWebhookAuthHeaders(
  secret: string | null,
  rawBytes: Uint8Array,
  over: { timestamp?: string | null; deliveryId?: string | null; signature?: string | null } = {},
): Record<string, string> {
  const headers: Record<string, string> = {}
  const timestamp = over.timestamp === undefined ? String(Math.floor(Date.now() / 1000)) : over.timestamp
  const deliveryId = over.deliveryId === undefined ? nextDeliveryId() : over.deliveryId
  if (timestamp !== null) headers['x-helmx-timestamp'] = timestamp
  if (deliveryId !== null) headers['x-helmx-delivery-id'] = deliveryId
  if (over.signature !== undefined) {
    if (over.signature !== null) headers['x-helmx-signature'] = over.signature
  } else if (secret !== null && timestamp !== null && deliveryId !== null) {
    const preimage = Buffer.concat([Buffer.from(`${timestamp}.${deliveryId}.`, 'utf8'), rawBytes])
    headers['x-helmx-signature'] = `sha256=${createHmac('sha256', secret).update(preimage).digest('hex')}`
  }
  return headers
}

const getWebhookRoute = (host: PluginHost) => {
  const route = host.listRoutes().find((r) => r.path.endsWith('/webhook/:id'))
  if (!route) throw new Error('webhook 路由未注册')
  return route
}

async function callWebhookRoute(
  host: PluginHost,
  id: string,
  body: string,
  secret: string | null,
  over: { method?: string; rawBytes?: Uint8Array; timestamp?: string | null; deliveryId?: string | null; signature?: string | null } = {},
): Promise<Response> {
  const route = getWebhookRoute(host)
  const rawBytes = over.rawBytes ?? new TextEncoder().encode(body)
  const headers = buildWebhookAuthHeaders(secret, rawBytes, over)
  const method = over.method ?? 'POST'
  return route.handler(
    new Request(`http://hub${WEBHOOK_URL(id)}`, {
      method,
      headers,
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: over.rawBytes !== undefined ? new Blob([over.rawBytes as BlobPart]) : body }),
      duplex: 'half',
    } as RequestInit),
  ) as Promise<Response>
}

const waitUntilDispatched = (h: Harness): Promise<void> =>
  new Promise((resolve) => {
    const check = () => (h.backend.dispatched.length > 0 ? resolve() : setTimeout(check, 1))
    check()
  })

async function waitUntilDisableBlocked(h: Harness): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await h.host.disable(TRIGGERS_PLUGIN_ID)
      return false
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'plugin_has_live_tasks') return true
      throw err
    }
  }
  return false
}

function makePausedStream(bytes: Uint8Array, splitAt: number): { body: ReadableStream<Uint8Array>; reading: Promise<void>; release: () => void } {
  let entered!: () => void
  let release!: () => void
  const reading = new Promise<void>((r) => { entered = r })
  const gate = new Promise<void>((r) => { release = r })
  let sent = false
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(bytes.slice(0, splitAt))
          entered()
        } else {
          await gate
          controller.enqueue(bytes.slice(splitAt))
          controller.close()
        }
      },
    },
    { highWaterMark: 0 },
  )
  return { body, reading, release }
}

// ---------------------------------------------------------------------------
// 组装与生命周期动作
// ---------------------------------------------------------------------------

test('工厂注册与 webhook_create/list/delete：secret 0600 + stash 脱敏 + doc 无 secret + 校验边界', () =>
  withHarness(async (h) => {
    assert.ok(h.host.listActions().some((action) => action.id === 'cron_list'))
    const routes = h.host.listRoutes()
    assert.equal(routes.length, 1)
    assert.deepEqual({ method: routes[0]!.method, pub: routes[0]!.public, path: routes[0]!.path }, {
      method: 'POST', pub: true, path: `/api/plugins/builtin%3Atriggers/routes/webhook/:id`,
    })
    const actions = h.host.listActions().filter((a) => a.pluginId === TRIGGERS_PLUGIN_ID)
    for (const id of ['webhook_create', 'webhook_delete', 'webhook_list', 'webhook_update']) {
      const act = actions.find((a) => a.id === id)
      assert.ok(act, `缺少动作 ${id}`)
      assert.equal(act.exposeToPrompt, false)
    }
    const createManifest = actions.find((a) => a.id === 'webhook_create')!
    assert.deepEqual(createManifest.scope, { conversationIds: [] })
    assert.equal(createManifest.promptGuidelines, undefined)
    assert.ok(h.backend.ensuredSkills.some((s) => s.id === 'triggers' && s.skillMd.includes('managedByPlugin: builtin:triggers')))

    const ui = h.host.listUi().filter((u) => u.pluginId === TRIGGERS_PLUGIN_ID)
    assert.ok(ui.some((u) => u.surface === 'sidebar.item') && ui.some((u) => u.surface === 'settings.panel'))
    assert.deepEqual((ui.find((u) => u.surface === 'screen')!.spec as { client: unknown }).client, { module: 'manager.tsx', export: 'TriggersManagerScreen' })

    const secret = 's3cret-value-不上-model'
    const created = await wh<{ webhook: { id: string; hasSecret: boolean; createdAt: number } }>(h, 'webhook_create', { id: 'deploy', description: '部署回调', secret })
    assert.equal(created.webhook.id, 'deploy')
    assert.equal(created.webhook.hasSecret, true)
    assert.ok(Number.isFinite(created.webhook.createdAt))
    assert.equal(JSON.stringify(created).includes(secret), false)
    assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('deploy')), secret)
    await assertCredentialsMode0600(h.dataDir)
    const docRaw = JSON.stringify(h.host.getPublicDoc(TRIGGERS_PLUGIN_ID, 'webhooks').value)
    assert.ok(!docRaw.includes(secret) && docRaw.includes('deploy') && /"hasSecret"\s*:\s*true/.test(docRaw))
    assert.ok(h.stash.redact(`prefix ${secret} suffix`).includes('[REDACTED]'))
    assert.ok(h.docs.flushCount >= 1)

    for (const bad of [
      { id: 'bad id', secret: 'x'.repeat(32) },
      { id: 'ok', secret: 'a\u0000b' },
      { id: 'ok', secret: 'x'.repeat(600) },
      { id: 'ok', secret: 'x'.repeat(32), targetConversationId: 1, profileId: 'worker' },
      { id: 'ok', secret: 'x'.repeat(32), mode: 'dedicated', keepLast: 5 },
      { id: 'ok', secret: 'x'.repeat(32), targetConversationId: 0 },
      { id: 'ok', secret: 'x'.repeat(32), extra: 1 },
    ]) {
      await rejectsCode(wh(h, 'webhook_create', bad), 'validation_error', 400)
    }
    await rejectsCode(wh(h, 'webhook_create', { id: 'ok', secret: 'x'.repeat(32) }, { conversationId: 1 }), 'conversation_scope_violation', 403)
    await rejectsCode(wh(h, 'webhook_create', { id: 'deploy', secret: 'y'.repeat(32) }), 'webhook_exists', 409)

    await wh(h, 'webhook_create', { id: 'b', secret: 'sb' })
    const list = await wh<{ webhooks: Array<{ id: string; hasSecret: boolean }> }>(h, 'webhook_list')
    assert.deepEqual(list.webhooks.map((w) => w.id), ['deploy', 'b'])
    assert.ok(list.webhooks.every((w) => w.hasSecret === true))

    assert.deepEqual(await wh(h, 'webhook_delete', { id: 'deploy' }), { deleted: true })
    assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('deploy')), undefined)
    assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('b')), 'sb')
    assert.equal(h.stash.redact(`val=${secret}`), `val=${secret}`)
    assert.ok(h.stash.redact('val=sb').includes('[REDACTED]'))
    await rejectsCode(wh(h, 'webhook_delete', { id: 'deploy' }), 'not_found', 404)
    assert.deepEqual((await wh<{ webhooks: Array<{ id: string }> }>(h, 'webhook_list')).webhooks.map((w) => w.id), ['b'])
  }),
)

// ---------------------------------------------------------------------------
// 公开路由 HTTP 语义、body 限制、UTF-8、关闭态、目标模式
// ---------------------------------------------------------------------------

test('公开路由：401 统一响应、202 原始字节投递、UTF-8 多字节、413 超限、GET 404、无效 UTF-8 400、关闭态 409 与缺失目标 404', () =>
  withHarness(async (h) => {
    await wh(h, 'webhook_create', { id: 'hook', secret: 'topsecret' })
    const route = getWebhookRoute(h.host)

    assert.equal((await callWebhookRoute(h.host, 'hook', 'hello', null)).status, 401)
    const badRes = await (route.handler(
      new Request(`http://hub${WEBHOOK_URL('hook')}`, {
        method: 'POST',
        headers: buildWebhookAuthHeaders(null, new TextEncoder().encode('hello'), { signature: 'sha256=' + '0'.repeat(64) }),
        body: 'hello',
      }),
    ) as Promise<Response>)
    assert.equal(badRes.status, 401)
    const badBody = await badRes.json()
    const missing = await callWebhookRoute(h.host, 'ghost', 'hello', 'topsecret')
    assert.equal(missing.status, 401)
    assert.deepEqual(await missing.json(), badBody)

    const okDeliveryId = nextDeliveryId()
    const ok = await callWebhookRoute(h.host, 'hook', 'hello raw body', 'topsecret', { deliveryId: okDeliveryId })
    assert.equal(ok.status, 202)
    assert.deepEqual(await ok.json(), { accepted: true })
    const envelope = h.backend.dispatched[0]!
    assert.deepEqual({ id: envelope.id, source: envelope.source, text: envelope.text, whenBusy: envelope.whenBusy }, {
      id: `webhook:hook:${okDeliveryId}`, source: 'webhook:hook', text: 'hello raw body', whenBusy: 'followUp',
    })
    assert.ok(envelope.targetConversationId !== undefined && envelope.targetConversationId >= 100)
    const createdConv = h.backend.conversations.get(envelope.targetConversationId!)
    assert.equal(createdConv?.ownedBy, 'helmx')
    assert.deepEqual(createdConv?.tags, [TRIGGER_TAG, 'webhook:hook', TRIGGER_ISOLATED_TAG])

    // UTF-8 多字节 + 无效 UTF-8 400
    assert.equal((await callWebhookRoute(h.host, 'hook', '你好 webhook中文载荷', 'topsecret')).status, 202)
    assert.equal(h.backend.dispatched[1]!.text, '你好 webhook中文载荷')
    const badUtf8 = await callWebhookRoute(h.host, 'hook', '', 'topsecret', { rawBytes: new Uint8Array([...new TextEncoder().encode('ok:'), 0xff, 0xfe]) })
    assert.equal(badUtf8.status, 400)
    assert.equal(((await badUtf8.json()) as { error: { code: string } }).error.code, 'invalid_body')
    assert.equal(h.backend.dispatched.length, 2)

    // 流式超限 413 & content-length 预检 413 & GET 404
    const firstChunk = new Uint8Array(200 * 1024).fill(0x61)
    const streamed = new Request(`http://hub${WEBHOOK_URL('hook')}`, {
      method: 'POST',
      headers: buildWebhookAuthHeaders(null, firstChunk, { signature: 'sha256=' + '0'.repeat(64) }),
      body: new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(firstChunk); c.enqueue(new Uint8Array(100 * 1024).fill(0x62)) },
      }),
      duplex: 'half',
    } as RequestInit)
    assert.equal((await (route.handler(streamed) as Promise<Response>)).status, 413)
    const huge = new Request(`http://hub${WEBHOOK_URL('hook')}`, {
      method: 'POST',
      headers: { ...buildWebhookAuthHeaders(null, new TextEncoder().encode('x'), { signature: 'sha256=' + '0'.repeat(64) }), 'content-length': String(300 * 1024) },
      body: 'x',
    })
    assert.equal((await (route.handler(huge) as Promise<Response>)).status, 413)
    assert.equal((await callWebhookRoute(h.host, 'hook', '', 'topsecret', { method: 'GET' })).status, 404)

    // targetConversationId / runtime_closing 409 / target 404
    await wh(h, 'webhook_create', { id: 'direct', secret: 'topsecret', targetConversationId: 7 })
    assert.equal((await callWebhookRoute(h.host, 'direct', 'payload', 'topsecret')).status, 202)
    assert.equal(h.backend.dispatched.at(-1)!.targetConversationId, 7)
    h.backend.closing = true
    assert.equal((await callWebhookRoute(h.host, 'direct', 'payload', 'topsecret')).status, 409)
    h.backend.closing = false
    await wh(h, 'webhook_create', { id: 'gone', secret: 'topsecret', targetConversationId: 999 })
    assert.equal((await callWebhookRoute(h.host, 'gone', 'payload', 'topsecret')).status, 404)
  }),
)

test('mode=isolated 与 dedicated：不碰人类会话；isolated keepLast 淘汰保留 error；dedicated 复用；不存在 Profile 拒绝', () =>
  withHarness(async (h) => {
    await wh(h, 'webhook_create', { id: 'to-worker', secret: 'topsecret', mode: 'dedicated', profileId: 'worker' })
    assert.equal((await callWebhookRoute(h.host, 'to-worker', 'p1', 'topsecret')).status, 202)
    const dedicatedId = h.backend.dispatched[0]!.targetConversationId!
    assert.ok(dedicatedId >= 100)
    assert.equal(h.backend.conversations.get(dedicatedId)!.ownedBy, 'helmx')
    assert.equal(h.backend.conversations.get(dedicatedId)!.profileId, 'worker')
    assert.equal((await callWebhookRoute(h.host, 'to-worker', 'p2', 'topsecret')).status, 202)
    assert.equal(h.backend.dispatched[1]!.targetConversationId, dedicatedId)

    await wh(h, 'webhook_create', { id: 'to-watchdog', secret: 'topsecret', mode: 'isolated', profileId: 'watchdog', keepLast: 2 })
    const ids: number[] = []
    for (const [body, status] of [['a', 'done'], ['b', 'error'], ['c', 'done'], ['d', undefined]] as const) {
      assert.equal((await callWebhookRoute(h.host, 'to-watchdog', body, 'topsecret')).status, 202)
      const id = h.backend.dispatched.at(-1)!.targetConversationId!
      ids.push(id)
      if (status) h.backend.conversations.get(id)!.status = status
    }
    assert.notEqual(ids[0], ids[3])
    assert.equal(h.backend.conversations.has(ids[0]!), false)
    assert.equal(h.backend.conversations.has(ids[1]!), true)
    assert.equal(h.backend.conversations.has(ids[2]!), true)
    assert.equal(h.backend.conversations.has(ids[3]!), true)

    await rejectsCode(wh(h, 'webhook_create', { id: 'to-ghost', secret: 'topsecret', profileId: 'ghost' }), 'validation_error', 400)
  }),
)

// ---------------------------------------------------------------------------
// doc 损坏、secret 不一致与 CredentialService.deletePluginSecret
// ---------------------------------------------------------------------------

test('doc 损坏与 secret 不一致：所有非法 doc 形状均报 500 triggers_doc_corrupt；缺失 secret 报 500 webhook_secret_missing', () =>
  withHarness(async (h) => {
    const key = 'builtin:triggers:webhooks'
    const badEntries: unknown[][] = [
      [{ id: 'hook', rev: 'rev-1', secret: 'leak', hasSecret: true, mode: 'isolated', createdAt: 1 }],
      [{ id: 'old-rev', hasSecret: true, mode: 'isolated', createdAt: 1 }],
      [{ id: 'old', rev: 'rev-1', createdAt: 1 }],
      [{ id: 'x', rev: 'rev-1', hasSecret: false, mode: 'isolated', createdAt: 1 }],
      [{ id: 'x', rev: 'rev-1', hasSecret: true, targetConversationId: 1, targetProfileId: 'worker', createdAt: 1 }],
      [{ id: 'x', rev: 'rev-1', hasSecret: true, targetConversationId: 1, mode: 'isolated', createdAt: 1 }],
      [{ id: 'x', rev: 'rev-1', hasSecret: true, createdAt: 1 }],
      [{ id: 'x', rev: 'rev-1', hasSecret: true, mode: 'isolated', description: 'd'.repeat(501), createdAt: 1 }],
      [{ id: 'x', rev: 'rev-1', hasSecret: true, mode: 'isolated', profileId: '', createdAt: 1 }],
    ]
    await wh(h, 'webhook_create', { id: 'hook', secret: 'topsecret' })
    h.docs.store.set(key, { webhooks: badEntries[0] })
    assert.equal((await callWebhookRoute(h.host, 'hook', 'p', 'topsecret')).status, 500)
    for (const webhooks of badEntries) {
      h.docs.store.set(key, { webhooks })
      await rejectsCode(wh(h, 'webhook_list'), 'triggers_doc_corrupt', 500)
    }

    h.docs.store.set(key, { webhooks: [{ id: 'ok', rev: 'rev-1', hasSecret: true, mode: 'isolated', createdAt: 1 }] })
    const list = await wh<{ webhooks: Array<{ id: string; rev: string; hasSecret: boolean }> }>(h, 'webhook_list')
    assert.deepEqual({ id: list.webhooks[0]!.id, rev: list.webhooks[0]!.rev, hasSecret: list.webhooks[0]!.hasSecret }, { id: 'ok', rev: 'rev-1', hasSecret: true })

    await wh(h, 'webhook_create', { id: 'missing-sec', secret: 'topsecret' })
    await h.credentials.deletePluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('missing-sec'))
    const res = await callWebhookRoute(h.host, 'missing-sec', 'p', 'topsecret')
    assert.equal(res.status, 500)
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'webhook_secret_missing')
  }),
)

test('credentials.deletePluginSecret：精确删单键、空桶回收、幂等、其他键不受影响、恒 0600', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-credentials-del-'))
  try {
    const svc = new CredentialService(dataDir)
    await svc.setPluginSecret('builtin:triggers', 'webhook:a', 'sa')
    await svc.setPluginSecret('builtin:triggers', 'webhook:b', 'sb')
    await svc.setPluginSecret('builtin:other', 'keep', 'sk')
    await svc.deletePluginSecret('builtin:triggers', 'webhook:a')
    assert.equal(await svc.getPluginSecret('builtin:triggers', 'webhook:a'), undefined)
    assert.equal(await svc.getPluginSecret('builtin:triggers', 'webhook:b'), 'sb')
    assert.equal(await svc.getPluginSecret('builtin:other', 'keep'), 'sk')
    await svc.deletePluginSecret('builtin:triggers', 'webhook:a')
    await svc.deletePluginSecret('builtin:triggers', 'webhook:b')
    const raw = JSON.parse(readFileSync(credentialsPath(dataDir), 'utf8')) as { pluginSecrets: Record<string, Record<string, string>> }
    assert.equal(raw.pluginSecrets['builtin:triggers'], undefined)
    assert.equal(raw.pluginSecrets['builtin:other']!['keep'], 'sk')
    await assertCredentialsMode0600(dataDir)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 停用门禁、在途请求并发（删除/重建/更新 rev/body 读取/有界等待）
// ---------------------------------------------------------------------------

test('停用门禁：secret 脱敏解除恢复、dispatch 挂起 409、旧 handler 拒绝、删除在途不阻断且新请求 401', () =>
  withHarness(async (h) => {
    await wh(h, 'webhook_create', { id: 'hook', secret: 'topsecret' })
    let releaseGate!: () => void
    h.backend.dispatchGate = new Promise<void>((r) => { releaseGate = r })
    const staleHandler = getWebhookRoute(h.host).handler
    const pending = callWebhookRoute(h.host, 'hook', 'blocked', 'topsecret')
    await waitUntilDispatched(h)

    await rejectsCode(h.host.disable(TRIGGERS_PLUGIN_ID), 'plugin_has_live_tasks', 409)
    releaseGate()
    assert.equal((await pending).status, 202)

    await h.host.disable(TRIGGERS_PLUGIN_ID, { force: true })
    assert.equal(h.stash.redact('x topsecret y'), 'x topsecret y')
    const stale = (await staleHandler(
      new Request(`http://hub${WEBHOOK_URL('hook')}`, {
        method: 'POST',
        headers: buildWebhookAuthHeaders('topsecret', new TextEncoder().encode('after-disable')),
        body: 'after-disable',
        duplex: 'half',
      } as RequestInit),
    )) as Response
    assert.equal(stale.status, 409)
    assert.equal(((await stale.json()) as { error: { code: string } }).error.code, 'plugin_disabled')
    assert.equal(h.backend.dispatched.length, 1)

    await h.host.enable(TRIGGERS_PLUGIN_ID)
    assert.ok(h.stash.redact('x topsecret y').includes('[REDACTED]'))
    let releaseGate2!: () => void
    h.backend.dispatchGate = new Promise<void>((r) => { releaseGate2 = r })
    const pending2 = callWebhookRoute(h.host, 'hook', 'after-enable', 'topsecret')
    await new Promise<void>((resolve) => {
      const check = () => (h.backend.dispatched.length >= 2 ? resolve() : setTimeout(check, 1))
      check()
    })
    await wh(h, 'webhook_delete', { id: 'hook' })
    releaseGate2()
    assert.equal((await pending2).status, 202)
    assert.equal((await callWebhookRoute(h.host, 'hook', 'after-delete', 'topsecret')).status, 401)
    assert.equal(h.backend.dispatched.length, 2)
  }),
)

test.each([
  ['delete', 404, false],
  ['recreate', 409, true],
] as const)('读取请求体期间 %s 端点，旧请求返回 %i 不投递', async (_label, expectedStatus, recreate) => {
  await withHarness(async (h) => {
    await wh(h, 'webhook_create', { id: 'hook', secret: 'old-secret' })
    const bytes = new TextEncoder().encode('旧端点的请求')
    const { body, reading, release } = makePausedStream(bytes, 2)
    const pending = Promise.resolve(
      getWebhookRoute(h.host).handler(
        new Request(`http://hub${WEBHOOK_URL('hook')}`, { method: 'POST', headers: buildWebhookAuthHeaders('old-secret', bytes), body, duplex: 'half' } as RequestInit),
      ),
    )
    try {
      await reading
      await wh(h, 'webhook_delete', { id: 'hook' })
      if (recreate) await wh(h, 'webhook_create', { id: 'hook', secret: 'new-secret' })
      release()
      assert.equal((await pending).status, expectedStatus)
      assert.equal(h.backend.dispatched.length, 0)
    } finally {
      release()
      await pending
    }
  })
})

test('停用门禁（body 读取阶段 409）与 stop 有界等待（慢客户端超时放行并记录）', async () => {
  // 1) body 读取阶段阻塞 disable 409；release 后停用成功且旧 handler 拒绝 409
  await withHarness(async (h) => {
    await wh(h, 'webhook_create', { id: 'hook', secret: 'topsecret' })
    const staleHandler = getWebhookRoute(h.host).handler
    let releaseBody!: () => void
    const bodyHeld = new Promise<void>((r) => { releaseBody = r })
    const inflight = staleHandler(
      new Request(`http://hub${WEBHOOK_URL('hook')}`, {
        method: 'POST',
        headers: buildWebhookAuthHeaders(null, new TextEncoder().encode('partial-tail'), { signature: 'sha256=' + '0'.repeat(64) }),
        body: new ReadableStream<Uint8Array>({
          async start(c) { c.enqueue(new TextEncoder().encode('partial')); await bodyHeld; c.enqueue(new TextEncoder().encode('-tail')); c.close() },
        }),
        duplex: 'half',
      } as RequestInit),
    ) as Promise<Response>
    assert.equal(await waitUntilDisableBlocked(h), true)
    releaseBody()
    assert.equal((await inflight).status, 401)
    await h.host.disable(TRIGGERS_PLUGIN_ID, { force: true })
    const stale = (await staleHandler(
      new Request(`http://hub${WEBHOOK_URL('hook')}`, { method: 'POST', headers: buildWebhookAuthHeaders('topsecret', new TextEncoder().encode('after')), body: 'after', duplex: 'half' } as RequestInit),
    )) as Response
    assert.equal(stale.status, 409)
  })

  // 2) stop 有界等待：永不收敛的慢客户端在 STOP_REQUEST_WAIT_MS 后放行并记录 unconverged
  const h = await makeHarness()
  await wh(h, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  void (getWebhookRoute(h.host).handler(
    new Request(`http://hub${WEBHOOK_URL('hook')}`, {
      method: 'POST',
      headers: buildWebhookAuthHeaders(null, new TextEncoder().encode('partial'), { signature: 'sha256=' + '0'.repeat(64) }),
      body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('partial')) } }),
      duplex: 'half',
    } as RequestInit),
  ) as Promise<Response>)
  assert.equal(await waitUntilDisableBlocked(h), true)
  const errors: string[] = []
  const origError = console.error
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')) }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const disposing = h.host.dispose()
    await new Promise<void>((r) => setImmediate(r))
    vi.advanceTimersByTime(STOP_REQUEST_WAIT_MS)
    await disposing
  } finally {
    vi.useRealTimers()
    console.error = origError
    rmSync(h.dataDir, { recursive: true, force: true })
  }
  assert.ok(errors.some((line) => line.includes('unconverged')))
})

// ---------------------------------------------------------------------------
// webhook_update、webhook_delete flush 回滚与安全边界
// ---------------------------------------------------------------------------

test('webhook_update / webhook_delete：描述/模式切换、会话上下文、边界校验、flush 回滚与在途 rev 409', () =>
  withHarness(async (h) => {
    const secret = 'whsec-immutable-across-update'
    const created = await wh<{ webhook: { id: string; rev: string; hasSecret: boolean; description?: string; createdAt: number } }>(h, 'webhook_create', {
      id: 'deploy', secret, description: '初始描述',
    })
    assert.ok(created.webhook.rev.length > 0)

    const updated = await wh<{ webhook: { id: string; rev: string; hasSecret: boolean; description?: string; createdAt: number } }>(h, 'webhook_update', {
      id: 'deploy', description: '更新后的描述',
    })
    assert.notEqual(updated.webhook.rev, created.webhook.rev)
    assert.equal(updated.webhook.createdAt, created.webhook.createdAt)
    assert.equal(updated.webhook.hasSecret, true)
    assert.equal(updated.webhook.description, '更新后的描述')
    assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('deploy')), secret)
    assert.ok(h.stash.redact(`tok=${secret}`).includes('[REDACTED]'))
    assert.equal((await callWebhookRoute(h.host, 'deploy', 'after-update', secret)).status, 202)

    const cleared = await wh<{ webhook: Record<string, unknown> }>(h, 'webhook_update', { id: 'deploy', description: '' })
    assert.equal('description' in cleared.webhook, false)

    // flush 失败回滚 update & delete
    const prevFlush = h.docs.flush.bind(h.docs)
    h.docs.flush = async () => { throw new HelmxError('store_flush_failed', 'flush boom', 500) }
    await rejectsCode(wh(h, 'webhook_update', { id: 'deploy', description: 'should rollback' }), 'store_flush_failed', 500)
    await rejectsCode(wh(h, 'webhook_delete', { id: 'deploy' }), 'store_flush_failed', 500)
    h.docs.flush = prevFlush
    const listed = await wh<{ webhooks: Array<{ id: string; rev: string; description?: string }> }>(h, 'webhook_list')
    assert.deepEqual({ id: listed.webhooks[0]!.id, rev: listed.webhooks[0]!.rev, description: listed.webhooks[0]!.description }, {
      id: 'deploy', rev: cleared.webhook.rev, description: undefined,
    })
    assert.ok(h.backend.secretsStore.has(`${TRIGGERS_PLUGIN_ID}:${webhookSecretKey('deploy')}`))
    assert.equal((await callWebhookRoute(h.host, 'deploy', 'still active', secret)).status, 202)

    // 读取请求体期间更新端点换代 rev -> 409 webhook_changed
    const bytes = new TextEncoder().encode('inflight payload')
    const { body, reading, release } = makePausedStream(bytes, 4)
    const countBefore = h.backend.dispatched.length
    const pending = Promise.resolve(
      getWebhookRoute(h.host).handler(
        new Request(`http://hub${WEBHOOK_URL('deploy')}`, { method: 'POST', headers: buildWebhookAuthHeaders(secret, bytes), body, duplex: 'half' } as RequestInit),
      ),
    )
    try {
      await reading
      await wh(h, 'webhook_update', { id: 'deploy', targetConversationId: 7 })
      release()
      const res = await pending
      assert.equal(res.status, 409)
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'webhook_changed')
      assert.equal(h.backend.dispatched.length, countBefore)
      assert.equal((await callWebhookRoute(h.host, 'deploy', 'fresh payload', secret)).status, 202)
      assert.equal(h.backend.dispatched.at(-1)!.targetConversationId, 7)
    } finally {
      release()
      await pending
    }
  }),
)

test('webhook_update：模式切换、dedicatedConversationId 失效、run_action 可调与校验边界', () =>
  withHarness(async (h) => {
    const secret = 'whsec-mode-switch'
    await wh(h, 'webhook_create', { id: 'route-hook', secret, mode: 'isolated', profileId: 'worker', keepLast: 4 })
    const upd = (patch: Record<string, unknown>, ctx?: { conversationId?: number }) =>
      wh<{ webhook: Record<string, unknown> }>(h, 'webhook_update', { id: 'route-hook', ...patch }, ctx).then((r) => r.webhook)

    const updateManifest = h.host.listActions().find((a) => a.pluginId === TRIGGERS_PLUGIN_ID && a.id === 'webhook_update')!
    assert.equal(updateManifest.exposeToPrompt, false)
    assert.equal(updateManifest.scope, undefined)
    assert.equal((await upd({ description: 'agent updated' }, { conversationId: 1 })).description, 'agent updated')

    const ded1 = await upd({ mode: 'dedicated' })
    assert.deepEqual({ mode: ded1.mode, profileId: ded1.profileId, keepLast: ded1.keepLast }, { mode: 'dedicated', profileId: 'worker', keepLast: undefined })
    assert.equal((await callWebhookRoute(h.host, 'route-hook', 'm1', secret)).status, 202)
    const firstDedId = h.backend.dispatched.at(-1)!.targetConversationId!
    assert.equal(h.backend.conversations.get(firstDedId)!.profileId, 'worker')
    assert.equal((await upd({ description: 'watch worker' })).dedicatedConversationId, firstDedId)

    const changedProfile = await upd({ profileId: 'watchdog' })
    assert.deepEqual({ profileId: changedProfile.profileId, dedicatedConversationId: changedProfile.dedicatedConversationId }, { profileId: 'watchdog', dedicatedConversationId: undefined })
    assert.equal((await callWebhookRoute(h.host, 'route-hook', 'm2', secret)).status, 202)
    const secondDedId = h.backend.dispatched.at(-1)!.targetConversationId!
    assert.notEqual(secondDedId, firstDedId)
    assert.equal(h.backend.conversations.get(secondDedId)!.profileId, 'watchdog')

    // 校验边界（在 dedicated 态检验 keepLast 拒绝、secret 拒绝、空 patch、404、互斥、ghost profile）
    for (const [input, code, status] of [
      [{ id: 'route-hook', description: 'x', secret: 'hijack' }, 'validation_error', 400],
      [{ id: 'route-hook' }, 'validation_error', 400],
      [{ id: 'missing', description: 'x' }, 'not_found', 404],
      [{ id: 'route-hook', targetConversationId: 1, mode: 'isolated' }, 'validation_error', 400],
      [{ id: 'route-hook', keepLast: 3 }, 'validation_error', 400],
      [{ id: 'route-hook', profileId: 'ghost' }, 'validation_error', 400],
    ] as const) {
      await rejectsCode(wh(h, 'webhook_update', input), code, status)
    }
    assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('route-hook')), secret)

    const toIso = await upd({ mode: 'isolated' })
    assert.deepEqual({ mode: toIso.mode, profileId: toIso.profileId, keepLast: toIso.keepLast, dedicatedConversationId: toIso.dedicatedConversationId }, {
      mode: 'isolated', profileId: 'watchdog', keepLast: 10, dedicatedConversationId: undefined,
    })
    const toConv = await upd({ targetConversationId: 7 })
    assert.deepEqual({ targetConversationId: toConv.targetConversationId, mode: toConv.mode, profileId: toConv.profileId, keepLast: toConv.keepLast, dedicatedConversationId: toConv.dedicatedConversationId }, {
      targetConversationId: 7, mode: undefined, profileId: undefined, keepLast: undefined, dedicatedConversationId: undefined,
    })
    assert.equal((await callWebhookRoute(h.host, 'route-hook', 'm3', secret)).status, 202)
    assert.equal(h.backend.dispatched.at(-1)!.targetConversationId, 7)
    const backAuto = await upd({ profileId: 'worker' })
    assert.deepEqual({ targetConversationId: backAuto.targetConversationId, mode: backAuto.mode, profileId: backAuto.profileId, keepLast: backAuto.keepLast }, {
      targetConversationId: undefined, mode: 'isolated', profileId: 'worker', keepLast: 10,
    })
  }),
)

test('公开路由安全边界：缺失/格式非法签名绝不触发 secrets.get；未知/非法 ID 与错签 401 完全一致', () =>
  withHarness(async (h) => {
    await wh(h, 'webhook_create', { id: 'known', secret: 'topsecret' })
    const route = getWebhookRoute(h.host)
    let secretGetCalls = 0
    const origGet = h.backend.secrets.get.bind(h.backend.secrets)
    h.backend.secrets.get = async (pluginId, key) => { secretGetCalls += 1; return origGet(pluginId, key) }

    const sendRaw = async (pathSuffix: string, headers: Record<string, string | undefined> = {}) => {
      const clean: Record<string, string> = {}
      for (const [k, v] of Object.entries(headers)) if (v !== undefined) clean[k] = v
      const res = await (route.handler(
        new Request(`http://hub/api/plugins/${encodeURIComponent(TRIGGERS_PLUGIN_ID)}/routes/webhook/${pathSuffix}`, { method: 'POST', headers: clean, body: 'probe-body' }),
      ) as Promise<Response>)
      return { status: res.status, body: await res.json() }
    }

    const nowTs = String(Math.floor(Date.now() / 1000))
    const validFormatWrongSig = `sha256=${'0'.repeat(64)}`
    const missingSig = await sendRaw('known')
    assert.equal(missingSig.status, 401)
    assert.equal(missingSig.body.error.code, 'unauthorized')

    for (const malformed of ['', 'sha256=deadbeef', `md5=${'a'.repeat(64)}`, `sha256=${'g'.repeat(64)}`]) {
      const r = await sendRaw('known', { 'x-helmx-signature': malformed, 'x-helmx-timestamp': nowTs, 'x-helmx-delivery-id': 'd1' })
      assert.equal(r.status, 401)
      assert.deepEqual(r.body, missingSig.body)
    }
    for (const badTs of [undefined, '', 'not-a-num', '-1', '01234', String(Number(nowTs) - 301), String(Number(nowTs) + 301)]) {
      const r = await sendRaw('known', { 'x-helmx-signature': validFormatWrongSig, 'x-helmx-timestamp': badTs, 'x-helmx-delivery-id': 'd1' })
      assert.equal(r.status, 401)
      assert.deepEqual(r.body, missingSig.body)
    }
    for (const badDeliv of [undefined, '', 'has space', 'bad/slash', 'x'.repeat(129)]) {
      const r = await sendRaw('known', { 'x-helmx-signature': validFormatWrongSig, 'x-helmx-timestamp': nowTs, 'x-helmx-delivery-id': badDeliv })
      assert.equal(r.status, 401)
      assert.deepEqual(r.body, missingSig.body)
    }
    assert.equal(secretGetCalls, 0)

    const unknownId = await sendRaw('ghost-endpoint', { 'x-helmx-signature': validFormatWrongSig, 'x-helmx-timestamp': nowTs, 'x-helmx-delivery-id': 'd-ghost' })
    const invalidId = await sendRaw('bad.id!', { 'x-helmx-signature': validFormatWrongSig, 'x-helmx-timestamp': nowTs, 'x-helmx-delivery-id': 'd-invalid-id' })
    assert.equal(unknownId.status, 401)
    assert.equal(invalidId.status, 401)
    assert.deepEqual(unknownId.body, missingSig.body)
    assert.deepEqual(invalidId.body, missingSig.body)
    assert.equal(secretGetCalls, 0)

    const badEncoding = await sendRaw('%E0%A4%A', { 'x-helmx-signature': validFormatWrongSig, 'x-helmx-timestamp': nowTs, 'x-helmx-delivery-id': 'd-bad-enc' })
    assert.equal(badEncoding.status, 400)
    assert.equal(badEncoding.body.error.code, 'invalid_path_encoding')
    assert.equal(secretGetCalls, 0)

    const knownWrongSig = await sendRaw('known', { 'x-helmx-signature': validFormatWrongSig, 'x-helmx-timestamp': nowTs, 'x-helmx-delivery-id': 'd-wrong-sig' })
    assert.equal(knownWrongSig.status, 401)
    assert.equal(secretGetCalls, 1)
    assert.deepEqual(knownWrongSig.body, unknownId.body)
  }),
)

test('createWebhookRequestTracker：同步/异步抛错不泄漏 activeCount/liveTasks 且正确唤醒 waitForIdle', async () => {
  let active = true
  const tracker = createWebhookRequestTracker(() => active)
  let syncPromise!: Promise<unknown>
  assert.doesNotThrow(() => { syncPromise = tracker.track(() => { throw new Error('sync boom') }) })
  await assert.rejects(syncPromise, /sync boom/)
  assert.equal(tracker.activeCount(), 0)
  assert.deepEqual(tracker.liveTasks(), [])

  await assert.rejects(
    () => tracker.track(async () => { assert.equal(tracker.activeCount(), 1); assert.deepEqual(tracker.liveTasks(), ['webhook:inflight:1']); throw new Error('async boom') }),
    /async boom/,
  )
  assert.equal(tracker.activeCount(), 0)

  let releaseInflight!: () => void
  const inflight = tracker.track(() => new Promise<string>((r) => { releaseInflight = () => r('ok') }))
  await assert.rejects(() => tracker.track(() => { assert.equal(tracker.activeCount(), 2); throw new Error('concurrent sync boom') }), /concurrent sync boom/)
  assert.equal(tracker.activeCount(), 1)
  assert.deepEqual(tracker.liveTasks(), ['webhook:inflight:1'])

  active = false
  assert.deepEqual(tracker.liveTasks(), [])
  const waiting = tracker.waitForIdle(5_000)
  releaseInflight()
  assert.equal(await inflight, 'ok')
  assert.deepEqual(await waiting, { drained: true, remaining: 0 })
  assert.equal(tracker.activeCount(), 0)
})

test('mode 双向切换回归：isolated 与 dedicated 携带独立模式标签，绝不互相误删或误复用', () =>
  withHarness(async (h) => {
    const secret = 'whsec-mode-isolation-tags'
    await wh(h, 'webhook_create', { id: 'switch-hook', secret, mode: 'isolated', profileId: 'worker', keepLast: 1 })

    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'iso-1', secret)).status, 202)
    const iso1Id = h.backend.dispatched.at(-1)!.targetConversationId!
    assert.deepEqual(h.backend.conversations.get(iso1Id)!.tags, [TRIGGER_TAG, 'webhook:switch-hook', TRIGGER_ISOLATED_TAG])
    h.backend.conversations.get(iso1Id)!.status = 'done'

    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'iso-2', secret)).status, 202)
    const iso2Id = h.backend.dispatched.at(-1)!.targetConversationId!
    assert.deepEqual(h.backend.conversations.get(iso2Id)!.tags, [TRIGGER_TAG, 'webhook:switch-hook', TRIGGER_ISOLATED_TAG])
    h.backend.conversations.get(iso2Id)!.status = 'done'
    assert.equal(h.backend.conversations.has(iso1Id), false)

    await wh(h, 'webhook_update', { id: 'switch-hook', mode: 'dedicated' })
    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'ded-1', secret)).status, 202)
    const dedId = h.backend.dispatched.at(-1)!.targetConversationId!
    assert.notEqual(dedId, iso2Id)
    assert.deepEqual(h.backend.conversations.get(dedId)!.tags, [TRIGGER_TAG, 'webhook:switch-hook', TRIGGER_DEDICATED_TAG])
    h.backend.conversations.get(dedId)!.status = 'done'

    const rawDoc = h.docs.store.get('builtin:triggers:webhooks') as { webhooks: Array<Record<string, unknown>> }
    rawDoc.webhooks[0] = { ...rawDoc.webhooks[0]!, dedicatedConversationId: iso2Id }
    h.docs.store.set('builtin:triggers:webhooks', rawDoc)
    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'ded-2', secret)).status, 202)
    assert.equal(h.backend.dispatched.at(-1)!.targetConversationId, dedId)

    await wh(h, 'webhook_update', { id: 'switch-hook', mode: 'isolated', keepLast: 1 })
    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'iso-3', secret)).status, 202)
    h.backend.conversations.get(h.backend.dispatched.at(-1)!.targetConversationId!)!.status = 'done'
    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'iso-4', secret)).status, 202)
    assert.equal(h.backend.conversations.has(iso2Id), false)
    assert.equal(h.backend.conversations.has(dedId), true)
  }),
)

test('公开路由防重放与幂等：±300s 窗口校验、拒绝旧签名、TTL 幂等去重与失败不污染缓存', () =>
  withHarness(async (h) => {
    const secret = 'whsec-replay-idempotency'
    await wh(h, 'webhook_create', { id: 'hook-a', secret })
    await wh(h, 'webhook_create', { id: 'hook-b', secret })
    const route = getWebhookRoute(h.host)
    const fixedNowMs = Date.parse('2026-06-01T12:00:00.000Z')
    vi.useFakeTimers({ toFake: ['Date'], now: fixedNowMs })
    try {
      const nowSec = Math.floor(fixedNowMs / 1000)
      const legacySig = `sha256=${createHmac('sha256', secret).update(new TextEncoder().encode('hello')).digest('hex')}`
      assert.equal(
        (await (route.handler(new Request(`http://hub${WEBHOOK_URL('hook-a')}`, { method: 'POST', headers: { 'x-helmx-signature': legacySig }, body: 'hello' })) as Promise<Response>)).status,
        401,
      )
      assert.equal((await callWebhookRoute(h.host, 'hook-a', 'hello', null, { timestamp: String(nowSec), deliveryId: 'legacy-1', signature: legacySig })).status, 401)

      for (const [offset, expected] of [
        [-WEBHOOK_REPLAY_WINDOW_SECONDS, 202],
        [WEBHOOK_REPLAY_WINDOW_SECONDS, 202],
        [-WEBHOOK_REPLAY_WINDOW_SECONDS - 1, 401],
        [WEBHOOK_REPLAY_WINDOW_SECONDS + 1, 401],
      ] as const) {
        assert.equal((await callWebhookRoute(h.host, 'hook-a', `edge-${offset}`, secret, { timestamp: String(nowSec + offset) })).status, expected)
      }
      assert.equal(h.backend.dispatched.length, 2)

      assert.equal((await callWebhookRoute(h.host, 'hook-a', 'first-try', secret, { timestamp: String(nowSec), deliveryId: 'evt_123:abc' })).status, 202)
      assert.equal(h.backend.dispatched.at(-1)!.id, 'webhook:hook-a:evt_123:abc')
      const dup = await callWebhookRoute(h.host, 'hook-a', 'retry-payload', secret, { timestamp: String(nowSec + 10), deliveryId: 'evt_123:abc' })
      assert.equal(dup.status, 202)
      assert.deepEqual(await dup.json(), { accepted: true })
      assert.equal(h.backend.dispatched.length, 3)

      assert.equal((await callWebhookRoute(h.host, 'hook-b', 'other-hook', secret, { timestamp: String(nowSec), deliveryId: 'evt_123:abc' })).status, 202)
      assert.equal(h.backend.dispatched.at(-1)!.id, 'webhook:hook-b:evt_123:abc')

      vi.advanceTimersByTime(WEBHOOK_DEDUP_TTL_MS + 1)
      const afterTtlSec = Math.floor(Date.now() / 1000)
      assert.equal((await callWebhookRoute(h.host, 'hook-a', 'after-ttl', secret, { timestamp: String(afterTtlSec), deliveryId: 'evt_123:abc' })).status, 202)
      assert.equal(h.backend.dispatched.length, 5)

      h.backend.closing = true
      assert.equal((await callWebhookRoute(h.host, 'hook-a', 'retry-after-err', secret, { timestamp: String(afterTtlSec), deliveryId: 'evt_err_retry' })).status, 409)
      h.backend.closing = false
      assert.equal((await callWebhookRoute(h.host, 'hook-a', 'retry-after-err', secret, { timestamp: String(afterTtlSec), deliveryId: 'evt_err_retry' })).status, 202)
      assert.equal(h.backend.dispatched.length, 6)
    } finally {
      vi.useRealTimers()
    }
  }),
)

test('A6 脱敏与 KV 持久化去重：description/载荷脱敏、重启 TTL 拦截重放与删建释放', () =>
  withHarness(async (h) => {
    const leaked = 'sk-<secret>&token'
    const release = h.stash.addRedaction(leaked)
    let host2: PluginHost | undefined
    vi.useFakeTimers({ toFake: ['Date'], now: 1_750_000_000_000 })
    try {
      const created = await wh<{ webhook: { description?: string } }>(h, 'webhook_create', {
        id: 'hook-persist', secret: 'whsec-kv-persist', mode: 'dedicated', description: `desc ${leaked} ok`,
      })
      assert.equal(created.webhook.description, 'desc [REDACTED] ok')
      assert.equal(JSON.stringify(h.host.getPublicDoc(TRIGGERS_PLUGIN_ID, 'webhooks').value).includes(leaked), false)
      const updated = await wh<{ webhook: { description?: string } }>(h, 'webhook_update', { id: 'hook-persist', description: `upd ${leaked} ok` })
      assert.equal(updated.webhook.description, 'upd [REDACTED] ok')

      const ts1 = String(Math.floor(Date.now() / 1000))
      assert.equal((await callWebhookRoute(h.host, 'hook-persist', `payload ${leaked} end`, 'whsec-kv-persist', { timestamp: ts1, deliveryId: 'dlv-persist-1' })).status, 202)
      assert.equal(h.backend.dispatched[0]!.text, 'payload [REDACTED] end')
      assert.equal(h.backend.dispatched[0]!.id, 'webhook:hook-persist:dlv-persist-1')
      assert.match(h.backend.dispatched[0]!.requestId ?? '', new RegExp(`^trigger:webhook:hook-persist:[^:]+:${ts1}:dlv-persist-1$`))

      await h.host.disable(TRIGGERS_PLUGIN_ID, { force: true })
      await h.host.enable(TRIGGERS_PLUGIN_ID)
      const afterToggle = await callWebhookRoute(h.host, 'hook-persist', 'replay-after-toggle', 'whsec-kv-persist', { timestamp: String(Number(ts1) + 5), deliveryId: 'dlv-persist-1' })
      assert.equal(afterToggle.status, 202)
      assert.deepEqual(await afterToggle.json(), { accepted: true })
      assert.equal(h.backend.dispatched.length, 1)

      await h.host.dispose()
      host2 = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir: h.dataDir, host: h.backend, docs: h.docs, kv: h.kv })
      await host2.register(createTriggersPlugin())
      const afterRestart = await callWebhookRoute(host2, 'hook-persist', 'replay-after-restart', 'whsec-kv-persist', { timestamp: String(Number(ts1) + 15), deliveryId: 'dlv-persist-1' })
      assert.equal(afterRestart.status, 202)
      assert.deepEqual(await afterRestart.json(), { accepted: true })
      assert.equal(h.backend.dispatched.length, 1)

      vi.advanceTimersByTime(WEBHOOK_DEDUP_TTL_MS + 1)
      const ts2 = String(Math.floor(Date.now() / 1000))
      assert.equal((await callWebhookRoute(host2, 'hook-persist', 'fresh-after-ttl', 'whsec-kv-persist', { timestamp: ts2, deliveryId: 'dlv-persist-1' })).status, 202)
      assert.equal(h.backend.dispatched.length, 2)

      await host2.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_delete', { id: 'hook-persist' })
      await host2.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook-persist', secret: 'whsec-kv-persist', mode: 'dedicated', description: 'recreated' })
      assert.equal((await callWebhookRoute(host2, 'hook-persist', 'recreated-delivery', 'whsec-kv-persist', { timestamp: ts2, deliveryId: 'dlv-persist-1' })).status, 202)
      assert.equal(h.backend.dispatched.length, 3)
    } finally {
      vi.useRealTimers()
      release()
      await host2?.dispose()
    }
  }),
)
