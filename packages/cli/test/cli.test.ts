/**
 * End-to-end core CLI tests against an in-process HTTP mock Hub:
 * conversations CRUD, thinkingLevel, asks, skills, providers/credentials, artifacts, search, models & filter.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  assertMatches,
  makeConversationSummary,
  makePluginSummary,
  openMockHubCli,
  openOfflineCli,
} from './helpers/cli-harness.js'

test('personal assistant preference uses the same document as sidebar preferences', async t => {
  const sidebarViews = { pinnedOrder: ['builtin:notes/library'], pinnedOverrides: {} }
  const { json, fail } = await openMockHubCli(t, {
    'GET /api/preferences/ui': () => ({ body: { assistantConversationId: 5, sidebarViews } }),
    'PUT /api/preferences/ui': body => ({ body }),
  })
  const command = ['preferences', 'ui']
  assert.deepEqual(await json([...command, '--assistant', '17']), { assistantConversationId: 17, sidebarViews })
  assert.deepEqual(await json([...command, '--assistant', 'none']), { sidebarViews })
  assert.deepEqual(await json([...command, '--reset']), { assistantConversationId: 5, sidebarViews: { pinnedOrder: [], pinnedOverrides: {} } })
  await fail([...command, '--assistant', '0'], 'invalid_flag_value')
})

test('conversations list (protocol-driven): queryParams mapping and client-side validation', async (t) => {
  const routes = [
    [['conversations', 'list'], '/api/conversations'],
    [['conversations', 'list', '--conversation-ids', '[3,2]', '--sort', 'createdAt'], '/api/conversations?conversationIds=%5B3%2C2%5D&sort=createdAt'],
    [['conversations', 'list', '--parent', '3'], '/api/conversations?parentConversationId=3'],
    [['conversations', 'list', '--parent', '3', '--profile', 'worker'], '/api/conversations?profileId=worker&parentConversationId=3'],
    [['conversations', 'list', '--owned-by', 'helmx', '--level', 'top'], '/api/conversations?ownedBy=helmx&level=top'],
    [['conversations', 'list', '--level', 'all', '--parent', '3', '--limit', '2', '--cursor', 'page2'], '/api/conversations?parentConversationId=3&level=all&limit=2&cursor=page2'],
  ] as const
  const page = { conversations: [makeConversationSummary({ id: 9, title: 'Example' })], nextCursor: 'page2' }
  const { hub, jsonRequest, fail, run } = await openMockHubCli(t,
    Object.fromEntries(routes.map(([, path]) => [`GET ${path}`, () => ({ body: page })])),
  )
  for (const [argv, path] of routes) {
    assert.deepEqual(await jsonRequest(argv, { method: 'GET', path }), page)
  }
  const human = await run(['conversations', 'list'])
  assert.equal(human.code, 0)
  assert.match(human.out, /more: --cursor page2/)
  for (const bad of ['abc', '0', '-1', '2.5']) {
    const r = await run(['conversations', 'list', '--parent', bad, '--json'])
    assert.equal(r.code, 1)
    assert.match(r.err, /parent/i)
  }
  assert.equal(hub.hits.filter((h) => h.path.includes('parentConversationId=')).length, 3)
  for (const flag of ['--all', '--top-level']) await fail(['conversations', 'list', flag], 'unknown_flag')
  await fail(['conversations', 'list', '--owned-by', 'bot'], 'invalid_flag_value', { match: /ownedBy/ })
  await fail(['conversations', 'list', 'extra'], 'unexpected_positional')
})

test('thinkingLevel CLI passthrough: global default, per-model, conversation override, and Profile merge', async (t) => {
  const { hub, json, run } = await openMockHubCli(t, {
    'PUT /api/models/default': (body) => ({ body }),
    'PATCH /api/conversations/7': (body) => ({ body }),
    'GET /api/profiles/worker': () => ({ body: { id: 'worker', model: 'faux/model', name: 'Worker' } }),
    'PUT /api/profiles/worker': (body) => ({ body }),
  }, { env: { HELMX_CONVERSATION_ID: '7' } })

  for (const [argv, expected] of [
    [['models', 'default', '--thinking', 'high'], { thinkingLevel: 'high' }],
    [['models', 'default', '--compaction', 'faux/compact-model', '--compaction-thinking', 'low'], { compactionModel: 'faux/compact-model', compactionThinkingLevel: 'low' }],
    [['models', 'default', '--compaction=', '--compaction-thinking='], { compactionModel: '', compactionThinkingLevel: '' }],
    [['models', 'default', '--model-thinking', 'openrouter/vendor/nested-model=high'], { modelThinking: 'openrouter/vendor/nested-model', modelThinkingLevel: 'high' }],
    [['models', 'default', '--model-thinking', 'openrouter/vendor/nested-model='], { modelThinking: 'openrouter/vendor/nested-model', modelThinkingLevel: '' }],
    [['models', 'default', '--thinking', 'low', '--model-thinking', 'faux/faux-1=max'], { thinkingLevel: 'low', modelThinking: 'faux/faux-1', modelThinkingLevel: 'max' }],
    [['conversations', 'update', '--current', '--thinking', 'null'], { thinkingLevel: null }],
    [['profiles', 'update', 'worker', '--thinking', 'high'], { id: 'worker', model: 'faux/model', name: 'Worker', thinkingLevel: 'high' }],
  ] as const) {
    assert.deepEqual(await json(argv), expected)
  }

  const hitsBefore = hub.hits.length
  const bad = await run(['models', 'default', '--model-thinking', 'faux/faux-1', '--json'])
  assert.equal(bad.code, 1)
  assert.ok(bad.err.includes('model-thinking'))
  assert.equal(hub.hits.length, hitsBefore)
})

test('conversations create/send/abort/update/delete paths, bodies, validation, and --current', async (t) => {
  const { hub, ok, json, jsonRequest, fail, run, lastHit, requestBody } = await openMockHubCli(t, {
    'POST /api/conversations': (body) => ({ body: { id: 7, ...(body as object) } }),
    'POST /api/conversations/7/input': (body) => ({ body: { ok: true, echo: body } }),
    'POST /api/conversations/7/abort': () => ({ body: { ok: true } }),
    'PATCH /api/conversations/7': (body) => ({ body: { id: 7, ...(body as object) } }),
    'POST /api/conversations/bulk-delete': (body) => {
      const ids = (body as { ids: number[] }).ids
      const blocked = new Set([1])
      return {
        body: {
          deleted: ids.filter((id) => !blocked.has(id)),
          failures: ids.filter((id) => blocked.has(id)).map((id) => ({ id, code: 'conversation_managed_by_plugin', message: 'conversation is managed by an enabled plugin and cannot be deleted' })),
        },
      }
    },
  })
  const cur7 = { extraEnv: { HELMX_CONVERSATION_ID: '7' } }

  for (const [args, body] of [
    [['--title', 'task', '--tags', 'a,b', '--model', 'openai/gpt'], { title: 'task', tags: ['a', 'b'], model: 'openai/gpt' }],
    [['--title', 'child', '--parent-conversation-id', '7'], { title: 'child', parentConversationId: 7 }],
  ] as const) {
    const created = await jsonRequest<{ id: number }>(['conversations', 'create', ...args], { method: 'POST', path: '/api/conversations', body })
    assert.equal(created.id, 7)
  }
  const hitsBeforeBad = hub.hits.length
  for (const bad of ['0', '-1', '1.5', 'abc', '9007199254740992']) await fail(['conversations', 'create', '--parent-conversation-id', bad], 'invalid_flag_value')
  assert.equal(hub.hits.length, hitsBeforeBad)

  for (const [argv, expectedBody] of [
    [['send', '7', '你好 世界', '--when-busy', 'followUp'], { text: '你好 世界', whenBusy: 'followUp' }],
    [['send', '7', 'think once', '--model', 'tier/deep', '--thinking', 'high'], { text: 'think once', model: 'tier/deep', thinkingLevel: 'high' }],
    [['send', '7', 'switch session', '--model', 'tier/deep', '--model-scope', 'session'], { text: 'switch session', model: 'tier/deep', modelScope: 'session' }],
  ] as const) {
    await jsonRequest(argv, { method: 'POST', path: '/api/conversations/7/input', body: expectedBody })
  }
  for (const argv of [
    ['send', '7', 'x', '--model-scope', 'session'],
    ['send', '7', 'x', '--model', 'tier/deep', '--model-scope', 'forever'],
    ['send', '7', 'x', '--model', 'noslash'],
    ['send', '7', 'x', '--thinking', 'ultra'],
  ]) await fail(argv, 'invalid_flag_value')

  await jsonRequest(['send', '--current', 'hi'], { method: 'POST', path: '/api/conversations/7/input', body: { text: 'hi' } }, cur7)
  await jsonRequest(['abort', '--current'], { method: 'POST', path: '/api/conversations/7/abort' }, cur7)

  for (const [argv, expectedBody] of [
    [['conversations', 'update', '7', '--pinned', '--unread=false'], { pinned: true, unread: false }],
    [['conversations', 'update', '7', '--clear-error'], { clearError: true }],
    [['conversations', 'update', '7', '--clear-error=false'], { clearError: false }],
    [['conversations', 'update', '7', '--tags', 'archived, review'], { tags: ['archived', 'review'] }],
    [['conversations', 'update', '7', '--tags', '[]'], { tags: [] }],
    [['conversations', 'update', '7', '--model', 'null'], { model: null }],
    [['conversations', 'update', '7', '--model', 'openai/gpt-4o'], { model: 'openai/gpt-4o' }],
  ] as const) {
    await jsonRequest(argv, { method: 'PATCH', path: '/api/conversations/7', body: expectedBody })
  }

  assert.deepEqual(await json(['conversations', 'delete', '7']), { deleted: [7], failures: [] })
  assert.deepEqual(lastHit()?.body, { ids: [7] })

  assert.deepEqual(await requestBody(['conversations', 'delete', '--current', '--expected-archived=false'], cur7), { ids: [7], expectedArchived: false })
  await fail(['conversations', 'delete', '7', '--expected-archived=no'], 'invalid_flag_value')
  const ids = Array.from({ length: 1001 }, (_, i) => i + 1)
  const many = await run(['conversations', 'delete', ...ids.map(String), '--expected-archived', '--json'])
  assert.equal(many.code, 1)
  assert.deepEqual(hub.hits.slice(-2).map(hit => hit.body), [
    { ids: ids.slice(0, 1000), expectedArchived: true }, { ids: [1001], expectedArchived: true },
  ])
  assert.deepEqual(JSON.parse(many.out).deleted, ids.slice(1))
  assert.equal(JSON.parse(many.out).failures[0].id, 1)

  const partial = await run(['conversations', 'delete', '1', '7', '--json'])
  assert.equal(partial.code, 1)
  const partialJson = JSON.parse(partial.out) as { deleted: number[]; failures: Array<{ code: string }> }
  assert.deepEqual(partialJson.deleted, [7])
  assert.equal(partialJson.failures[0]?.code, 'conversation_managed_by_plugin')

  assertMatches((await ok(['conversations', 'delete', '7', '7'])).out, ['#7 deleted', 'deleted 1, failed 0'])
  assert.deepEqual(lastHit()?.body, { ids: [7] })

  await fail(['conversations', 'delete', '42', '7'], 'self_delete_forbidden', { extraEnv: { HELMX_ENV: '1', HELMX_CONVERSATION_ID: '42' } })
  await fail(['conversations', 'delete', '7', '--current'], 'conflicting_flags', cur7)
  await fail(['conversations', 'delete'], 'missing_conversation_target')
  assert.deepEqual(await requestBody(['conversations', 'delete', '--current'], cur7), { ids: [7] })

  await fail(['send', '--current', 'x'], 'current_conversation_missing')
  await fail(['send', 'abc', 'x'], 'invalid_id')
  await fail(['abort'], 'missing_conversation_target')
})

test('asks, skills read, providers/credentials, and artifacts', async (t) => {
  const { ok, json, fail, lastHit, requestBody } = await openMockHubCli(t, {
    'POST /api/asks/ask-1/answer': () => ({ body: { askId: 'ask-1', answers: {}, answeredAt: 1 } }),
    'GET /api/asks': () => ({ body: [] }),
    'GET /api/asks?conversationId=21&status=pending': () => ({ body: [] }),
    'GET /api/asks?conversationId=7&status=answered': () => ({ body: [] }),
    'POST /api/conversations/1/input': () => ({ body: { submissionId: 'sub-1' }, status: 202 }),
    'GET /api/skills/demo': () => ({ body: { text: '# title\ncontent' } }),
    'GET /api/skills/demo?path=references%2Fguide.md': () => ({ body: { text: 'manual content' } }),
    'GET /api/providers': () => ({ body: [] }),
    'PUT /api/providers': () => ({ body: [] }),
    'GET /api/credentials': () => ({ body: [{ id: 'openai', configured: true }] }),
    'PUT /api/credentials/openai': () => ({ body: { ok: true } }),
    'DELETE /api/credentials/openai': () => ({ status: 204 }),
    'GET /api/conversations/3/artifacts': () => ({ body: [{ id: 'a1', conversationId: 3, kind: 'upload', name: 'out.txt', path: 'artifacts/3/out.txt', mimeType: 'text/plain', size: 3, createdAt: 0 }] }),
    'GET /api/artifacts/a1/content': () => ({ body: 'abc' }),
  })

  assert.deepEqual(
    await requestBody(['asks', 'answer', 'ask-1', '--answers', '{"field":"value","tags":["a","b"]}', '--expected-state-seq', '10']),
    { answers: { field: 'value', tags: ['a', 'b'] }, expectedStateSeq: 10 },
  )

  await json(['asks', 'list'])
  assert.equal(lastHit()?.path, '/api/asks')
  await json(['asks', 'list', '--conversation', '21', '--status', 'pending'])
  assert.equal(lastHit()?.path, '/api/asks?conversationId=21&status=pending')
  await json(['asks', 'list', '--current', '--status', 'answered'], { extraEnv: { HELMX_CONVERSATION_ID: '7' } })
  assert.equal(lastHit()?.path, '/api/asks?conversationId=7&status=answered')
  await fail(['asks', 'list', '--conversation', '1', '--current'], 'conflicting_flags', { extraEnv: { HELMX_CONVERSATION_ID: '7' } })
  await fail(['asks', 'list', '--conversation', '0'], 'invalid_flag_value')
  await fail(['asks', 'list', '--status', 'done'], 'invalid_flag_value')

  assert.deepEqual(await requestBody(['send', '1', 'hello', '--when-pending-ask', 'reject']), { text: 'hello', whenPendingAsk: 'reject' })
  await fail(['send', '1', 'hello', '--when-pending-ask', 'answer'], 'invalid_flag_value')

  assert.ok((await ok(['skills', 'read', 'demo'])).out.startsWith('# title'))
  assert.deepEqual(await json(['skills', 'read', 'demo', '--path', 'references/guide.md']), { text: 'manual content' })
  assert.equal(lastHit()?.path, '/api/skills/demo?path=references%2Fguide.md')

  await json(['providers', 'set', '--input', '[{"id":"gw","protocol":"openai","baseUrl":"https://x","models":["m"],"enabled":true}]'])
  assert.ok(Array.isArray((lastHit()?.body as { providers?: unknown }).providers))
  assert.deepEqual(await requestBody(['credentials', 'set', 'openai', '--value', 'sk-1']), { value: 'sk-1' })
  await json(['credentials', 'delete', 'openai'])

  assert.equal((await json<Array<{ id: string }>>(['artifacts', 'list', '--current'], { extraEnv: { HELMX_CONVERSATION_ID: '3' } }))[0]?.id, 'a1')
  assert.equal(lastHit()?.path, '/api/conversations/3/artifacts')
  assert.equal((await ok(['artifacts', 'get', 'a1'])).out, 'abc\n')
})

test('search, models list/providers/refresh/test/filter, plugins, status, and strict numeric/value parsing', async (t) => {
  const catalog = {
    models: [
      { provider: 'faux', modelId: 'faux-1', available: true },
      { provider: 'faux', modelId: 'faux-2', available: true, disabled: true },
    ],
    thinkingLevels: {},
  }
  const { hub, ok, json, fail, run, lastHit } = await openMockHubCli(t, {
    'GET /api/search?q=hello+world': () => ({ body: { hits: [{ conversationId: 1, entryId: 2, title: 'Greeting', snippet: 'hello world snippet', highlights: [{ start: 0, end: 5 }, { start: 6, end: 11 }] }], hasMore: false } }),
    'GET /api/search?q=hello+world&limit=10&profileId=worker&ownedBy=helmx&topLevelOnly=true': () => ({ body: { hits: [{ conversationId: 2, entryId: 5, title: 'Worker', snippet: 'hello world worker', highlights: [{ start: 0, end: 11 }] }], hasMore: false } }),
    'GET /api/search?q=hello+world&limit=10&maxPerConversation=3&profileId=worker&ownedBy=helmx&topLevelOnly=true': () => ({ body: { hits: [{ conversationId: 2, entryId: 5, title: 'Worker', snippet: 'hello world worker', highlights: [{ start: 0, end: 11 }] }], hasMore: false } }),
    'GET /api/search?q=hello&conversationIds=%5B1%2C2%2C1%5D&limit=5': () => ({ body: { hits: [], hasMore: false } }),
    'GET /api/search?q=hello&conversationIds=%5B%5D': () => ({ body: { hits: [], hasMore: false } }),
    'GET /api/search?q=hello&limit=5&ownedBy=human': () => ({ body: { hits: [], hasMore: false } }),
    'GET /api/search?q=hello&maxPerConversation=20': () => ({ body: { hits: [], hasMore: false } }),
    'GET /api/search?q=q&limit=25': () => ({ body: { hits: [], hasMore: false } }),
    'GET /api/models': () => ({ body: { models: [{ provider: 'openai', modelId: 'gpt', available: true }, { provider: 'anthropic', modelId: 'sonnet', label: 'Claude Sonnet', available: true }], thinkingLevels: {} } }),
    'GET /api/models/providers': () => ({ body: [{ id: 'deepseek', name: 'DeepSeek', modelCount: 2, authMethods: [{ type: 'api_key', label: 'API Key' }] }] }),
    'POST /api/models/refresh': (body) => {
      const p = body as { provider?: string; providers?: string[] }
      const providers = p.providers ?? (p.provider !== undefined ? [p.provider] : [])
      return { body: { providers, aborted: false, errors: {}, models: [{ provider: 'magpie', modelId: 'magpie-1', available: true }], providerCatalog: [] } }
    },
    'POST /api/models/test': (body) => ({ body: { provider: (body as { provider: string }).provider, ok: true, status: 'ok', reachable: true, authenticated: true, modelCount: 2, latencyMs: 12, protocol: 'openai-responses', message: 'Connected; 2 models listed by provider catalog.' } }),
    'GET /api/plugins': () => ({ body: [makePluginSummary({ id: 'builtin:mentions', name: 'Role Mentions' })] }),
    'POST /api/plugins/builtin%3Aherdr/disable': () => ({ body: { ok: 1 } }),
    'GET /api/plugins/builtin%3Aherdr/config': () => ({ body: { values: { a: 1 }, schema: {} } }),
    'PUT /api/plugins/builtin%3Aherdr/config': (body) => { assert.deepEqual((body as { values: unknown }).values, { a: 2 }); return { body: { values: { a: 2 }, schema: {} } } },
    'GET /api/auth/status': () => ({ body: { configured: true, authenticated: false } }),
    'GET /api/conversations/1': () => ({ body: makeConversationSummary({ id: 1, title: 'assist', cwd: '/', model: 'm', completionSeq: 1, createdAt: 0, updatedAt: 0 }) }),
    'POST /api/conversations': (body) => ({ body: { id: 42, ...(body as object) } }),
  })

  // search
  const s = await json<{ hits: Array<{ entryId?: unknown; highlights?: unknown }>; hasMore: boolean }>(['search', 'hello', 'world'])
  assert.equal(lastHit()?.path, '/api/search?q=hello+world')
  assert.equal(s.hasMore, false)
  assert.equal(s.hits[0]?.entryId, 2)
  assert.deepEqual(s.hits[0]?.highlights, [{ start: 0, end: 5 }, { start: 6, end: 11 }])

  const sHuman = (await ok(['search', 'hello', 'world'])).out
  assertMatches(sHuman, ['Greeting', 'hello world snippet'])
  assert.ok(!sHuman.includes('highlights'))

  for (const [argv, expectedPath] of [
    [['search', 'hello', 'world', '--profile', 'worker', '--owned-by', 'helmx', '--top-level', '--limit', '10'], '/api/search?q=hello+world&limit=10&profileId=worker&ownedBy=helmx&topLevelOnly=true'],
    [['search', 'hello', '--owned-by', 'human', '--limit', '5'], '/api/search?q=hello&limit=5&ownedBy=human'],
    [['search', 'hello', 'world', '--profile', 'worker', '--owned-by', 'helmx', '--top-level', '--limit', '10', '--max-per-conversation', '3'], '/api/search?q=hello+world&limit=10&maxPerConversation=3&profileId=worker&ownedBy=helmx&topLevelOnly=true'],
    [['search', 'hello', '--conversation-ids', '[1, 2, 1]', '--limit', '5'], '/api/search?q=hello&conversationIds=%5B1%2C2%2C1%5D&limit=5'],
    [['search', 'hello', '--conversation-ids', '[]'], '/api/search?q=hello&conversationIds=%5B%5D'],
    [['search', 'hello', '--max-per-conversation=20'], '/api/search?q=hello&maxPerConversation=20'],
  ] as const) {
    await json(argv)
    assert.equal(lastHit()?.path, expectedPath)
  }

  const hitsBeforeBadSearch = hub.hits.length
  for (const argv of [
    ['search', '--json'], ['search', '   ', '--json'], ['search', 'hello', '--profile', '', '--json'], ['search', 'hello', '--profile', '   ', '--json'],
    ['search', 'hello', '--owned-by', 'bot', '--json'], ['search', 'hello', '--limit', '0', '--json'], ['search', 'hello', '--limit', '-1', '--json'],
    ['search', 'hello', '--limit', '101', '--json'], ['search', 'hello', '--limit', '1.5', '--json'], ['search', 'hello', '--limit', 'abc', '--json'],
    ['search', 'hello', '--max-per-conversation', '0', '--json'], ['search', 'hello', '--max-per-conversation', '-1', '--json'],
    ['search', 'hello', '--max-per-conversation', '21', '--json'], ['search', 'hello', '--max-per-conversation', '1.5', '--json'],
    ['search', 'hello', '--max-per-conversation', 'abc', '--json'], ['search', 'hello', '--max-per-conversation=', '--json'],
    ['search', 'hello', '--conversation-ids', '[1]', '--conversation', '2'],
    ['search', 'hello', '--conversation-ids', '1,2'], ['search', 'hello', '--conversation-ids', '[0]'],
    ['search', 'hello', '--conversation-ids', '["1"]'], ['search', 'hello', '--conversation-ids', JSON.stringify(Array(1001).fill(1))],
    ['search', 'hello', '--updated-after', '200', '--updated-before', '100', '--json'],
  ]) assert.equal((await run(argv)).code, 1, argv.join(' '))
  await fail(['search', '   '], 'missing_query')
  assert.equal(hub.hits.length, hitsBeforeBadSearch)

  // models list/providers/refresh/test
  assert.deepEqual(await json(['models', 'list']), { models: [{ provider: 'openai', modelId: 'gpt', available: true }, { provider: 'anthropic', modelId: 'sonnet', label: 'Claude Sonnet', available: true }], thinkingLevels: {} })
  assertMatches((await ok(['models', 'list'])).out, [/provider\s+modelId\s+available\s+label/, /openai\s+gpt\s+true/, /anthropic\s+sonnet\s+true\s+Claude Sonnet/])
  assert.equal((await json<Array<{ id: string }>>(['models', 'providers']))[0]?.id, 'deepseek')

  for (const [argv, expectedBody, expectedProviders] of [
    [['models', 'refresh'], {}, []],
    [['models', 'refresh', '--provider', 'magpie'], { provider: 'magpie' }, ['magpie']],
    [['models', 'refresh', '--providers', 'magpie, openrouter', '--force'], { providers: ['magpie', 'openrouter'], force: true }, ['magpie', 'openrouter']],
    [['models', 'refresh', '--providers', '["magpie", "deepseek"]', '--force=false'], { providers: ['magpie', 'deepseek'], force: false }, ['magpie', 'deepseek']],
    [['models', 'refresh', '--force'], { force: true }, []],
  ] as const) {
    assert.deepEqual((await json<{ providers: string[] }>(argv)).providers, expectedProviders)
    assert.deepEqual(lastHit()?.body, expectedBody)
  }

  const hitsBeforeBadRefresh = hub.hits.length
  await fail(['models', 'refresh', '--provider', 'magpie', '--providers', 'magpie,openai'], 'conflicting_flags')
  for (const flag of ['--provider', '--providers']) {
    for (const empty of ['', '   ']) await fail(['models', 'refresh', flag, empty], 'invalid_flag_value')
  }
  for (const malformed of ['magpie,,openai', 'magpie,', '[]', '[""]', '["magpie", "  "]', '[123]', '[invalid']) {
    await fail(['models', 'refresh', '--providers', malformed], 'invalid_flag_value')
  }
  assert.equal(hub.hits.length, hitsBeforeBadRefresh)

  assert.equal((await json<{ provider: string }>(['models', 'test', 'openai'])).provider, 'openai')
  assert.deepEqual(lastHit()?.body, { provider: 'openai' })
  await fail(['models', 'test'], 'missing_id')

  // plugins, conv get, status
  assert.equal((await json<Array<{ id: string }>>(['plugins', 'list']))[0]?.id, 'builtin:mentions')
  await json(['plugins', 'disable', 'builtin:herdr'])
  assert.equal(lastHit()?.path, '/api/plugins/builtin%3Aherdr/disable')
  assert.deepEqual(await json(['plugins', 'config', 'builtin:herdr', '--input', '{"a":2}']), { values: { a: 2 }, schema: {} })
  assert.deepEqual(await json(['plugins', 'config', 'builtin:herdr']), { values: { a: 1 }, schema: {} })
  await json(['conversations', 'get', '1'])
  assert.equal(lastHit()?.path, '/api/conversations/1')
  assert.deepEqual(await json(['status']), { configured: true, authenticated: false })

  // strict numeric & value preservation
  for (const raw of ['', '   ', '0x10', ' 1e3 ', '010', '+5', 'Infinity']) await fail(['search', 'q', `--limit=${raw}`], 'invalid_flag_value')
  await json(['search', 'q', '--limit', '25'])
  assert.equal((await json<{ title: string }>(['conversations', 'create', '--title', '-h'])).title, '-h')
  const titleHelp = await run(['conversations', 'create', '--title', '--help'])
  assert.equal(titleHelp.code, 1)
  assert.match(titleHelp.err, /--title is missing a value/)
  await fail(['conversations', 'create', '--title', '--json', '--json'], 'missing_value')

  // models filter (read/write/clear/guards)
  const filterCli = await openMockHubCli(t, {
    'GET /api/models': () => ({ body: catalog }),
    'PUT /api/models/filter': () => ({ body: { ok: true, catalog } }),
  })
  assert.match((await filterCli.ok(['models', 'filter'])).out, /faux\/faux-2/)
  assert.deepEqual(await filterCli.json(['models', 'filter']), catalog)

  const readCli = await openMockHubCli(t, {
    'GET /api/models': () => ({ body: { models: [...catalog.models, { provider: 'other', modelId: 'other-1', available: true, disabled: true }], thinkingLevels: {} } }),
    'PUT /api/models/filter': () => { throw new Error('PUT must not be called in read mode') },
  })
  const provHuman = (await readCli.ok(['models', 'filter', '--provider', 'faux'])).out
  assert.ok(provHuman.includes('faux/faux-2') && !provHuman.includes('other/other-1'))
  assert.deepEqual(await readCli.json(['models', 'filter', '--provider', 'faux']), catalog)
  assert.equal(readCli.hits.every((h) => h.method === 'GET'), true)

  await filterCli.json(['models', 'filter', '--provider', 'faux', '--disable', 'faux-2', '--disable', 'faux-1'])
  assert.deepEqual(filterCli.lastHit()?.body, { provider: 'faux', disabledModels: ['faux-2', 'faux-1'] })
  await filterCli.json(['models', 'filter', '--provider', 'faux', '--clear'])
  assert.deepEqual(filterCli.lastHit()?.body, { provider: 'faux', disabledModels: [] })
  await filterCli.json(['models', 'filter', '--clear'])
  assert.deepEqual(filterCli.lastHit()?.body, { disabledModels: [] })
  assert.notEqual((await filterCli.run(['models', 'filter', '--disable', 'faux-1'])).code, 0)
  assert.notEqual((await filterCli.run(['models', 'filter', '--provider', 'faux', '--clear', '--disable', 'faux-1'])).code, 0)
})


test('conversations delete stops after a lost response and preserves previously confirmed IDs', async (t) => {
  const { fail } = openOfflineCli(t)
  const ids = Array.from({ length: 2001 }, (_, i) => i + 1)
  let calls = 0
  const { err } = await fail(['conversations', 'delete', ...ids.map(String)], 'hub_unreachable', {
    fetch: async () => {
      calls += 1
      if (calls === 2) throw new Error('connection lost')
      return Response.json({ deleted: ids.slice(0, 1000), failures: [] })
    },
  })
  assert.equal(calls, 2)
  assert.deepEqual(err.details, { deleted: ids.slice(0, 1000), failures: [], unknownIds: ids.slice(1000, 2000), skippedIds: [2001] })
})
