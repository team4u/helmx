/**
 * builtin:triggers webhook 连接器测试（不依赖 cron 模块）。
 * runner: tsx --test；每项显式 timeout: 60_000 防死锁。
 *
 * 覆盖：PluginHost 真实注册 + actions 调用 + 公开路由 HTTP 语义 +
 * secret 持久化与脱敏 + 目标解析（conversationId 优先 / profileId 最低 ID /
 * profileId 不存在拒绝）+ 会话上下文拒绝 + isClosing 拒绝 + doc 损坏报错。
 * cron 调度使用工厂真实注册路径；本文件聚焦 webhook 与投递契约。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { HelmxError, type ConversationSummary, type MaybePromise, type PluginDefinition, type ExternalTriggerEnvelope } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { PluginHost, SecretStash, type PluginHostBackend } from '@helmx/kernel'
import { CredentialService, credentialsPath } from '@helmx/platform'
import { createTriggersPlugin } from '../src/triggers.js'
import {
  TRIGGERS_PLUGIN_ID,
  TRIGGER_DEDICATED_TAG,
  TRIGGER_ISOLATED_TAG,
  TRIGGER_TAG,
  webhookSecretKey,
} from '../src/triggers/contracts.js'
import {
  STOP_REQUEST_WAIT_MS,
  WEBHOOK_DEDUP_TTL_MS,
  WEBHOOK_REPLAY_WINDOW_SECONDS,
  createWebhookRequestTracker,
} from '../src/triggers/webhook.js'
import { MemoryDocStore, MemoryKvStore, makeConversationSummary } from './helpers/plugin-test-env.js'

/** POSIX 0600 断言：Windows 无 POSIX mode（NTFS 走 ACL），跳过模式位校验。 */
async function assertCredentialsMode0600(dataDir: string): Promise<void> {
  if (process.platform === 'win32') return
  const mode = (await import('node:fs/promises').then((f) => f.stat(credentialsPath(dataDir)))).mode & 0o777
  assert.equal(mode, 0o600)
}

// ---------------------------------------------------------------------------
// 测试基建
// ---------------------------------------------------------------------------

const makeConversation = (id: number, over: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversationSummary({ id, ...over })

class FakeBackend implements PluginHostBackend {
  conversations = new Map<number, ConversationSummary>()
  events: Array<{ type: string; payload: unknown }> = []
  dispatched: ExternalTriggerEnvelope[] = []
  nextId = 100
  closing = false
  /** 插件私有 secrets 后端存储（backend 契约带 pluginId 首参）。 */
  secretsStore = new Map<string, string>()
  redactions = new Set<string>()
  /** 存在的 Profile id 集合（旧名 profiles 与新 profiles 端口重名，改 profileIds）。 */
  profileIds = new Set(['assistant', 'worker', 'watchdog'])
  /** 可控门：dispatchTrigger 在此 pending，resolve 后才返回（并发门禁测试）。 */
  dispatchGate: Promise<void> | null = null
  /** body 读取门：首 chunk 已可读、第二 chunk 挂起（流式超限测试）。 */

  constructor() {
    this.conversations.set(1, makeConversation(1, { tags: ['root'] }))
    this.conversations.set(7, makeConversation(7, { profileId: 'worker' }))
    this.conversations.set(4, makeConversation(4, { profileId: 'worker' }))
  }

  dispatchTrigger(event: ExternalTriggerEnvelope): Promise<void> {
    this.dispatched.push(event)
    if (this.dispatchGate !== null) {
      const gate = this.dispatchGate
      return gate.then(() => {})
    }
    return Promise.resolve()
  }
  deliverAgentReport(): Promise<void> {
    return Promise.resolve()
  }
  createConversation(init: { title?: string; profileId?: string; tags?: string[]; ownedBy?: 'human' | 'helmx' }): Promise<ConversationSummary> {
    const id = this.nextId++
    const created = makeConversation(id, {
      profileId: init.profileId ?? 'assistant',
      title: init.title,
      tags: init.tags ?? [],
      ownedBy: init.ownedBy ?? 'human',
      createdAt: id * 1000,
      updatedAt: id * 1000,
    })
    this.conversations.set(created.id, created)
    return Promise.resolve(created)
  }
  async deleteConversationGuarded(id: number): Promise<void> {
    const conv = this.conversations.get(id)
    if (conv === undefined) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
    if ((conv.ownedBy ?? 'human') === 'human') {
      throw new HelmxError('ownership_conflict', `human owned: ${id}`, 409)
    }
    this.conversations.delete(id)
  }
  forkConversation(id: number, opts?: { entryId?: number; title?: string }): Promise<ConversationSummary> {
    const source = this.conversations.get(id)
    if (source === undefined) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
    const created = makeConversation(this.nextId++, {
      profileId: source.profileId,
      title: opts?.title ?? `${source.title} (分叉)`,
      parentConversationId: id,
    })
    this.conversations.set(created.id, created)
    return Promise.resolve(created)
  }
  listConversations(filter?: {
    profileId?: string
    tag?: string
    ownedBy?: 'human' | 'helmx'
    topLevelOnly?: boolean
  }): ConversationSummary[] {
    let all = [...this.conversations.values()]
    if (filter?.profileId !== undefined) all = all.filter((c) => c.profileId === filter.profileId)
    if (filter?.tag !== undefined) all = all.filter((c) => c.tags.includes(filter.tag!))
    if (filter?.ownedBy !== undefined) all = all.filter((c) => (c.ownedBy ?? 'human') === filter.ownedBy)
    if (filter?.topLevelOnly) all = all.filter((c) => c.parentConversationId === undefined)
    return all
  }
  getConversation(id: number): ConversationSummary {
    const found = this.conversations.get(id)
    if (found === undefined) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
    return found
  }
  updateConversation(id: number): Promise<ConversationSummary> {
    return Promise.resolve(this.getConversation(id))
  }
  manageConversation(): () => void {
    return () => {}
  }
  markConversationOwnership(): void {}
  createAsk(): Promise<{ id: string; status: 'answered'; answers: Record<string, string> }> {
    return Promise.resolve({ id: 'ask-1', status: 'answered', answers: {} })
  }
  cancelAsk(): Promise<void> {
    return Promise.resolve()
  }
  registerAskSeqResolver(): () => void {
    return () => {}
  }
  onEvent(): () => void {
    return () => {}
  }
  async abortConversation(): Promise<void> {}
  getConversationActivity(): { consecutiveErrors: number } {
    return { consecutiveErrors: 0 }
  }
  getConversationOwnership(): 'helmx' | 'human' {
    return 'human'
  }
  async spawnAgent(): Promise<unknown> {
    return {}
  }
  async runGate(): Promise<{ ok: boolean; output: string }> {
    return { ok: true, output: '' }
  }
  async invokeAction(): Promise<unknown> {
    return {}
  }
  prepareAction(): { idempotent: boolean } {
    return { idempotent: false }
  }
  async execEnv(): Promise<import('@helmx/protocol').EnvExecResponse> {
    throw new HelmxError('unsupported', '本 fixture 不执行节点命令', 501)
  }
  withFileMutationQueue(): Promise<never> { throw new Error('本 fixture 不承载文件互斥队列') }
  listActions(): [] {
    return []
  }
  emitEvent(type: string, payload: unknown): void {
    this.events.push({ type, payload })
  }
  // ---- 零参工厂消费的宿主公共端口（与 kernel-host 后端同形；backend 契约
  // 为 isClosing() 方法，PluginHost 归一为插件侧 getter） ----
  isClosing(): boolean {
    return this.closing
  }
  ensuredSkills: Array<{ id: string; skillMd: string; references: Record<string, string> }> = []
  skills = {
    list: async () => [],
    readFile: async () => { throw new HelmxError('unsupported', '本 fixture 无技能', 501) },
    directory: async (id: string) => `/tmp/triggers-fixture-skills/${id}`,
    ensureSkill: async (asset: { id: string; skillMd: string; references: Record<string, string> }) => {
      this.ensuredSkills.push(asset)
    },
  }
  setPluginConfig(): Promise<void> { return Promise.resolve() }
  async getConversationDetail(): Promise<never> { throw new HelmxError('unsupported', '本 fixture 无详情', 501) }
  async listArtifacts(): Promise<never[]> { return [] }
  redact(text: string): string { return text }
  redactText(text: string): string { return text }
  async completeText(): Promise<never> { throw new HelmxError('unsupported', '本 fixture 无模型', 501) }
  executionEnv(): never { throw new HelmxError('unsupported', '本 fixture 无执行环境', 501) }
  withFileLock<T>(_path: string, fn: () => Promise<T>): Promise<T> { return fn() }
  async atomicWriteFile(): Promise<void> { throw new HelmxError('unsupported', '本 fixture 无原子写', 501) }
  buildSpawnEnv(): Record<string, string> { return {} }
  async refreshModels(): Promise<never> { throw new HelmxError('unsupported', '本 fixture 无模型刷新', 501) }
  async resolveSpawnTarget(): Promise<never> { throw new HelmxError('unsupported', '本 fixture 不解析 spawn 靶点', 501) }
  listActiveSpawnExecutions(): [] { return [] }
  async inspectNodePathUsage(): Promise<never> { throw new HelmxError('unsupported', '本 fixture 不扫描进程占用', 501) }
  secrets = {
    get: async (pluginId: string, key: string) => this.secretsStore.get(`${pluginId}:${key}`),
    set: async (pluginId: string, key: string, value: string) => {
      this.secretsStore.set(`${pluginId}:${key}`, value)
    },
    delete: async (pluginId: string, key: string) => {
      this.secretsStore.delete(`${pluginId}:${key}`)
    },
    addRedaction: (value: string) => {
      this.redactions.add(value)
      return () => {
        this.redactions.delete(value)
      }
    },
  }
  profiles = {
    list: async () => [...this.profileIds].map((id) => ({ id })),
    get: async (id: string) => (this.profileIds.has(id) ? { id } : undefined),
    getSystem: async () => {
      throw new HelmxError('unsupported', '本 fixture 不提供 profiles.getSystem', 501)
    },
    save: async () => {
      throw new HelmxError('unsupported', '本 fixture 不提供 profiles.save', 501)
    },
    directory: async () => {
      throw new HelmxError('unsupported', '本 fixture 不提供 profiles.directory', 501)
    },
  }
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
  const backend = new FakeBackend()
  backend.closing = over.closing ?? false
  const docs = new MemoryDocStore()
  const kv = new MemoryKvStore()
  const credentials = new CredentialService(dataDir)
  const stash = new SecretStash()
  // 零参工厂：直接注册（secrets/profiles/isClosing/doc.flush 全走宿主端口）。
  // secrets 后端镜像写入真实 CredentialService 供落盘断言（0600 / 精确键 /
  // 跨重启）——生产链路由 runtime 后端直连 credentialsSvc（见 kernel-host）。
  const innerSecrets = backend.secrets
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs, kv })
  backend.redact = (text) => stash.redact(text)
  backend.redactText = (text) => stash.redact(text)
  backend.secrets = {
    get: (pluginId, key) => {
      void innerSecrets
      return credentials.getPluginSecret(pluginId, key)
    },
    set: async (pluginId, key, value) => {
      await credentials.setPluginSecret(pluginId, key, value)
      await innerSecrets.set(pluginId, key, value)
    },
    delete: async (pluginId, key) => {
      await credentials.deletePluginSecret(pluginId, key)
      await innerSecrets.delete(pluginId, key)
    },
    addRedaction: (value) => {
      const release = stash.addRedaction(value)
      return () => release()
    },
  }
  await host.register(createTriggersPlugin())
  return { host, backend, docs, kv, credentials, stash, dataDir }
}

async function rejectsCode(promise: Promise<unknown>, code: string, status?: number): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof HelmxError, `期望 HelmxError，实际：${String(err)}`)
    assert.equal(err.code, code)
    if (status !== undefined) assert.equal(err.status, status)
    return true
  })
}

const WEBHOOK_URL = (id: string): string =>
  `/api/plugins/${encodeURIComponent(TRIGGERS_PLUGIN_ID)}/routes/webhook/${encodeURIComponent(id)}`

let webhookDeliverySeq = 0

function nextDeliveryId(): string {
  webhookDeliverySeq += 1
  return `deliv-${webhookDeliverySeq}`
}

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

/** 从路由清单直接调用 webhook handler（测试/集成用）。 */
async function callWebhookRoute(
  host: PluginHost,
  id: string,
  body: string,
  secret: string | null,
  over: {
    method?: string
    rawBytes?: Uint8Array
    timestamp?: string | null
    deliveryId?: string | null
    signature?: string | null
  } = {},
): Promise<Response> {
  const routes = host.listRoutes().filter((r) => r.path.endsWith(`/webhook/${id}`) || r.path.endsWith('/webhook/:id'))
  const route = routes[0]
  if (route === undefined) throw new Error('webhook 路由未注册')
  const rawBytes = over.rawBytes ?? new TextEncoder().encode(body)
  const headers = buildWebhookAuthHeaders(secret, rawBytes, over)
  const method = over.method ?? 'POST'
  const request = new Request(`http://hub${WEBHOOK_URL(id)}`, {
    method,
    headers,
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: over.rawBytes !== undefined ? new Blob([over.rawBytes as BlobPart]) : body }),
    duplex: 'half',
  } as RequestInit)
  return route.handler(request) as Promise<Response>
}

// ---------------------------------------------------------------------------
// 组装契约
// ---------------------------------------------------------------------------

test('工厂注册：cron/webhook 动作、路由与声明式贡献完整注册', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  assert.ok(h.host.listActions().some((action) => action.id === 'cron_list'))
  const routes = h.host.listRoutes()
  assert.equal(routes.length, 1)
  assert.equal(routes[0]!.method, 'POST')
  assert.equal(routes[0]!.public, true)
  assert.equal(routes[0]!.path, `/api/plugins/builtin%3Atriggers/routes/webhook/:id`)
  const actions = h.host.listActions().filter((a) => a.pluginId === TRIGGERS_PLUGIN_ID).map((a) => a.id).sort()
  // cron 与 webhook 共用工厂，确认 webhook 侧动作完整注册。
  for (const id of ['webhook_create', 'webhook_delete', 'webhook_list', 'webhook_update']) {
    assert.ok(actions.includes(id), `缺少动作 ${id}`)
  }
  const ui = h.host.listUi().filter((u) => u.pluginId === TRIGGERS_PLUGIN_ID)
  assert.ok(ui.some((u) => u.surface === 'sidebar.item'))
  assert.ok(ui.some((u) => u.surface === 'screen'))
  assert.ok(ui.some((u) => u.surface === 'settings.panel'))
  // screen 贡献指向 client.tsx 组件（doc 订阅由插件 client 经 plugin-client-sdk 完成）
  const screen = ui.find((u) => u.surface === 'screen')!.spec as { client: { module: string; export: string } }
  assert.equal(screen.client.module, 'manager.tsx')
  assert.equal(screen.client.export, 'TriggersManagerScreen')
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// webhook 生命周期动作
// ---------------------------------------------------------------------------

test('webhook_create：secret 落 credentials.json 0600 + stash 脱敏 + doc 无 secret + flush 生效', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  const secret = 's3cret-value-不上-model'
  const created = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
    id: 'deploy',
    description: '部署回调',
    secret,
  })) as { webhook: { id: string; hasSecret: boolean; createdAt: number } }
  assert.equal(created.webhook.id, 'deploy')
  assert.equal(created.webhook.hasSecret, true, '元数据必须以 hasSecret 布尔表达，绝不含 secret 原文')
  assert.ok(Number.isFinite(created.webhook.createdAt))
  assert.ok(!JSON.stringify(created).includes('secret:'), 'action 输出不得含 secret 原文')

  // credentials.json：精确键 + 0600（Windows 无 POSIX mode）
  const stored = await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('deploy'))
  assert.equal(stored, secret)
  await assertCredentialsMode0600(h.dataDir)

  // doc：元数据无 secret 明文且携带 hasSecret；public doc 可读
  const doc = h.host.getPublicDoc(TRIGGERS_PLUGIN_ID, 'webhooks')
  const raw = JSON.stringify(doc.value)
  assert.ok(!raw.includes(secret), 'public doc 不得含 secret 明文')
  assert.ok(raw.includes('deploy'))
  assert.match(raw, /"hasSecret"\s*:\s*true/, '公开 doc 元数据必须携带 hasSecret:true')

  // stash 脱敏生效
  assert.ok(h.stash.redact(`prefix ${secret} suffix`).includes('[REDACTED]'))

  // flush 在 create 成功前被调用（假持久防护）
  assert.ok(h.docs.flushCount >= 1)
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('webhook_create 校验：id/secret 形状、两目标互斥、重复 409、会话上下文 403', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'bad id', secret: 'x'.repeat(32) }),
    'validation_error',
    400,
  )
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'ok', secret: 'a\u0000b' }),
    'validation_error',
    400,
  )
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'ok', secret: 'x'.repeat(600) }),
    'validation_error',
    400,
  )
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
      id: 'ok',
      secret: 'x'.repeat(32),
      targetConversationId: 1,
      profileId: 'worker',
    }),
    'validation_error',
    400,
  )
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
      id: 'ok',
      secret: 'x'.repeat(32),
      mode: 'dedicated',
      keepLast: 5,
    }),
    'validation_error',
    400,
  )
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
      id: 'ok',
      secret: 'x'.repeat(32),
      targetConversationId: 0,
    }),
    'validation_error',
    400,
  )
  // 会话上下文（run_action 路径）：scope:{conversationIds:[]} 在进入 handler 前直接 403 拒绝（且 exposeToPrompt:false 隐藏出目录）
  const webhookActions = h.host.listActions().filter((a) => a.pluginId === TRIGGERS_PLUGIN_ID && a.id.startsWith('webhook_'))
  for (const action of webhookActions) {
    assert.equal(action.exposeToPrompt, false, `${action.id} 经 Skill-First 不常驻 <available_actions>`)
  }
  const createManifest = webhookActions.find((a) => a.id === 'webhook_create')!
  assert.deepEqual(createManifest.scope, { conversationIds: [] }, 'webhook_create scope 排除全部会话上下文')
  assert.equal(createManifest.promptGuidelines, undefined, 'webhook_create 不再常驻 promptGuidelines')
  assert.ok(
    h.backend.ensuredSkills.some((s) => s.id === 'triggers' && s.skillMd.includes('managedByPlugin: builtin:triggers')),
    'builtin:triggers 启动时应自举受管 triggers 技能',
  )
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'ok', secret: 'x'.repeat(32) }, { conversationId: 1 }),
    'conversation_scope_violation',
    403,
  )
  // schema 层拒绝（inputSchema additionalProperties:false）
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'ok', secret: 'x'.repeat(32), extra: 1 }),
    'validation_error',
    400,
  )
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'ok', secret: 'x'.repeat(32) })
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'ok', secret: 'y'.repeat(32) }),
    'webhook_exists',
    409,
  )
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('webhook_list / webhook_delete：删除清理 secret 与 doc 条目；再删 404', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'a', secret: 'sa' })
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'b', secret: 'sb' })
  const list = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {})) as { webhooks: Array<{ id: string; hasSecret: boolean }> }
  assert.deepEqual(list.webhooks.map((w) => w.id), ['a', 'b'])
  assert.ok(list.webhooks.every((w) => w.hasSecret === true), 'list 输出每条元数据带 hasSecret:true')
  const deleted = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_delete', { id: 'a' })) as { deleted: boolean }
  assert.deepEqual(deleted, { deleted: true })
  assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('a')), undefined)
  assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('b')), 'sb')
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_delete', { id: 'a' }), 'not_found', 404)
  const after = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {})) as { webhooks: Array<{ id: string }> }
  assert.deepEqual(after.webhooks.map((w) => w.id), ['b'])
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 公开路由 HTTP 语义
// ---------------------------------------------------------------------------

test('公开路由：无签名/错签名/不存在端点均统一 401 unauthorized / 正确签名 202 且原始 text 投递', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret' })

  const noSig = await callWebhookRoute(h.host, 'hook', 'hello', null)
  assert.equal(noSig.status, 401)

  // 错误签名：直接构造
  const routes = h.host.listRoutes()
  const route = routes.find((r) => r.path.endsWith('/webhook/:id'))!
  const bad = new Request(`http://hub${WEBHOOK_URL('hook')}`, {
    method: 'POST',
    headers: buildWebhookAuthHeaders(null, new TextEncoder().encode('hello'), {
      signature: 'sha256=' + '0'.repeat(64),
    }),
    body: 'hello',
  })
  const badRes = await (route.handler(bad) as Promise<Response>)
  assert.equal(badRes.status, 401)
  const badBody = await badRes.json()

  const missing = await callWebhookRoute(h.host, 'ghost', 'hello', 'topsecret')
  assert.equal(missing.status, 401)
  assert.deepEqual(await missing.json(), badBody, '未知端点与已知端点错签应返回完全一致的 401 响应')

  const okDeliveryId = nextDeliveryId()
  const ok = await callWebhookRoute(h.host, 'hook', 'hello raw body', 'topsecret', { deliveryId: okDeliveryId })
  assert.equal(ok.status, 202)
  assert.deepEqual(await ok.json(), { accepted: true })
  assert.equal(h.backend.dispatched.length, 1)
  const envelope = h.backend.dispatched[0]!
  assert.equal(envelope.id, `webhook:hook:${okDeliveryId}`)
  assert.equal(envelope.source, 'webhook:hook')
  // 原始 utf8 body 直投（runtime defang 在 dispatchTrigger 内统一包裹），默认走独立 isolated 自动化会话
  assert.equal(envelope.text, 'hello raw body')
  assert.equal(envelope.whenBusy, 'followUp')
  assert.ok(envelope.targetConversationId !== undefined && envelope.targetConversationId >= 100)
  const createdConv = h.backend.conversations.get(envelope.targetConversationId!)
  assert.equal(createdConv?.ownedBy, 'helmx')
  assert.deepEqual(createdConv?.tags, [TRIGGER_TAG, 'webhook:hook', TRIGGER_ISOLATED_TAG])
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('公开路由：签名覆盖原始字节（utf8 多字节）+ body 超限 413 + GET 404', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  const text = '你好 webhook中文载荷'
  const ok = await callWebhookRoute(h.host, 'hook', text, 'topsecret')
  assert.equal(ok.status, 202)
  assert.equal(h.backend.dispatched[0]!.text, text)

  // body 超限（无 content-length 的分块流）：首 chunk 已可读、第二 chunk 挂起，
  // readBody 流式累计超限后 cancel 并 413（不吞完整 body 到内存）
  const routes = h.host.listRoutes()
  const route = routes.find((r) => r.path.endsWith('/webhook/:id'))!
  const firstChunk = new Uint8Array(200 * 1024).fill(0x61)
  const overflowGate = new Promise<void>(() => {}) // 永不 resolve：验证 cancel 语义
  const streamed = new Request(`http://hub${WEBHOOK_URL('hook')}`, {
    method: 'POST',
    headers: buildWebhookAuthHeaders(null, firstChunk, { signature: 'sha256=' + '0'.repeat(64) }),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(firstChunk)
        // 第二块超过 256KiB 上限：readBody 读到即超限 cancel，不会拉取本块
        controller.enqueue(new Uint8Array(100 * 1024).fill(0x62))
        void overflowGate
      },
    }),
    duplex: 'half',
  } as RequestInit)
  assert.equal((await (route.handler(streamed) as Promise<Response>)).status, 413)

  // 声明超长 content-length 的请求：头部预检直接 413
  const huge = new Request(`http://hub${WEBHOOK_URL('hook')}`, {
    method: 'POST',
    headers: {
      ...buildWebhookAuthHeaders(null, new TextEncoder().encode('x'), { signature: 'sha256=' + '0'.repeat(64) }),
      'content-length': String(300 * 1024),
    },
    body: 'x',
  })
  assert.equal((await (route.handler(huge) as Promise<Response>)).status, 413)

  const get = await callWebhookRoute(h.host, 'hook', '', 'topsecret', { method: 'GET' })
  assert.equal(get.status, 404)
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('公开路由：targetConversationId 元数据生效（投递 envelope 携带）', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
    id: 'hook',
    secret: 'topsecret',
    targetConversationId: 7,
  })
  const ok = await callWebhookRoute(h.host, 'hook', 'payload', 'topsecret')
  assert.equal(ok.status, 202)
  assert.equal(h.backend.dispatched[0]!.targetConversationId, 7)
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('公开路由：runtime 关闭中拒绝投递（runtime_closing 409）；目标会话不存在 404', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret', targetConversationId: 7 })
  h.backend.closing = true
  const closing = await callWebhookRoute(h.host, 'hook', 'payload', 'topsecret')
  assert.equal(closing.status, 409)
  h.backend.closing = false

  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'gone', secret: 'topsecret', targetConversationId: 999 })
  const gone = await callWebhookRoute(h.host, 'gone', 'payload', 'topsecret')
  assert.equal(gone.status, 404)
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 自动化会话模式（isolated / dedicated + keepLast 淘汰 + 不存在 Profile 拒绝）
// ---------------------------------------------------------------------------

test('mode=isolated 与 dedicated：不碰人类会话；isolated 每次新建并按 keepLast 清理；dedicated 复用同一 helmx 会话；不存在 Profile 拒绝', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  // dedicated 模式：创建并持久化一个专属 helmx 会话，不复用人类 #4 / #7
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
    id: 'to-worker',
    secret: 'topsecret',
    mode: 'dedicated',
    profileId: 'worker',
  })
  const res1 = await callWebhookRoute(h.host, 'to-worker', 'p1', 'topsecret')
  assert.equal(res1.status, 202)
  const dedicatedId = h.backend.dispatched[0]!.targetConversationId!
  assert.ok(dedicatedId >= 100, 'dedicated 应新建独立 helmx 会话而非复写人类会话 #4')
  assert.equal(h.backend.conversations.get(dedicatedId)!.ownedBy, 'helmx')
  assert.equal(h.backend.conversations.get(dedicatedId)!.profileId, 'worker')
  const res1b = await callWebhookRoute(h.host, 'to-worker', 'p2', 'topsecret')
  assert.equal(res1b.status, 202)
  assert.equal(h.backend.dispatched[1]!.targetConversationId, dedicatedId, 'dedicated 第二次应复用同一专属会话')

  // isolated 模式 + keepLast=2：每次新建独立 helmx 会话，超限旧已结算会话自动淘汰，error 会话保留
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
    id: 'to-watchdog',
    secret: 'topsecret',
    mode: 'isolated',
    profileId: 'watchdog',
    keepLast: 2,
  })
  const r1 = await callWebhookRoute(h.host, 'to-watchdog', 'a', 'topsecret')
  assert.equal(r1.status, 202)
  const id1 = h.backend.dispatched[2]!.targetConversationId!
  h.backend.conversations.get(id1)!.status = 'done'

  const r2 = await callWebhookRoute(h.host, 'to-watchdog', 'b', 'topsecret')
  assert.equal(r2.status, 202)
  const id2 = h.backend.dispatched[3]!.targetConversationId!
  h.backend.conversations.get(id2)!.status = 'error'

  const r3 = await callWebhookRoute(h.host, 'to-watchdog', 'c', 'topsecret')
  assert.equal(r3.status, 202)
  const id3 = h.backend.dispatched[4]!.targetConversationId!
  h.backend.conversations.get(id3)!.status = 'done'

  const r4 = await callWebhookRoute(h.host, 'to-watchdog', 'd', 'topsecret')
  assert.equal(r4.status, 202)
  const id4 = h.backend.dispatched[5]!.targetConversationId!
  assert.notEqual(id1, id4)
  assert.equal(h.backend.conversations.has(id1), false, '超出 keepLast 的旧已结算运行被自动清理')
  assert.equal(h.backend.conversations.has(id2), true, 'error 运行绝不被自动淘汰')
  assert.equal(h.backend.conversations.has(id3), true, '最近已结算运行保留')
  assert.equal(h.backend.conversations.has(id4), true, '当前新运行保留')

  // 不存在的 Profile：创建时校验拒绝
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
      id: 'to-ghost',
      secret: 'topsecret',
      profileId: 'ghost',
    }),
    'validation_error',
    400,
  )
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// doc 损坏与 secret 不一致（诚实性纪律）
// ---------------------------------------------------------------------------

test('doc 损坏：条目含 secret 字段 / 重复 id / 缺 hasSecret / 结构非法 → 显式 error，不静默重建', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  // 直接篡改底层 doc store（模拟持久层污染）
  h.docs.store.set('builtin:triggers:webhooks', {
    webhooks: [{ id: 'hook', rev: 'rev-1', secret: 'leak', hasSecret: true, mode: 'isolated', createdAt: 1 }],
  })
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {}), 'triggers_doc_corrupt', 500)
  const res = await callWebhookRoute(h.host, 'hook', 'p', 'topsecret')
  assert.equal(res.status, 500)
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('doc 边界：旧开发 doc 缺 rev/hasSecret / 双目标 / 越界字段 → 读入即拒，不静默修复', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  const key = 'builtin:triggers:webhooks'
  const seed = (webhooks: unknown[]): void => {
    h.docs.store.set(key, { webhooks })
  }
  // 旧开发 doc（无 rev）：不兼容、不迁移，显式报错
  seed([{ id: 'old-rev', hasSecret: true, mode: 'isolated', createdAt: 1 }])
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {}), 'triggers_doc_corrupt', 500)
  // 旧开发 doc（无 hasSecret）：不兼容、不迁移，显式报错
  seed([{ id: 'old', rev: 'rev-1', createdAt: 1 }])
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {}), 'triggers_doc_corrupt', 500)
  // hasSecret 非严格 true 同样拒绝（布尔字段不可为 false/其他值）
  seed([{ id: 'x', rev: 'rev-1', hasSecret: false, mode: 'isolated', createdAt: 1 }])
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {}), 'triggers_doc_corrupt', 500)
  // 旧字段 targetProfileId（不兼容、不迁移）与双目标互斥
  seed([{ id: 'x', rev: 'rev-1', hasSecret: true, targetConversationId: 1, targetProfileId: 'worker', createdAt: 1 }])
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {}), 'triggers_doc_corrupt', 500)
  seed([{ id: 'x', rev: 'rev-1', hasSecret: true, targetConversationId: 1, mode: 'isolated', createdAt: 1 }])
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {}), 'triggers_doc_corrupt', 500)
  // 缺 mode（无 targetConversationId）
  seed([{ id: 'x', rev: 'rev-1', hasSecret: true, createdAt: 1 }])
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {}), 'triggers_doc_corrupt', 500)
  // description 超长（> 500）
  seed([{ id: 'x', rev: 'rev-1', hasSecret: true, mode: 'isolated', description: 'd'.repeat(501), createdAt: 1 }])
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {}), 'triggers_doc_corrupt', 500)
  // profileId 空串
  seed([{ id: 'x', rev: 'rev-1', hasSecret: true, mode: 'isolated', profileId: '', createdAt: 1 }])
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {}), 'triggers_doc_corrupt', 500)
  // 修复后正常通过（合法形状）
  seed([{ id: 'ok', rev: 'rev-1', hasSecret: true, mode: 'isolated', createdAt: 1 }])
  const list = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {})) as {
    webhooks: Array<{ id: string; rev: string; hasSecret: boolean }>
  }
  assert.equal(list.webhooks[0]!.id, 'ok')
  assert.equal(list.webhooks[0]!.rev, 'rev-1')
  assert.equal(list.webhooks[0]!.hasSecret, true)
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('doc 与 secret 不一致：入口存在但 secret 缺失 → 显式 500（绝不静默放行无签名）', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  // doc 与 secret 不一致：入口存在但 secret 缺失（模拟 credentials.json 损坏）
  await h.credentials.deletePluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('hook'))
  const res = await callWebhookRoute(h.host, 'hook', 'p', 'topsecret')
  assert.equal(res.status, 500)
  const body = (await res.json()) as { error: { code: string } }
  assert.equal(body.error.code, 'webhook_secret_missing')
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// CredentialService.deletePluginSecret 精确删除（独立验证）
// ---------------------------------------------------------------------------

test('credentials.deletePluginSecret：精确删单键、空桶回收、幂等、其他键不受影响、恒 0600', { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-credentials-del-'))
  const svc = new CredentialService(dataDir)
  await svc.setPluginSecret('builtin:triggers', 'webhook:a', 'sa')
  await svc.setPluginSecret('builtin:triggers', 'webhook:b', 'sb')
  await svc.setPluginSecret('builtin:other', 'keep', 'sk')

  await svc.deletePluginSecret('builtin:triggers', 'webhook:a')
  assert.equal(await svc.getPluginSecret('builtin:triggers', 'webhook:a'), undefined)
  assert.equal(await svc.getPluginSecret('builtin:triggers', 'webhook:b'), 'sb')
  assert.equal(await svc.getPluginSecret('builtin:other', 'keep'), 'sk')

  // 幂等：再删不报错
  await svc.deletePluginSecret('builtin:triggers', 'webhook:a')

  // 删最后一个键后：空桶整体回收
  await svc.deletePluginSecret('builtin:triggers', 'webhook:b')
  const raw = JSON.parse(readFileSync(credentialsPath(dataDir), 'utf8')) as {
    pluginSecrets: Record<string, Record<string, string>>
  }
  assert.equal(raw.pluginSecrets['builtin:triggers'], undefined)
  assert.equal(raw.pluginSecrets['builtin:other']!['keep'], 'sk')

  await assertCredentialsMode0600(dataDir)
  rmSync(dataDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// service 生命周期：停用解除 secret 脱敏登记
// ---------------------------------------------------------------------------

test('停用/启用周期：secret 脱敏登记随 service stop 解除、重启后重新登记', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  assert.ok(h.stash.redact('x topsecret y').includes('[REDACTED]'))
  // webhook 端点为持久占用（inUse）：知情后 force 停用。
  await h.host.disable(TRIGGERS_PLUGIN_ID, { force: true })
  assert.equal(h.stash.redact('x topsecret y'), 'x topsecret y', '停用后脱敏登记应解除')
  await h.host.enable(TRIGGERS_PLUGIN_ID)
  assert.ok(h.stash.redact('x topsecret y').includes('[REDACTED]'), '重启后按持久 secret 重新登记')
  const ok = await callWebhookRoute(h.host, 'hook', 'after-restart', 'topsecret')
  assert.equal(ok.status, 202)
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 边界加固：坏 UTF8 显式拒绝 / 已删入口不投递 / 停用门禁（真实 PluginHost）
// ---------------------------------------------------------------------------

test('无效 UTF8：签名正确（覆盖原始字节）但 body 非法 UTF8 → 400 invalid_body，不静默替换', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  // 0xff 为非法 UTF8 序列；签名按原始字节计算（正确）
  const badBytes = new TextEncoder().encode('ok:').slice()
  const raw = new Uint8Array([...badBytes, 0xff, 0xfe])
  const res = await callWebhookRoute(h.host, 'hook', '', 'topsecret', { rawBytes: raw })
  assert.equal(res.status, 400)
  const body = (await res.json()) as { error: { code: string } }
  assert.equal(body.error.code, 'invalid_body')
  // 绝不发生投递（解码失败先于 dispatch）
  assert.equal(h.backend.dispatched.length, 0)
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('投递开始后删除：已在途事件完成，新请求 401', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  // 用 dispatch 门禁阻塞在 handler 内部：body 已读、dispatch 未完时删除入口
  let releaseGate!: () => void
  h.backend.dispatchGate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  const pending = callWebhookRoute(h.host, 'hook', 'first', 'topsecret')
  // 等待 dispatch 已被调用（事件已入 dispatched），此时删除 webhook
  await new Promise<void>((resolve) => {
    const check = (): void => {
      if (h.backend.dispatched.length > 0) resolve()
      else setTimeout(check, 1)
    }
    check()
  })
  // 注意：旧实现 dispatch 已过 doc 重查点；此请求是门内旧事件（dispatch 已开始）。
  // 释放后重新发新请求：此时入口已删 → 401 unauthorized（防端点枚举），且不再新增投递。
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_delete', { id: 'hook' })
  releaseGate()
  assert.equal((await pending).status, 202)
  const after = await callWebhookRoute(h.host, 'hook', 'second', 'topsecret')
  assert.equal(after.status, 401)
  assert.equal(h.backend.dispatched.length, 1, '已删入口不得再投递新事件')
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('读取请求体期间删除或重建端点，旧请求不再投递', { timeout: 60_000 }, async () => {
  for (const recreate of [false, true]) {
    const h = await makeHarness()
    await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'old-secret' })
    const bytes = new TextEncoder().encode('旧端点的请求')
    let entered!: () => void
    let release!: () => void
    const reading = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    let sent = false
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(bytes.slice(0, 2))
          entered()
        } else {
          await gate
          controller.enqueue(bytes.slice(2))
          controller.close()
        }
      },
    }, { highWaterMark: 0 })
    const handler = h.host.listRoutes().find((route) => route.path.endsWith('/webhook/:id'))!.handler
    const pending = Promise.resolve(handler(new Request(`http://hub${WEBHOOK_URL('hook')}`, {
      method: 'POST',
      headers: buildWebhookAuthHeaders('old-secret', bytes),
      body,
      duplex: 'half',
    } as RequestInit)))
    try {
      await reading
      await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_delete', { id: 'hook' })
      if (recreate) await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'new-secret' })
      release()
      assert.equal((await pending).status, recreate ? 409 : 404)
      assert.equal(h.backend.dispatched.length, 0)
    } finally {
      release()
      await pending
      await h.host.dispose()
      rmSync(h.dataDir, { recursive: true, force: true })
    }
  }
})

test('停用门禁：dispatch 挂起时 disable 得 409 plugin_has_live_tasks；release 后 disable 成功；旧 handler 拒绝', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  let releaseGate!: () => void
  h.backend.dispatchGate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  // 预先捕获旧 handler 句柄（停用后 listRoutes 不再列出，用残留句柄验证拒绝）
  const staleHandler = h.host.listRoutes().find((r) => r.path.endsWith('/webhook/:id'))!.handler
  const pending = callWebhookRoute(h.host, 'hook', 'blocked', 'topsecret')
  // 等 dispatch 真正进入门内（事件已记录）——无 sleep 碰运气
  await new Promise<void>((resolve) => {
    const check = (): void => {
      if (h.backend.dispatched.length > 0) resolve()
      else setTimeout(check, 1)
    }
    check()
  })
  // 在途请求未收敛：disable 被 liveTasks 闸门拒绝（409 plugin_has_live_tasks）
  await rejectsCode(h.host.disable(TRIGGERS_PLUGIN_ID), 'plugin_has_live_tasks', 409)
  releaseGate()
  assert.equal((await pending).status, 202)
  // 收敛后 disable 成功（webhook 端点持久占用 → force）
  await h.host.disable(TRIGGERS_PLUGIN_ID, { force: true })
  assert.equal(h.stash.redact('x topsecret y'), 'x topsecret y', '停用后脱敏登记解除')
  // 停用后旧 handler 残留调用：显式拒绝（409），不再投递
  const stale = (await staleHandler(new Request(`http://hub${WEBHOOK_URL('hook')}`, {
    method: 'POST',
    headers: buildWebhookAuthHeaders('topsecret', new TextEncoder().encode('after-disable')),
    body: 'after-disable',
    duplex: 'half',
  } as RequestInit))) as Response
  assert.equal(stale.status, 409)
  const staleBody = (await stale.json()) as { error: { code: string } }
  assert.equal(staleBody.error.code, 'plugin_disabled')
  assert.equal(h.backend.dispatched.length, 1, '停用后不得新投递')
  // 重启后恢复服务（新周期新 handler）
  await h.host.enable(TRIGGERS_PLUGIN_ID)
  const ok = await callWebhookRoute(h.host, 'hook', 'after-enable', 'topsecret')
  assert.equal(ok.status, 202)
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('stop 有界等待：在途请求永不收敛时超时放行并如实记录（不挂死停用）', { timeout: 60_000 }, async (t) => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  const handler = h.host.listRoutes().find((r) => r.path.endsWith('/webhook/:id'))!.handler
  // 慢客户端：首块可读、尾块永不到达（body 读取永久挂起，不 enqueue 不 close）
  void (handler(
    new Request(`http://hub${WEBHOOK_URL('hook')}`, {
      method: 'POST',
      headers: buildWebhookAuthHeaders(null, new TextEncoder().encode('partial'), {
        signature: 'sha256=' + '0'.repeat(64),
      }),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'))
        },
      }),
      duplex: 'half',
    } as RequestInit),
  ) as Promise<Response>)
  // 前置：在途请求计入 liveTasks，非 force 停用被拒（同时验证登记已生效）
  let blocked = false
  for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
    try {
      await h.host.disable(TRIGGERS_PLUGIN_ID)
      break
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'plugin_has_live_tasks') blocked = true
      else throw err
    }
  }
  assert.equal(blocked, true, '前置：慢客户端请求应阻塞停用')

  const errors: string[] = []
  const originalError = console.error
  console.error = (...args: unknown[]) => {
    errors.push(args.map((a) => String(a)).join(' '))
  }
  // 有界等待用 mock timers 驱动（真实 10s 不进测试）；仅 mock setTimeout。
  // 注：force disable 仍受 liveTasks 闸门拦截（保护不拆除在途请求）；无界等待
  // 的真实风险面是 dispose（close 语义无条件 stop），故性此路径验证。
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const disposing = h.host.dispose()
    await new Promise<void>((resolve) => setImmediate(resolve))
    t.mock.timers.tick(STOP_REQUEST_WAIT_MS)
    await disposing
  } finally {
    t.mock.timers.reset()
    console.error = originalError
  }
  assert.ok(errors.some((line) => line.includes('unconverged')), '超时必须如实记录未收敛请求数')
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('停用门禁：body 读取阶段（凭据已查、body 未读完）disable 同样 409；release 后停用成功', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret: 'topsecret' })
  // 预捕获旧 handler（停用后用残留句柄验证拒绝）
  const staleHandler = h.host.listRoutes().find((r) => r.path.endsWith('/webhook/:id'))!.handler
  // 构造首 chunk 可读、尾 chunk 挂起的流：handler 停在 body 读取（凭据已查）
  let releaseBody!: () => void
  const bodyHeld = new Promise<void>((resolve) => {
    releaseBody = resolve
  })
  const pending = new Request(`http://hub${WEBHOOK_URL('hook')}`, {
    method: 'POST',
    headers: buildWebhookAuthHeaders(null, new TextEncoder().encode('partial-tail'), {
      signature: 'sha256=' + '0'.repeat(64),
    }),
    body: new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'))
        await bodyHeld
        controller.enqueue(new TextEncoder().encode('-tail'))
        controller.close()
      },
    }),
    duplex: 'half',
  } as RequestInit)
  const inflight = staleHandler(pending) as Promise<Response>
  // 轮询 disable 探测在途登记生效（409 即在途；成功则说明尚未进入 handler，重试）
  let blockedAtBody = false
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await h.host.disable(TRIGGERS_PLUGIN_ID)
      break
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'plugin_has_live_tasks') {
        blockedAtBody = true
        break
      }
      throw err
    }
  }
  assert.equal(blockedAtBody, true, 'body 读取阶段的在途请求必须阻塞 disable（liveTasks 生效）')
  releaseBody()
  assert.equal((await inflight).status, 401, '签名不匹配（占位签名）→ 401')
  // 收敛后 disable 成功（webhook 端点持久占用 → force）
  await h.host.disable(TRIGGERS_PLUGIN_ID, { force: true })
  // 停用后旧 handler 残留调用：拒绝
  const stale = (await staleHandler(new Request(`http://hub${WEBHOOK_URL('hook')}`, {
    method: 'POST',
    headers: buildWebhookAuthHeaders('topsecret', new TextEncoder().encode('after')),
    body: 'after',
    duplex: 'half',
  } as RequestInit))) as Response
  assert.equal(stale.status, 409)
  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('webhook_delete 立即释放对应 SecretStash 脱敏 disposer，同时保留其余 webhook 机密脱敏', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  const secretA = 'whsec-disposer-release-alpha-12345'
  const secretB = 'whsec-disposer-keep-beta-67890'
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook-a', secret: secretA })
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook-b', secret: secretB })
  assert.ok(h.stash.redact(`val=${secretA}`).includes('[REDACTED]'))
  assert.ok(h.stash.redact(`val=${secretB}`).includes('[REDACTED]'))

  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_delete', { id: 'hook-a' })
  assert.equal(h.stash.redact(`val=${secretA}`), `val=${secretA}`, '删除 webhook 后必须立即释放其 SecretStash 脱敏项')
  assert.ok(h.stash.redact(`val=${secretB}`).includes('[REDACTED]'), '其余存活 webhook 的脱敏项保持有效')

  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// webhook_update：无 secret 元数据/目标更新、rev 换代、会话上下文可用与边界校验
// ---------------------------------------------------------------------------

test('webhook_update：描述更新/清空、secret 与 createdAt 不变、rev 换代与 flush 失败回滚', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  const secret = 'whsec-immutable-across-update'
  const created = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
    id: 'deploy',
    secret,
    description: '初始描述',
  })) as { webhook: { id: string; rev: string; hasSecret: boolean; description?: string; createdAt: number } }
  assert.ok(typeof created.webhook.rev === 'string' && created.webhook.rev.length > 0)

  const updated = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
    id: 'deploy',
    description: '更新后的描述',
  })) as { webhook: { id: string; rev: string; hasSecret: boolean; description?: string; createdAt: number } }
  assert.equal(updated.webhook.id, 'deploy')
  assert.notEqual(updated.webhook.rev, created.webhook.rev, 'webhook_update 必须换代 rev')
  assert.equal(updated.webhook.createdAt, created.webhook.createdAt, 'createdAt 必须保留')
  assert.equal(updated.webhook.hasSecret, true)
  assert.equal(updated.webhook.description, '更新后的描述')
  // secret 持久化与脱敏保持原样
  assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('deploy')), secret)
  assert.ok(h.stash.redact(`tok=${secret}`).includes('[REDACTED]'))

  // 原 secret 验签入站照常工作
  const ok = await callWebhookRoute(h.host, 'deploy', 'after-update', secret)
  assert.equal(ok.status, 202)

  // description 传空串清空字段
  const cleared = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
    id: 'deploy',
    description: '',
  })) as { webhook: Record<string, unknown> }
  assert.equal(cleared.webhook.description, undefined)
  assert.equal('description' in cleared.webhook, false)

  // flush 失败回滚内存 doc
  const prevFlush = h.docs.flush.bind(h.docs)
  h.docs.flush = async () => {
    throw new HelmxError('store_flush_failed', 'flush boom', 500)
  }
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', { id: 'deploy', description: 'should rollback' }),
    'store_flush_failed',
    500,
  )
  h.docs.flush = prevFlush
  const listed = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {})) as {
    webhooks: Array<{ id: string; rev: string; description?: string }>
  }
  assert.equal(listed.webhooks[0]!.rev, cleared.webhook.rev)
  assert.equal(listed.webhooks[0]!.description, undefined)

  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('webhook_update：目标模式切换（isolated <-> dedicated <-> targetConversationId）与 dedicatedConversationId 失效', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  const secret = 'whsec-mode-switch'
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
    id: 'route-hook',
    secret,
    mode: 'isolated',
    profileId: 'worker',
    keepLast: 4,
  })

  // isolated -> dedicated：丢弃 keepLast，保留 profileId
  const ded1 = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
    id: 'route-hook',
    mode: 'dedicated',
  })) as { webhook: Record<string, unknown> }
  assert.equal(ded1.webhook.mode, 'dedicated')
  assert.equal(ded1.webhook.profileId, 'worker')
  assert.equal(ded1.webhook.keepLast, undefined)

  // 首次投递绑定 dedicated 会话
  assert.equal((await callWebhookRoute(h.host, 'route-hook', 'm1', secret)).status, 202)
  const firstDedId = h.backend.dispatched.at(-1)!.targetConversationId!
  assert.equal(h.backend.conversations.get(firstDedId)!.profileId, 'worker')

  // 仅更新 description：保留 dedicatedConversationId
  const keepDed = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
    id: 'route-hook',
    description: 'watch worker',
  })) as { webhook: Record<string, unknown> }
  assert.equal(keepDed.webhook.dedicatedConversationId, firstDedId)

  // 切换 profileId：清空 dedicatedConversationId，下次投递新建绑定到新 profile 的会话
  const changedProfile = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
    id: 'route-hook',
    profileId: 'watchdog',
  })) as { webhook: Record<string, unknown> }
  assert.equal(changedProfile.webhook.profileId, 'watchdog')
  assert.equal(changedProfile.webhook.dedicatedConversationId, undefined)
  assert.equal((await callWebhookRoute(h.host, 'route-hook', 'm2', secret)).status, 202)
  const secondDedId = h.backend.dispatched.at(-1)!.targetConversationId!
  assert.notEqual(secondDedId, firstDedId)
  assert.equal(h.backend.conversations.get(secondDedId)!.profileId, 'watchdog')

  // dedicated -> isolated：清空 dedicatedConversationId，默认 keepLast=10
  const toIso = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
    id: 'route-hook',
    mode: 'isolated',
  })) as { webhook: Record<string, unknown> }
  assert.equal(toIso.webhook.mode, 'isolated')
  assert.equal(toIso.webhook.profileId, 'watchdog')
  assert.equal(toIso.webhook.keepLast, 10)
  assert.equal(toIso.webhook.dedicatedConversationId, undefined)

  // automated -> targetConversationId：清空全部自动化字段并直投指定会话
  const toConv = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
    id: 'route-hook',
    targetConversationId: 7,
  })) as { webhook: Record<string, unknown> }
  assert.equal(toConv.webhook.targetConversationId, 7)
  assert.equal(toConv.webhook.mode, undefined)
  assert.equal(toConv.webhook.profileId, undefined)
  assert.equal(toConv.webhook.keepLast, undefined)
  assert.equal(toConv.webhook.dedicatedConversationId, undefined)
  assert.equal((await callWebhookRoute(h.host, 'route-hook', 'm3', secret)).status, 202)
  assert.equal(h.backend.dispatched.at(-1)!.targetConversationId, 7)

  // targetConversationId -> automated（默认 isolated + keepLast=10）
  const backAuto = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
    id: 'route-hook',
    profileId: 'worker',
  })) as { webhook: Record<string, unknown> }
  assert.equal(backAuto.webhook.targetConversationId, undefined)
  assert.equal(backAuto.webhook.mode, 'isolated')
  assert.equal(backAuto.webhook.profileId, 'worker')
  assert.equal(backAuto.webhook.keepLast, 10)

  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('webhook_update：边界校验、显式拒绝 secret、会话上下文（run_action）可调而 webhook_create 保持 403', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  const secret = 'whsec-scope-check'
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
    id: 's1',
    secret,
    mode: 'dedicated',
  })

  // 清单校验：webhook_update 不设 scope 限制（允许 run_action），webhook_create 维持禁止全部会话上下文
  const updateManifest = h.host.listActions().find((a) => a.pluginId === TRIGGERS_PLUGIN_ID && a.id === 'webhook_update')!
  const createManifest = h.host.listActions().find((a) => a.pluginId === TRIGGERS_PLUGIN_ID && a.id === 'webhook_create')!
  assert.equal(updateManifest.exposeToPrompt, false)
  assert.equal(updateManifest.scope, undefined, 'webhook_update 不含 secret，不设置 conversationIds:[] 阻断')
  assert.deepEqual(createManifest.scope, { conversationIds: [] }, 'webhook_create 保持会话上下文阻断')

  // 会话上下文调用 webhook_update 成功，webhook_create 仍 403
  const fromConv = (await h.host.invokeAction(
    TRIGGERS_PLUGIN_ID,
    'webhook_update',
    { id: 's1', description: 'agent updated' },
    { conversationId: 1 },
  )) as { webhook: { description?: string } }
  assert.equal(fromConv.webhook.description, 'agent updated')
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 's2', secret: 'x'.repeat(32) }, { conversationId: 1 }),
    'conversation_scope_violation',
    403,
  )

  // 传入 secret 被 additionalProperties: false 拒绝，且原 secret 不受影响
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', { id: 's1', description: 'x', secret: 'hijack' }),
    'validation_error',
    400,
  )
  assert.equal(await h.credentials.getPluginSecret(TRIGGERS_PLUGIN_ID, webhookSecretKey('s1')), secret)

  // 空 patch / 404 / 互斥字段 / dedicated+keepLast / 不存在 profileId
  await rejectsCode(h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', { id: 's1' }), 'validation_error', 400)
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', { id: 'missing', description: 'x' }),
    'not_found',
    404,
  )
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', { id: 's1', targetConversationId: 1, mode: 'isolated' }),
    'validation_error',
    400,
  )
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', { id: 's1', keepLast: 3 }),
    'validation_error',
    400,
  )
  await rejectsCode(
    h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', { id: 's1', profileId: 'ghost' }),
    'validation_error',
    400,
  )

  await h.host.dispose()
  rmSync(h.dataDir, { recursive: true, force: true })
})

test('webhook_update：读取请求体期间更新端点换代 rev → 在途旧请求返回 409 webhook_changed 不投递', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  const secret = 'whsec-inflight-rev'
  await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook', secret })
  const bytes = new TextEncoder().encode('inflight payload')
  let entered!: () => void
  let release!: () => void
  const reading = new Promise<void>((resolve) => { entered = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  let sent = false
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(bytes.slice(0, 4))
          entered()
        } else {
          await gate
          controller.enqueue(bytes.slice(4))
          controller.close()
        }
      },
    },
    { highWaterMark: 0 },
  )
  const handler = h.host.listRoutes().find((route) => route.path.endsWith('/webhook/:id'))!.handler
  const pending = Promise.resolve(
    handler(
      new Request(`http://hub${WEBHOOK_URL('hook')}`, {
        method: 'POST',
        headers: buildWebhookAuthHeaders(secret, bytes),
        body,
        duplex: 'half',
      } as RequestInit),
    ),
  )
  try {
    await reading
    await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', { id: 'hook', targetConversationId: 7 })
    release()
    const res = await pending
    assert.equal(res.status, 409)
    const errBody = (await res.json()) as { error: { code: string } }
    assert.equal(errBody.error.code, 'webhook_changed')
    assert.equal(h.backend.dispatched.length, 0, '在途期间配置换代不得投递')

    // 后续新请求按更新后的目标（会话 #7）正常投递
    const fresh = await callWebhookRoute(h.host, 'hook', 'fresh payload', secret)
    assert.equal(fresh.status, 202)
    assert.equal(h.backend.dispatched.length, 1)
    assert.equal(h.backend.dispatched[0]!.targetConversationId, 7)
  } finally {
    release()
    await pending
    await h.host.dispose()
    rmSync(h.dataDir, { recursive: true, force: true })
  }
})

test('webhook_delete：doc.flush() 失败回滚元数据且保留 secret（不误报 webhook_delete_secret_failed）', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  const secret = 'whsec-rollback-secret'
  try {
    await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
      id: 'del-rollback',
      secret,
      description: 'keep me on flush fail',
    })

    const prevFlush = h.docs.flush.bind(h.docs)
    h.docs.flush = async () => {
      throw new HelmxError('store_flush_failed', 'flush failed during delete', 500)
    }
    await rejectsCode(
      h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_delete', { id: 'del-rollback' }),
      'store_flush_failed',
      500,
    )
    h.docs.flush = prevFlush

    const listed = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_list', {})) as {
      webhooks: Array<{ id: string; description?: string }>
    }
    assert.equal(listed.webhooks.length, 1)
    assert.equal(listed.webhooks[0]?.id, 'del-rollback')
    assert.ok(
      h.backend.secretsStore.has(`${TRIGGERS_PLUGIN_ID}:${webhookSecretKey('del-rollback')}`),
      'flush 失败时 secret 不得被提前删除',
    )

    const res = await callWebhookRoute(h.host, 'del-rollback', 'still active', secret)
    assert.equal(res.status, 202)
    assert.equal(h.backend.dispatched.length, 1)
  } finally {
    await h.host.dispose()
    rmSync(h.dataDir, { recursive: true, force: true })
  }
})

test('公开路由安全边界：缺失或格式非法签名绝不触发 secrets.get；未知/非法 ID 与已知端点错签返回完全一致的 401 unauthorized', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  try {
    await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'known', secret: 'topsecret' })
    const route = h.host.listRoutes().find((r) => r.path.endsWith('/webhook/:id'))!

    let secretGetCalls = 0
    const origGet = h.backend.secrets.get.bind(h.backend.secrets)
    h.backend.secrets.get = async (pluginId, key) => {
      secretGetCalls += 1
      return origGet(pluginId, key)
    }

    const sendRaw = async (
      pathSuffix: string,
      opts: { sigHeader?: string; timestampHeader?: string; deliveryIdHeader?: string } = {},
    ) => {
      const headers: Record<string, string> = {}
      if (opts.sigHeader !== undefined) headers['x-helmx-signature'] = opts.sigHeader
      if (opts.timestampHeader !== undefined) headers['x-helmx-timestamp'] = opts.timestampHeader
      if (opts.deliveryIdHeader !== undefined) headers['x-helmx-delivery-id'] = opts.deliveryIdHeader
      const res = await (route.handler(
        new Request(`http://hub/api/plugins/${encodeURIComponent(TRIGGERS_PLUGIN_ID)}/routes/webhook/${pathSuffix}`, {
          method: 'POST',
          headers,
          body: 'probe-body',
        }),
      ) as Promise<Response>)
      return { status: res.status, body: await res.json() }
    }

    const nowTs = String(Math.floor(Date.now() / 1000))
    const validFormatWrongSig = `sha256=${'0'.repeat(64)}`

    // 1. 缺失或格式非法签名/时间戳/交付ID均不读取 secret
    const missingSig = await sendRaw('known')
    assert.equal(missingSig.status, 401)
    assert.equal(missingSig.body.error.code, 'unauthorized')

    for (const malformed of ['', 'sha256=deadbeef', `md5=${'a'.repeat(64)}`, `sha256=${'g'.repeat(64)}`]) {
      const badFmt = await sendRaw('known', { sigHeader: malformed, timestampHeader: nowTs, deliveryIdHeader: 'd1' })
      assert.equal(badFmt.status, 401)
      assert.deepEqual(badFmt.body, missingSig.body)
    }
    for (const badTs of [undefined, '', 'not-a-num', '-1', '01234', String(Number(nowTs) - 301), String(Number(nowTs) + 301)]) {
      const badTsRes = await sendRaw('known', {
        sigHeader: validFormatWrongSig,
        timestampHeader: badTs,
        deliveryIdHeader: 'd1',
      })
      assert.equal(badTsRes.status, 401)
      assert.deepEqual(badTsRes.body, missingSig.body)
    }
    for (const badDeliv of [undefined, '', 'has space', 'bad/slash', 'x'.repeat(129)]) {
      const badDelivRes = await sendRaw('known', {
        sigHeader: validFormatWrongSig,
        timestampHeader: nowTs,
        deliveryIdHeader: badDeliv,
      })
      assert.equal(badDelivRes.status, 401)
      assert.deepEqual(badDelivRes.body, missingSig.body)
    }
    assert.equal(secretGetCalls, 0, '缺失或格式非法/过期的签名头绝不能触发 host.secrets.get')

    // 2. 合法签名头格式但端点不存在或 ID 格式非法：同样不读 secret，且 401 响应体不可区分
    const unknownId = await sendRaw('ghost-endpoint', {
      sigHeader: validFormatWrongSig,
      timestampHeader: nowTs,
      deliveryIdHeader: 'd-ghost',
    })
    assert.equal(unknownId.status, 401)
    assert.deepEqual(unknownId.body, missingSig.body)

    const invalidId = await sendRaw('bad.id!', {
      sigHeader: validFormatWrongSig,
      timestampHeader: nowTs,
      deliveryIdHeader: 'd-invalid-id',
    })
    assert.equal(invalidId.status, 401)
    assert.deepEqual(invalidId.body, missingSig.body)
    assert.equal(secretGetCalls, 0, '未知或非法 webhook ID 绝不能触发 host.secrets.get')

    // 3. 路径编码损坏仍显式返回 400 invalid_path_encoding，不读 secret
    const badEncoding = await sendRaw('%E0%A4%A', {
      sigHeader: validFormatWrongSig,
      timestampHeader: nowTs,
      deliveryIdHeader: 'd-bad-enc',
    })
    assert.equal(badEncoding.status, 400)
    assert.equal(badEncoding.body.error.code, 'invalid_path_encoding')
    assert.equal(secretGetCalls, 0)

    // 4. 已知端点 + 合法格式错误签名：只读一次 secret，返回与未知端点完全一致的 401 响应体
    const knownWrongSig = await sendRaw('known', {
      sigHeader: validFormatWrongSig,
      timestampHeader: nowTs,
      deliveryIdHeader: 'd-wrong-sig',
    })
    assert.equal(knownWrongSig.status, 401)
    assert.equal(secretGetCalls, 1)
    assert.deepEqual(knownWrongSig.body, unknownId.body, '未知端点与已知端点错签的 401 响应体必须完全不可区分')
  } finally {
    await h.host.dispose()
    rmSync(h.dataDir, { recursive: true, force: true })
  }
})

test('createWebhookRequestTracker：run() 同步抛错返回 rejected Promise 且不泄漏 activeCount / liveTasks', { timeout: 60_000 }, async () => {
  let active = true
  const tracker = createWebhookRequestTracker(() => active)

  // 1. 同步抛错不泄漏计数，返回 rejected Promise
  let syncPromise!: Promise<unknown>
  assert.doesNotThrow(() => {
    syncPromise = tracker.track(() => {
      throw new Error('sync boom')
    })
  }, 'track() 必须捕获同步异常并返回 rejected Promise')
  await assert.rejects(syncPromise, /sync boom/)
  assert.equal(tracker.activeCount(), 0)
  assert.deepEqual(tracker.liveTasks(), [])

  // 2. 异步拒绝同样释放计数
  await assert.rejects(
    () =>
      tracker.track(async () => {
        assert.equal(tracker.activeCount(), 1)
        assert.deepEqual(tracker.liveTasks(), ['webhook:inflight:1'])
        throw new Error('async boom')
      }),
    /async boom/,
  )
  assert.equal(tracker.activeCount(), 0)
  assert.deepEqual(tracker.liveTasks(), [])

  // 3. 与正常在途请求并发时，同步抛错只释放自身计数，剩余在途完成后正常唤醒 waitForIdle
  let releaseInflight!: () => void
  const inflight = tracker.track(
    () =>
      new Promise<string>((resolve) => {
        releaseInflight = () => resolve('ok')
      }),
  )
  assert.equal(tracker.activeCount(), 1)
  assert.deepEqual(tracker.liveTasks(), ['webhook:inflight:1'])

  await assert.rejects(
    () =>
      tracker.track(() => {
        assert.equal(tracker.activeCount(), 2)
        throw new Error('concurrent sync boom')
      }),
    /concurrent sync boom/,
  )
  assert.equal(tracker.activeCount(), 1, '同步抛错后应准确归还自身计数')
  assert.deepEqual(tracker.liveTasks(), ['webhook:inflight:1'])

  active = false
  assert.deepEqual(tracker.liveTasks(), [])
  const waiting = tracker.waitForIdle(5_000)
  releaseInflight()
  assert.equal(await inflight, 'ok')
  assert.deepEqual(await waiting, { drained: true, remaining: 0 })
  assert.equal(tracker.activeCount(), 0)
})

// ---------------------------------------------------------------------------
// 回归测试：Task 1 (isolated/dedicated tag 隔离) / Task 2 (防重放+幂等) / Task 3 (A6 脱敏)
// ---------------------------------------------------------------------------

test('mode 双向切换回归：isolated 与 dedicated 携带独立模式标签，绝不互相误删或误复用', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  const secret = 'whsec-mode-isolation-tags'
  try {
    await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
      id: 'switch-hook',
      secret,
      mode: 'isolated',
      profileId: 'worker',
      keepLast: 1,
    })

    // 1. isolated 阶段生成 2 个会话（keepLast=1 -> 第 1 个被清理，保留第 2 个）
    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'iso-1', secret)).status, 202)
    const iso1Id = h.backend.dispatched.at(-1)!.targetConversationId!
    const iso1Conv = h.backend.conversations.get(iso1Id)!
    assert.deepEqual(iso1Conv.tags, [TRIGGER_TAG, 'webhook:switch-hook', TRIGGER_ISOLATED_TAG])
    iso1Conv.status = 'done'

    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'iso-2', secret)).status, 202)
    const iso2Id = h.backend.dispatched.at(-1)!.targetConversationId!
    const iso2Conv = h.backend.conversations.get(iso2Id)!
    assert.deepEqual(iso2Conv.tags, [TRIGGER_TAG, 'webhook:switch-hook', TRIGGER_ISOLATED_TAG])
    iso2Conv.status = 'done'
    assert.equal(h.backend.conversations.has(iso1Id), false, 'keepLast=1 应淘汰旧 isolated 会话')

    // 2. isolated -> dedicated：不得复用旧 isolated 会话，必须新建带 trigger:dedicated 的会话
    await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
      id: 'switch-hook',
      mode: 'dedicated',
    })
    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'ded-1', secret)).status, 202)
    const dedId = h.backend.dispatched.at(-1)!.targetConversationId!
    assert.notEqual(dedId, iso2Id, '切换为 dedicated 后绝不复用旧 isolated 会话')
    const dedConv = h.backend.conversations.get(dedId)!
    assert.deepEqual(dedConv.tags, [TRIGGER_TAG, 'webhook:switch-hook', TRIGGER_DEDICATED_TAG])
    dedConv.status = 'done'

    // 即使 doc 中缓存了错误的 dedicatedConversationId（指向 isolated 会话或缺少 dedicated 标签），也绝不复用
    const rawDoc = h.docs.store.get('builtin:triggers:webhooks') as { webhooks: Array<Record<string, unknown>> }
    rawDoc.webhooks[0] = { ...rawDoc.webhooks[0]!, dedicatedConversationId: iso2Id }
    h.docs.store.set('builtin:triggers:webhooks', rawDoc)
    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'ded-2', secret)).status, 202)
    assert.equal(h.backend.dispatched.at(-1)!.targetConversationId, dedId, '应拒绝错绑的 isolated 会话并复用真 dedicated 会话')

    // 3. dedicated -> isolated (keepLast=1)：多次 isolated 清理绝不能删除之前的 dedicated 会话
    await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
      id: 'switch-hook',
      mode: 'isolated',
      keepLast: 1,
    })
    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'iso-3', secret)).status, 202)
    const iso3Id = h.backend.dispatched.at(-1)!.targetConversationId!
    h.backend.conversations.get(iso3Id)!.status = 'done'
    assert.equal((await callWebhookRoute(h.host, 'switch-hook', 'iso-4', secret)).status, 202)
    assert.equal(h.backend.conversations.has(iso2Id), false, '旧 isolated 运行可按 keepLast 正常清理')
    assert.equal(h.backend.conversations.has(dedId), true, 'dedicated 会话绝不能被 isolated 淘汰误删')
  } finally {
    await h.host.dispose()
    rmSync(h.dataDir, { recursive: true, force: true })
  }
})

test('公开路由防重放与幂等：±300s 窗口校验、拒绝旧签名、TTL 幂等去重与失败不污染缓存', { timeout: 60_000 }, async (t) => {
  const h = await makeHarness()
  const secret = 'whsec-replay-idempotency'
  try {
    await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook-a', secret })
    await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'hook-b', secret })
    const route = h.host.listRoutes().find((r) => r.path.endsWith('/webhook/:id'))!

    const fixedNowMs = Date.parse('2026-06-01T12:00:00.000Z')
    t.mock.timers.enable({ apis: ['Date'], now: fixedNowMs })
    const nowSec = Math.floor(fixedNowMs / 1000)

    // 1. 旧格式签名（仅对 body 计算 HMAC、无 timestamp/deliveryId 或用 rawBody 签）必须 401
    const rawBytes = new TextEncoder().encode('hello')
    const legacySig = `sha256=${createHmac('sha256', secret).update(rawBytes).digest('hex')}`
    const legacyNoHeaders = await (route.handler(
      new Request(`http://hub${WEBHOOK_URL('hook-a')}`, {
        method: 'POST',
        headers: { 'x-helmx-signature': legacySig },
        body: 'hello',
      }),
    ) as Promise<Response>)
    assert.equal(legacyNoHeaders.status, 401)
    const legacyWithHeaders = await callWebhookRoute(h.host, 'hook-a', 'hello', null, {
      timestamp: String(nowSec),
      deliveryId: 'legacy-1',
      signature: legacySig,
    })
    assert.equal(legacyWithHeaders.status, 401)

    // 2. 时间戳边界：-300s / +300s 放行；-301s / +301s 拒绝 401
    assert.equal(
      (await callWebhookRoute(h.host, 'hook-a', 'edge-low', secret, { timestamp: String(nowSec - WEBHOOK_REPLAY_WINDOW_SECONDS) })).status,
      202,
    )
    assert.equal(
      (await callWebhookRoute(h.host, 'hook-a', 'edge-high', secret, { timestamp: String(nowSec + WEBHOOK_REPLAY_WINDOW_SECONDS) })).status,
      202,
    )
    assert.equal(
      (await callWebhookRoute(h.host, 'hook-a', 'too-old', secret, { timestamp: String(nowSec - WEBHOOK_REPLAY_WINDOW_SECONDS - 1) })).status,
      401,
    )
    assert.equal(
      (await callWebhookRoute(h.host, 'hook-a', 'too-new', secret, { timestamp: String(nowSec + WEBHOOK_REPLAY_WINDOW_SECONDS + 1) })).status,
      401,
    )
    assert.equal(h.backend.dispatched.length, 2)

    // 3. 交付 ID 幂等去重（${webhookId}:${deliveryId}）：同端点重复投递返回 202 不重复 dispatch；不同端点同 deliveryId 独立投递
    const dupRes1 = await callWebhookRoute(h.host, 'hook-a', 'first-try', secret, {
      timestamp: String(nowSec),
      deliveryId: 'evt_123:abc',
    })
    assert.equal(dupRes1.status, 202)
    assert.equal(h.backend.dispatched.length, 3)
    assert.equal(h.backend.dispatched.at(-1)!.id, 'webhook:hook-a:evt_123:abc')

    const dupRes2 = await callWebhookRoute(h.host, 'hook-a', 'retry-payload', secret, {
      timestamp: String(nowSec + 10),
      deliveryId: 'evt_123:abc',
    })
    assert.equal(dupRes2.status, 202)
    assert.deepEqual(await dupRes2.json(), { accepted: true })
    assert.equal(h.backend.dispatched.length, 3, 'TTL 窗口内相同 (webhookId, deliveryId) 不得重复投递')

    const otherEndpoint = await callWebhookRoute(h.host, 'hook-b', 'other-hook', secret, {
      timestamp: String(nowSec),
      deliveryId: 'evt_123:abc',
    })
    assert.equal(otherEndpoint.status, 202)
    assert.equal(h.backend.dispatched.length, 4, '不同 webhookId 隔离去重命名空间')
    assert.equal(h.backend.dispatched.at(-1)!.id, 'webhook:hook-b:evt_123:abc')

    // 4. TTL 过期后允许再次投递
    t.mock.timers.tick(WEBHOOK_DEDUP_TTL_MS + 1)
    const afterTtlSec = Math.floor(Date.now() / 1000)
    const afterTtlRes = await callWebhookRoute(h.host, 'hook-a', 'after-ttl', secret, {
      timestamp: String(afterTtlSec),
      deliveryId: 'evt_123:abc',
    })
    assert.equal(afterTtlRes.status, 202)
    assert.equal(h.backend.dispatched.length, 5)

    // 5. 投递失败（如 runtime_closing 409）不得污染去重缓存，恢复后同 deliveryId 可成功重试
    h.backend.closing = true
    const failedTry = await callWebhookRoute(h.host, 'hook-a', 'retry-after-err', secret, {
      timestamp: String(afterTtlSec),
      deliveryId: 'evt_err_retry',
    })
    assert.equal(failedTry.status, 409)
    h.backend.closing = false
    const recoveredTry = await callWebhookRoute(h.host, 'hook-a', 'retry-after-err', secret, {
      timestamp: String(afterTtlSec),
      deliveryId: 'evt_err_retry',
    })
    assert.equal(recoveredTry.status, 202)
    assert.equal(h.backend.dispatched.length, 6)
  } finally {
    t.mock.timers.reset()
    await h.host.dispose()
    rmSync(h.dataDir, { recursive: true, force: true })
  }
})

test('A6 脱敏：webhook_create/update 写前脱敏 description；入站文本在 escapeXml 之前经 host.redact 脱敏', { timeout: 60_000 }, async () => {
  const h = await makeHarness()
  const leaked = 'sk-<secret>&token'
  const release = h.stash.addRedaction(leaked)
  try {
    const created = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
      id: 'redact-hook',
      secret: 'whsec-redact',
      description: `desc ${leaked} ok`,
    })) as { webhook: { description?: string } }
    assert.equal(created.webhook.description, 'desc [REDACTED] ok')
    assert.equal(JSON.stringify(h.host.getPublicDoc(TRIGGERS_PLUGIN_ID, 'webhooks').value).includes(leaked), false)

    const updated = (await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_update', {
      id: 'redact-hook',
      description: `upd ${leaked} ok`,
    })) as { webhook: { description?: string } }
    assert.equal(updated.webhook.description, 'upd [REDACTED] ok')

    // 入站载荷中的含 XML 特殊字符秘钥在进入 dispatch（即 escapeXml 前）已脱敏为 [REDACTED]
    const res = await callWebhookRoute(h.host, 'redact-hook', `payload ${leaked} end`, 'whsec-redact')
    assert.equal(res.status, 202)
    assert.equal(h.backend.dispatched.at(-1)!.text, 'payload [REDACTED] end')
  } finally {
    release()
    await h.host.dispose()
    rmSync(h.dataDir, { recursive: true, force: true })
  }
})

test('KV 持久化去重：停用启用与重启后在 TTL 窗口内仍拦截重放，过期或删建后放行并透传 requestId', { timeout: 60_000 }, async (t) => {
  const h = await makeHarness()
  const secret = 'whsec-kv-persist'
  const baseMs = 1_750_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  let host2: PluginHost | undefined
  try {
    await h.host.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
      id: 'hook-persist',
      secret,
      mode: 'dedicated',
      description: 'kv persist dedup',
    })

    const ts1 = String(Math.floor(Date.now() / 1000))
    const first = await callWebhookRoute(h.host, 'hook-persist', 'first-body', secret, {
      timestamp: ts1,
      deliveryId: 'dlv-persist-1',
    })
    assert.equal(first.status, 202)
    assert.equal(h.backend.dispatched.length, 1)
    assert.equal(h.backend.dispatched[0]!.id, 'webhook:hook-persist:dlv-persist-1')
    assert.match(
      h.backend.dispatched[0]!.requestId ?? '',
      new RegExp(`^trigger:webhook:hook-persist:[^:]+:${ts1}:dlv-persist-1$`),
    )

    // 1. 插件 disable + enable 后，同一 deliveryId（签名时间戳仍在 ±300s 内）不得重复投递
    await h.host.disable(TRIGGERS_PLUGIN_ID, { force: true })
    await h.host.enable(TRIGGERS_PLUGIN_ID)
    const afterToggle = await callWebhookRoute(h.host, 'hook-persist', 'replay-after-toggle', secret, {
      timestamp: String(Number(ts1) + 5),
      deliveryId: 'dlv-persist-1',
    })
    assert.equal(afterToggle.status, 202)
    assert.deepEqual(await afterToggle.json(), { accepted: true })
    assert.equal(h.backend.dispatched.length, 1, 'disable/enable 后 TTL 窗口内仍应幂等拦截')

    // 2. 模拟整宿重启（新建 PluginHost 复用同一 docs / kv / dataDir）后仍拦截重放
    await h.host.dispose()
    host2 = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir: h.dataDir, host: h.backend, docs: h.docs, kv: h.kv })
    await host2.register(createTriggersPlugin())

    const afterRestart = await callWebhookRoute(host2, 'hook-persist', 'replay-after-restart', secret, {
      timestamp: String(Number(ts1) + 15),
      deliveryId: 'dlv-persist-1',
    })
    assert.equal(afterRestart.status, 202)
    assert.deepEqual(await afterRestart.json(), { accepted: true })
    assert.equal(h.backend.dispatched.length, 1, '重启恢复 KV 后 TTL 窗口内仍应幂等拦截')

    // 3. TTL 过期后，携带新时间戳与相同 deliveryId 应重新放行
    t.mock.timers.tick(WEBHOOK_DEDUP_TTL_MS + 1)
    const ts2 = String(Math.floor(Date.now() / 1000))
    const afterExpiry = await callWebhookRoute(host2, 'hook-persist', 'fresh-after-ttl', secret, {
      timestamp: ts2,
      deliveryId: 'dlv-persist-1',
    })
    assert.equal(afterExpiry.status, 202)
    assert.equal(h.backend.dispatched.length, 2)

    // 4. 删除再以同名重建后（rev 变更且旧前缀 KV 被清理），同 deliveryId 应立即可用
    await host2.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_delete', { id: 'hook-persist' })
    await host2.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
      id: 'hook-persist',
      secret,
      mode: 'dedicated',
      description: 'recreated',
    })
    const afterRecreate = await callWebhookRoute(host2, 'hook-persist', 'recreated-delivery', secret, {
      timestamp: ts2,
      deliveryId: 'dlv-persist-1',
    })
    assert.equal(afterRecreate.status, 202)
    assert.equal(h.backend.dispatched.length, 3)
  } finally {
    t.mock.timers.reset()
    await host2?.dispose()
    await h.host.dispose()
    rmSync(h.dataDir, { recursive: true, force: true })
  }
})
