/**
 * HTTP/SSE transport layer tests (`@helmx/hub-http`): real temp dir + real kernel/platform services
 * (auth/credentials/profiles/skills/providers/artifacts/SecretStash/PluginHost) + compact stateful
 * conversation/ask/search fixture built over `helpers/mock-kernel.ts`.
 */
import assert from 'node:assert/strict'
import { test, it, beforeAll, afterAll } from 'vitest'
import { join } from 'node:path'
import { writeFile, mkdir, symlink, chmod, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import {
  ArtifactService,
  InMemoryArtifactRepository,
  SecretStash,
  ProcessTokenAuthority,
  PluginHost,
  type PluginHostBackend,
} from '@helmx/kernel'
import {
  HelmxError,
  type ConversationDetail,
  type ConversationEntry,
  type ConversationInputResult,
  type ConversationPatch,
  type ConversationSearchOptions,
  type ApiErrorBody,
  type ConversationBulkDeleteResponse,
  type ConversationSummary,
  type ConversationQueuedInput,
  type Profile,
  type PluginManifestProjection,
  type HelmxPluginContext,
} from '@helmx/protocol'
import { startHub, createHubHandler, DEFAULT_MAX_PENDING_BYTES, type KernelHttpTarget } from '../src/index.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { FileNotFoundError } from '@helmx/env-io'
import { AccountService, CredentialService, ProfileService, ProviderService, SkillService } from '@helmx/platform'
import { createLocalExecutionEnv } from '@helmx/envfabric'
import { createPluginHostBackendFixture, MemoryDocStore, ScopedSkillService } from '@helmx/kernel/testing'
import { deferred } from '@helmx/test-kit'
import { cleanupDir, makeTempDir, useTempDir } from '@helmx/test-kit/node'
import {
  expectHttpError,
  makeEventHub,
  callHubHandler,
  createHttpTestKernel,
  createHttpServices,
  hubRequest,
  type HttpTestPorts,
  createMockRoutesKernel,
  makeSummary as summary,
  type CallHubOptions,
} from './helpers/mock-kernel.js'

const ROOT_ID = 1 as const

let services: ReturnType<typeof createHttpServices>
let profiles: ProfileService
let pluginHost: PluginHost
let token: string
const { hub: hub0 } = makeEventHub()

const conversations = new Map<number, ConversationSummary>()
const submitted: Array<{ id: number; text: string; opts?: Parameters<KernelHttpTarget['conversations']['submitInput']>[2] }> = []
const aborted: number[] = []
const withdrawn: Array<{ id: number; submissionId: number }> = []
const promoted: Array<{ id: number; submissionId: number }> = []
const detailCalls: Array<{ id: number; opts?: { limit?: number; turns?: number; cursor?: string; view?: string } }> = []
const updateCalls: Array<{ id: number; patch: ConversationPatch }> = []
const entryCalls: Array<{ id: number; entryId: number }> = []
const waitForInputCalls: Array<{ id: number; submissionId: number }> = []
const searchCalls: Array<{ q: string; options?: ConversationSearchOptions }> = []
const setHubUrlCalls: string[] = []
let detailFixture: ConversationDetail | undefined
let entryFixture: ConversationEntry | undefined
let waitForInputResult: ConversationInputResult | undefined
let waitForInputError: HelmxError | undefined
let privateHandlerCalls: Request[] = []

const requireConv = (id: number): ConversationSummary => {
  const found = conversations.get(id)
  if (!found) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
  return found
}

const detailOf = (overrides: Partial<ConversationDetail> = {}): ConversationDetail => ({
  ...summary(1, 'Personal Assistant'),
  entries: [
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'answer' }] }], createdAt: 2 },
    { id: 1, kind: 'helmx.input', data: { id: 'i1', text: 'question', origin: 'human', createdAt: 1 } },
  ],
  nextCursor: '{"order":"descending","after":5}',
  ...overrides,
})

let makeKernel: (overrides?: HttpTestPorts) => KernelHttpTarget

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' | 'OPTIONS' | 'HEAD'
type HttpCase = readonly [method: Method, path: string, status: number, body?: unknown, code?: string]

function client(overrides?: HttpTestPorts) {
  const handler = createHubHandler(makeKernel(overrides))
  const call = <T = unknown>(method: Method, path: string, opts?: CallHubOptions) =>
    callHubHandler<T>(handler, method, path, { token, ...opts })
  const check = async <T = unknown>(method: Method, path: string, status: number, opts?: CallHubOptions, code?: string) => {
    const result = await call<T>(method, path, opts)
    const label = `${method} ${path}`
    assert.equal(result.status, status, label)
    if (code !== undefined) assert.equal((result.body as ApiErrorBody).error.code, code, label)
    return result
  }
  const cases = async (rows: readonly HttpCase[]) => {
    for (const [method, path, status, body, code] of rows) await check(method, path, status, { body }, code)
  }
  return { handler, call, check, cases }
}

beforeAll(async () => {
  services = createHttpServices(await makeTempDir('helmx-http-test-'))
  const { dataDir, auth, stash } = services
  token = (await auth.setup('http-test-account')).token
  const credentials = new CredentialService(dataDir)
  profiles = new ProfileService(dataDir, { publish: (type, payload) => hub0.publish(type, payload) })
  const skills = new SkillService(dataDir)
  const providers = new ProviderService(dataDir)
  pluginHost = new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir, docs: new MemoryDocStore(),
    host: {
      ...createPluginHostBackendFixture(),
      createConversation: async () => summary(99, 'x'),
      listConversations: () => [...conversations.values()],
      getConversation: requireConv,
      updateConversation: async (id: number) => requireConv(id),
      emitEvent: () => {},
    } as PluginHostBackend,
  })
  const scopedSkills = new ScopedSkillService({
    skills, profiles, getConversation: requireConv,
    executionEnv: (_nodeId, cwd) => {
      const env = createLocalExecutionEnv({ cwd })
      const canonicalPath = env.canonicalPath.bind(env)
      env.canonicalPath = (path, ctx) => canonicalPath(path === '~' ? dataDir : path, ctx)
      return env
    },
    redact: (text) => stash.redact(text), isNodeRegistered: () => false, isNodeOnline: () => false,
    listPlugins: () => pluginHost.list(),
  })
  makeKernel = (overrides = {}) => createHttpTestKernel({
    ...services, events: hub0, profiles, skills, scopedSkills, credentials, providers, plugins: pluginHost,
    setHubUrl: (url: string) => { setHubUrlCalls.push(url); return () => {} },
    conversations: {
      alignProfileConversations: async () => {},
      listConversations: filter => [...conversations.values()].filter(c => !filter?.profileId || c.profileId === filter.profileId).slice(0, filter?.limit),
      getConversation: requireConv,
      listConversationPage(f?: { profileId?: string; tag?: string; status?: string; ownedBy?: string; parentConversationId?: number; level?: string }) {
        return { conversations: [...conversations.values()].filter((c) =>
          (!f?.profileId || c.profileId === f.profileId) &&
          (!f?.tag || c.tags.includes(f.tag)) &&
          (!f?.status || c.status === f.status) &&
          (!f?.ownedBy || f.ownedBy === 'all' || (c.ownedBy ?? 'human') === f.ownedBy) &&
          (f?.parentConversationId === undefined || c.parentConversationId === f.parentConversationId) &&
          (f?.level !== 'top' || c.parentConversationId === undefined),
        ) }
      },
      async getConversationDetail(id: number, opts?: { limit?: number; turns?: number; cursor?: string; view?: string }) {
        detailCalls.push({ id, opts })
        const found = requireConv(id)
        return detailFixture !== undefined ? { ...detailFixture, id } : { ...found, entries: [] }
      },
      async getConversationEntry(id: number, entryId: number) {
        entryCalls.push({ id, entryId })
        requireConv(id)
        if (entryFixture !== undefined) return { ...entryFixture, id: entryId }
        throw new HelmxError('not_found', `entry ${entryId} not found in conversation ${id}`, 404, { conversationId: id, entryId })
      },
      async createConversation(init?: { title?: string; profileId?: string; model?: string }) {
        const id = Math.max(0, ...conversations.keys()) + 1
        const created = summary(id, init?.title ?? `conversation ${id}`, {
          ...(init?.profileId !== undefined ? { profileId: init.profileId } : {}),
          ...(init?.model !== undefined ? { model: init.model } : {}),
        })
        conversations.set(id, created)
        return created
      },
      async updateConversation(id: number, patch: ConversationPatch) {
        updateCalls.push({ id, patch: { ...patch } })
        const current = requireConv(id)
        const { model, thinkingLevel, ...rest } = patch
        const next = { ...current, ...rest, model: model === undefined ? current.model : model ?? '', thinkingLevel: thinkingLevel === undefined ? current.thinkingLevel : thinkingLevel ?? '' }
        conversations.set(id, next)
        return next
      },
      async deleteConversation(id: number) { requireConv(id); conversations.delete(id) },
      async deleteConversations(ids: readonly number[]) {
        const deleted: number[] = []
        const failures: Array<{ id: number; code: string; message: string }> = []
        for (const id of ids) {
          if (!conversations.delete(id)) failures.push({ id, code: 'not_found', message: `conversation not found: ${id}` })
          else deleted.push(id)
        }
        return { deleted, failures }
      },
      async submitInput(id, text, opts) { requireConv(id); submitted.push({ id, text, opts }); return { status: 'accepted', submissionId: 10 } },
      async withdrawQueuedInput(id: number, opts: { submissionId: number }) { requireConv(id); withdrawn.push({ id, submissionId: opts.submissionId }); return { status: 'withdrawn' } },
      async promoteQueuedInput(id: number, opts: { submissionId: number }) { requireConv(id); promoted.push({ id, submissionId: opts.submissionId }); return { status: 'promoted' } },
      async readQueuedInput(id: number, submissionId: number) {
        requireConv(id)
        if (submissionId === 404) throw new HelmxError('not_found', 'nope', 404)
        return submissionId === 42
          ? { conversationId: id, submissionId, mode: 'steer', input: { id: 'q-42', text: 'x'.repeat(9000), origin: 'human', createdAt: 1, meta: { renderer: 'ext:queued-report' } } }
          : undefined
      },
      async waitForInput(id: number, submissionId: number) {
        waitForInputCalls.push({ id, submissionId })
        if (waitForInputError) throw waitForInputError
        return waitForInputResult ?? { status: 'completed', conversationId: id, submissionId, text: '', entryId: 1 }
      },
      async abortConversation(id: number) { aborted.push(id) },
      async search(q: string, options?: ConversationSearchOptions) {
        searchCalls.push({ q, options })
        return { hits: [{ conversationId: 1, entryId: 1, title: 'Sample', snippet: `hit:${q}`, highlights: [{ start: 4, end: 4 + q.length }] }], hasMore: false }
      },
    },
    models: {
      listModels: async () => ({ models: [{ provider: 'faux', modelId: 'model', available: true }], thinkingLevels: {} }),
      listModelProviders: () => [{ id: 'faux', name: 'Faux', modelCount: 1, authMethods: [{ type: 'api_key', label: 'API Key' }] }],
      assertModelEnabled: () => {},
      reloadModels: async () => {},
    },
    ...overrides,
  })

  await pluginHost.register({
    id: 'builtin:triggers', name: 'triggers',
    definePlugin(ctx: HelmxPluginContext) {
      ctx.route({ method: 'POST', path: '/webhook/:hookId', public: true, handler: (req) => Response.json({ got: new URL(req.url).pathname }) })
      ctx.route({
        method: 'GET', path: '/status',
        handler: (req) => {
          privateHandlerCalls.push(req)
          if (new URL(req.url).searchParams.get('probe') === 'plugin-401') return Response.json({ error: { code: 'upstream_expired', message: 'plugin 401' } }, { status: 401 })
          return Response.json({ ok: true })
        },
      })
      ctx.action({
        id: 'echo', description: 'echo text',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, outputSchema: { type: 'object' },
        handler(input) {
          const text = (input as { text?: unknown }).text
          if (typeof text !== 'string') throw new HelmxError('validation_error', 'text must be a string', 400)
          return { echoed: text }
        },
      })
    },
  })
  await pluginHost.register({
    id: 'builtin:statusboard', name: 'statusboard',
    definePlugin(ctx: HelmxPluginContext) {
      ctx.doc('board', { count: 0 }, { public: true }).set({ count: 42 })
      ctx.doc('secret-board', { hidden: true })
    },
  })
  await pluginHost.enable('builtin:statusboard')
  conversations.set(ROOT_ID, summary(1, 'Personal Assistant'))
  conversations.set(2, { ...summary(2, 'Worker'), profileId: 'worker', tags: ['worker'] })
  conversations.set(3, { ...summary(3, 'subagent 3'), parentConversationId: ROOT_ID, parentToolCallId: 'call-1', ownedBy: 'helmx' })
  conversations.set(4, { ...summary(4, 'fork 4'), parentConversationId: 2 })
})

afterAll(async () => { hub0.close(); await pluginHost.dispose(); await cleanupDir(services.dataDir) })

// ---------------------------------------------------------------------------
// Auth boundaries & Bearer token classification
// ---------------------------------------------------------------------------

test('auth lifecycle: pre-setup 401/status, setup, login, weak password, repeat setup 409, and token verification', async (t) => {
  const { call, check } = client({ auth: new AccountService(useTempDir(t, 'helmx-auth-')) })
  await check('GET', '/api/conversations', 401, { auth: false }, 'unauthorized')

  assert.deepEqual((await call('GET', '/api/auth/status', { auth: false })).body, { configured: false, authenticated: false })
  assert.deepEqual((await call('GET', '/api/auth/status', { token: 'deadbeef-token' })).body, { configured: false, authenticated: false })

  // Login before setup -> 409 not_setup
  const freshDir = await useTempDir(t, 'helmx-http-nosetup-')
  await client({ auth: new AccountService(freshDir) }).check('POST', '/api/auth/login', 409, { auth: false, body: { password: '{{SECRET_nsetup9q}}' } }, 'not_setup')

  // Setup & post-setup status matrix
  const setup = await check<{ token: string }>('POST', '/api/auth/setup', 200, { auth: false, body: { password: 'hunter2hunter2' } })
  const token = setup.body.token
  assert.deepEqual((await call('GET', '/api/auth/status', { auth: false })).body, { configured: true, authenticated: false })
  assert.deepEqual((await call('GET', '/api/auth/status', { token: 'deadbeef'.repeat(8) })).body, { configured: true, authenticated: false })
  assert.deepEqual((await call('GET', '/api/auth/status', { token })).body, { configured: true, authenticated: true })

  // Weak password 400, repeat setup 409, login 200/401, Bearer check
  assert.equal((await call<ApiErrorBody>('POST', '/api/auth/setup', { auth: false, body: { password: 'short' } })).body.error.code, 'weak_password')
  await check('POST', '/api/auth/setup', 409, { auth: false, body: { password: 'another-pass-123' } })
  await check('POST', '/api/auth/login', 200, { auth: false, body: { password: 'hunter2hunter2' } })
  await check('POST', '/api/auth/login', 401, { auth: false, body: { password: 'wrong-password-9' } }, 'invalid_credentials')

  await check('GET', '/api/conversations', 401, { auth: false })
  await check('GET', '/api/conversations', 401, { token: 'deadbeef'.repeat(8) })
  assert.ok(Array.isArray((await call<{ conversations: unknown }>('GET', '/api/conversations', { token })).body.conversations))
})

test('prevents cross-site pre-setup hijack (403 origin / 415 content-type) and CORS fencing', async (t) => {
  const evilDir = await useTempDir(t, 'helmx-http-evil-')
  const evilAuth = new AccountService(evilDir)
  const { check } = client({ auth: evilAuth })

  const mal = await check('POST', '/api/auth/setup', 403, { auth: false, origin: 'https://evil.example', contentType: 'text/plain', raw: JSON.stringify({ password: 'evil-password-123' }) }, 'origin_not_allowed')
  assert.equal(mal.headers.get('access-control-allow-origin'), null)

  await check('POST', '/api/auth/setup', 415, { auth: false, origin: 'http://192.168.31.26:3201', host: '192.168.31.26:3202', contentType: 'text/plain', raw: JSON.stringify({ password: 'evil-password-123' }) }, 'unsupported_media_type')
  assert.deepEqual(await evilAuth.status(), { configured: false })

  await check('OPTIONS', '/api/auth/setup', 403, { auth: false, origin: 'https://evil.example', host: '127.0.0.1:3202' })
  await check('POST', '/api/auth/setup', 403, { auth: false, origin: 'null', host: '127.0.0.1:3202', body: { password: 'hijack-password-123' } })

  const sameHostPre = await check('OPTIONS', '/api/auth/setup', 204, { auth: false, origin: 'http://192.168.31.26:3201', host: '192.168.31.26:3202' })
  assert.equal(sameHostPre.headers.get('access-control-allow-origin'), 'http://192.168.31.26:3201')

  const ok = await check('POST', '/api/auth/setup', 200, { auth: false, origin: 'http://192.168.31.26:3201', host: '192.168.31.26:3202', body: { password: 'legit-password-123' } })
  assert.equal(ok.headers.get('access-control-allow-origin'), 'http://192.168.31.26:3201')
  await check('POST', '/api/auth/setup', 415, { auth: false, contentType: 'text/plain', raw: JSON.stringify({ password: 'legit-password-789' }) })
  await check('POST', '/api/auth/login', 200, { auth: false, body: { password: 'legit-password-123' } })

  // Bearer API CORS reflects allowed origin without Access-Control-Allow-Credentials
  const main = client()
  for (const origin of ['http://localhost:3201', 'http://192.168.31.26:3201']) {
    const r = await main.call('GET', '/api/conversations', { origin })
    assert.equal(r.headers.get('access-control-allow-origin'), origin)
    assert.equal(r.headers.get('access-control-allow-credentials'), null)
  }
  const pre = await main.call('OPTIONS', '/api/conversations', { auth: false, origin: 'http://localhost:3201' })
  assert.equal(pre.status, 204)
  assert.equal(pre.headers.get('access-control-allow-origin'), 'http://localhost:3201')
  assert.equal(pre.headers.get('access-control-allow-credentials'), null)
})

test('bearer gate: managed process tokens (plain/scoped/tampered/disposed), user tokens, and unbound account 501', async (t) => {
  const dir = await useTempDir(t, 'helmx-http-tokenclasses-')
  const account = new AccountService(dir)
  const authority = new ProcessTokenAuthority(dir)
  const managed = authority.createProcessToken()
  const seen: Array<{ authKind?: string; processScope?: unknown }> = []
  const handler = createHubHandler({
    kernel: makeKernel({ auth: account, processTokens: authority }),
    productRoutes: async (_req, ctx) => { seen.push({ authKind: ctx?.authKind, processScope: ctx?.processScope }); return Response.json({}) },
  })
  const gate = (bearer: string) => callHubHandler<ApiErrorBody>(handler, 'GET', '/api/product/gate', { token: bearer })

  assert.deepEqual(await account.status(), { configured: false })
  assert.equal((await gate(managed.token)).status, 200)
  const scoped = managed.tokenForScope({ nodeId: 'local', conversationId: 7 })
  assert.equal((await gate(scoped)).status, 200)
  const tampered = `${scoped.slice(0, -1)}${scoped.endsWith('0') ? '1' : '0'}`
  assert.equal((await gate(tampered)).status, 401)
  assert.deepEqual(seen, [{ authKind: 'process', processScope: undefined }, { authKind: 'process', processScope: { nodeId: 'local', conversationId: 7 } }])
  assert.equal(existsSync(join(dir, 'config.json')), false)

  const { token: userToken } = await account.setup('token-class-pw-123456')
  assert.equal((await gate(userToken)).status, 200)
  assert.deepEqual(seen[2], { authKind: 'user', processScope: undefined })
  assert.deepEqual(authority.verify(userToken), { kind: 'not_process' })
  managed.dispose()
  assert.equal((await gate(managed.token)).status, 401)
  assert.equal((await gate('f'.repeat(64))).status, 401)

  const unbound = client({ auth: undefined })
  const login = { auth: false, body: { password: 'unbound-password' } }
  for (const [method, path, opts] of [
    ['GET', '/api/conversations', { token: userToken }],
    ['GET', '/api/auth/status', { auth: false }],
    ['POST', '/api/auth/login', login],
    ['POST', '/api/auth/setup', login],
  ] as const) await unbound.check(method, path, 501, opts, 'platform_unavailable')
})

// ---------------------------------------------------------------------------
// Conversations, entries, gzip, input, queue, abort & search
// ---------------------------------------------------------------------------

test('conversations CRUD, bulk-delete, model validation, list filters (parent/all/ownedBy/topLevelOnly), and detail/entry routes', async () => {
  const { call, check, cases } = client()

  // CRUD + model validation
  const created = await check<ConversationSummary>('POST', '/api/conversations', 201, { body: { title: 'test conversation', cwd: '/tmp', tags: ['worker'] } })
  const patched = await call<ConversationSummary>('PATCH', `/api/conversations/${created.body.id}`, { body: { title: 'renamed', pinned: true } })
  assert.equal(patched.body.pinned, true)
  await check('DELETE', `/api/conversations/${created.body.id}`, 200)
  await check('GET', `/api/conversations/${created.body.id}`, 404)

  // Bulk delete partial success & validation
  const a = await call<ConversationSummary>('POST', '/api/conversations', { body: { title: 'a', cwd: '/tmp' } })
  const b = await call<ConversationSummary>('POST', '/api/conversations', { body: { title: 'b', cwd: '/tmp' } })
  const bulk = await check<ConversationBulkDeleteResponse>('POST', '/api/conversations/bulk-delete', 200, { body: { ids: [a.body.id, b.body.id, 999999] } })
  assert.deepEqual(bulk.body.deleted.sort(), [a.body.id, b.body.id].sort())
  assert.equal(bulk.body.failures[0]!.code, 'not_found')
  for (const body of [{ ids: [] }, { ids: Array.from({ length: 1001 }, (_, i) => i + 1) }, { ids: [0, 3] }, { ids: [3], force: true }]) {
    await check('POST', '/api/conversations/bulk-delete', 400, { body })
  }
  await check('GET', '/api/conversations/bulk-delete', 405)
  await check('POST', '/api/conversations/bulk-delete/extra', 404, { body: { ids: [3] } })

  // Model create/patch validation
  await cases([
    ['POST', '/api/conversations', 400, { model: '' }],
    ['POST', '/api/conversations', 400, { model: 'gpt-4o' }],
  ])
  const okModel = await check<ConversationSummary>('POST', '/api/conversations', 201, { body: { model: 'openai/gpt-4o' } })
  conversations.delete(okModel.body.id)

  for (const model of ['openai/gpt-4o', null, 'gateway/group/smart']) {
    await check('PATCH', `/api/conversations/${ROOT_ID}`, 200, { body: { model } })
    assert.deepEqual(updateCalls.at(-1)?.patch, { model })
  }
  for (const bad of ['gpt-4o', 'openai /gpt', 'openai/ gpt', ' ', 42]) {
    await check('PATCH', `/api/conversations/${ROOT_ID}`, 400, { body: { model: bad } })
  }
  await cases([
    ['GET', '/api/conversations/abc', 400],
    ['POST', '/api/conversations', 400, { title: 123 }],
    ['POST', '/api/conversations', 400, { title: 'x', bogus: true }],
  ])

  const list = async (query = '') => (await call<{ conversations: ConversationSummary[] }>('GET', `/api/conversations${query}`)).body.conversations
  assert.deepEqual((await list('?profileId=worker')).map((c) => c.id), [2])
  assert.deepEqual(await list('?profileId=nobody'), [])
  assert.ok((await list('?level=top')).every((c) => c.parentConversationId === undefined))
  const allIds = (await list()).map((c) => c.id)
  assert.ok(allIds.includes(3) && allIds.includes(4))
  assert.deepEqual((await list(`?parentConversationId=${ROOT_ID}`)).map((c) => c.id), [3])
  assert.deepEqual(await list('?parentConversationId=999'), [])
  assert.deepEqual((await list('?parentConversationId=2&profileId=assistant')).map((c) => c.id), [4])

  conversations.set(50, { ...summary(50, '[cron] daily'), ownedBy: 'helmx', tags: ['trigger', 'cron:daily'] })
  try {
    assert.ok((await list()).some((c) => c.id === 50))
    assert.deepEqual((await list('?ownedBy=helmx&level=top')).map((c) => c.id), [50])
    assert.deepEqual((await list('?tag=cron:daily')).map((c) => c.id), [50])
    const human = (await list('?level=all&ownedBy=human')).map((c) => c.id)
    assert.ok(human.includes(4) && !human.includes(3) && !human.includes(50))
    for (const bad of ['parentConversationId=abc', 'parentConversationId=0', 'parentConversationId=1.5', 'all=true', 'topLevelOnly=true', 'level=children', 'ownedBy=bot']) {
      await check('GET', `/api/conversations?${bad}`, 400)
    }
  } finally {
    conversations.delete(50)
  }

  // Detail & entry endpoints
  detailFixture = detailOf()
  const detail = await call<ConversationDetail>('GET', `/api/conversations/${ROOT_ID}`)
  assert.equal(detail.body.entries.length, 2)
  assert.equal(typeof detail.body.nextCursor, 'string')
  await check('GET', `/api/conversations/${ROOT_ID}?limit=10&cursor=${encodeURIComponent('{"a":1}')}`, 200)
  assert.deepEqual(detailCalls.at(-1)?.opts, { limit: 10, cursor: '{"a":1}', view: 'compact' })
  await check('GET', `/api/conversations/${ROOT_ID}?turns=10&cursor=${encodeURIComponent('{"a":2}')}`, 200)
  assert.deepEqual(detailCalls.at(-1)?.opts, { turns: 10, cursor: '{"a":2}', view: 'compact' })
  for (const bad of ['limit=0', 'limit=-1', 'limit=abc', 'limit=501', 'turns=0', 'turns=-1', 'turns=abc', 'turns=51', 'turns=1.5', 'limit=10&turns=2', 'cursor=']) {
    await check('GET', `/api/conversations/${ROOT_ID}?${bad}`, 400)
  }
  detailFixture = undefined
  await check('GET', '/api/conversations/999', 404)
  await check('GET', `/api/conversations/${ROOT_ID}/entries`, 404)

  entryFixture = { id: 7, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'x'.repeat(4000) }] }] }
  const ent = await check<{ model: [{ content: [{ text: string }] }] }>('GET', `/api/conversations/${ROOT_ID}/entries/7`, 200)
  assert.equal(ent.body.model[0].content[0].text.length, 4000)
  assert.deepEqual(entryCalls.at(-1), { id: ROOT_ID, entryId: 7 })
  await check('GET', '/api/conversations/999/entries/7', 404)
  entryFixture = undefined
  await check('GET', `/api/conversations/${ROOT_ID}/entries/8`, 404)
  for (const bad of ['0', '-1', 'abc', '1.5', '999999999999999999999999']) await check('GET', `/api/conversations/${ROOT_ID}/entries/${bad}`, 400)
  await check('GET', `/api/conversations/${ROOT_ID}/entries/7/extra`, 404)
  await check('POST', `/api/conversations/${ROOT_ID}/entries/7`, 404, { body: {} })
})

test('JSON response gzip negotiation, Vary merge, Content-Length, and SSE/HEAD bypass', async () => {
  detailFixture = detailOf({ entries: [{ id: 12, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c9', toolName: 'bash', content: [{ type: 'text', text: 'y'.repeat(8192) }] }] }] })
  const { handler, call } = client()
  const authHdr = { authorization: `Bearer ${token}` }

  const res = await handler(new Request(`http://127.0.0.1:3202/api/conversations/${ROOT_ID}?limit=50`, { headers: { ...authHdr, 'accept-encoding': 'gzip, br', origin: 'http://x' } }))
  assert.equal(res.headers.get('content-encoding'), 'gzip')
  const vary = (res.headers.get('vary') ?? '').toLowerCase().split(',').map((s) => s.trim())
  assert.ok(vary.includes('accept-encoding') && vary.includes('origin'))
  const compressed = new Uint8Array(await res.arrayBuffer())
  assert.equal(Number(res.headers.get('content-length')), compressed.byteLength)
  assert.equal(JSON.parse(gunzipSync(compressed).toString('utf8')).entries[0].model[0].content[0].text, 'y'.repeat(8192))

  // Small (<1KiB), identity, q=0, SSE, HEAD stay uncompressed
  const small = await handler(new Request('http://127.0.0.1:3202/api/conversations?profileId=nobody', { headers: { ...authHdr, 'accept-encoding': 'gzip' } }))
  assert.equal(small.headers.get('content-encoding'), null)
  assert.ok((small.headers.get('vary') ?? '').toLowerCase().includes('accept-encoding'))
  assert.ok(Array.isArray(JSON.parse(await small.text()).conversations))

  assert.equal((await call('GET', `/api/conversations/${ROOT_ID}?limit=50`)).headers.get('content-encoding'), null)
  const q0 = await handler(new Request(`http://127.0.0.1:3202/api/conversations/${ROOT_ID}?limit=50`, { headers: { ...authHdr, 'accept-encoding': 'gzip;q=0, br' } }))
  assert.equal(q0.headers.get('content-encoding'), null)
  await q0.text()

  const sse = await handler(new Request('http://127.0.0.1:3202/api/events', { headers: { ...authHdr, 'accept-encoding': 'gzip' } }))
  assert.equal(sse.headers.get('content-encoding'), null)
  await sse.body?.cancel()

  const head = await handler(new Request(`http://127.0.0.1:3202/api/conversations/${ROOT_ID}`, { method: 'HEAD', headers: { ...authHdr, 'accept-encoding': 'gzip' } }))
  assert.equal(head.headers.get('content-encoding'), null)
  detailFixture = undefined
})

test('input/meta/wait/replaceFromEntryId/abort, queue withdraw/promote, search filters, and path decoding', async () => {
  const { call, check, cases } = client()
  const root = `/api/conversations/${ROOT_ID}`

  // Input + meta + replaceFromEntryId + wait=1
  await check('POST', `${root}/input`, 202, { body: { text: '你好', whenBusy: 'followUp' } })
  assert.deepEqual(submitted.at(-1)?.opts, { whenBusy: 'followUp' })
  await check('POST', `${root}/input`, 202, { body: { text: 'x', meta: { source: 'cron', extra: { nested: [1, 2] } } } })
  assert.deepEqual(submitted.at(-1)?.opts, { meta: { source: 'cron', extra: { nested: [1, 2] } } })
  await check('POST', `${root}/rewrite`, 202, { body: { text: 'rewrite', entryId: 5, expectedStateSeq: conversations.get(ROOT_ID)!.stateChangeSeq } })
  assert.deepEqual(submitted.at(-1)?.opts, { replaceFromEntryId: 5, expectedStateSeq: conversations.get(ROOT_ID)!.stateChangeSeq })
  await check('POST', `${root}/input`, 202, { body: { text: 'plain' } })
  assert.equal('replaceFromEntryId' in (submitted.at(-1)!.opts ?? {}), false)

  for (const badBody of [{ text: 'x', origin: 'alien' }, { text: 'x', whenBusy: 'wait' }, { text: 'x', meta: [1] }, { text: 'x', meta: 'cron' }, { text: 'x', meta: {}, extra: true }, ...[0, -3, 1.5, Number.MAX_SAFE_INTEGER + 1, '5'].map((v) => ({ text: 'x', replaceFromEntryId: v }))]) {
    await check('POST', `${root}/input`, 400, { body: badBody })
  }

  waitForInputResult = { status: 'completed', conversationId: ROOT_ID, submissionId: 10, text: '你好', entryId: 9 }
  const waited = await check<ConversationInputResult>('POST', `${root}/input?wait=1`, 200, { body: { text: '你好' } })
  assert.equal(waited.body.submissionId, 10)
  assert.deepEqual(waitForInputCalls.at(-1), { id: ROOT_ID, submissionId: 10 })
  await check('POST', `${root}/input?wait=yes`, 400, { body: { text: 'x' } })
  waitForInputError = new HelmxError('input_unanswered', 'aborted', 409, { reason: 'aborted' })
  await check('POST', `${root}/input?wait=1`, 409, { body: { text: 'x' } }, 'input_unanswered')
  waitForInputError = undefined
  waitForInputResult = undefined

  // Queued input read: full untruncated text, null once dequeued, 404 for foreign submissions
  const queuedFull = await check<ConversationQueuedInput>('GET', `${root}/queued-input/42`, 200)
  assert.deepEqual([queuedFull.body.submissionId, queuedFull.body.mode, queuedFull.body.input.text.length, queuedFull.body.input.meta], [42, 'steer', 9000, { renderer: 'ext:queued-report' }])
  assert.deepEqual((await call('GET', `${root}/queued-input/43`)).body, null)
  await check('GET', `${root}/queued-input/404`, 404)
  for (const bad of ['0', '-1', 'abc', '1.5', '999999999999999999999999']) await check('GET', `${root}/queued-input/${bad}`, 400)
  await check('GET', '/api/conversations/999/queued-input/42', 404)
  await check('GET', `${root}/queued-input/42/extra`, 404)
  await check('POST', `${root}/queued-input/42`, 404, { body: {} })

  // Queue withdraw/promote + abort
  for (const [path, expected, log] of [[`${root}/withdraw`, 'withdrawn', withdrawn], [`${root}/promote`, 'promoted', promoted]] as const) {
    assert.deepEqual((await call('POST', path, { body: { submissionId: 42 } })).body, { status: expected })
    assert.deepEqual(log.at(-1), { id: ROOT_ID, submissionId: 42 })
    for (const body of [{}, { submissionId: 0 }, { submissionId: 1.5 }, { submissionId: 1, extra: true }]) await check('POST', path, 400, { body })
    assert.equal((await call('POST', path.replace(`/${ROOT_ID}/`, '/88888/'), { body: { submissionId: 1 } })).status, 404)
    await check('POST', `${path}/x`, 404, { body: { submissionId: 1 } })
  }
  await check('POST', `${root}/abort`, 200)
  assert.ok(aborted.includes(ROOT_ID))

  // Path decoding & extra segment 404s
  assert.deepEqual((await call('GET', '/api/plugins/builtin%3Atriggers/config')).body, (await call('GET', '/api/plugins/builtin:triggers/config')).body)
  await check('GET', '/api/plugins/builtin%3Aassistant%zz/config', 400, undefined, 'invalid_path_encoding')
  await cases([
    ['GET', '/api/profiles/a%2Fb', 400],
    ['GET', '/api/auth/status/foo', 404],
    ['POST', '/api/workflows/runs/run-1/abort/extra', 404],
    ['POST', '/api/workflows/run/x/extra/deep', 404],
    ['GET', '/api/artifacts/some-id/content/extra', 404],
  ])

  // Search filters
  searchCalls.length = 0
  await check('GET', '/api/search?q=hello', 200)
  assert.deepEqual(searchCalls.at(-1), { q: 'hello', options: undefined })
  await check('GET', '/api/search?q=hello&profileId=worker&ownedBy=helmx&topLevelOnly=1&limit=25&maxPerConversation=5', 200)
  assert.deepEqual(searchCalls.at(-1), { q: 'hello', options: { profileId: 'worker', ownedBy: 'helmx', topLevelOnly: true, limit: 25, maxPerConversation: 5 } })
  await check('GET', '/api/search?q=hello&topLevelOnly=false&limit=100&maxPerConversation=20', 200)
  assert.deepEqual(searchCalls.at(-1)?.options, { topLevelOnly: false, limit: 100, maxPerConversation: 20 })
  await check('GET', '/api/search?q=hello&maxPerConversation=1', 200)
  for (const conversationIds of [[], [1, 2, 1], Array.from({ length: 500 }, (_, i) => i + 1)]) {
    const params = new URLSearchParams({ q: 'hello', conversationIds: JSON.stringify(conversationIds), offset: '2' })
    await check('GET', `/api/search?${params}`, 200)
    assert.deepEqual(searchCalls.at(-1)?.options, { conversationIds, offset: 2 })
  }
  const beforeBad = searchCalls.length
  for (const raw of ['', '1', '1,2', 'null', '{}', '[0]', '[-1]', '[1.1]', '["1"]', '[9007199254740992]', JSON.stringify(Array(1001).fill(1)), '[]&conversationId=2', '[]&conversationIds=[1]']) {
    await check('GET', `/api/search?q=hello&conversationIds=${raw}`, 400)
  }
  for (const qs of ['q=', 'q=hello&profileId=', 'q=hello&profileId=%20%20', 'q=hello&ownedBy=bot', 'q=hello&topLevelOnly=maybe', 'q=hello&limit=0', 'q=hello&limit=-5', 'q=hello&limit=101', 'q=hello&limit=1.5', 'q=hello&limit=abc', 'q=hello&limit=', 'q=hello&maxPerConversation=0', 'q=hello&maxPerConversation=-2', 'q=hello&maxPerConversation=21', 'q=hello&maxPerConversation=1.5', 'q=hello&maxPerConversation=abc', 'q=hello&maxPerConversation=']) {
    await check('GET', `/api/search?${qs}`, 400)
  }
  assert.equal(searchCalls.length, beforeBad)
})

// ---------------------------------------------------------------------------
// SSE, Profiles, Providers, Credentials, Skills, Models
// ---------------------------------------------------------------------------

test('SSE snapshot, incremental events, disconnect cleanup, and 401 unauthenticated', async () => {
  const { handler } = client()
  assert.equal((await handler(new Request('http://127.0.0.1:3202/api/events'))).status, 401)
  const ctrl = new AbortController()
  const res = await handler(new Request('http://127.0.0.1:3202/api/events', { headers: { authorization: `Bearer ${token}` }, signal: ctrl.signal }))
  assert.equal(res.status, 200)
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  assert.ok(dec.decode((await reader.read()).value).includes('event: snapshot'))
  hub0.publish('conversation.upsert', { type: 'conversation.upsert', conversation: summary(9, 'event conversation') })
  assert.ok(dec.decode((await reader.read()).value).includes('conversation.upsert'))
  const before = hub0.subscriberCount
  ctrl.abort()
  assert.equal(hub0.subscriberCount, before - 1)
})

test('profiles CRUD, events, missing SYSTEM.md, disabled model 409, in-use 409, skills allowlist, and managedByPlugin protection', async () => {
  const { dataDir } = services
  const { call, check, cases } = client()
  const profileEvents: Array<{ profile: Profile; removed?: boolean }> = []
  const off = hub0.subscribe(({ event }) => { if (event.type === 'profile.changed' && 'profile' in event) profileEvents.push(event) })
  try {
    const created = await call<{ memory?: unknown }>('POST', '/api/profiles', { body: { id: 'researcher', name: 'Researcher', system: '# Researcher' } })
    assert.equal(created.status, 201)
    assert.equal(created.body.memory, undefined)
    assert.equal(profileEvents.length, 1)
    assert.equal(profileEvents[0]!.profile.system, undefined)
    assert.ok((await call<{ id: string }[]>('GET', '/api/profiles')).body.some((p) => p.id === 'researcher'))

    const put = await call<Profile>('PUT', '/api/profiles/researcher', { body: { name: 'Senior Researcher', system: '# Updated' } })
    assert.equal(put.body.system, '# Updated')
    assert.equal(profileEvents.length, 2)
    await check('PUT', '/api/profiles/researcher', 400, { body: { memory: '# old' } })
    await check('DELETE', '/api/profiles/researcher', 200)
    await check('GET', '/api/profiles/researcher', 404)
    assert.equal(profileEvents[2]!.removed, true)
  } finally {
    off()
  }

  // Missing SYSTEM.md -> explicit 404
  await profiles.save({ id: 'missing-system', name: 'Missing Body' })
  await rm(join(dataDir, 'profiles', 'missing-system', 'SYSTEM.md'))
  await check('GET', '/api/profiles/missing-system', 404)

  // Disabled model pre-flight 409
  const disabled = client({ models: {
    assertModelEnabled(p, m) {
      if (p === 'faux' && m === 'disabled-model') throw new HelmxError('model_disabled', 'disabled', 409)
    },
  } })
  await disabled.check('POST', '/api/profiles', 409, { body: { id: 'disabled-bind', name: 'x', model: 'faux/disabled-model' } })
  assert.equal(await profiles.get('disabled-bind'), undefined)
  await profiles.save({ id: 'put-target', name: 'existing' })
  await disabled.check('PUT', '/api/profiles/put-target', 409, { body: { name: 'x', model: 'faux/disabled-model' } })
  assert.equal((await disabled.call<Profile>('PUT', '/api/profiles/put-target', { body: { name: 'x', model: 'faux/model' } })).body.model, 'faux/model')

  // Unknown field 400, default assistant protected, bound profile 409
  await check('POST', '/api/profiles', 400, { body: { id: 'ops', runtime: { kind: 'herdr' } } })
  assert.ok([403, 409].includes((await call('DELETE', '/api/profiles/assistant')).status))
  await profiles.save({ id: 'bound-profile', name: 'in use' })
  const boundConv = await call<ConversationSummary>('POST', '/api/conversations', { body: { title: 'bound', profileId: 'bound-profile' } })
  await check('DELETE', '/api/profiles/bound-profile', 409, undefined, 'profile_in_use')
  conversations.get(boundConv.body.id)!.profileId = 'assistant'
  await check('DELETE', '/api/profiles/bound-profile', 200)
  conversations.delete(boundConv.body.id)

  // Skills allowlist 3-state round-trip
  const sk = await call<Profile>('POST', '/api/profiles', { body: { id: 'skills-profile', name: 'sk', skills: ['helmx-cli', 'future-skill', 'helmx-cli'] } })
  assert.deepEqual(sk.body.skills, ['helmx-cli', 'future-skill'])
  assert.deepEqual((await call<Profile>('PUT', '/api/profiles/skills-profile', { body: { name: 'sk', skills: [] } })).body.skills, [])
  assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'profiles', 'skills-profile', 'profile.json'), 'utf8')).skills, [])
  assert.equal((await call<Profile>('PUT', '/api/profiles/skills-profile', { body: { name: 'sk' } })).body.skills, undefined)
  await check('POST', '/api/profiles', 400, { body: { id: 'bad-sk', skills: ['../profiles/assistant'] } })
  await check('PUT', '/api/profiles/skills-profile', 400, { body: { skills: 'helmx-cli' } })

  // managedByPlugin hosting protection
  await profiles.save({ id: 'hub-managed', name: 'managed', managedByPlugin: 'builtin:superagent' })
  const managed = '/api/profiles/hub-managed'
  await cases([
    ['DELETE', managed, 403, undefined, 'profile_managed_by_plugin'],
    ['PUT', managed, 403, { name: 'renamed' }, 'profile_managed_by_plugin'],
    ['PUT', managed, 403, { name: 'renamed', managedByPlugin: 'builtin:other' }, 'profile_managed_by_plugin'],
    ['PUT', managed, 200, { name: 'kept', managedByPlugin: 'builtin:superagent' }],
    ['POST', '/api/profiles', 403, { id: 'fake-managed', managedByPlugin: 'builtin:superagent' }, 'profile_managed_by_plugin'],
    ['POST', '/api/profiles', 403, { id: 'hub-managed', name: 'overwrite' }, 'profile_managed_by_plugin'],
  ])
  await profiles.save({ id: 'ordinary', name: 'ord' })
  await check('PUT', '/api/profiles/ordinary', 403, { body: { name: 'spoof', managedByPlugin: 'builtin:superagent' } })
  for (const bad of [{ managedByPlugin: '' }, { managedByPlugin: '  ' }, { managedByPlugin: 42 }, { humanSelectable: 'false' }]) {
    await check('POST', '/api/profiles', 400, { body: { id: 'bad-meta', ...bad } })
  }
})

test('providers, credentials, skills, and models endpoints (incl. single-pass redaction, default partial update & refresh)', async () => {
  const { dataDir, stash } = services
  const { call, check } = client()

  // Providers
  const arr = [{ id: 'groq', protocol: 'openai', baseUrl: 'https://api.groq.com/v1', models: ['llama-3.3-70b'], enabled: true }]
  await check('PUT', '/api/providers', 200, { body: { providers: arr } })
  assert.equal((await call<{ id: string }[]>('GET', '/api/providers')).body[0]!.id, 'groq')
  for (const bad of [arr, { providers: [{ id: 'x', protocol: 'grpc', baseUrl: 'ftp://x', models: [], enabled: true }] }, 'nope']) {
    await check('PUT', '/api/providers', 400, { body: bad })
  }

  // Credentials (zero plaintext)
  await check('PUT', '/api/credentials/groq', 200, { body: { value: 'sk-super-secret' } })
  const creds = await call('GET', '/api/credentials')
  assert.deepEqual(creds.body, [{ id: 'groq', configured: true }])
  assert.ok(!creds.text.includes('sk-super-secret'))
  await check('DELETE', '/api/credentials/groq', 200)
  assert.deepEqual((await call('GET', '/api/credentials')).body, [])

  // Skills list/read/traversal
  const skillDir = join(dataDir, 'skills', 'demo-skill')
  await mkdir(join(skillDir, 'references'), { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: demo\n---\n# Demo\n')
  await writeFile(join(skillDir, 'references', 'guide.md'), '# Guide\ncontent')
  assert.ok((await call<{ id: string }[]>('GET', '/api/skills')).body.some((s) => s.id === 'demo-skill'))
  assert.ok((await call<{ text: string }>('GET', '/api/skills/demo-skill')).body.text.includes('# Demo'))
  assert.ok((await call<{ text: string }>('GET', '/api/skills/demo-skill?path=references/guide.md')).body.text.includes('# Guide'))
  assert.equal((await call<ApiErrorBody>('GET', '/api/skills/demo-skill?path=../../../etc/passwd')).body.error.code, 'path_traversal')

  // Models catalog, providers single-pass redaction, default partial update & refresh
  assert.ok(Array.isArray((await call<{ models: unknown }>('GET', '/api/models')).body.models))
  assert.equal((await call<{ id: string }[]>('GET', '/api/models/providers')).body[0]!.id, 'faux')
  await check('GET', '/api/models/providers/extra', 404)

  stash.addRedaction('lead[REDACTED]')
  stash.addRedaction('synthetic-secret')
  const redKernel = makeKernel({ models: { listModelProviders: () => [{ id: 'p', name: 'leadsynthetic-secret', modelCount: 0, authMethods: [] }] } })
  assert.equal((await callHubHandler<{ name: string }[]>(createHubHandler(redKernel), 'GET', '/api/models/providers', { token })).body[0]!.name, 'lead[REDACTED]')

  const { models } = createMockRoutesKernel().ports
  const model = client({ models })
  for (const body of [{ thinkingLevel: 'high' }, { model: '' }, { compactionModel: 'faux/compact', compactionThinkingLevel: 'low' }]) {
    await model.check('PUT', '/api/models/default', 200, { body })
  }
  for (const bad of [{}, { model: null }, { compactionModel: 123 }, { compactionThinkingLevel: false }, { thinkingLevel: 3 }, { other: 'high' }]) {
    await model.check('PUT', '/api/models/default', 400, { body: bad })
  }
  assert.equal(models.setDefaultModel.mock.calls.length, 3)

  for (const opts of [{ raw: '' }, { body: {} }, { body: { provider: 'magpie' } }, { body: { providers: ['magpie', 'radius'], force: false } }]) {
    await model.check('POST', '/api/models/refresh', 200, opts)
  }
  assert.deepEqual(models.refreshModels.mock.calls.map(args => args[0]), [{}, {}, { providers: ['magpie'] }, { providers: ['magpie', 'radius'], force: false }])
  for (const opts of [{ body: { provider: 42 } }, { body: { force: 'yes' } }, { body: { unknown: 1 } }, { raw: '{oops' }]) {
    await model.check('POST', '/api/models/refresh', 400, opts)
  }
})

// ---------------------------------------------------------------------------
// Artifacts, Plugins, Actions, Redaction, Bounds & Real Listener
// ---------------------------------------------------------------------------

test('artifacts: list/content, UTF-8 disposition, raw binary, forged metadata/symlink/kind/perm guards', async () => {
  const { dataDir, artifacts, stash } = services
  const { handler, call, check } = client()
  const noteSrc = join(dataDir, 'note.md')
  await writeFile(noteSrc, '# artifact\ncontent')
  const meta = await artifacts.register(ROOT_ID, noteSrc, { name: 'note.md' })
  assert.ok((await call<{ id: string }[]>('GET', `/api/conversations/${ROOT_ID}/artifacts`)).body.some((a) => a.id === meta.id))
  const content = await call('GET', `/api/artifacts/${meta.id}/content?inline=1`)
  assert.equal(content.headers.get('content-type'), 'text/markdown')
  assert.equal(content.headers.get('cache-control'), 'private, no-store')
  assert.equal(content.headers.get('content-disposition'), 'inline; filename="note.md"; filename*=UTF-8\'\'note.md')
  await check('GET', '/api/artifacts/no-such-id/content', 404)

  const html = await artifacts.writeUploaded(ROOT_ID, { name: 'demo.html', mimeType: 'text/html', bytes: new TextEncoder().encode('<script>run()</script>') })
  const rawPage = await call('GET', `/api/artifacts/${html.id}/content?inline=1`)
  assert.match(rawPage.headers.get('content-security-policy') ?? '', /^sandbox; default-src 'none'/)
  assert.equal(rawPage.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(rawPage.text, '<script>run()</script>')

  // Non-ASCII filename
  const zh = await artifacts.writeUploaded(1, { name: '验收说明.md', mimeType: 'text/markdown', bytes: new TextEncoder().encode('# 中文文件') })
  for (const suffix of ['', '?inline=1']) {
    const r = await call('GET', `/api/artifacts/${zh.id}/content${suffix}`)
    assert.match(r.headers.get('content-disposition') ?? '', /filename\*=UTF-8''%E9/)
    assert.equal(r.text, '# 中文文件')
  }

  // Raw binary byte-for-byte
  const raw = new Uint8Array([0xff, 0xfe, 0x00, 0x81, 0xff, 0xfe, 0x00, 0x81])
  const binSrc = join(dataDir, 'blob.bin')
  await writeFile(binSrc, raw)
  const binMeta = await artifacts.register(ROOT_ID, binSrc, { name: 'blob.bin' })
  const direct = await handler(new Request(`http://127.0.0.1:3202/api/artifacts/${binMeta.id}/content`, { headers: { authorization: `Bearer ${token}` } }))
  assert.equal(direct.headers.get('content-length'), '8')
  assert.deepEqual([...new Uint8Array(await direct.arrayBuffer())], [...raw])

  // Forged metadata / symlink escape / invalid kind
  await new CredentialService(dataDir).set('x', 'leak-me')
  const credentialFixture = JSON.parse(await readFile(join(dataDir, 'credentials.json'), 'utf8'))
  await writeFile(join(dataDir, 'escape-secret.txt'), 'TOP-SECRET')
  const symSecret = join(dataDir, 'symlink-secret.txt')
  await writeFile(symSecret, 'SYMLINK-SECRET')
  await symlink(symSecret, join(await artifacts.ensureConversationDir(ROOT_ID), 'link.txt'))
  const outsideDir = join(dataDir, 'outside')
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(outsideDir, 'loot.txt'), 'CONV-SYMLINK-SECRET')
  await rm(join(dataDir, 'artifacts', '777777'), { force: true }).catch(() => {})
  await symlink(outsideDir, join(dataDir, 'artifacts', '777777'))

  const evilRepo = new InMemoryArtifactRepository()
  const evilArts = new ArtifactService(dataDir, evilRepo, stash)
  const valid = await evilArts.writeUploaded(ROOT_ID, { name: 'ok.txt', bytes: new TextEncoder().encode('OK') })
  const seg = valid.path.split('/')[2]!
  const evilCases = [
    { id: 'e1', conv: ROOT_ID, path: 'credentials.json', code: 'artifact_metadata_illegal', secret: credentialFixture.providers.x.value, kind: 'registered' },
    { id: 'e2', conv: ROOT_ID, path: 'artifacts/1/../../escape-secret.txt', code: 'artifact_metadata_illegal', secret: 'TOP-SECRET', kind: 'registered' },
    { id: 'e3', conv: ROOT_ID, path: `artifacts/${ROOT_ID}/link.txt`, code: 'artifact_path_illegal', secret: 'SYMLINK-SECRET', kind: 'registered' },
    { id: 'e4', conv: 777777, path: 'artifacts/777777/loot.txt', code: 'artifact_path_illegal', secret: 'CONV-SYMLINK-SECRET', kind: 'registered' },
    { id: 'e5', conv: ROOT_ID, path: `artifacts/${ROOT_ID}/${seg}`, code: 'artifact_metadata_illegal', secret: 'NEVER', kind: 'bogus' },
    { id: 'e6', conv: ROOT_ID, path: `artifacts/${ROOT_ID}/${seg}`, code: 'artifact_metadata_illegal', secret: 'NEVER', kind: undefined },
  ]
  const evil = client({ artifacts: evilArts })
  for (const c of evilCases) {
    evilRepo.put({ id: c.id, conversationId: c.conv, kind: c.kind as never, name: c.id, path: c.path, mimeType: 'text/plain', size: 1, createdAt: Date.now() })
    const r = await evil.call<ApiErrorBody>('GET', `/api/artifacts/${c.id}/content`)
    assert.equal(r.status, 500, c.id)
    assert.equal(r.body.error.code, c.code, c.id)
    assert.ok(!r.text.includes(c.secret))
  }

  // Permission / non-ENOENT error stays 500 (never disguised as missing)
  const permSrc = join(dataDir, 'perm.md')
  await writeFile(permSrc, 'perm')
  const permMeta = await evilArts.register(ROOT_ID, permSrc, { name: 'perm.md' })
  const target = join(dataDir, 'artifacts', String(ROOT_ID), permMeta.path.split('/')[2]!)
  if (process.platform === 'win32') {
    await rm(target); await mkdir(target)
    try {
      const r = await evil.call<ApiErrorBody>('GET', `/api/artifacts/${permMeta.id}/content`)
      assert.equal(r.status, 500)
      assert.equal(r.body.error.code, 'artifact_path_illegal')
    } finally { await rm(target, { recursive: true, force: true }) }
  } else {
    await chmod(target, 0o000)
    const r = await evil.call<ApiErrorBody>('GET', `/api/artifacts/${permMeta.id}/content`)
    if (process.getuid?.() === 0) assert.equal(r.status, 200)
    else { assert.equal(r.status, 500); assert.equal(r.body.error.code, 'internal_error') }
    await chmod(target, 0o644)
  }
})

test('real PluginHost routes, manifest, docs, actions (null/undefined/visibility), redaction, productRoutes, and bounds', async () => {
  const { stash } = services
  const { handler, call, check } = client()
  privateHandlerCalls = []

  // Public/private/encoded plugin routes + X-Helmx-Plugin-Route 401 header
  const pub = await call<{ got: string }>('POST', '/api/plugins/builtin:triggers/routes/webhook/hook-1', { auth: false, body: {} })
  assert.equal(pub.body.got, '/api/plugins/builtin:triggers/routes/webhook/hook-1')
  assert.equal((await call<{ got: string }>('POST', '/api/plugins/builtin%3Atriggers/routes/webhook/hook-2', { auth: false, body: {} })).body.got, '/api/plugins/builtin%3Atriggers/routes/webhook/hook-2')
  assert.equal((await handler(new Request('http://localhost/api/plugins/builtin:triggers/routes/webhook/raw', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'raw' }))).status, 200)
  await check('GET', '/api/plugins/builtin:triggers/routes/status', 401, { auth: false })
  assert.equal(privateHandlerCalls.length, 0)
  assert.deepEqual((await call('GET', '/api/plugins/builtin:triggers/routes/status')).body, { ok: true })
  await check('GET', '/api/plugins/builtin:triggers/routes/nothing', 404)
  await check('POST', '/api/plugins/builtin:triggers/routes/webhook/hook-1/extra', 401, { auth: false, body: {} })
  await check('POST', '/api/plugins/builtin:triggers/routes/webhook/hook-1/extra', 404, { body: {} })

  const hub401 = await call('GET', '/api/plugins/builtin:triggers/routes/status', { auth: false, origin: 'http://localhost:3201' })
  assert.equal(hub401.headers.get('x-helmx-plugin-route'), null)
  const plugin401 = await check('GET', '/api/plugins/builtin:triggers/routes/status?probe=plugin-401', 401, { origin: 'http://localhost:3201' })
  assert.equal(plugin401.headers.get('x-helmx-plugin-route'), '1')
  assert.ok((plugin401.headers.get('access-control-expose-headers') ?? '').toLowerCase().includes('x-helmx-plugin-route'))

  // Plugins list, config {values}, manifest, docs
  assert.ok((await call<{ id: string }[]>('GET', '/api/plugins')).body.some((p) => p.id === 'builtin:triggers'))
  const cfgSet = await call<ApiErrorBody>('PUT', '/api/plugins/builtin:triggers/config', { body: { values: { retries: 3 } } })
  assert.ok(cfgSet.status === 200 || (cfgSet.status === 501 && cfgSet.body.error.code === 'config_store_unavailable'))
  await check('PUT', '/api/plugins/builtin:triggers/config', 400, { body: { retries: 3 } })

  const man = (await call('GET', '/api/plugins/builtin%3Atriggers/manifest')).body as PluginManifestProjection
  assert.deepEqual(man.actions.map((a) => a.id), ['echo'])
  assert.equal(man.routes.length, 2)
  await check('GET', '/api/plugins/builtin:triggers/manifest', 401, { auth: false })
  await check('GET', '/api/plugins/builtin:missing/manifest', 404)
  await check('POST', '/api/plugins/builtin:triggers/manifest', 405, { body: {} })
  await check('GET', '/api/plugins/builtin:triggers/manifest/extra', 404)

  assert.deepEqual((await call('GET', '/api/plugins/builtin:statusboard/docs/board')).body, { pluginId: 'builtin:statusboard', name: 'board', value: { count: 42 } })
  for (const p of ['/api/plugins/builtin:statusboard/docs/secret-board', '/api/plugins/builtin:statusboard/docs/nope', '/api/plugins/builtin:ghost/docs/board', '/api/plugins/builtin:statusboard/docs/board/extra']) {
    await check('GET', p, 404)
  }
  await check('GET', '/api/plugins/builtin:statusboard/docs/board', 401, { auth: false })
  await check('GET', '/api/plugins/builtin:statusboard/docs/.hidden', 400)

  // Actions: raw null, undefined 500, visibility enforcement
  await pluginHost.register({
    id: 'builtin:nullish', name: 'nullish',
    definePlugin(ctx) {
      ctx.action({ id: 'get-null', description: 'null', inputSchema: { type: 'object' }, outputSchema: { type: 'null' }, handler: () => null })
      ctx.action({ id: 'get-undefined', description: 'undef', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => undefined })
    },
  })
  const nul = await check('POST', '/api/actions/builtin:nullish/get-null', 200, { body: { input: {} } }); assert.equal(nul.text, 'null')
  const undef = await check<ApiErrorBody>('POST', '/api/actions/builtin:nullish/get-undefined', 500, { body: { input: {} } }); assert.ok(['invalid_output', 'invalid_plugin_output'].includes(undef.body.error.code))
  assert.deepEqual((await call('POST', '/api/actions/builtin:triggers/echo', { body: { input: { text: 'hi' } } })).body, { echoed: 'hi' })

  await pluginHost.register({
    id: 'builtin:vischeck', name: 'vischeck',
    definePlugin(ctx) {
      const okSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
      ctx.action({ id: 'pub', description: 'pub', inputSchema: { type: 'object' }, outputSchema: okSchema, handler: () => ({ ok: true }) })
      ctx.action({ id: 'ui-only', description: 'ui', visibility: 'ui', inputSchema: { type: 'object' }, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, caller: { type: ['string', 'null'] } }, required: ['ok', 'caller'] }, handler: (_i, c) => ({ ok: true, caller: c.callerPluginId ?? null }) })
      ctx.action({ id: 'internal-only', description: 'int', visibility: 'internal', inputSchema: { type: 'object' }, outputSchema: okSchema, handler: () => ({ ok: true }) })
    },
  })
  const visListed = ((await call('GET', '/api/actions')).body as Array<{ pluginId: string; id: string; visibility?: string }>).filter((a) => a.pluginId === 'builtin:vischeck')
  assert.deepEqual(visListed.map((a) => [a.id, a.visibility]), [['pub', 'public'], ['ui-only', 'ui']])
  assert.deepEqual((await call('POST', '/api/actions/builtin%3Avischeck/ui-only', { body: { input: {} } })).body, { ok: true, caller: null })
  assert.equal((await call<ApiErrorBody>('POST', '/api/actions/builtin%3Avischeck/internal-only', { body: { input: {} } })).body.error.code, 'action_visibility_forbidden')

  // Outbound JSON recursive redaction & error.details redaction & FileNotFoundError -> 404
  const tricky = 'sk-"quoted"\nline-break\ttab'
  const errSec = 'err-detail-secret-123'
  stash.addRedaction(tricky); stash.addRedaction(errSec)
  const kRed = makeKernel()
  ;(kRed.conversations as { search: unknown }).search = async (q: string) => {
    if (q === 'err') throw new HelmxError('search_failed', 'failed', 500, { trace: errSec })
    return { hits: [{ snippet: `p ${tricky} [REDACTED]` }, { nested: { list: [tricky, { deep: tricky }] } }], hasMore: false }
  }
  const hRed = createHubHandler(kRed)
  const redRes = await callHubHandler(hRed, 'GET', '/api/search?q=leak', { token })
  assert.ok(!redRes.text.includes('sk-"quoted"') && redRes.text.includes('[REDACTED]'))
  const errRes = await callHubHandler(hRed, 'GET', '/api/search?q=err', { token })
  assert.equal(errRes.status, 500); assert.ok(!errRes.text.includes(errSec))

  const fnfKernel = makeKernel({ plugins: { getConfig: () => { throw new FileNotFoundError('config.json') } } })
  assert.equal((await callHubHandler(createHubHandler(fnfKernel), 'GET', '/api/plugins/builtin:triggers/config', { token })).status, 404)

  // productRoutes + jsonOk shared-DAG redaction
  const seen: string[] = []
  const sharedLeaf = { label: 'shared-ok', omitted: undefined }
  const prodH = createHubHandler({
    kernel: makeKernel(),
    productRoutes: async (req, ctx) => {
      const p = new URL(req.url).pathname
      seen.push(p)
      if (p === '/api/product/hello') return Response.json({ ok: true, authKind: ctx?.authKind, hasRed: typeof ctx?.redactor === 'function' })
      if (p === '/api/product/shared-dag') {
        const { jsonOk, makeJsonRedactor } = await import('../src/http-utils.js')
        return jsonOk(makeJsonRedactor((s) => stash.redact(s)), { left: sharedLeaf, right: sharedLeaf })
      }
      return undefined
    },
  })
  const product = (method: Method, path: string, opts?: CallHubOptions) => callHubHandler(prodH, method, path, { token, ...opts })
  assert.equal((await product('GET', '/api/product/hello', { auth: false })).status, 401)
  assert.deepEqual((await product('GET', '/api/product/hello')).body, { ok: true, authKind: 'user', hasRed: true })
  assert.deepEqual((await product('GET', '/api/product/shared-dag')).body, { left: { label: 'shared-ok' }, right: { label: 'shared-ok' } })
  assert.equal((await product('GET', '/api/conversations')).status, 200)
  assert.deepEqual(seen, ['/api/product/hello', '/api/product/shared-dag', '/api/conversations'])
})

it.each([
  { label: 'invalid JSON', method: 'POST', path: '/api/auth/login', opts: { auth: false, raw: '{not-json' }, status: 400, code: 'invalid_json' },
  { label: 'body > 1MiB', method: 'POST', path: `/api/conversations/${ROOT_ID}/input`, opts: { body: { text: 'x'.repeat(1024 * 1024 + 100) } }, status: 413, code: 'body_too_large' },
  { label: 'unknown route', method: 'GET', path: '/api/no-such-thing', opts: {}, status: 404, code: 'not_found' },
  { label: 'unsupported method', method: 'PUT', path: '/api/conversations', opts: {}, status: 405, code: undefined },
  { label: 'non-/api prefix', method: 'GET', path: '/favicon.ico', opts: {}, status: 404, code: undefined },
] as const)('request bounds & routing errors: $label -> $status', async ({ method, path, opts, status, code }) => {
  await client().check(method, path, status, opts, code)
})

test('POST /api/env/exec stream=true: isolates stdout/stderr redactors & preserves tail stream attribution', async () => {
  const localStash = new SecretStash()
  localStash.addRedaction('sk-OUTSECRET-12345')
  localStash.addRedaction('sk-ERRSECRET-67890')
  localStash.addRedaction('sk-CROSS-BOUNDARY')

  const runExec = async (chunks: Array<{ stream: 'stdout' | 'stderr'; text: string }>) => {
    const h = createHubHandler(makeKernel({
      stash: localStash,
      nodes: { async execEnv(_req, onChunk) {
        for (const chunk of chunks) onChunk?.(chunk)
        return { ok: true, exitCode: 0, output: '', timedOut: false }
      } },
    }))
    const res = await h(hubRequest('POST', '/api/env/exec', { token, body: { command: 'echo test', stream: true } }))
    assert.equal(res.status, 200)
    return (await res.text()).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
  }

  const f1 = await runExec([
    { stream: 'stdout', text: 'out:sk-OUTSEC' }, { stream: 'stderr', text: 'err:sk-ERRSEC' },
    { stream: 'stdout', text: 'RET-12345|tail:sk-CROSS-' }, { stream: 'stderr', text: 'RET-67890|BOUNDARY' },
  ])
  assert.equal(f1.filter((f) => f.type === 'output' && f.stream === 'stdout').map((f) => f.text).join(''), 'out:[REDACTED]|tail:sk-CROSS-')
  assert.equal(f1.filter((f) => f.type === 'output' && f.stream === 'stderr').map((f) => f.text).join(''), 'err:[REDACTED]|BOUNDARY')
  assert.equal(f1.at(-1)?.type, 'exit')

  const f2 = await runExec([{ stream: 'stderr', text: 'sk-OUTSEC' }])
  assert.deepEqual(f2.filter((f) => f.type === 'output'), [{ type: 'output', stream: 'stderr', text: 'sk-OUTSEC' }])
  assert.equal(f2.at(-1)?.type, 'exit')
})

test.each([4096, undefined])('POST /api/env/exec stops a producer at the unread limit with maxPendingBytes=%s', async (maxPendingBytes) => {
  const limit = maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES
  const chunk = 'x'.repeat(limit / 4)
  let produced = 0
  let aborted = false
  const handler = createHubHandler({
    kernel: makeKernel({ nodes: { async execEnv(_req, output, signal) {
      assert.ok(signal && output)
      for (; produced < 32 && !signal.aborted; produced++) output({ stream: 'stdout', text: chunk })
      aborted = signal.aborted
      return { ok: false, exitCode: null, timedOut: false, output: '' }
    } } }),
    sse: { maxPendingBytes },
  })
  const res = await handler(hubRequest('POST', '/api/env/exec', { baseUrl: 'http://localhost', token, body: { command: 'test', stream: true } }))
  const body = await res.text()
  assert.equal(produced, 4)
  assert.ok(aborted)
  assert.ok(Buffer.byteLength(body) <= limit)
  assert.deepEqual(JSON.parse(body.trim().split('\n').at(-1)!).error.code, 'stream_backpressure')
})

test('startHub: real HTTP/SSE/action/setHubUrl, error log redaction, and closeIngress 503 sealing', async () => {
  // 1. Real listener: HTTP, encoded pluginId action, SSE listener cleanup, setHubUrl
  setHubUrlCalls.length = 0
  const hub = await startHub({ kernel: makeKernel(), port: 0 })
  try {
    assert.ok(hub.url.startsWith('http://127.0.0.1:') && setHubUrlCalls[0] === hub.url)
    assert.equal((await fetch(`${hub.url}/api/conversations`)).status, 401)
    assert.equal((await fetch(`${hub.url}/api/conversations`, { headers: { authorization: `Bearer ${token}` } })).status, 200)
    const act = await fetch(`${hub.url}/api/actions/builtin%3Atriggers/echo`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ input: { text: 'real-http' } }),
    })
    assert.deepEqual(await act.json(), { echoed: 'real-http' })
    const sse = await fetch(`${hub.url}/api/events`, { headers: { authorization: `Bearer ${token}` } })
    assert.ok(new TextDecoder().decode((await sse.body!.getReader().read()).value).includes('snapshot'))
    const before = hub0.subscriberCount
    const t0 = Date.now()
    await hub.close()
    assert.ok(Date.now() - t0 < 5_000)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(hub0.subscriberCount, before - 1)
  } finally {
    await hub.close().catch(() => {})
  }
  // Tolerates missing setHubUrl
  const bare = makeKernel()
  delete (bare as { setHubUrl?: unknown }).setHubUrl
  await (await startHub({ kernel: bare, port: 0 })).close()

  // 2. Redacts secrets before console.error
  const localStash = new SecretStash()
  localStash.addRedaction('sk-NODE-ADAPTER-LEAK-42')
  const logged: string[] = []
  const origErr = console.error
  console.error = (...a: unknown[]) => logged.push(a.map(String).join(' '))
  const errHub = await startHub({ kernel: makeKernel({ stash: localStash }), port: 0, productRoutes: () => { throw new Error('boom sk-NODE-ADAPTER-LEAK-42') } })
  try {
    assert.equal((await fetch(`${errHub.url}/api/product/explode`, { headers: { authorization: `Bearer ${token}` } })).status, 500)
    assert.ok(logged.some((l) => l.includes('[REDACTED]')) && logged.every((l) => !l.includes('sk-NODE-ADAPTER-LEAK-42')))
  } finally {
    console.error = origErr
    await errHub.close()
  }

  // 3. closeIngress seals HTTP/SSE with 503 hub_closing while keeping nodeGateways open until hub.close()
  const gwEvents: string[] = []
  const entered = deferred<void>()
  let releaseInflight: (() => void) | undefined
  let inflightAborted = false
  const sealHub = await startHub({
    kernel: makeKernel({ nodeControl: { attach: () => ({ close: async () => { gwEvents.push('nodeGateways.close') } }) } }),
    port: 0,
    productRoutes: async (req) => {
      if (new URL(req.url).pathname !== '/api/product/hold') return undefined
      return new Promise<Response>((resolve) => {
        req.signal.addEventListener('abort', () => { inflightAborted = true; resolve(new Response('aborted', { status: 499 })) }, { once: true })
        releaseInflight = () => resolve(new Response('ok', { status: 200 }))
        entered.resolve()
      })
    },
  })
  try {
    const held = fetch(`${sealHub.url}/api/product/hold`, { headers: { authorization: `Bearer ${token}` } }).catch(() => undefined)
    await entered.promise
    await sealHub.closeIngress()
    await sealHub.closeIngress()
    assert.equal(inflightAborted, true)
    assert.deepEqual(gwEvents, [])
    const rej = await fetch(`${sealHub.url}/api/auth/status`)
    await expectHttpError(rej, 503, 'hub_closing')
    await held
    releaseInflight?.()
    await sealHub.close()
    await sealHub.close()
    assert.deepEqual(gwEvents, ['nodeGateways.close'])
  } finally {
    await sealHub.close()
  }
})
