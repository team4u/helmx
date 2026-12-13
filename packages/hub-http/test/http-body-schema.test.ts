/**
 * Behavior-parity regression tests after migrating HTTP body boundary validation to JSON Schema (AJV):
 * Mechanical type/shape/unknown-field validation moved to JSON Schema must retain identical rejection
 * criteria to the hand-written checks, especially:
 * - Unknown fields universally return 400 (including auth setup/login);
 * - Explicit null and undefined are both rejected (not silently treated as absent);
 * - Endpoint-specific trim semantics are pinned (install source rejects whitespace; models refresh
 *   provider only rejects empty string; upgrade targetVersion allows leading/trailing whitespace);
 * - Safe integer upper bounds (fork entryId / withdraw submissionId / input replaceFromEntryId reject 2^60);
 * - Diagnostic errors: details.errors carries AJV field paths;
 * - UTF-16 code-unit length bounds: AJV maxLength counts Unicode code points (surrogate pairs count as 1),
 *   differing from string.length (code units); non-BMP chars must not loosen schema bounds (guards restore
 *   exact rejection thresholds while accepting boundary-exact values);
 * - Route parity after thin dispatch (extra path segments 404 / mismatched methods 405|404 per domain).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { CONVERSATION_CORE_OPERATIONS, HelmxError, type CoreOperationSpec } from '@helmx/protocol'
import { createCoreRpcClient } from '@helmx/protocol/browser'
import { createCoreOperationRouter, handleApi, DEFAULT_KEEPALIVE_MS, DEFAULT_MAX_PENDING_BYTES, type CoreRoutesTarget } from '../src/index.js'
import {
  parseConversationCompactBody,
  parseConversationInit,
  parseConversationPatch,
  parseConversationResetBody,
  parseInputBody,
  parseProfileBody,
  ValidationError,
} from '@helmx/kernel'
import { ProfileService } from '@helmx/platform'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'

import {
  callMockApi as call,
  createMockRoutesKernel as makeKernel,
  expectAll400,
  expectMock400 as expect400,
  newMockCallLog as newCallLog,
} from './helpers/mock-kernel.js'

// ---------------------------------------------------------------------------
// Conversation bodies
// ---------------------------------------------------------------------------

test('input body: empty text allowed (202); attachment ID dedupe/empty array, enums, and safe integer bounds', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'POST', '/api/conversations/1/input', { text: '' })
  assert.equal(ok.status, 202)
  const submitted = calls.submitInput as unknown[][]
  assert.deepEqual(submitted[0], [1, '', {}])

  const dedup = await call(kernel, 'POST', '/api/conversations/1/input', { text: 'x', attachments: ['a', 'a', 'b'] })
  assert.equal(dedup.status, 202)
  assert.deepEqual(submitted[1]![2], { attachments: ['a', 'b'] })

  const emptyArr = await call(kernel, 'POST', '/api/conversations/1/input', { text: 'x', attachments: [] })
  assert.equal(emptyArr.status, 202)
  assert.deepEqual(submitted[2]![2], {})

  const pendingAskReject = await call(kernel, 'POST', '/api/conversations/1/input', {
    text: 'x',
    whenPendingAsk: 'reject',
  })
  assert.equal(pendingAskReject.status, 202)
  assert.deepEqual(submitted[3]![2], { whenPendingAsk: 'reject' })

  const pendingAskSupersede = await call(kernel, 'POST', '/api/conversations/1/input', {
    text: 'x',
    whenPendingAsk: 'supersede',
  })
  assert.equal(pendingAskSupersede.status, 202)
  assert.deepEqual(submitted[4]![2], { whenPendingAsk: 'supersede' })

  const withRefs = await call(kernel, 'POST', '/api/conversations/1/input', {
    text: '',
    references: [
      { provider: 'core:workspace', id: 'src/a.ts#L1-L5', label: 'a.ts', hint: 'src' },
      { provider: 'core:workspace', id: 'src/a.ts#L1-L5', label: 'dup ignored' },
      { provider: 'builtin:notes', id: 'topics/overview.md', label: 'Overview', icon: 'file-text' },
    ],
  })
  assert.equal(withRefs.status, 202)
  assert.deepEqual(submitted[5], [
    1,
    '',
    {
      references: [
        { provider: 'core:workspace', id: 'src/a.ts#L1-L5', label: 'a.ts', hint: 'src' },
        { provider: 'builtin:notes', id: 'topics/overview.md', label: 'Overview', icon: 'file-text' },
      ],
    },
  ])

  const emptyRefs = await call(kernel, 'POST', '/api/conversations/1/input', {
    text: 'hello',
    references: [],
  })
  assert.equal(emptyRefs.status, 202)
  assert.deepEqual(submitted[6]![2], {})

  await expectAll400(kernel, 'POST', '/api/conversations/1/input', [
    {}, { text: 1 }, { text: 'x', whenBusy: 'nope' }, { text: 'x', whenPendingAsk: 'answer' },
    { text: 'x', whenPendingAsk: null }, { text: 'x', origin: 'robot' }, { text: 'x', meta: [1] },
    { text: 'x', meta: 'str' }, { text: 'x', attachments: 'a' }, { text: 'x', attachments: ['bad id!'] },
    { text: 'x', references: 'not-array' }, { text: 'x', references: [{ provider: '', id: 'a', label: 'A' }] },
    { text: 'x', references: [{ provider: 'core:workspace', id: 'a', label: 'line1\nline2' }] },
    { text: 'x', references: Array.from({ length: 21 }, (_, idx) => ({ provider: 'core:workspace', id: `f-${idx}.ts`, label: `f-${idx}.ts` })) },
    { text: 'x', replaceFromEntryId: 2 ** 60 }, { text: 'x', replaceFromEntryId: 0 }, { text: 'x', unknown: 1 },
  ])
})

test('fork/withdraw: optional entryId clean anchor; safe positive integer upper bound rejects 2^60; rejects unknown fields and empty title', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'POST', '/api/conversations/1/fork', { entryId: 5, title: 'fork' })
  assert.equal(ok.status, 201)
  assert.deepEqual(calls.forkConversation![0], [1, { entryId: 5, title: 'fork', ownedBy: 'human' }])

  const okOmitted = await call(kernel, 'POST', '/api/conversations/1/fork', {})
  assert.equal(okOmitted.status, 201)
  assert.deepEqual(calls.forkConversation![1], [1, { ownedBy: 'human' }])

  const okTitleOnly = await call(kernel, 'POST', '/api/conversations/1/fork', { title: 'clean anchor fork' })
  assert.equal(okTitleOnly.status, 201)
  assert.deepEqual(calls.forkConversation![2], [1, { title: 'clean anchor fork', ownedBy: 'human' }])

  const okNoBody = await call(kernel, 'POST', '/api/conversations/1/fork')
  assert.equal(okNoBody.status, 201)
  assert.deepEqual(calls.forkConversation![3], [1, { ownedBy: 'human' }])

  await expectAll400(kernel, 'POST', '/api/conversations/1/fork', [
    { entryId: 1.5 }, { entryId: 0 }, { entryId: -1 }, { entryId: 2 ** 60 }, { entryId: '5' },
    { entryId: null }, { title: '' }, { entryId: 1, title: '' }, { extra: 2 }, { entryId: 1, extra: 2 },
  ])
  const w = await call(kernel, 'POST', '/api/conversations/1/withdraw', { submissionId: 9 })
  assert.equal(w.status, 200)
  await expectAll400(kernel, 'POST', '/api/conversations/1/withdraw', [{ submissionId: 2 ** 60 }, {}])

  const p = await call(kernel, 'POST', '/api/conversations/1/promote', { submissionId: 10 })
  assert.equal(p.status, 200)
  assert.deepEqual(calls.promoteQueuedInput![0], [1, { submissionId: 10 }])
  await expectAll400(kernel, 'POST', '/api/conversations/1/promote', [
    { submissionId: 2 ** 60 }, {}, { submissionId: 1, extra: true },
  ])
})

test('reset body: empty handoff string allowed; unknown field rejected', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'POST', '/api/conversations/1/reset', { handoff: '' })
  assert.equal(ok.status, 200)
  assert.deepEqual(calls.resetConversation![0], [1, { handoff: '' }])
  await expect400(kernel, 'POST', '/api/conversations/1/reset', { handoff: 'x', extra: 1 })
})

test('ask answer: every answer value must be string, expectedStateSeq non-negative integer, unknown fields rejected', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'POST', '/api/asks/ask-1/answer', { answers: { a: 'x', b: '' }, expectedStateSeq: 0 })
  assert.equal(ok.status, 200)
  assert.deepEqual(calls.answerAsk![0], ['ask-1', { a: 'x', b: '' }, 0])
  await expectAll400(kernel, 'POST', '/api/asks/ask-1/answer', [
    {}, { answers: [] }, { answers: 'x' }, { answers: { a: 1 } },
    { answers: { a: 'x' }, expectedStateSeq: -1 }, { answers: { a: 'x' }, expectedStateSeq: 1.5 },
    { answers: { a: 'x' }, extra: 1 },
  ])
})

test('GET /api/asks: optional conversationId and status query filters validate and forward cleanly', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)

  const all = await call(kernel, 'GET', '/api/asks')
  assert.equal(all.status, 200)
  assert.equal(calls.listAsks![0], undefined)

  const byConv = await call(kernel, 'GET', '/api/asks?conversationId=42')
  assert.equal(byConv.status, 200)
  assert.deepEqual(calls.listAsks![1], { conversationId: 42 })

  const byStatus = await call(kernel, 'GET', '/api/asks?status=pending')
  assert.equal(byStatus.status, 200)
  assert.deepEqual(calls.listAsks![2], { status: 'pending' })

  const byBoth = await call(kernel, 'GET', '/api/asks?conversationId=42&status=answered')
  assert.equal(byBoth.status, 200)
  assert.deepEqual(calls.listAsks![3], { conversationId: 42, status: 'answered' })

  for (const badQuery of [
    '/api/asks?conversationId=0',
    '/api/asks?conversationId=-1',
    '/api/asks?conversationId=abc',
    '/api/asks?conversationId=',
    '/api/asks?conversationId=999999999999999999999',
    '/api/asks?status=done',
    '/api/asks?status=PENDING',
    '/api/asks?status=',
  ]) {
    await expect400(kernel, 'GET', badQuery, undefined, badQuery)
  }
})

// ---------------------------------------------------------------------------
// Model catalog bodies
// ---------------------------------------------------------------------------

test('models/default: empty object/empty body/explicit null/wrong type/unknown field all 400; partial update passes through', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'PUT', '/api/models/default', { thinkingLevel: 'high' })
  assert.equal(ok.status, 200)
  assert.deepEqual(calls.setDefaultModel![0], [undefined, 'high'])
  const clearModel = await call(kernel, 'PUT', '/api/models/default', { model: '' })
  assert.equal(clearModel.status, 200)
  assert.deepEqual(calls.setDefaultModel![1], ['', undefined])
  const compactionOnly = await call(kernel, 'PUT', '/api/models/default', { compactionModel: 'faux/faux-2', compactionThinkingLevel: 'low' })
  assert.equal(compactionOnly.status, 200)
  assert.deepEqual(calls.setDefaultModel![2], [undefined, undefined, 'faux/faux-2', 'low'])
  await expectAll400(kernel, 'PUT', '/api/models/default', [
    {}, { model: null }, { compactionModel: null }, { compactionThinkingLevel: 1 }, { thinkingLevel: 3 },
    { other: 'high' }, '"str"', '[]', { modelThinking: 'faux/faux-1' }, { modelThinkingLevel: 'high' },
    { modelThinking: 1, modelThinkingLevel: 'high' }, { modelThinkingLevels: [] },
    { modelThinkingLevels: { 'faux/faux-1': 1 } },
    { modelThinking: 'faux/faux-1', modelThinkingLevel: 'high', modelThinkingLevels: {} },
  ])
  const rawEmpty = await call(kernel, 'PUT', '/api/models/default', undefined)
  assert.equal(rawEmpty.status, 400)
  assert.equal(calls.setDefaultModel!.length, 3)
})

test('models/default: complete per-model map saves atomically with global defaults and echoes the result', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const response = await call(kernel, 'PUT', '/api/models/default', {
    model: 'faux/faux-2',
    thinkingLevel: 'medium',
    modelThinkingLevels: { 'faux/faux-1': 'high', 'openrouter/vendor/nested': 'max' },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(calls.setDefaultModel, [[
    'faux/faux-2',
    'medium',
    { 'faux/faux-1': 'high', 'openrouter/vendor/nested': 'max' },
  ]])
  assert.equal(calls.setModelThinkingDefault!.length, 0)
  assert.deepEqual(response.json.modelThinkingLevels, {
    'faux/faux-1': 'high',
    'openrouter/vendor/nested': 'max',
  })
})

test('models/default: per-model pair applies alone or together with regular fields and echoes the full map', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const pairOnly = await call(kernel, 'PUT', '/api/models/default', { modelThinking: 'faux/faux-1', modelThinkingLevel: 'high' })
  assert.equal(pairOnly.status, 200)
  assert.equal(calls.setDefaultModel!.length, 1)
  assert.deepEqual(calls.setDefaultModel![0], [undefined, undefined, { model: 'faux/faux-1', level: 'high' }])
  assert.equal(calls.setModelThinkingDefault!.length, 0)
  assert.equal(pairOnly.json.ok, true)
  assert.deepEqual(pairOnly.json.modelThinkingLevels, { 'faux/faux-1': 'high' })

  const combined = await call(kernel, 'PUT', '/api/models/default', {
    model: 'faux/faux-2',
    modelThinking: 'faux/faux-1',
    modelThinkingLevel: '',
  })
  assert.equal(combined.status, 200)
  assert.deepEqual(calls.setDefaultModel![1], ['faux/faux-2', undefined, { model: 'faux/faux-1', level: '' }])
  assert.equal(calls.setModelThinkingDefault!.length, 0)
  assert.deepEqual(combined.json.modelThinkingLevels, {})
})

test('models/filter: disabledModels required string array; unknown field/wrong type return 400', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'PUT', '/api/models/filter', { provider: 'p', disabledModels: ['m1'] })
  assert.equal(ok.status, 200)
  assert.deepEqual(calls.setDisabledModels![0], ['p', ['m1']])
  await expectAll400(kernel, 'PUT', '/api/models/filter', [
    {}, undefined, { disabledModels: 'x' }, { disabledModels: [1] },
    { provider: 1, disabledModels: [] }, { disabledModels: [], extra: 1 },
  ])
})

test('models/refresh: rejects === "" only (preserves whitespace string); merges provider+providers; rejects invalid force type', async () => {
  const calls = newCallLog()
  const refreshCalls: unknown[] = []
  const kernel = makeKernel(calls)
  ;(kernel.models as { refreshModels?: unknown }).refreshModels = async (options?: unknown) => {
    refreshCalls.push(options)
    return { refreshed: [] } as never
  }
  // Empty body and {} both refresh all providers (2 invocations, 1 record each).
  const emptyBody = await call(kernel, 'POST', '/api/models/refresh', undefined)
  assert.equal(emptyBody.status, 200)
  const emptyObj = await call(kernel, 'POST', '/api/models/refresh', {})
  assert.equal(emptyObj.status, 200)
  assert.deepEqual(refreshCalls[0], {})
  assert.deepEqual(refreshCalls[1], {})
  // Whitespace provider strings are historically accepted (only === '' is rejected); schema preserves compatibility.
  const space = await call(kernel, 'POST', '/api/models/refresh', { provider: ' ' })
  assert.equal(space.status, 200, 'whitespace provider string should pass (=== "" semantics)')
  assert.deepEqual(refreshCalls[2], { providers: [' '] })
  // provider + providers merge.
  const merged = await call(kernel, 'POST', '/api/models/refresh', { provider: 'a', providers: ['b', 'c'], force: true })
  assert.equal(merged.status, 200)
  assert.deepEqual(refreshCalls[3], { providers: ['a', 'b', 'c'], force: true })
  await expectAll400(kernel, 'POST', '/api/models/refresh', [
    { provider: '' }, { providers: ['a', ''] }, { providers: 'a' },
    { force: 1 }, { force: 'yes' }, { extra: true },
  ])
})

test('models/test POST: accepts strictly { provider }; rejects blank/unknown fields like baseUrl or apiKey with 400', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const tested: string[] = []
  ;(kernel.models as { testProviderConnection?: unknown }).testProviderConnection = async (provider: string) => {
    tested.push(provider)
    return {
      provider,
      ok: true,
      status: 'ok',
      reachable: true,
      authenticated: true,
      modelCount: 2,
      latencyMs: 5,
      protocol: 'openai-completions',
      message: 'ok',
    }
  }
  const ok = await call(kernel, 'POST', '/api/models/test', { provider: 'openai' })
  assert.equal(ok.status, 200)
  assert.deepEqual(tested, ['openai'])
  await expectAll400(kernel, 'POST', '/api/models/test', [
    {},
    { provider: '' },
    { provider: '   ' },
    { provider: 123 },
    { provider: 'openai', baseUrl: 'https://evil.example.com' },
    { provider: 'openai', apiKey: 'sk-arbitrary' },
  ])
})

test('providers PUT: requires { providers } object; rejects raw array and wrong/unknown item fields with 400', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const good = {
    id: 'faux', protocol: 'openai', baseUrl: 'https://api.example.com', models: ['m'], enabled: true,
  }
  const wrapped = await call(kernel, 'PUT', '/api/providers', { providers: [good] })
  assert.equal(wrapped.status, 200)
  assert.equal(calls.providersSave!.length, 1)
  for (const nonObj of [[good], '"str"', 42]) {
    const res = await call(kernel, 'PUT', '/api/providers', nonObj)
    assert.equal(res.status, 400, `non-object body should reject with 400: ${JSON.stringify(nonObj)}`)
    assert.equal(res.code, 'invalid_json')
  }
  await expectAll400(kernel, 'PUT', '/api/providers', [
    {}, { providers: 'x' }, { providers: [{}] },
    { providers: [{ ...good, id: 'bad id!' }] }, { providers: [{ ...good, protocol: 'grpc' }] },
    { providers: [{ ...good, baseUrl: 'ftp://x' }] }, { providers: [{ ...good, models: 'm' }] },
    { providers: [{ ...good, enabled: 'yes' }] }, { providers: [{ ...good, extra: 1 }] },
    { providers: [{ id: 'faux', protocol: 'openai', baseUrl: 'https://x', models: [] }] },
    { providers: [good], extra: 1 },
  ])
})

test('credentials PUT: value 1..64k required; unknown field rejected', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'PUT', '/api/credentials/faux', { value: 'k' })
  assert.equal(ok.status, 200)
  assert.deepEqual(calls.credentialSet![0], ['faux', 'k'])
  await expectAll400(kernel, 'PUT', '/api/credentials/faux', [
    { value: '' }, { value: 'k', extra: 1 }, {}, { value: 'x'.repeat(64 * 1024 + 1) },
  ])
})

// ---------------------------------------------------------------------------
// Plugin bodies
// ---------------------------------------------------------------------------

test('actions invoke: input required (null allowed); conversationId positive integer; unknown fields rejected', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const withNull = await call(kernel, 'POST', '/api/actions/builtin:x/echo', { input: null })
  assert.equal(withNull.status, 200)
  const invoked = calls.actionInvoke as unknown[][]
  assert.deepEqual(invoked[0], ['builtin:x', 'echo', null, undefined])
  const withCtx = await call(kernel, 'POST', '/api/actions/builtin:x/echo', { input: { a: 1 }, conversationId: 3 })
  assert.equal(withCtx.status, 200)
  assert.deepEqual(invoked[1]![3], { conversationId: 3 })
  await expectAll400(kernel, 'POST', '/api/actions/builtin:x/echo', [
    {}, { conversationId: 3 }, { input: {}, conversationId: 1.5 },
    { input: {}, conversationId: 0 }, { input: {}, extra: 1 },
  ])
})

test('plugins disable body: accepts force boolean only; body and query force share semantics', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'POST', '/api/plugins/builtin:x/disable', { force: true })
  assert.equal(ok.status, 200)
  assert.deepEqual(calls.pluginDisable![0], ['builtin:x', { force: true }])
  const viaQuery = await call(kernel, 'POST', '/api/plugins/builtin:x/disable?force=1')
  assert.equal(viaQuery.status, 200)
  assert.deepEqual(calls.pluginDisable![1], ['builtin:x', { force: true }])
  await expect400(kernel, 'POST', '/api/plugins/builtin:x/disable', { force: 'yes' })
  await expect400(kernel, 'POST', '/api/plugins/builtin:x/disable', { extra: 1 })
})

test('plugins config PUT: values map scalars; arrays, nested objects, and unknown fields rejected', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'PUT', '/api/plugins/builtin:x/config', { values: { a: 'x', b: 1, c: null, d: true } })
  assert.equal(ok.status, 200)
  assert.deepEqual(calls.pluginConfig![0], ['builtin:x', { a: 'x', b: 1, c: null, d: true }])
  await expectAll400(kernel, 'PUT', '/api/plugins/builtin:x/config', [
    {}, { values: [] }, { values: 'x' }, { values: { nested: { deep: 1 } } },
    { values: { arr: [1] } }, { values: {}, extra: 1 },
  ])
})

// ---------------------------------------------------------------------------
// Node bodies (issue / upgrade / forward / env exec)
// ---------------------------------------------------------------------------

test('nodes issue: non-empty nodeId required; optional hubUrl validated; unknown fields rejected at HTTP boundary', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'POST', '/api/nodes/issue', { nodeId: 'node.a-1' })
  assert.equal(ok.status, 201)
  assert.equal(calls.issueNodeToken![0], 'node.a-1')
  const withHub = await call(kernel, 'POST', '/api/nodes/issue', { nodeId: 'node.a-2', hubUrl: 'https://hub.example.com:3202' })
  assert.equal(withHub.status, 201)
  assert.deepEqual(calls.issueNodeToken![1], ['node.a-2', { hubUrl: 'https://hub.example.com:3202' }])
  await expectAll400(kernel, 'POST', '/api/nodes/issue', [
    {}, { nodeId: '' }, { nodeId: 1 }, { nodeId: 'node.a-1', hubUrl: 'not-a-url' },
    { nodeId: 'node.a-1', hubUrl: 'ftp://hub.example.com' }, { nodeId: 'node.a-1', hubUrl: 123 },
    { nodeId: 'x', extra: 1 },
  ])
})

test('nodes endpoints and issue: wrong methods return 404', async () => {
  const kernel = makeKernel()
  const postEndpoints = await call(kernel, 'POST', '/api/nodes/endpoints')
  assert.equal(postEndpoints.status, 404)
  const delIssue = await call(kernel, 'DELETE', '/api/nodes/issue')
  assert.equal(delIssue.status, 404)
})

test('core-operation-router: supports per-route pathParams/validators, query aliases, pre-merge bodySchema, and raw body/query/path ctx', async () => {
  const ops = [
    {
      key: 'items.get',
      domain: 'items',
      id: 'get',
      description: 'Get item',
      inputSchema: {
        type: 'object',
        properties: { itemId: { type: 'integer', minimum: 1 }, parentId: { type: 'integer', minimum: 1 } },
        required: ['itemId'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      http: {
        method: 'GET',
        path: '/api/items/:id',
        pathParams: { id: 'itemId' },
        pathValidators: { id: 'positiveInt' },
        queryParams: { parent: 'parentId' },
        bodyMode: 'none',
      },
      cli: { command: ['items', 'get'] },
      action: false,
    },
    {
      key: 'items.send',
      domain: 'items',
      id: 'send',
      description: 'Send to item',
      inputSchema: {
        type: 'object',
        properties: { targetId: { type: 'string' }, text: { type: 'string' }, wait: { type: 'boolean' } },
        required: ['targetId', 'text'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      http: {
        method: 'POST',
        path: '/api/items/:id',
        pathParams: { id: 'targetId' },
        pathValidators: { id: 'id' },
        queryParams: ['wait'],
        bodyMode: 'required',
        bodySchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
      },
      cli: { command: ['items', 'send'] },
      action: false,
    },
  ] as const satisfies readonly CoreOperationSpec[]

  // Compiled once; handlers bind the (here unused) kernel per request.
  const dispatchFor = createCoreOperationRouter(ops, () => ({
    'items.get': (input, ctx) => ({ input, ctxPath: ctx.path, ctxQuery: ctx.query }),
    'items.send': (input, ctx) => ({ input, ctxBody: ctx.body, ctxQuery: ctx.query, ctxPath: ctx.path }),
  }))
  const dispatch = dispatchFor(undefined)

  const callRouter = async (method: string, path: string, body?: unknown) => {
    const url = new URL(`http://127.0.0.1${path}`)
    const req = new Request(url, {
      method,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    })
    const segments = url.pathname.split('/').filter(Boolean)
    if (segments[0] === 'api') segments.shift()
    return (await dispatch({ request: req, method, segments, url, sse: { maxPendingBytes: DEFAULT_MAX_PENDING_BYTES, keepaliveMs: DEFAULT_KEEPALIVE_MS } }, undefined))!
  }

  // GET uses positiveInt validator -> rejects 'abc' with 400
  await assert.rejects(() => callRouter('GET', '/api/items/abc'), (err: { code?: string; status?: number }) => err.code === 'validation_error' && err.status === 400)
  // GET maps ?parent=9 -> parentId: 9
  const got = await (await callRouter('GET', '/api/items/42?parent=9')).json() as Record<string, unknown>
  assert.deepEqual(got.input, { itemId: 42, parentId: 9 })
  assert.deepEqual(got.ctxPath, { itemId: 42 })
  assert.deepEqual(got.ctxQuery, { parentId: 9 })

  // POST uses its own route pathParams (targetId) & 'id' validator (accepts 'alpha-1')
  const sent = await (await callRouter('POST', '/api/items/alpha-1?wait=1', { text: 'hello' })).json() as Record<string, unknown>
  assert.deepEqual(sent.input, { targetId: 'alpha-1', text: 'hello', wait: true })
  assert.deepEqual(sent.ctxBody, { text: 'hello' })
  assert.deepEqual(sent.ctxQuery, { wait: true })
  assert.deepEqual(sent.ctxPath, { targetId: 'alpha-1' })

  // Query-only `wait` rejected when placed in JSON body via pre-merge bodySchema
  await assert.rejects(
    () => callRouter('POST', '/api/items/alpha-1', { text: 'hello', wait: true }),
    (err: { code?: string; status?: number }) => err.code === 'validation_error' && err.status === 400,
  )
})

test('nodes upgrade: attemptId disallowed; targetVersion preserves leading/trailing whitespace passthrough; strict SemVer and URL checks', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  // Empty body allowed (upgrade to latest).
  const empty = await call(kernel, 'POST', '/api/nodes/node-a/upgrade')
  assert.equal(empty.status, 200)
  assert.deepEqual(calls.upgradeNode![0], ['node-a', {}])
  // Valid trimmed version preserves original value passthrough (matches original validate-after-trim behavior).
  const spaced = await call(kernel, 'POST', '/api/nodes/node-a/upgrade', { targetVersion: '  v1.2.3  ' })
  assert.equal(spaced.status, 200)
  assert.deepEqual(calls.upgradeNode![1], ['node-a', { targetVersion: '  v1.2.3  ' }])
  await expectAll400(kernel, 'POST', '/api/nodes/node-a/upgrade', [
    { attemptId: 'user-controlled' }, { force: 'yes' }, { registryUrl: 'javascript:alert(1)' },
    { registryUrl: 'ftp://x' }, { targetVersion: null }, { targetVersion: 1 },
    { targetVersion: 'x'.repeat(65) }, { targetVersion: '   ' }, { targetVersion: '1.2' },
    { targetVersion: '1.2.3-+bad' },
  ])
  // upgrade/check?registryUrl rejects non-http(s) URLs as well.
  const badCheck = await call(kernel, 'GET', '/api/nodes/node-a/upgrade/check?registryUrl=ftp://x')
  assert.equal(badCheck.status, 400)
  const okCheck = await call(kernel, 'GET', '/api/nodes/node-a/upgrade/check?registryUrl=https://registry.example.com')
  assert.equal(okCheck.status, 200)
})

test('nodes forward: host names forbid whitespace and control chars, port 1..65535, unknown fields rejected', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const ok = await call(kernel, 'POST', '/api/nodes/node-a/forward', { listenHost: '127.0.0.1', listenPort: 18080, targetPort: 80 })
  assert.equal(ok.status, 201)
  const forwards = calls.startNodeForward as unknown[][]
  assert.deepEqual(forwards[0]![1], {
    listenHost: '127.0.0.1', listenPort: 18080, targetPort: 80,
  })
  const withTarget = await call(kernel, 'POST', '/api/nodes/node-a/forward', { listenHost: 'db.internal', listenPort: 1, targetHost: 'remote', targetPort: 2 })
  assert.equal(withTarget.status, 201)
  assert.deepEqual(forwards[1]![1], {
    listenHost: 'db.internal', listenPort: 1, targetHost: 'remote', targetPort: 2,
  })
  await expectAll400(kernel, 'POST', '/api/nodes/node-a/forward', [
    {}, { listenHost: '127.0.0.1', listenPort: 18080 },
    { listenHost: 'x', listenPort: 1, targetPort: 2, targetHost: 'bad host' },
    { listenHost: 'x', listenPort: 1, targetPort: 2, targetHost: ' leading' },
    { listenHost: 'a b', listenPort: 1, targetPort: 2 }, { listenHost: 'a\tb', listenPort: 1, targetPort: 2 },
    { listenHost: 'a\x01b', listenPort: 1, targetPort: 2 }, { listenHost: '', listenPort: 1, targetPort: 2 },
    { listenHost: 'x', listenPort: 0, targetPort: 2 }, { listenHost: 'x', listenPort: 65536, targetPort: 2 },
    { listenHost: 'x', listenPort: 1.5, targetPort: 2 }, { listenHost: 'x', listenPort: 1, targetPort: 2, extra: true },
  ])
})

test('env exec: command shape, env key/value, absolute cwd, numeric bounds, and unknown fields', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const str = await call(kernel, 'POST', '/api/env/exec', { command: 'echo hi' })
  assert.equal(str.status, 200)
  const execs = calls.execEnv as Array<{ command: string | string[] }>
  assert.deepEqual(execs[0]!.command, 'echo hi')
  const arr = await call(kernel, 'POST', '/api/env/exec', { command: ['echo', 'hi'], cwd: 'C:\\work', nodeId: 'n1', conversationId: 2, env: { A_B: 'v' }, timeoutMs: 5000 })
  assert.equal(arr.status, 200)
  assert.deepEqual(calls.execEnv![1], {
    command: ['echo', 'hi'], cwd: 'C:\\work', nodeId: 'n1', conversationId: 2, env: { A_B: 'v' }, timeoutMs: 5000,
  })
  const unc = await call(kernel, 'POST', '/api/env/exec', { command: 'x', cwd: '\\\\srv\\share\\dir' })
  assert.equal(unc.status, 200)
  const maxTimeout = await call(kernel, 'POST', '/api/env/exec', { command: 'x', timeoutMs: 1800000 })
  assert.equal(maxTimeout.status, 200)
  await expectAll400(kernel, 'POST', '/api/env/exec', [
    {}, { command: '' }, { command: ' ' }, { command: [] }, { command: [1] }, { command: 1 },
    { command: 'x', nodeId: 'bad node!' }, { command: 'x', nodeId: '' }, { command: 'x', cwd: 'relative/dir' },
    { command: 'x', cwd: 'C:relative' }, { command: 'x', conversationId: 0 }, { command: 'x', conversationId: 1.5 },
    { command: 'x', env: { 'bad-key': 'v' } }, { command: 'x', env: { A: 1 } }, { command: 'x', env: { A: 'v\u0000w' } },
    { command: 'x', timeoutMs: 0 }, { command: 'x', timeoutMs: 1800001 }, { command: 'x', stream: 'yes' },
    { command: 'x', unknown: 1 },
  ])
})

// ---------------------------------------------------------------------------
// Auth compatibility and diagnostic errors
// ---------------------------------------------------------------------------

test('auth setup/login: rejects unknown fields while validating password shape strictly', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  await expect400(kernel, 'POST', '/api/auth/setup', { password: 'long-enough-password', extra: 1 })
  await expect400(kernel, 'POST', '/api/auth/login', { password: 'long-enough-password', extra: 1 })
  assert.deepEqual(calls.authSetup, [])
  assert.deepEqual(calls.authLogin, [])
  await expect400(kernel, 'POST', '/api/auth/setup', {})
  await expect400(kernel, 'POST', '/api/auth/setup', { password: '' })
  await expect400(kernel, 'POST', '/api/auth/setup', { password: 1 })
})

test('schema rejection attaches AJV field path diagnostics (details.errors non-empty, identifies failing fields)', async () => {
  await assert.rejects(
    handleApi(
      new Request('http://hub/api/models/filter', {
        method: 'PUT',
        body: JSON.stringify({ disabledModels: 'x', provider: 1 }),
        headers: { 'content-type': 'application/json' },
      }),
      makeKernel(),
    ),
    (error: unknown) => {
      assert.ok(error instanceof ValidationError, 'error type must be ValidationError (HelmxError 400 subclass)')
      const details = (error as ValidationError).details as { errors?: Array<{ instancePath?: string }> } | undefined
      assert.ok(Array.isArray(details?.errors) && details!.errors!.length > 0, 'details.errors must list AJV errors')
      const paths = details!.errors!.map((e) => e.instancePath).join(' ')
      assert.match(paths, /disabledModels/)
      assert.match(paths, /provider/)
      return true
    },
  )
})

// ---------------------------------------------------------------------------
// UTF-16 code-unit length bounds: AJV maxLength counts code points, so non-BMP chars (surrogate pairs)
// would pass wider schema limits; explicit string.length guards restore exact limits.
// 1 emoji = 1 code point = 2 UTF-16 code units = 4 UTF-8 bytes; counterexamples all stay under body byte cap.
// ---------------------------------------------------------------------------

test('UTF-16 code-unit length caps: emoji counterexamples are not loosened by AJV code-point counting (fork 200 / credential 64k / forward 255)', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  const emoji = '\uD83D\uDE00'
  // fork title <= 200 code units: 101 emoji = 101 code points (schema accepts) / 202 code units (original rejects) -> 400.
  await expect400(kernel, 'POST', '/api/conversations/1/fork', { entryId: 1, title: emoji.repeat(101) })
  // Boundary value accepted: 50 emoji + 100 ASCII = 150 code points / 200 code units -> 201.
  const forkOk = await call(kernel, 'POST', '/api/conversations/1/fork', {
    entryId: 1, title: emoji.repeat(50) + 'a'.repeat(100),
  })
  assert.equal(forkOk.status, 201)
  // credential value <= 64k code units: 32769 emoji = 65538 code units (131076 bytes, within body limit) -> 400;
  // 32768 emoji = 65536 code units exact boundary -> 200.
  await expect400(kernel, 'PUT', '/api/credentials/faux', { value: emoji.repeat(32769) })
  const credOk = await call(kernel, 'PUT', '/api/credentials/faux', { value: emoji.repeat(32768) })
  assert.equal(credOk.status, 200)
  // forward host names <= 255 code units: 'a' + 128 emoji = 129 code points / 257 code units -> 400 (both listenHost & targetHost).
  await expect400(kernel, 'POST', '/api/nodes/node-a/forward', {
    listenHost: 'a' + emoji.repeat(128), listenPort: 1, targetPort: 2,
  })
  await expect400(kernel, 'POST', '/api/nodes/node-a/forward', {
    listenHost: 'h', listenPort: 1, targetPort: 2, targetHost: 'a' + emoji.repeat(128),
  })
  const fwdOk = await call(kernel, 'POST', '/api/nodes/node-a/forward', {
    listenHost: 'a' + emoji.repeat(127), listenPort: 1, targetPort: 2,
  })
  assert.equal(fwdOk.status, 201, 'a + 127 emoji = 255 code units exact boundary should pass')
})

test('input/reset/compact UTF-16 caps govern both parser functions and HTTP mixed text', async () => {
  const emoji = '\uD83D\uDE00'
  const mixed = emoji.repeat(200000) + 'a'.repeat(124289)
  assert.equal(mixed.length, 524289)
  const kernel = makeKernel()
  for (const [path, field] of [
    ['/api/conversations/1/input', 'text'],
    ['/api/conversations/1/reset', 'handoff'],
    ['/api/conversations/1/compact', 'instructions'],
  ] as const) {
    const body = { [field]: mixed }
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 1024 * 1024)
    await expect400(kernel, 'POST', path, body)
  }
  // 262145 emoji = 524290 code units > 524288 (original rejection); UTF-8 size is 1048580 bytes, triggering
  // HTTP 413 body limit first, so verify parser-layer boundary rejection directly too.
  assert.throws(() => parseInputBody({ text: emoji.repeat(262145) }), ValidationError)
  assert.throws(() => parseConversationResetBody({ handoff: emoji.repeat(262145) }), ValidationError)
  assert.throws(() => parseConversationCompactBody({ instructions: emoji.repeat(262145) }), ValidationError)
  // Exact boundary accepted: 262144 emoji = 524288 code units.
  assert.equal(parseInputBody({ text: emoji.repeat(262144) }).text.length, 524288)
  assert.deepEqual(parseConversationResetBody({ handoff: emoji.repeat(262144) }), {
    handoff: emoji.repeat(262144),
  })
  assert.deepEqual(parseConversationCompactBody({ instructions: emoji.repeat(262144) }), {
    instructions: emoji.repeat(262144),
  })
})

// ---------------------------------------------------------------------------
// Thin-dispatch routing parity (extra segments 404 / mismatched methods 405|404 per domain)
// ---------------------------------------------------------------------------

test('routing dispatch never treats Object.prototype properties as domain handlers', async () => {
  const kernel = makeKernel()
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const response = await call(kernel, 'GET', `/api/${name}`)
    assert.equal(response.status, 404, name)
    assert.equal(response.code, 'not_found', name)
  }
})

test('empty body passes through endpoint schema, skipping service call when required fields are missing', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)
  await expect400(kernel, 'POST', '/api/nodes/node-a/forward')
  assert.deepEqual(calls.startNodeForward, [])
  const reset = await call(kernel, 'POST', '/api/conversations/1/reset')
  assert.equal(reset.status, 200)
})

test('routing parity: extra segments and mismatched methods do not cross-route', async () => {
  const kernel = makeKernel()
  // Extra segments / mismatched methods -> 404 (matching original per-domain semantics).
  for (const [m, p] of [
    ['GET', '/api/auth/status/foo'],
    ['GET', '/api/auth/setup'],
    ['GET', '/api/events/x'],
    ['POST', '/api/events'],
    ['GET', '/api/search/x'],
    ['POST', '/api/search'],
    ['GET', '/api/models/providers/extra'],
    ['POST', '/api/models'],
    ['PUT', '/api/models/refresh'],
    ['GET', '/api/providers/x'],
    ['GET', '/api/plugins/config'],
    ['POST', '/api/plugins/builtin:x/config/extra'],
    ['GET', '/api/plugins/builtin:x/manifest/extra'],
    ['GET', '/api/nodes/n1/upgrade/check/extra'],
    ['PUT', '/api/nodes/issue'],
    ['GET', '/api/conversations/1/input/x'],
    ['DELETE', '/api/asks/ask-1'],
    ['PUT', '/api/actions/a/b'],
    ['POST', '/api/artifacts/a/content'],
    ['GET', '/api/env/exec'],
  ] as const) {
    const res = await call(kernel, m, p)
    assert.equal(res.status, 404, `${m} ${p} should 404`)
  }
  // Non-GET on skills collection: preserves requireIdParam('') -> 400.
  await expect400(kernel, 'POST', '/api/skills')
  // Mismatched methods -> 405 on conversation/profile collections & items, providers, and plugin config.
  for (const [m, p] of [
    ['PUT', '/api/conversations'],
    ['POST', '/api/conversations/1'],
    ['PUT', '/api/profiles'],
    ['POST', '/api/profiles/assistant'],
    ['POST', '/api/providers'],
    ['POST', '/api/plugins/builtin:x/config'],
    ['POST', '/api/plugins/builtin:x/manifest'],
  ] as const) {
    const res = await call(kernel, m, p)
    assert.equal(res.status, 405, `${m} ${p} should 405`)
    assert.equal(res.code, 'method_not_allowed')
  }
  const manifest = await call(kernel, 'GET', '/api/plugins/builtin:x/manifest')
  assert.equal(manifest.status, 200)
  assert.equal(manifest.json.id, 'builtin:x')
})

// ---------------------------------------------------------------------------
// Conversation and Profile thinkingLevel / model reference validation
// ---------------------------------------------------------------------------

test('conversation HTTP accepts valid thinkingLevel and clear override, rejects unknown values/types', () => {
  for (const thinkingLevel of ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.deepEqual(parseConversationPatch({ thinkingLevel }), { thinkingLevel })
  }
  for (const thinkingLevel of [null, 1, 'highest']) assert.throws(() => parseConversationPatch({ thinkingLevel }))
})

test('model IDs may contain slashes; HTTP init/patch/Profile save preserve full references', () => {
  const model = 'gateway/group/smart'
  assert.equal(parseConversationInit({ model }).model, model)
  assert.equal(parseConversationPatch({ model }).model, model)
  assert.equal(parseProfileBody({ id: 'worker', model }, { requireId: true }).model, model)
})

test('Profile HTTP saves thinkingLevel; empty string clears it back to global default', () => {
  assert.equal(parseProfileBody({ id: 'worker', thinkingLevel: 'high' }, { requireId: true }).thinkingLevel, 'high')
  assert.equal(parseProfileBody({ id: 'worker', thinkingLevel: '' }, { requireId: true }).thinkingLevel, undefined)
  for (const thinkingLevel of [null, 1, 'highest']) {
    assert.throws(() => parseProfileBody({ id: 'worker', thinkingLevel }, { requireId: true }))
  }
})

test('Profile HTTP accepts boolean restrictToCwd; non-boolean rejects', () => {
  assert.equal(parseProfileBody({ id: 'worker', restrictToCwd: true }, { requireId: true }).restrictToCwd, true)
  assert.equal(parseProfileBody({ id: 'worker', restrictToCwd: false }, { requireId: true }).restrictToCwd, false)
  assert.equal(parseProfileBody({ id: 'worker' }, { requireId: true }).restrictToCwd, undefined)
  for (const restrictToCwd of [null, 1, 'true']) {
    assert.throws(() => parseProfileBody({ id: 'worker', restrictToCwd }, { requireId: true }))
  }
})

test('conversations/asks router parity: strict ?wait=1, bodySchema separation, non-empty PATCH, 405 vs 404', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)

  // 1. POST /api/conversations/:id/input rejects `wait` in JSON body and `?wait=0` / `?wait=false`.
  await expect400(kernel, 'POST', '/api/conversations/1/input', { text: 'hi', wait: true })
  await expect400(kernel, 'POST', '/api/conversations/1/input?wait=0', { text: 'hi' })
  await expect400(kernel, 'POST', '/api/conversations/1/input?wait=false', { text: 'hi' })

  // 2. PATCH /api/conversations/:id rejects empty {} body and path-param `conversationId` in body.
  await expect400(kernel, 'PATCH', '/api/conversations/1', {})
  await expect400(kernel, 'PATCH', '/api/conversations/1', { conversationId: 1, title: 'x' })

  // 3. 405 on /api/conversations/bulk-delete and /api/conversations/:id/files/content; 404 on asks/cancel wrong method.
  for (const [m, p] of [
    ['GET', '/api/conversations/bulk-delete'],
    ['POST', '/api/conversations/1/files/content'],
  ] as const) {
    const res = await call(kernel, m, p)
    assert.equal(res.status, 405, `${m} ${p} should 405`)
    assert.equal(res.code, 'method_not_allowed')
  }
  const getCancel = await call(kernel, 'GET', '/api/asks/ask-1/cancel')
  assert.equal(getCancel.status, 404)
})

test('profiles PUT validates matching/optional body.id while rejecting mismatched body.id or unknown profileId', async (t) => {
  const kernel = makeKernel()
  // The guarded PUT semantics (body.id must match the path, existence required) live in the platform
  // `ProfileCatalogPort` implementation, so route the fake target at the real store.
  const dir = await makeTempDir('helmx-profile-put-')
  t.onTestFinished(() => cleanupDir(dir))
  const store = new ProfileService(dir)
  await store.save({ id: 'worker', name: 'Initial' })
  ;(kernel as { profiles: unknown }).profiles = store

  const withMatchingId = await call(kernel, 'PUT', '/api/profiles/worker', { id: 'worker', name: 'Renamed' })
  assert.equal(withMatchingId.status, 200)
  assert.equal(withMatchingId.json.name, 'Renamed')

  const withoutId = await call(kernel, 'PUT', '/api/profiles/worker', { name: 'No Body Id' })
  assert.equal(withoutId.status, 200)
  assert.equal(withoutId.json.name, 'No Body Id')

  await expect400(kernel, 'PUT', '/api/profiles/worker', { id: 'other', name: 'Mismatch' })
  await expect400(kernel, 'PUT', '/api/profiles/worker', { profileId: 'worker', name: 'Forbidden Field' })
  await expect400(kernel, 'PUT', '/api/profiles/worker', { memory: 'removed field' })
})

// ---------------------------------------------------------------------------
// Plugins & Skills CoreOperationRouter parity (501/400/static-before-param)
// ---------------------------------------------------------------------------

test('plugins & skills router parity: unwired pluginManagement 501, static routes, doc query, and skills query validation', async () => {
  const calls = newCallLog()
  const kernel = makeKernel(calls)

  // Without a management port every management route rejects explicitly (no phantom capability, no fallback).
  for (const [m, p, body] of [
    ['POST', '/api/plugins/doctor', { id: 'builtin:x' }],
    ['POST', '/api/plugins/rescan', undefined],
    ['POST', '/api/plugins/install', { source: '/abs/plugin' }],
    ['POST', '/api/plugins/builtin:x/reload', undefined],
    ['POST', '/api/plugins/builtin:x/update', undefined],
    ['POST', '/api/plugins/builtin:x/remove', undefined],
  ] as const) {
    const res = await call(kernel, m, p, body)
    assert.equal(res.status, 501, `${m} ${p} should return 501 when unwired`)
    assert.equal(res.code, 'unsupported_plugin_management')
  }

  // Body schema + path param guards on plugins doctor/disable/config
  await expect400(kernel, 'POST', '/api/plugins/doctor', { target: 'builtin:x' })
  await expect400(kernel, 'POST', '/api/plugins/doctor', { path: '/abs/p', id: 'builtin:x' })
  await expect400(kernel, 'POST', '/api/plugins/builtin:x/disable?force=maybe')
  await expect400(kernel, 'PUT', '/api/plugins/builtin:x/config', { id: 'other', values: { a: 1 } })

  // GET /api/plugins/:id/docs/:name?conversationId=N switches between global and session docs
  const globalDoc = await call(kernel, 'GET', '/api/plugins/builtin:x/docs/board')
  assert.equal(globalDoc.status, 200)
  const badDocName = await call(kernel, 'GET', '/api/plugins/builtin:x/docs/.bad')
  assert.equal(badDocName.status, 400)
  const badConvId = await call(kernel, 'GET', '/api/plugins/builtin:x/docs/board?conversationId=0')
  assert.equal(badConvId.status, 400)
  const sessionDoc = await call(kernel, 'GET', '/api/plugins/builtin:x/docs/board?conversationId=3')
  assert.equal(sessionDoc.status, 404) // makeKernel stub throws 404 from getPublicSessionDoc

  // Skills GET + path traversal / empty path / invalid id validation
  const skillsList = await call(kernel, 'GET', '/api/skills')
  assert.equal(skillsList.status, 200)
  const skillRead = await call(kernel, 'GET', '/api/skills/demo-skill')
  assert.equal(skillRead.status, 200)
  const skillTraversal = await call(kernel, 'GET', '/api/skills/demo-skill?path=../secret.txt')
  assert.equal(skillTraversal.status, 400)
  assert.equal(skillTraversal.code, 'path_traversal')
  await expect400(kernel, 'GET', '/api/skills/demo-skill?path=')
  await expect400(kernel, 'GET', '/api/skills/.invalid')

  // PUT /api/conversations/:id/runtime-model schema & mutual exclusion
  const rtSet = await call(kernel, 'PUT', '/api/conversations/1/runtime-model', {
    model: 'faux/alt',
    thinkingLevel: 'high',
    resetOnRunEnd: true,
  })
  assert.equal(rtSet.status, 200)
  assert.deepEqual(calls.runtimeModel![0], [1, { model: 'faux/alt', thinkingLevel: 'high', resetOnRunEnd: true }])
  const rtClear = await call(kernel, 'PUT', '/api/conversations/1/runtime-model', { clear: true })
  assert.equal(rtClear.status, 200)
  assert.deepEqual(calls.runtimeModel![1], [1, null])
  await expectAll400(kernel, 'PUT', '/api/conversations/1/runtime-model', [
    {}, { clear: false }, { clear: true, model: 'faux/alt' }, { clear: true, thinkingLevel: 'high' },
    { clear: true, resetOnRunEnd: true }, { clear: false, model: 'faux/alt' }, { thinkingLevel: 'high' },
    { resetOnRunEnd: true }, { model: 'no-slash' }, { model: '' }, { model: 'faux/alt', extra: 1 },
  ])
  const rtGet = await call(kernel, 'GET', '/api/conversations/1/runtime-model')
  assert.equal(rtGet.status, 405)

  // PUT / DELETE /api/skills/:id schema & method checks
  const savedSkill = await call(kernel, 'PUT', '/api/skills/custom-1', {
    skillMd: '---\nname: custom-1\n---\n# Body\n',
    references: { 'references/a.md': 'alpha' },
  })
  assert.equal(savedSkill.status, 200)
  assert.deepEqual(calls.skillSave![0], [
    'custom-1',
    { skillMd: '---\nname: custom-1\n---\n# Body\n', references: { 'references/a.md': 'alpha' } },
  ])
  const deletedSkill = await call(kernel, 'DELETE', '/api/skills/custom-1')
  assert.equal(deletedSkill.status, 200)
  assert.deepEqual(calls.skillDelete, ['custom-1'])
  await expectAll400(kernel, 'PUT', '/api/skills/custom-1', [
    {}, { skillMd: '' }, { skillMd: '   ' }, { skillMd: 123 }, { skillMd: 'ok', references: [] },
    { skillMd: 'ok', references: { 'references/a.md': 1 } }, { skillMd: 'ok', extra: true },
  ])
  await expect400(kernel, 'PUT', '/api/skills/bad:colon', { skillMd: 'ok' })
  await expect400(kernel, 'DELETE', '/api/skills/bad:colon')
  const postSkill = await call(kernel, 'POST', '/api/skills/custom-1', {})
  assert.equal(postSkill.status, 405)
})

test('createCoreRpcClient + createCoreOperationRouter: optional expectedStateSeq on bodyMode=none conversation mutations', async () => {
  const received: Array<{ key: string; input: unknown; body: unknown }> = []
  const dispatch = createCoreOperationRouter(CONVERSATION_CORE_OPERATIONS, () =>
    Object.fromEntries(
      CONVERSATION_CORE_OPERATIONS.map((op) => [
        op.key,
        (input: unknown, ctx: { body: unknown }) => {
          received.push({ key: op.key, input, body: ctx.body })
          return op.key === 'conversations.continue' ? { submissionId: 'sub-cont' } : { ok: true }
        },
      ]),
    ) as never,
  )(undefined)

  const seenBodies: Array<{ method: string; url: string; body: string | undefined }> = []
  const rpc = createCoreRpcClient({
    fetch: async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined
      seenBodies.push({ method, url: urlStr, body: bodyStr })
      const url = new URL(`http://127.0.0.1${urlStr}`)
      const segments = url.pathname.split('/').filter(Boolean)
      if (segments[0] === 'api') segments.shift()
      const res = await dispatch(
        {
          request: new Request(url, init),
          method,
          segments,
          url,
          sse: { maxPendingBytes: DEFAULT_MAX_PENDING_BYTES, keepaliveMs: DEFAULT_KEEPALIVE_MS },
        },
        undefined,
      )
      return res!
    },
  })

  await rpc.call('conversations.continue', { conversationId: 3, wait: true })
  await rpc.call('conversations.continue', { conversationId: 3, wait: true, expectedStateSeq: 7 })
  await rpc.call('conversations.abort', { conversationId: 3 })
  await rpc.call('conversations.abort', { conversationId: 3, expectedStateSeq: 8 })
  await rpc.call('conversations.delete', { conversationId: 3 })
  await rpc.call('conversations.delete', { conversationId: 3, expectedStateSeq: 9 })

  assert.deepEqual(seenBodies, [
    { method: 'POST', url: '/api/conversations/3/continue?wait=true', body: undefined },
    { method: 'POST', url: '/api/conversations/3/continue?wait=true', body: JSON.stringify({ expectedStateSeq: 7 }) },
    { method: 'POST', url: '/api/conversations/3/abort', body: undefined },
    { method: 'POST', url: '/api/conversations/3/abort', body: JSON.stringify({ expectedStateSeq: 8 }) },
    { method: 'DELETE', url: '/api/conversations/3', body: undefined },
    { method: 'DELETE', url: '/api/conversations/3', body: JSON.stringify({ expectedStateSeq: 9 }) },
  ])
  assert.deepEqual(received, [
    { key: 'conversations.continue', input: { conversationId: 3, wait: true }, body: {} },
    { key: 'conversations.continue', input: { conversationId: 3, wait: true, expectedStateSeq: 7 }, body: { expectedStateSeq: 7 } },
    { key: 'conversations.abort', input: { conversationId: 3 }, body: {} },
    { key: 'conversations.abort', input: { conversationId: 3, expectedStateSeq: 8 }, body: { expectedStateSeq: 8 } },
    { key: 'conversations.delete', input: { conversationId: 3 }, body: {} },
    { key: 'conversations.delete', input: { conversationId: 3, expectedStateSeq: 9 }, body: { expectedStateSeq: 9 } },
  ])

  for (const [method, path, payload] of [
    ['POST', '/api/conversations/3/continue', { expectedStateSeq: 1, extra: true }],
    ['POST', '/api/conversations/3/abort', { extra: true }],
    ['DELETE', '/api/conversations/3', { expectedStateSeq: -1 }],
  ] as const) {
    const url = new URL(`http://127.0.0.1${path}`)
    const segments = url.pathname.split('/').filter(Boolean)
    if (segments[0] === 'api') segments.shift()
    await assert.rejects(
      async () =>
        dispatch(
          {
            request: new Request(url, {
              method,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            }),
            method,
            segments,
            url,
            sse: { maxPendingBytes: DEFAULT_MAX_PENDING_BYTES, keepaliveMs: DEFAULT_KEEPALIVE_MS },
          },
          undefined,
        ),
      (err: unknown) => err instanceof HelmxError && err.status === 400,
      `${method} ${path} must reject invalid optional-CAS body`,
    )
  }
})
