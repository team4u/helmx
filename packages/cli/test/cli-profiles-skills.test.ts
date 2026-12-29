/**
 * CLI tests for `profiles --skills/--all-skills/--restrict-to-cwd`:
 * allowlist writes, [] empty array, --all-skills key removal, GET-merge preservation,
 * --input full replacement vs merge, validation guards, and --help text.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { assertMatches, openMockHubCli } from './helpers/cli-harness.js'

const EXISTING_WORKER = {
  id: 'worker', name: 'Worker', model: 'faux/model', thinkingLevel: 'medium',
  tags: ['ci'],
  skills: ['git-commit', 'herdr'], system: '# SYSTEM',
}

test('profiles --skills / --all-skills / --restrict-to-cwd: create, GET-merge update, --input semantics, validation, and --help', async (t) => {
  const { hub, ok, json, rejectJson, lastHit, requestBody } = await openMockHubCli(t, {
    'POST /api/profiles': (body) => ({ body }),
    'GET /api/profiles/worker': () => ({ body: { ...EXISTING_WORKER } }),
    'PUT /api/profiles/worker': (body) => ({ body }),
    'GET /api/profiles/solo': () => ({ body: { id: 'solo', name: 'Solo', skills: ['old'] } }),
    'PUT /api/profiles/solo': (body) => ({ body }),
  })

  // create with --skills, empty [], and --restrict-to-cwd
  assert.deepEqual(await json(['profiles', 'create', 'reviewer', '--name', 'Reviewer', '--skills', '["git-commit"]']), { id: 'reviewer', name: 'Reviewer', skills: ['git-commit'] })
  assert.deepEqual(await json(['profiles', 'create', 'minimal', '--skills', '[]']), { id: 'minimal', skills: [] })
  assert.deepEqual(await json(['profiles', 'create', 'bot', '--skills', '["git-commit","herdr"]']), { id: 'bot', skills: ['git-commit', 'herdr'] })
  assert.deepEqual(await json(['profiles', 'create', 'reader', '--restrict-to-cwd']), { id: 'reader', restrictToCwd: true })

  // Every semantic update keeps the bindings and strips system, including explicit false and [].
  const { system: _system, skills, ...bindings } = EXISTING_WORKER
  for (const [args, patch] of [
    [['--skills', '["git-commit"]'], { skills: ['git-commit'] }],
    [['--skills', '[]'], { skills: [] }],
    [['--all-skills'], {}],
    [['--restrict-to-cwd'], { skills, restrictToCwd: true }],
    [['--restrict-to-cwd=false'], { skills, restrictToCwd: false }],
  ] as const) {
    const body = await requestBody(['profiles', 'update', 'worker', ...args])
    assert.deepEqual(body, { ...bindings, ...patch })
    assert.ok(!('system' in body))
    if (args[0] === '--all-skills') assert.ok(!('skills' in body))
  }

  // --input alone skips GET; --input + --skills / --all-skills merges deterministically
  const hitsBeforeSolo = hub.hits.length
  await json(['profiles', 'update', 'solo', '--input', '{"name":"Solo","restrictToCwd":true}'])
  assert.equal(hub.hits.slice(hitsBeforeSolo).some((h) => h.method === 'GET'), false)
  assert.deepEqual(lastHit()?.body, { name: 'Solo', restrictToCwd: true, id: 'solo' })

  await json(['profiles', 'update', 'solo', '--input', '{"name":"Solo","skills":["from-input"]}', '--skills', '["git-commit"]'])
  assert.deepEqual((lastHit()?.body as Record<string, unknown>).skills, ['git-commit'])

  await json(['profiles', 'update', 'solo', '--input', '{"skills":["from-input"]}', '--all-skills'])
  assert.equal('skills' in (lastHit()?.body as Record<string, unknown>), false)

  // Local validation guards (zero Hub calls)
  await rejectJson(['profiles'], [
    [['create', 'x', '--skills', '["a"]', '--all-skills'], 'conflicting_flags'],
    [['update', 'x', '--skills', '["a"]', '--all-skills'], 'conflicting_flags'],
    [['create', 'x', '--node', 'local'], 'unknown_flag'],
    [['update', 'worker', '--cwd', '/w'], 'unknown_flag'],
    [['create', 'x', '--input', '{"nodeId":"local"}'], 'invalid_flag_value'],
    [['update', 'worker', '--input', '{"cwd":"/w"}'], 'invalid_flag_value'],
    [['create', 'x', '--skills', '[1,2]'], 'invalid_flag_value'],
    [['create', 'x', '--skills', '["a",1]'], 'invalid_flag_value'],
    [['create', 'x', '--skills', '"git-commit"'], 'invalid_flag_value'],
    [['update', 'x', '--skills', '{"a":1}'], 'invalid_flag_value'],
  ])

  // --help output
  assertMatches((await ok(['profiles', 'create', '--help'])).out, [/--skills <json>/, /--all-skills\[=true\|false\]/, /mutually exclusive/])
  assertMatches((await ok(['profiles', 'update', '--help'])).out, [/--skills <json>/, /--all-skills\[=true\|false\]/])
})

test('profiles resources: write, preserve and clear pointers, read by ID and conversation', async t => {
  const resources = [{ id: 'docs', kind: 'file', name: 'Guide', nodeId: 'remote', path: '/docs/guide.md' }]
  const page = { content: 'line two', totalLines: 2, truncated: false }
  const { json, rejectJson, requestBody } = await openMockHubCli(t, {
    'POST /api/profiles': body => ({ body }),
    'GET /api/profiles/worker': () => ({ body: { id: 'worker', resources } }),
    'PUT /api/profiles/worker': body => ({ body }),
    'GET /api/profiles/worker/resources/docs?conversationId=7&offset=2&limit=1': () => ({ body: page }),
  }, { env: { HELMX_CONVERSATION_ID: '7' } })
  assert.deepEqual(await requestBody(['profiles', 'create', 'worker', '--resources', JSON.stringify(resources)]), { id: 'worker', resources })
  assert.deepEqual(await requestBody(['profiles', 'update', 'worker', '--name', 'Worker']), { id: 'worker', name: 'Worker', resources })
  assert.deepEqual(await requestBody(['profiles', 'update', 'worker', '--resources', '[]']), { id: 'worker', resources: [] })
  for (const args of [['--current'], ['--conversation', '7']]) {
    assert.deepEqual(await json(['profiles', 'read-resource', 'worker', 'docs', '--offset', '2', '--limit', '1', ...args]), page)
  }
  await rejectJson(['profiles'], [
    [['update', 'worker', '--resources', '[{}]'], 'invalid_flag_value'],
    [['create', 'worker', '--resources', '[{"kind":"workspace","id":"repo","name":"Repo","nodeId":"local","cwd":"/src"}]'], 'invalid_flag_value'],
    [['read-resource', 'worker', 'docs', '--current', '--conversation', '7'], 'conflicting_flags'],
    [['read-resource', 'worker', 'docs', '--limit', '501'], 'invalid_flag_value'],
  ])
})
