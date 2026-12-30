import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, vi } from 'vitest'
import { atomicWriteFileSync } from '@helmx/env-io'
import { PluginHost, SessionDocEventHub } from '@helmx/kernel'
import { createPluginHostBackendFixture, MemoryDocStore, MemorySessionDocStore } from '@helmx/kernel/testing'
import { ResourceAccessService, type ResourceAccessPolicy } from '@helmx/platform'
import { conversationResource, type ConversationFileWatchFrame } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { useTempDir as createTestDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import { createHubHandler } from '../src/index.js'
import {
  createHttpServices, createHttpTestKernel, expectHttpError, hubRequest, isHelmxErr, makeEventHub, makeSummary,
  readSseBlock, type HttpTestPorts,
} from './helpers/mock-kernel.js'

const forbidden = isHelmxErr('resource_forbidden', 403)
const hubScope = { provider: 'core:hub', kind: 'hub', id: 'local' }

async function fixture(t: CleanupRegistrar) {
  const dataDir = createTestDir(t, 'helmx-http-access-')
  const services = createHttpServices(dataDir)
  const process = services.processTokens.createProcessToken()
  const token = process.tokenForScope({ nodeId: 'local', conversationId: 7 })
  const { hub, snapshotValue } = makeEventHub({ bootId: 'test' })
  const sessionDocEvents = new SessionDocEventHub()
  const plugins = new PluginHost({
    dataDir, docs: new MemoryDocStore(), sessionDocs: new MemorySessionDocStore(),
    host: {
      ...createPluginHostBackendFixture(), resourceAccess: new ResourceAccessService(dataDir),
      getConversation: id => makeSummary(id), emitEvent() {},
    },
  })
  t.onTestFinished(async () => { process.dispose(); hub.close(); sessionDocEvents.close(); await plugins.dispose() })
  await plugins.register({ id: 'test:access', definePlugin(ctx) {
    ctx.sessionDoc('progress', { text: 'private' }, { public: true })
  } })
  const bind = (ports: HttpTestPorts = {}) => createHubHandler(createHttpTestKernel({
    ...services, plugins, events: hub, sessionDocEvents, auth: { verifyToken: async value => value === 'owner' }, ...ports,
  }))
  const grant = (grants: ResourceAccessPolicy['subjects'][number]['grants'], id = 'agent:7') => {
    const policy: ResourceAccessPolicy = { version: 1, groups: [], subjects: [{ id, groups: [], grants }] }
    atomicWriteFileSync(join(dataDir, 'resource-access', 'policy.json'), JSON.stringify(policy))
  }
  const deny = (id: number, subject?: string) => grant([
    { scope: hubScope, role: 'Admin' }, { scope: conversationResource(id), role: 'None' },
  ], subject)
  const get = (path: string, bearer = token) => hubRequest('GET', `/api/${path}`, { token: bearer })
  return { bind, get, grant, deny, hub, snapshotValue, sessionDocEvents, plugins, process, token, ...services }
}

test('HTTP derives the caller from verified credentials, including the scoped action ceiling', async t => {
  const { bind, deny, get, plugins, process, processTokens } = await fixture(t)
  const detail = vi.fn(async (id: number) => ({ ...makeSummary(id), entries: [] }))
  const handle = bind({ conversations: { getConversationDetail: detail } })
  deny(2)
  const request = get('conversations/2')
  request.headers.set('x-helmx-caller-principal', 'user:owner')
  request.headers.set('x-helmx-conversation-id', '2')
  await expectHttpError(await handle(request), 403, 'resource_forbidden')
  await expectHttpError(await handle(get('conversations/2', process.token)), 403, 'resource_forbidden')
  assert.equal(detail.mock.calls.length, 0)
  assert.equal((await handle(get('conversations/2', 'owner'))).status, 200)
  const scope = { nodeId: 'local', conversationId: 7, principal: 'plugin:test:access', allowActions: ['test:access.read'] }
  const grant = processTokens.createScopedProcessToken(scope)
  const invocation = vi.spyOn(plugins, 'withInvocation')
  try {
    await expectHttpError(await handle(get('conversations/2', grant.token)), 403, 'process_token_action_forbidden')
    assert.equal(invocation.mock.calls.length, 0)
    assert.equal((await handle(get('actions', grant.token))).status, 200)
    assert.deepEqual(invocation.mock.calls[0]?.slice(0, 2), [{
      surface: 'http', authKind: 'process', callerPrincipal: scope.principal, allowActions: scope.allowActions,
    }, 7])
  } finally { grant.dispose() }
})

test('reads recheck the resolved conversation after I/O and refuse a mixed page without exposing a partial result', async t => {
  const { bind, get, deny, artifacts } = await fixture(t)
  const bytes = new TextEncoder().encode('sensitive')
  const artifact = await artifacts.writeUploaded(3, { name: 'private.txt', bytes })
  const read = vi.spyOn(artifacts, 'readBufferForMetadata').mockImplementation(async () => { deny(3); return bytes })
  const handle = bind({ conversations: {
    async getConversationDetail(id) { deny(id); return { ...makeSummary(id), entries: [] } },
    async readConversationFile(id) {
      deny(id)
      return { name: 'secret', mimeType: 'text/plain', bytes, resolvedPath: '/secret', insideCwd: true }
    },
    listConversationPage: () => ({ conversations: [makeSummary(1), makeSummary(3)] }),
    search: async () => ({ hits: [{ conversationId: 3, snippet: 'sensitive' }], hasMore: false }),
  } })
  for (const path of ['conversations/2', 'conversations/4/files/content?path=file&inline=1',
    `artifacts/${artifact.id}/content?inline=1&conversationId=1`, `artifacts/${artifact.id}/content`, 'conversations', 'search?q=x']) {
    const response = await handle(get(path))
    assert.equal(response.headers.get('content-disposition'), null)
    await expectHttpError(response, 403, 'resource_forbidden', path)
  }
  assert.equal(read.mock.calls.length, 1)
})

test('a point grant cannot open global SSE or read aggregate counts even when no rows are projected', async t => {
  const { bind, get, grant, token, hub } = await fixture(t)
  grant([{ scope: conversationResource(2), role: 'Viewer' }])
  const handle = bind({ conversations: { getConversation: id => makeSummary(id) } })
  assert.equal((await handle(get('conversations/2?view=summary'))).status, 200)
  await expectHttpError(await handle(get('events')), 403, 'resource_forbidden')
  assert.equal(hub.subscriberCount, 0)
  await expectHttpError(await handle(hubRequest('POST', '/api/conversations/query', {
    token, body: { groupsOnly: true },
  })), 403, 'resource_forbidden')
})

test('list, grep and search reject explicit targets before loading and query checks selected row IDs', async t => {
  const { bind, get, token, deny } = await fixture(t)
  deny(2)
  const unexpected = () => assert.fail('read started without access')
  const handle = bind({
    conversations: { listConversationPage: unexpected, grepConversation: unexpected, search: unexpected },
    queryConversationTrees: async () => ({
      bootId: 'test', seq: 0, rowsRevision: 'test', groups: [], coverage: { activity: 'native', unavailableDirectories: [] },
      counts: { all: 1, needs_attention: 0, running: 0, unread_done: 0, idle: 1, archived: 0 },
      page: { groupKey: 'all', startIndex: 0, rows: [], selection: [{ rowId: 2, bucket: 'idle', descendantCount: 0 }] },
    }),
  })
  for (const request of [
    get('conversations?conversationIds=[1,2]'), get('search?q=test&conversationId=2'),
    hubRequest('POST', '/api/conversations/grep', { token, body: { conversationIds: [1, 2], pattern: 'test' } }),
    hubRequest('POST', '/api/conversations/query', { token, body: { groupKey: 'all', selectionOnly: true } }),
  ]) await expectHttpError(await handle(request), 403, 'resource_forbidden', request.url)
})

test('uploads recheck send under the artifact write lock even without an expected group', async t => {
  const { bind, token, deny, artifacts } = await fixture(t)
  let reads = 0
  const handle = bind({ conversations: { async getConversationDetail(id) {
    if (++reads === 2) deny(id)
    return { ...makeSummary(id), entries: [] }
  } } })
  const upload = hubRequest('POST', '/api/conversations/2/artifacts', { token, body: { name: 'file', contentBase64: 'YQ==' } })
  await expectHttpError(await handle(upload), 403, 'resource_forbidden')
  assert.equal(reads, 2)
  assert.deepEqual(await artifacts.list(2), [])
})

test('global SSE rechecks snapshot, replay, queued live frames and pending reads as the subscriber', async t => {
  const { bind, get, deny, hub, snapshotValue, plugins } = await fixture(t)
  const handle = bind({ asks: { conversationIdOfAsk: id => id === 'ask' ? 2 : undefined } })
  snapshotValue.conversations = [makeSummary(2)]
  const initial = await handle(get('events'))
  deny(2)
  await assert.rejects(initial.body!.getReader().read(), forbidden)
  await expectHttpError(await handle(get('events')), 403, 'resource_forbidden')
  assert.equal(hub.subscriberCount, 0)
  snapshotValue.conversations = []
  hub.publish('conversation.upsert', makeSummary(2))
  const replay = (await handle(get('events?afterSeq=0&bootId=test'))).body!.getReader()
  assert.match(await readSseBlock(replay), /event: resumed/)
  await assert.rejects(replay.read(), forbidden)
  assert.equal(hub.subscriberCount, 0)

  deny(3)
  const agent = (await handle(get('events'))).body!.getReader()
  const owner = (await handle(get('events', 'owner'))).body!.getReader()
  await Promise.all([readSseBlock(agent), readSseBlock(owner)])
  const publish = (text: string) => plugins.withInvocation({ surface: 'http', authKind: 'process' }, 3, () => {
    hub.publishTransientLive({ conversationId: 2, text, updatedAt: 1, tools: [] })
  })
  publish('start')
  assert.match(await readSseBlock(agent), /start/)
  publish('next')
  deny(2)
  await assert.rejects(agent.read(), forbidden)
  assert.match(await readSseBlock(owner), /start/)
  assert.match(await readSseBlock(owner), /conversation.live.delta/)
  const pending = owner.read()
  deny(2, 'user:owner')
  hub.publish('ask.resolved', { askId: 'ask', status: 'answered', answers: { text: 'sensitive' } })
  await assert.rejects(pending, forbidden)
  assert.equal(hub.subscriberCount, 0)
})

test('dedicated and multiplex session documents check all subscriptions before sampling and again at delivery', async t => {
  const { bind, get, deny, plugins, sessionDocEvents } = await fixture(t)
  const handle = bind()
  const single = 'plugins/test:access/docs/progress'
  const mux = 'session-docs/events?sub=test:access/progress/1&sub=test:access/progress/2'
  const sample = vi.spyOn(plugins, 'getPublicSessionDoc')
  deny(2)
  for (const path of [`${single}?conversationId=2`, `${single}/events?conversationId=2`, mux]) {
    await expectHttpError(await handle(get(path)), 403, 'resource_forbidden')
  }
  assert.equal(sample.mock.calls.length, 0)
  assert.equal(sessionDocEvents.subscriberCount, 0)
  deny(3)
  const docs = (await handle(get(mux))).body!.getReader()
  const one = (await handle(get(`${single}/events?conversationId=2`))).body!.getReader()
  await Promise.all([readSseBlock(one), readSseBlock(docs)])
  sessionDocEvents.dispatch({ doc: { pluginId: 'test:access', name: 'progress', conversationId: 2, value: 'sensitive' } })
  deny(2)
  await assert.rejects(docs.read(), forbidden)
  await assert.rejects(one.read(), forbidden)
  assert.equal(sessionDocEvents.subscriberCount, 0)
})

test('conversation env exec checks run before dispatch and read before returning JSON or NDJSON', async t => {
  const { bind, token, deny, grant } = await fixture(t)
  let calls = 0
  const handle = bind({ nodes: { async execEnv(_request, output) {
    calls++
    output?.({ stream: 'stdout', text: 'sensitive' })
    deny(2)
    return { ok: true, output: 'sensitive', timedOut: false, exitCode: 0 }
  } } })
  const exec = (stream: boolean) => handle(hubRequest('POST', '/api/env/exec', { token, body: { command: 'test', conversationId: 2, stream } }))
  grant([{ scope: conversationResource(2), role: 'Viewer' }])
  await expectHttpError(await exec(true), 403, 'resource_forbidden')
  assert.equal(calls, 0)
  deny(3)
  await expectHttpError(await exec(false), 403, 'resource_forbidden')
  deny(3)
  await assert.rejects((await exec(true)).text(), forbidden)
  assert.equal(calls, 2)
})

test('revoking a file watch discards unread NDJSON and aborts its producer', async t => {
  const { bind, get, deny } = await fixture(t)
  const watching = deferred<{ emit(frame: ConversationFileWatchFrame): void; signal: AbortSignal }>()
  const handle = bind({ conversations: {
    async watchConversationFile(_id, _path, options) {
      watching.resolve(options)
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
    },
  } })
  const reader = (await handle(get('conversations/2/files/watch?path=file'))).body!.getReader()
  const { emit, signal } = await watching.promise
  emit({ type: 'ready', mode: 'native' })
  assert.match(new TextDecoder().decode((await reader.read()).value), /ready/)
  emit({ type: 'change' })
  deny(2)
  await assert.rejects(reader.read(), forbidden)
  assert.ok(signal.aborted)
})
