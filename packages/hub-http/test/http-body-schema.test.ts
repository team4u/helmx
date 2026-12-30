/**
 * Behavior-parity regression tests for HTTP JSON Schema (AJV) body/query validation,
 * UTF-16 code-unit length caps, thin-dispatch routing parity, and CoreOperationRouter/RPC CAS parity.
 */
import { workspaceFileRef } from '@helmx/protocol/browser'
import assert from 'node:assert/strict'
import { expect, it, test } from 'vitest'
import { CONVERSATION_CORE_OPERATIONS, HelmxError, REQUEST_SCHEMAS, validateProfileInput, type CoreOperationSpec } from '@helmx/protocol'
import { createCoreRpcClient } from '@helmx/protocol/browser'
import { createCoreOperationRouter, handleApi, DEFAULT_KEEPALIVE_MS, DEFAULT_MAX_PENDING_BYTES } from '../src/index.js'
import {
  assertBodySchema,
  normalizeConversationCompactBody,
  normalizeConversationInit,
  normalizeConversationPatch,
  normalizeConversationResetBody,
  normalizeInputBody,
  normalizeProfileBody,
  ValidationError,
} from '@helmx/kernel'
import { ProfileService } from '@helmx/platform'
import { useTempDir } from '@helmx/test-kit/node'
import {
  callMockApi as call,
  createMockRoutesKernel as makeKernel,
  hubRequest,
  expectAll400,
  expectMock400 as expect400,
} from './helpers/mock-kernel.js'

// ---------------------------------------------------------------------------
// Endpoint schema validation matrices (valid passthrough + 400 rejections)
// ---------------------------------------------------------------------------

function parseWith<T, R>(schema: Parameters<typeof assertBodySchema>[0], normalize: (parsed: T) => R, body: unknown): R {
  assertBodySchema(schema, body, 'body')
  return normalize(body as T)
}

const GOOD_PROVIDER = { id: 'faux', protocol: 'openai', baseUrl: 'https://api.example.com', models: ['m'], enabled: true }

async function checkBodyCases(
  kernel: ReturnType<typeof makeKernel>['kernel'],
  [method, path, status]: readonly [string, string, number],
  accepted: readonly unknown[],
  rejected: readonly unknown[],
): Promise<void> {
  for (const body of accepted) {
    assert.equal((await call(kernel, method, path, body)).status, status, `${method} ${path} (${JSON.stringify(body)})`)
  }
  await expectAll400(kernel, method, path, rejected)
}

test('conversation input/fork/withdraw/promote/reset/asks validation & passthrough', async () => {
  const { kernel, ports } = makeKernel()

  // POST /api/conversations/1/input
  const inputCases: Array<[unknown, unknown]> = [
    [{ text: '' }, [1, '', {}]],
    [{ text: 'x', attachments: ['a', 'a', 'b'] }, [1, 'x', { attachments: ['a', 'b'] }]],
    [{ text: 'x', attachments: [] }, [1, 'x', {}]],
    [{ text: 'x', whenPendingAsk: 'reject' }, [1, 'x', { whenPendingAsk: 'reject' }]],
    [{ text: 'x', whenPendingAsk: 'supersede' }, [1, 'x', { whenPendingAsk: 'supersede' }]],
    [
      {
        text: '',
        references: [
          { ...workspaceFileRef({ cwd: '/repo' }, 'src/a.ts'), range: { startLine: 1, endLine: 5 }, expectedRevision: 'a'.repeat(64), label: 'a.ts', hint: 'src' },
          { ...workspaceFileRef({ cwd: '/repo' }, 'src/a.ts'), range: { startLine: 1, endLine: 5 }, expectedRevision: 'a'.repeat(64), label: 'dup ignored' },
          { provider: 'builtin:notes', kind: 'note', id: 'topics/overview.md', label: 'Overview', icon: 'file-text' },
        ],
      },
      [1, '', { references: [
        { ...workspaceFileRef({ cwd: '/repo' }, 'src/a.ts'), range: { startLine: 1, endLine: 5 }, expectedRevision: 'a'.repeat(64), label: 'a.ts', hint: 'src' },
        { provider: 'builtin:notes', kind: 'note', id: 'topics/overview.md', label: 'Overview', icon: 'file-text' },
      ] }],
    ],
    [{ text: 'hello', references: [] }, [1, 'hello', {}]],
  ]
  await checkBodyCases(kernel, ['POST', '/api/conversations/1/input', 202], inputCases.map(([body]) => body), [
    {}, { text: 1 }, { text: 'x', whenBusy: 'nope' }, { text: 'x', whenPendingAsk: 'answer' },
    { text: 'x', whenPendingAsk: null }, { text: 'x', origin: 'robot' }, { text: 'x', meta: [1] },
    { text: 'x', meta: 'str' }, { text: 'x', attachments: 'a' }, { text: 'x', attachments: ['bad id!'] },
    { text: 'x', references: 'not-array' }, { text: 'x', references: [{ provider: '', kind: 'document', id: 'a', label: 'A' }] },
    { text: 'x', references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'a'), label: 'line1\nline2' }] },
    { text: 'x', references: Array.from({ length: 21 }, (_, idx) => ({ ...workspaceFileRef({ cwd: '/repo' }, `f-${idx}.ts`), label: `f-${idx}.ts` })) },
    { text: 'x', replaceFromEntryId: 2 ** 60 }, { text: 'x', replaceFromEntryId: 0 }, { text: 'x', unknown: 1 },
  ])
  assert.deepEqual(ports.conversations.submitInput.mock.calls, inputCases.map(([, expected]) => expected))

  // POST /api/conversations/1/fork, withdraw, promote, reset
  const forkCases: Array<[unknown, unknown]> = [
    [{ entryId: 5, title: 'fork' }, [1, { entryId: 5, title: 'fork', ownedBy: 'human' }]],
    [{}, [1, { ownedBy: 'human' }]],
    [{ title: 'clean anchor fork' }, [1, { title: 'clean anchor fork', ownedBy: 'human' }]],
    [undefined, [1, { ownedBy: 'human' }]],
  ]
  await checkBodyCases(kernel, ['POST', '/api/conversations/1/fork', 201], forkCases.map(([body]) => body), [
    { entryId: 1.5 }, { entryId: 0 }, { entryId: -1 }, { entryId: 2 ** 60 }, { entryId: '5' },
    { entryId: null }, { title: '' }, { entryId: 1, title: '' }, { extra: 2 }, { entryId: 1, extra: 2 },
  ])
  assert.deepEqual(ports.conversations.forkConversation.mock.calls, forkCases.map(([, expected]) => expected))
  for (const [path, body, rejected] of [
    ['/api/conversations/1/withdraw', { submissionId: 9, requireDirectHuman: true }, [{ submissionId: 2 ** 60 }, {}, { submissionId: 9, requireDirectHuman: 'true' }]],
    ['/api/conversations/1/promote', { submissionId: 10, requireDirectHuman: false }, [{ submissionId: 2 ** 60 }, {}, { submissionId: 1, extra: true }, { submissionId: 10, requireDirectHuman: null }]],
    ['/api/conversations/1/reset', { handoff: '' }, [{ handoff: 'x', extra: 1 }]],
    ['/api/asks/ask-1/answer', { answers: { a: 2, b: { items: [null, false] } }, decision: 'approve', expectedStateSeq: 0 }, [
      {}, { answers: [] }, { answers: 'x' }, { answers: {}, decision: 1 },
      { answers: { a: 'x' }, expectedStateSeq: -1 }, { answers: { a: 'x' }, expectedStateSeq: 1.5 },
      { answers: { a: 'x' }, extra: 1 },
    ]],
  ] as const) await checkBodyCases(kernel, ['POST', path, 200], [body], rejected)
  assert.deepEqual(ports.conversations.withdrawQueuedInput.mock.calls, [[1, { submissionId: 9, requireDirectHuman: true }, {}]])
  assert.deepEqual(ports.conversations.promoteQueuedInput.mock.calls, [[1, { submissionId: 10, requireDirectHuman: false }, {}]])
  assert.deepEqual(ports.conversations.resetConversation.mock.calls, [[1, { handoff: '' }, {}]])
  assert.deepEqual(ports.asks.answerAsk.mock.calls, [['ask-1', { answers: { a: 2, b: { items: [null, false] } }, decision: 'approve', expectedStateSeq: 0 }]])

  // Asks list query filters
  for (const [i, [qs, expected]] of ([
    ['', undefined],
    ['?conversationId=42', { conversationId: 42 }],
    ['?status=pending', { status: 'pending' }],
    ['?conversationId=42&status=answered', { conversationId: 42, status: 'answered' }],
  ] as const).entries()) {
    assert.equal((await call(kernel, 'GET', `/api/asks${qs}`)).status, 200)
    assert.deepEqual(ports.asks.listAsks.mock.calls[i]![0], expected)
  }
  for (const bad of ['conversationId=0', 'conversationId=-1', 'conversationId=abc', 'conversationId=', 'conversationId=999999999999999999999', 'status=done', 'status=PENDING', 'status=']) {
    await expect400(kernel, 'GET', `/api/asks?${bad}`, undefined, bad)
  }
})

test('models default/filter/refresh/test, providers, credentials, actions, plugins, nodes, env/exec & auth schemas', async () => {
  const { kernel, ports } = makeKernel()
  // models/default: partial, atomic map, and per-model pair
  await checkBodyCases(kernel, ['PUT', '/api/models/default', 200], [
    { thinkingLevel: 'high' },
    { model: '' },
    { compactionModel: 'faux/faux-2', compactionThinkingLevel: 'low' },
  ], [
    undefined, {}, { model: null }, { compactionModel: null }, { compactionThinkingLevel: 1 }, { thinkingLevel: 3 },
    { other: 'high' }, '"str"', '[]', { modelThinking: 'faux/faux-1' }, { modelThinkingLevel: 'high' },
    { modelThinking: 1, modelThinkingLevel: 'high' }, { modelThinkingLevels: [] },
    { modelThinkingLevels: { 'faux/faux-1': 1 } }, { modelThinking: 'faux/faux-1', modelThinkingLevel: 'high', modelThinkingLevels: {} },
  ])
  assert.deepEqual(ports.models.setDefaultModel.mock.calls, [
    [undefined, 'high', undefined, undefined, undefined, undefined],
    ['', undefined, undefined, undefined, undefined, undefined],
    [undefined, undefined, 'faux/faux-2', 'low', undefined, undefined],
  ])
  const mapRes = await call(kernel, 'PUT', '/api/models/default', {
    model: 'faux/faux-2', thinkingLevel: 'medium',
    modelThinkingLevels: { 'faux/faux-1': 'high', 'openrouter/vendor/nested': 'max' },
  })
  assert.equal(mapRes.status, 200)
  assert.deepEqual(mapRes.json.modelThinkingLevels, { 'faux/faux-1': 'high', 'openrouter/vendor/nested': 'max' })
  assert.equal(ports.models.setModelThinkingDefault.mock.calls.length, 0)
  const pairRes = await call(kernel, 'PUT', '/api/models/default', { modelThinking: 'faux/faux-1', modelThinkingLevel: 'high' })
  assert.equal(pairRes.status, 200)
  assert.equal(pairRes.json.ok, true)
  assert.equal((pairRes.json.modelThinkingLevels as Record<string, string>)['faux/faux-1'], 'high')
  const clearPair = await call(kernel, 'PUT', '/api/models/default', { model: 'faux/faux-2', modelThinking: 'faux/faux-1', modelThinkingLevel: '' })
  assert.equal(clearPair.status, 200)
  assert.equal((clearPair.json.modelThinkingLevels as Record<string, string>)['faux/faux-1'], undefined)

  // models/filter, refresh, test
  await checkBodyCases(kernel, ['PUT', '/api/models/filter', 200], [{ provider: 'p', disabledModels: ['m1'] }], [{}, undefined, { disabledModels: 'x' }, { disabledModels: [1] }, { provider: 1, disabledModels: [] }, { disabledModels: [], extra: 1 }])
  assert.deepEqual(ports.models.setDisabledModels.mock.calls, [['p', ['m1']]])
  await checkBodyCases(kernel, ['POST', '/api/models/refresh', 200], [
    undefined, {}, { provider: ' ' }, { provider: 'a', providers: ['b', 'c'], force: true },
  ], [{ provider: '' }, { providers: ['a', ''] }, { providers: 'a' }, { force: 1 }, { force: 'yes' }, { extra: true }])
  assert.deepEqual(ports.models.refreshModels.mock.calls.map(args => args[0]), [{}, {}, { providers: [' '] }, { providers: ['a', 'b', 'c'], force: true }])

  await checkBodyCases(kernel, ['POST', '/api/models/test', 200], [{ provider: 'openai' }], [{}, { provider: '' }, { provider: '   ' }, { provider: 123 }, { provider: 'openai', baseUrl: 'https://evil.example.com' }, { provider: 'openai', apiKey: 'sk-arbitrary' }])
  assert.deepEqual(ports.models.testProviderConnection.mock.calls.map(args => args[0]), ['openai'])
  // providers & credentials
  assert.equal((await call(kernel, 'PUT', '/api/providers', { providers: [GOOD_PROVIDER] })).status, 200)
  assert.equal(ports.providers.save.mock.calls.length, 1)
  for (const nonObj of [[GOOD_PROVIDER], '"str"', 42]) {
    const res = await call(kernel, 'PUT', '/api/providers', nonObj)
    assert.equal(res.status, 400)
    assert.equal(res.code, 'invalid_json')
  }
  await expectAll400(kernel, 'PUT', '/api/providers', [
    {}, { providers: 'x' }, { providers: [{}] }, { providers: [{ ...GOOD_PROVIDER, id: 'bad id!' }] },
    { providers: [{ ...GOOD_PROVIDER, protocol: 'grpc' }] }, { providers: [{ ...GOOD_PROVIDER, baseUrl: 'ftp://x' }] },
    { providers: [{ ...GOOD_PROVIDER, models: 'm' }] }, { providers: [{ ...GOOD_PROVIDER, enabled: 'yes' }] },
    { providers: [{ ...GOOD_PROVIDER, extra: 1 }] }, { providers: [{ id: 'faux', protocol: 'openai', baseUrl: 'https://x', models: [] }] },
    { providers: [GOOD_PROVIDER], extra: 1 },
  ])
  assert.equal((await call(kernel, 'PUT', '/api/credentials/faux', { value: 'k' })).status, 200)
  assert.deepEqual(ports.credentials.set.mock.calls[0], ['faux', 'k'])
  await expectAll400(kernel, 'PUT', '/api/credentials/faux', [{ value: '' }, { value: 'k', extra: 1 }, {}, { value: 'x'.repeat(64 * 1024 + 1) }])

  // actions, plugin disable/config
  await checkBodyCases(kernel, ['POST', '/api/actions/builtin:x/echo', 200], [
    { input: null }, { input: { a: 1 }, conversationId: 3 },
  ], [{}, { conversationId: 3 }, { input: {}, conversationId: 1.5 }, { input: {}, conversationId: 0 }, { input: {}, extra: 1 }])
  const actionCalls = ports.plugins.invokeAction.mock.calls
  assert.deepEqual(actionCalls.map(([plugin, action, input, ctx]) => [plugin, action, input, ctx?.conversationId]), [
    ['builtin:x', 'echo', null, undefined], ['builtin:x', 'echo', { a: 1 }, 3],
  ])
  assert.ok(actionCalls.every(([, , , ctx]) => ctx?.signal instanceof AbortSignal && !ctx.signal.aborted))
  assert.equal((await call(kernel, 'POST', '/api/plugins/builtin:x/disable', { force: true })).status, 200)
  assert.equal((await call(kernel, 'POST', '/api/plugins/builtin:x/disable?force=1')).status, 200)
  const disable = ['builtin:x', { force: true, assertBeforeCommit: expect.any(Function) }]
  expect(ports.plugins.disable.mock.calls).toStrictEqual([disable, disable])
  await expectAll400(kernel, 'POST', '/api/plugins/builtin:x/disable', [{ force: 'yes' }, { extra: 1 }])

  const patch = { nested: { deep: 1, reset: null }, arr: [1], flag: true }
  assert.equal((await call(kernel, 'PUT', '/api/plugins/builtin:x/config', { values: patch })).status, 200)
  expect(ports.plugins.setConfig.mock.calls[0]).toStrictEqual(['builtin:x', patch, { assertBeforeCommit: expect.any(Function) }])
  await expectAll400(kernel, 'PUT', '/api/plugins/builtin:x/config', [{}, { values: [] }, { values: 'x' }, { values: {}, extra: 1 }])

  // nodes issue / upgrade / forward / env exec
  await checkBodyCases(kernel, ['POST', '/api/nodes/issue', 201], [{ nodeId: 'node.a-1' }, { nodeId: 'node.a-2', hubUrl: 'https://hub.example.com:3202' }], [{}, { nodeId: '' }, { nodeId: 1 }, { nodeId: 'node.a-1', hubUrl: 'not-a-url' }, { nodeId: 'node.a-1', hubUrl: 'ftp://hub.example.com' }, { nodeId: 'node.a-1', hubUrl: 123 }, { nodeId: 'x', extra: 1 }])
  assert.deepEqual(ports.nodes.issueNodeToken.mock.calls, [['node.a-1', undefined], ['node.a-2', { hubUrl: 'https://hub.example.com:3202' }]])
  assert.equal((await call(kernel, 'POST', '/api/nodes/endpoints')).status, 404)
  assert.equal((await call(kernel, 'DELETE', '/api/nodes/issue')).status, 404)

  await checkBodyCases(kernel, ['POST', '/api/nodes/node-a/upgrade', 200], [undefined, { targetVersion: '  v1.2.3  ' }], [
    { attemptId: 'user-controlled' }, { force: 'yes' }, { registryUrl: 'javascript:alert(1)' }, { registryUrl: 'ftp://x' },
    { targetVersion: null }, { targetVersion: 1 }, { targetVersion: 'x'.repeat(65) }, { targetVersion: '   ' }, { targetVersion: '1.2' }, { targetVersion: '1.2.3-+bad' },
  ])
  assert.deepEqual(ports.nodes.upgradeNode.mock.calls, [['node-a', {}], ['node-a', { targetVersion: '  v1.2.3  ' }]])
  assert.equal((await call(kernel, 'GET', '/api/nodes/node-a/upgrade/check?registryUrl=ftp://x')).status, 400)
  assert.equal((await call(kernel, 'GET', '/api/nodes/node-a/upgrade/check?registryUrl=https://registry.example.com')).status, 200)

  assert.equal((await call(kernel, 'POST', '/api/nodes/node-a/forward', { listenHost: '127.0.0.1', listenPort: 18080, targetPort: 80 })).status, 201)
  assert.equal((await call(kernel, 'POST', '/api/nodes/node-a/forward', { listenHost: 'db.internal', listenPort: 1, targetHost: 'remote', targetPort: 2 })).status, 201)
  assert.deepEqual(ports.nodeForward.start.mock.calls.map((f) => f[1]), [
    { listenHost: '127.0.0.1', listenPort: 18080, targetPort: 80 },
    { listenHost: 'db.internal', listenPort: 1, targetHost: 'remote', targetPort: 2 },
  ])
  await expectAll400(kernel, 'POST', '/api/nodes/node-a/forward', [
    undefined, {}, { listenHost: '127.0.0.1', listenPort: 18080 },
    { listenHost: 'x', listenPort: 1, targetPort: 2, targetHost: 'bad host' }, { listenHost: 'x', listenPort: 1, targetPort: 2, targetHost: ' leading' },
    { listenHost: 'a b', listenPort: 1, targetPort: 2 }, { listenHost: 'a\tb', listenPort: 1, targetPort: 2 },
    { listenHost: 'a\x01b', listenPort: 1, targetPort: 2 }, { listenHost: '', listenPort: 1, targetPort: 2 },
    { listenHost: 'x', listenPort: 0, targetPort: 2 }, { listenHost: 'x', listenPort: 65536, targetPort: 2 },
    { listenHost: 'x', listenPort: 1.5, targetPort: 2 }, { listenHost: 'x', listenPort: 1, targetPort: 2, extra: true },
  ])

  assert.equal((await call(kernel, 'POST', '/api/env/exec', { command: 'echo hi' })).status, 200)
  assert.equal((await call(kernel, 'POST', '/api/env/exec', { command: ['echo', 'hi'], cwd: 'C:\\work', nodeId: 'n1', conversationId: 2, env: { A_B: 'v' }, timeoutMs: 5000 })).status, 200)
  assert.equal((await call(kernel, 'POST', '/api/env/exec', { command: 'x', cwd: '\\\\srv\\share\\dir' })).status, 200)
  assert.equal((await call(kernel, 'POST', '/api/env/exec', { command: 'x', timeoutMs: 1800000 })).status, 200)
  assert.deepEqual(ports.nodes.execEnv.mock.calls[1]![0], { command: ['echo', 'hi'], cwd: 'C:\\work', nodeId: 'n1', conversationId: 2, env: { A_B: 'v' }, timeoutMs: 5000 })
  await expectAll400(kernel, 'POST', '/api/env/exec', [
    {}, { command: '' }, { command: ' ' }, { command: [] }, { command: [1] }, { command: 1 },
    { command: 'x', nodeId: 'bad node!' }, { command: 'x', nodeId: '' }, { command: 'x', cwd: 'relative/dir' },
    { command: 'x', cwd: 'C:relative' }, { command: 'x', conversationId: 0 }, { command: 'x', conversationId: 1.5 },
    { command: 'x', env: { 'bad-key': 'v' } }, { command: 'x', env: { A: 1 } }, { command: 'x', env: { A: 'v\u0000w' } },
    { command: 'x', timeoutMs: 0 }, { command: 'x', timeoutMs: 1800001 }, { command: 'x', stream: 'yes' }, { command: 'x', unknown: 1 },
  ])

  // auth setup/login
  await expectAll400(kernel, 'POST', '/api/auth/setup', [{ password: 'long-enough-password', extra: 1 }, {}, { password: '' }, { password: 1 }])
  await expect400(kernel, 'POST', '/api/auth/login', { password: 'long-enough-password', extra: 1 })
  assert.deepEqual(ports.auth.setup.mock.calls, [])
  assert.deepEqual(ports.auth.login.mock.calls, [])
})

test('schema rejection attaches AJV field path diagnostics (details.errors identifies failing fields)', async () => {
  await assert.rejects(
    handleApi(hubRequest('PUT', '/api/models/filter', { baseUrl: 'http://hub', body: { disabledModels: 'x', provider: 1 } }), makeKernel().kernel),
    (error: unknown) => {
      assert.ok(error instanceof ValidationError)
      const errors = (error.details as { errors?: Array<{ instancePath?: string }> } | undefined)?.errors ?? []
      assert.ok(errors.length > 0)
      const paths = errors.map((e) => e.instancePath).join(' ')
      assert.match(paths, /disabledModels/)
      assert.match(paths, /provider/)
      return true
    },
  )
})

// ---------------------------------------------------------------------------
// UTF-16 code-unit caps (surrogate pairs must not loosen schema bounds)
// ---------------------------------------------------------------------------

test('UTF-16 code-unit length caps hold for fork/credential/forward and input/reset/compact parsers', async () => {
  const { kernel } = makeKernel()
  const emoji = '\uD83D\uDE00'
  // fork 200 / credential 64k / forward 255
  await expect400(kernel, 'POST', '/api/conversations/1/fork', { entryId: 1, title: emoji.repeat(101) })
  assert.equal((await call(kernel, 'POST', '/api/conversations/1/fork', { entryId: 1, title: emoji.repeat(50) + 'a'.repeat(100) })).status, 201)
  await expect400(kernel, 'PUT', '/api/credentials/faux', { value: emoji.repeat(32769) })
  assert.equal((await call(kernel, 'PUT', '/api/credentials/faux', { value: emoji.repeat(32768) })).status, 200)
  await expect400(kernel, 'POST', '/api/nodes/node-a/forward', { listenHost: 'a' + emoji.repeat(128), listenPort: 1, targetPort: 2 })
  await expect400(kernel, 'POST', '/api/nodes/node-a/forward', { listenHost: 'h', listenPort: 1, targetPort: 2, targetHost: 'a' + emoji.repeat(128) })
  assert.equal((await call(kernel, 'POST', '/api/nodes/node-a/forward', { listenHost: 'a' + emoji.repeat(127), listenPort: 1, targetPort: 2 })).status, 201)

  // input/reset/compact 524288 code-unit limit (HTTP mixed text + parser boundary)
  const mixed = emoji.repeat(200000) + 'a'.repeat(124289)
  assert.equal(mixed.length, 524289)
  for (const [path, field] of [['/api/conversations/1/input', 'text'], ['/api/conversations/1/reset', 'handoff'], ['/api/conversations/1/compact', 'instructions']] as const) {
    const body = { [field]: mixed }
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 1024 * 1024)
    await expect400(kernel, 'POST', path, body)
  }
  assert.throws(() => parseWith(REQUEST_SCHEMAS.conversationInput, normalizeInputBody, { text: emoji.repeat(262145) }), ValidationError)
  assert.throws(() => parseWith(REQUEST_SCHEMAS.conversationReset, normalizeConversationResetBody, { handoff: emoji.repeat(262145) }), ValidationError)
  assert.throws(() => parseWith(REQUEST_SCHEMAS.conversationCompact, normalizeConversationCompactBody, { instructions: emoji.repeat(262145) }), ValidationError)
  assert.equal(parseWith(REQUEST_SCHEMAS.conversationInput, normalizeInputBody, { text: emoji.repeat(262144) }).text.length, 524288)
  assert.deepEqual(parseWith(REQUEST_SCHEMAS.conversationReset, normalizeConversationResetBody, { handoff: emoji.repeat(262144) }), { handoff: emoji.repeat(262144) })
  assert.deepEqual(parseWith(REQUEST_SCHEMAS.conversationCompact, normalizeConversationCompactBody, { instructions: emoji.repeat(262144) }), { instructions: emoji.repeat(262144) })
})

// ---------------------------------------------------------------------------
// Thin-dispatch routing parity & parser field validation
// ---------------------------------------------------------------------------

test('routing parity: Object.prototype guard, 404/405 matrix, empty body handling, and conversation/profile/plugin/skill routers', async (t) => {
  const { kernel, ports } = makeKernel()

  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const r = await call(kernel, 'GET', `/api/${name}`)
    assert.equal(r.status, 404, name)
    assert.equal(r.code, 'not_found', name)
  }
  assert.equal((await call(kernel, 'POST', '/api/conversations/1/reset')).status, 200)

  for (const [m, p] of [
    ['GET', '/api/auth/status/foo'], ['GET', '/api/auth/setup'], ['GET', '/api/events/x'], ['POST', '/api/events'],
    ['GET', '/api/search/x'], ['POST', '/api/search'], ['GET', '/api/models/providers/extra'], ['POST', '/api/models'],
    ['PUT', '/api/models/refresh'], ['GET', '/api/providers/x'], ['GET', '/api/plugins/config'],
    ['POST', '/api/plugins/builtin:x/config/extra'], ['GET', '/api/plugins/builtin:x/manifest/extra'],
    ['GET', '/api/nodes/n1/upgrade/check/extra'], ['PUT', '/api/nodes/issue'], ['GET', '/api/conversations/1/input/x'],
    ['DELETE', '/api/asks/ask-1'], ['GET', '/api/asks/ask-1/cancel'], ['PUT', '/api/actions/a/b'],
    ['POST', '/api/artifacts/a/content'], ['GET', '/api/env/exec'],
  ] as const) {
    assert.equal((await call(kernel, m, p)).status, 404, `${m} ${p}`)
  }
  await expect400(kernel, 'POST', '/api/skills')
  for (const [m, p] of [
    ['PUT', '/api/conversations'], ['POST', '/api/conversations/1'], ['GET', '/api/conversations/bulk-delete'],
    ['POST', '/api/conversations/1/files/content'], ['GET', '/api/conversations/1/runtime-model'],
    ['PUT', '/api/profiles'], ['POST', '/api/profiles/assistant'], ['POST', '/api/providers'],
    ['POST', '/api/plugins/builtin:x/config'], ['POST', '/api/plugins/builtin:x/manifest'], ['POST', '/api/skills/custom-1'],
  ] as const) {
    const r = await call(kernel, m, p)
    assert.equal(r.status, 405, `${m} ${p}`)
    assert.equal(r.code, 'method_not_allowed')
  }
  assert.equal((await call(kernel, 'GET', '/api/plugins/builtin:x/manifest')).json.id, 'builtin:x')

  // Conversations/asks strict wait & PATCH non-empty / path-param isolation
  await expect400(kernel, 'POST', '/api/conversations/1/input', { text: 'hi', wait: true })
  await expect400(kernel, 'POST', '/api/conversations/1/input?wait=0', { text: 'hi' })
  await expect400(kernel, 'POST', '/api/conversations/1/input?wait=false', { text: 'hi' })
  await expectAll400(kernel, 'PATCH', '/api/conversations/1', [{}, { conversationId: 1, title: 'x' }])

  // Unwired plugin management -> 501
  for (const [m, p, body] of [
    ['POST', '/api/plugins/doctor', { id: 'builtin:x' }], ['POST', '/api/plugins/rescan', undefined],
    ['POST', '/api/plugins/install', { source: '/abs/plugin' }], ['POST', '/api/plugins/builtin:x/reload', undefined],
    ['POST', '/api/plugins/builtin:x/update', undefined], ['POST', '/api/plugins/builtin:x/remove', undefined],
  ] as const) {
    const r = await call(kernel, m, p, body)
    assert.equal(r.status, 501)
    assert.equal(r.code, 'unsupported_plugin_management')
  }
  await expectAll400(kernel, 'POST', '/api/plugins/doctor', [{ target: 'builtin:x' }, { path: '/abs/p', id: 'builtin:x' }])
  await expect400(kernel, 'POST', '/api/plugins/builtin:x/disable?force=maybe')
  await expect400(kernel, 'PUT', '/api/plugins/builtin:x/config', { id: 'other', values: { a: 1 } })

  // Plugin docs, skills, runtime-model
  assert.equal((await call(kernel, 'GET', '/api/plugins/builtin:x/docs/board')).status, 200)
  assert.equal((await call(kernel, 'GET', '/api/plugins/builtin:x/docs/.bad')).status, 400)
  assert.equal((await call(kernel, 'GET', '/api/plugins/builtin:x/docs/board?conversationId=0')).status, 400)
  assert.equal((await call(kernel, 'GET', '/api/plugins/builtin:x/docs/board?conversationId=3')).status, 404)

  assert.equal((await call(kernel, 'GET', '/api/skills')).status, 200)
  assert.equal((await call(kernel, 'GET', '/api/skills/demo-skill')).status, 200)
  const trav = await call(kernel, 'GET', '/api/skills/demo-skill?path=../secret.txt')
  assert.equal(trav.status, 400)
  assert.equal(trav.code, 'path_traversal')
  await expect400(kernel, 'GET', '/api/skills/demo-skill?path=')
  await expect400(kernel, 'GET', '/api/skills/.invalid')

  assert.equal((await call(kernel, 'PUT', '/api/conversations/1/runtime-model', { model: 'faux/alt', thinkingLevel: 'high', resetOnRunEnd: true })).status, 200)
  assert.equal((await call(kernel, 'PUT', '/api/conversations/1/runtime-model', { model: null })).status, 200)
  assert.deepEqual(ports.conversations.setConversationRuntimeModel.mock.calls, [[1, { model: 'faux/alt', thinkingLevel: 'high', resetOnRunEnd: true }, {}], [1, null, {}]])
  await expectAll400(kernel, 'PUT', '/api/conversations/1/runtime-model', [
    {}, { clear: false }, { clear: true, model: 'faux/alt' }, { clear: true, thinkingLevel: 'high' },
    { clear: true, resetOnRunEnd: true }, { clear: false, model: 'faux/alt' }, { thinkingLevel: 'high' },
    { resetOnRunEnd: true }, { model: 'no-slash' }, { model: '' }, { model: 'faux/alt', extra: 1 },
  ])

  assert.equal((await call(kernel, 'PUT', '/api/skills/custom-1', { skillMd: '---\nname: custom-1\n---\n# Body\n', references: { 'references/a.md': 'alpha' } })).status, 200)
  assert.deepEqual(ports.skills.saveCustomSkill.mock.calls[0], ['custom-1', { skillMd: '---\nname: custom-1\n---\n# Body\n', references: { 'references/a.md': 'alpha' } }])
  assert.equal((await call(kernel, 'DELETE', '/api/skills/custom-1')).status, 200)
  assert.deepEqual(ports.skills.deleteCustomSkill.mock.calls.map(args => args[0]), ['custom-1'])
  await expectAll400(kernel, 'PUT', '/api/skills/custom-1', [{}, { skillMd: '' }, { skillMd: '   ' }, { skillMd: 123 }, { skillMd: 'ok', references: [] }, { skillMd: 'ok', references: { 'references/a.md': 1 } }, { skillMd: 'ok', extra: true }])
  await expect400(kernel, 'PUT', '/api/skills/bad:colon', { skillMd: 'ok' })
  await expect400(kernel, 'DELETE', '/api/skills/bad:colon')

  // Guarded Profile PUT against real ProfileService
  const dir = await useTempDir(t, 'helmx-profile-put-')
  const store = new ProfileService(dir)
  await store.save({ id: 'worker', name: 'Initial' })
  const withProfiles = { ...kernel, profiles: store }
  assert.equal((await call(withProfiles, 'PUT', '/api/profiles/worker', { id: 'worker', name: 'Renamed' })).json.name, 'Renamed')
  assert.equal((await call(withProfiles, 'PUT', '/api/profiles/worker', { name: 'No Body Id' })).json.name, 'No Body Id')
  await expectAll400(withProfiles, 'PUT', '/api/profiles/worker', [
    { id: 'other', name: 'Mismatch' }, { profileId: 'worker', name: 'Forbidden Field' }, { memory: 'removed field' },
  ])
})

const parseInit = (body: unknown) => parseWith(REQUEST_SCHEMAS.conversationInit, normalizeConversationInit, body)
const parsePatch = (body: unknown) => parseWith(REQUEST_SCHEMAS.conversationPatch, normalizeConversationPatch, body)

// Absolute paths are validated for the target OS, independently of the Hub host.
for (const [name, parse] of [['init', parseInit], ['patch', parsePatch]] as const) {
  const valid: Array<[string, string]> = [
    ['POSIX root', '/'],
    ['POSIX absolute', '/srv/work/helmx'],
    ['Windows drive backslash', 'C:\\work\\helmx'],
    ['Windows drive forward slash', 'D:/repo/project'],
    ['lowercase drive letter', 'c:\\Users\\dev'],
    ['UNC path', '\\\\srv\\share\\dir'],
  ]
  const invalid: Array<[string, string]> = [
    ['drive-relative (missing separator)', 'C:relative'],
    ['bare drive letter', 'C:'],
    ['pure relative path', 'work/dir'],
    ['empty string (invalid whenever explicitly provided outside init default)', ''],
    ['dot-relative', './x'],
    ['parent-relative', '../x'],
  ]

  it.each(valid)(`${name} cwd allows %s (%j)`, (_, cwd) => {
    assert.equal(parse({ cwd }).cwd, cwd)
  })
  it.each(invalid)(`${name} cwd rejects %s (%j)`, (_, cwd) => {
    assert.throws(() => parse({ cwd }), ValidationError)
  })
}

test('validateProfileInput and profileCreate schema reject unknown fields like runtime', () => {
  const body = { id: 'ws-bad', runtime: { kind: 'docker', agent: 'codex' } }
  assert.throws(() => validateProfileInput(body), /unknown field 'runtime'/i)
  assert.throws(() => assertBodySchema(REQUEST_SCHEMAS.profileCreate, body, 'profile body'), ValidationError)
})

it('conversation & Profile parsers: thinkingLevel, slash-nested model IDs, and restrictToCwd', () => {
  const parseProfile = (body: unknown) => parseWith(REQUEST_SCHEMAS.profileCreate, normalizeProfileBody, body)
  for (const thinkingLevel of [null, 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.deepEqual(parsePatch({ thinkingLevel }), { thinkingLevel })
  }
  for (const bad of [1, 'highest']) {
    assert.throws(() => parsePatch({ thinkingLevel: bad }))
    assert.throws(() => parseProfile({ id: 'worker', thinkingLevel: bad }))
  }
  const model = 'gateway/group/smart'
  assert.equal(parseInit({ model }).model, model)
  assert.equal(parsePatch({ model }).model, model)
  assert.equal(parseProfile({ id: 'worker', model }).model, model)
  assert.equal(parseProfile({ id: 'worker', thinkingLevel: 'high' }).thinkingLevel, 'high')
  assert.equal(parseProfile({ id: 'worker', thinkingLevel: '' }).thinkingLevel, undefined)
  assert.equal(parseProfile({ id: 'worker', restrictToCwd: true }).restrictToCwd, true)
  assert.equal(parseProfile({ id: 'worker', restrictToCwd: false }).restrictToCwd, false)
  assert.equal(parseProfile({ id: 'worker' }).restrictToCwd, undefined)
  for (const bad of [null, 1, 'true']) assert.throws(() => parseProfile({ id: 'worker', restrictToCwd: bad }))
})

// ---------------------------------------------------------------------------
// CoreOperationRouter & CoreRpcClient CAS parity
// ---------------------------------------------------------------------------

function dispatchArgs(method: string, path: string, body?: unknown) {
  const request = hubRequest(method, path, { baseUrl: 'http://127.0.0.1', body })
  const url = new URL(request.url)
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments[0] === 'api') segments.shift()
  const unexpected = () => assert.fail('unexpected conversation access')
  return { request, method, segments, url, assertConversationAccess: unexpected, guardConversationRead: unexpected,
    sse: { maxPendingBytes: DEFAULT_MAX_PENDING_BYTES, keepaliveMs: DEFAULT_KEEPALIVE_MS } }
}

test('core-operation-router: per-route pathParams/validators, query aliases, pre-merge bodySchema, and raw ctx', async () => {
  const ops = [
    {
      key: 'items.get', domain: 'items', id: 'get', description: 'Get item',
      inputSchema: { type: 'object', properties: { itemId: { type: 'integer', minimum: 1 }, parentId: { type: 'integer', minimum: 1 } }, required: ['itemId'], additionalProperties: false },
      outputSchema: { type: 'object' },
      http: { method: 'GET', path: '/api/items/:id', pathParams: { id: 'itemId' }, pathValidators: { id: 'positiveInt' }, queryParams: { parent: 'parentId' }, bodyMode: 'none' },
      cli: { command: ['items', 'get'] }, action: false,
    },
    {
      key: 'items.send', domain: 'items', id: 'send', description: 'Send to item',
      inputSchema: { type: 'object', properties: { targetId: { type: 'string' }, text: { type: 'string' }, wait: { type: 'boolean' } }, required: ['targetId', 'text'], additionalProperties: false },
      outputSchema: { type: 'object' },
      http: {
        method: 'POST', path: '/api/items/:id', pathParams: { id: 'targetId' }, pathValidators: { id: 'id' }, queryParams: ['wait'], bodyMode: 'required',
        bodySchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      },
      cli: { command: ['items', 'send'] }, action: false,
    },
  ] as const satisfies readonly CoreOperationSpec[]

  const dispatch = createCoreOperationRouter(ops, () => ({
    'items.get': (input, ctx) => ({ input, ctxPath: ctx.path, ctxQuery: ctx.query }),
    'items.send': (input, ctx) => ({ input, ctxBody: ctx.body, ctxQuery: ctx.query, ctxPath: ctx.path }),
  }))(undefined)

  await assert.rejects(() => dispatch(dispatchArgs('GET', '/api/items/abc'), undefined), (e: { code?: string; status?: number }) => e.code === 'validation_error' && e.status === 400)
  const got = await (await dispatch(dispatchArgs('GET', '/api/items/42?parent=9'), undefined))!.json()
  assert.deepEqual(got, { input: { itemId: 42, parentId: 9 }, ctxPath: { itemId: 42 }, ctxQuery: { parentId: 9 } })
  const sent = await (await dispatch(dispatchArgs('POST', '/api/items/alpha-1?wait=1', { text: 'hello' }), undefined))!.json()
  assert.deepEqual(sent, { input: { targetId: 'alpha-1', text: 'hello', wait: true }, ctxBody: { text: 'hello' }, ctxQuery: { wait: true }, ctxPath: { targetId: 'alpha-1' } })
  await assert.rejects(() => dispatch(dispatchArgs('POST', '/api/items/alpha-1', { text: 'hello', wait: true }), undefined), (e: { code?: string; status?: number }) => e.code === 'validation_error' && e.status === 400)
})

test('createCoreRpcClient + createCoreOperationRouter: optional expectedStateSeq on bodyMode=none conversation mutations', async () => {
  const received: Array<{ key: string; input: unknown; body: unknown }> = []
  const dispatch = createCoreOperationRouter(CONVERSATION_CORE_OPERATIONS, () =>
    Object.fromEntries(CONVERSATION_CORE_OPERATIONS.map((op) => [
      op.key,
      (input: unknown, ctx: { body: unknown }) => {
        received.push({ key: op.key, input, body: ctx.body })
        return op.key === 'conversations.continue' ? { submissionId: 'sub-cont' } : { ok: true }
      },
    ])) as never,
  )(undefined)

  const seenBodies: Array<{ method: string; url: string; body: string | undefined }> = []
  const rpc = createCoreRpcClient({
    fetch: async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined
      seenBodies.push({ method, url: urlStr, body: bodyStr })
      return (await dispatch({ ...dispatchArgs(method, urlStr), request: new Request(`http://127.0.0.1${urlStr}`, init) }, undefined))!
    },
  })

  for (const [key, method, url, seq] of [
    ['conversations.continue', 'POST', '/api/conversations/3/continue?wait=true', 7],
    ['conversations.abort', 'POST', '/api/conversations/3/abort', 8],
    ['conversations.delete', 'DELETE', '/api/conversations/3', 9],
  ] as const) {
    for (const body of [{}, { expectedStateSeq: seq }]) {
      const input = { conversationId: 3, ...(key === 'conversations.continue' ? { wait: true } : {}), ...body }
      await rpc.call(key, { ...input })
      assert.deepEqual(seenBodies.splice(0), [{ method, url, body: 'expectedStateSeq' in body ? JSON.stringify(body) : undefined }])
      assert.deepEqual(received.splice(0), [{ key, input, body }])
    }
  }

  for (const [method, path, payload] of [
    ['POST', '/api/conversations/3/continue', { expectedStateSeq: 1, extra: true }],
    ['POST', '/api/conversations/3/abort', { extra: true }],
    ['DELETE', '/api/conversations/3', { expectedStateSeq: -1 }],
  ] as const) {
    await assert.rejects(
      async () => dispatch(dispatchArgs(method, path, payload), undefined),
      (err: unknown) => err instanceof HelmxError && err.status === 400,
    )
  }
})
