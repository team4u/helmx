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
  nodeId: 'node-a', cwd: '/srv/work', tags: ['ci'],
  runtime: { kind: 'herdr', agent: 'pi', nodeId: 'node-a', workspace: '/srv/work' },
  skills: ['git-commit', 'herdr'], system: '# SYSTEM',
}

test('profiles --skills / --all-skills / --restrict-to-cwd: create, GET-merge update, --input semantics, validation, and --help', async (t) => {
  const { hub, ok, json, fail, lastHit } = await openMockHubCli(t, {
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

  // update --skills replaces only skills, keeps bindings, strips system
  await json(['profiles', 'update', 'worker', '--skills', '["git-commit"]'])
  const put1 = lastHit()?.body as Record<string, unknown>
  assert.deepEqual(put1, { id: 'worker', name: 'Worker', model: 'faux/model', thinkingLevel: 'medium', nodeId: 'node-a', cwd: '/srv/work', tags: ['ci'], runtime: EXISTING_WORKER.runtime, skills: ['git-commit'] })
  assert.equal('system' in put1, false)

  // update --skills "[]" keeps key & bindings
  await json(['profiles', 'update', 'worker', '--skills', '[]'])
  const putEmpty = lastHit()?.body as Record<string, unknown>
  assert.deepEqual([putEmpty.skills, putEmpty.nodeId, putEmpty.cwd], [[], 'node-a', '/srv/work'])

  // update --all-skills deletes skills key while keeping bindings
  await json(['profiles', 'update', 'worker', '--all-skills'])
  const putAll = lastHit()?.body as Record<string, unknown>
  assert.equal('skills' in putAll, false)
  assert.deepEqual([putAll.nodeId, putAll.cwd, putAll.runtime, putAll.tags], ['node-a', '/srv/work', EXISTING_WORKER.runtime, ['ci']])

  // update --restrict-to-cwd true / false
  await json(['profiles', 'update', 'worker', '--restrict-to-cwd'])
  const putR = lastHit()?.body as Record<string, unknown>
  assert.deepEqual([putR.restrictToCwd, putR.nodeId, putR.cwd], [true, 'node-a', '/srv/work'])
  await json(['profiles', 'update', 'worker', '--restrict-to-cwd=false'])
  assert.equal((lastHit()?.body as Record<string, unknown>).restrictToCwd, false)

  // --input alone skips GET; --input + --skills / --all-skills merges deterministically
  const hitsBeforeSolo = hub.hits.length
  await json(['profiles', 'update', 'solo', '--input', '{"name":"Solo","nodeId":"node-b","cwd":"/w"}'])
  assert.equal(hub.hits.slice(hitsBeforeSolo).some((h) => h.method === 'GET'), false)
  assert.deepEqual(lastHit()?.body, { name: 'Solo', nodeId: 'node-b', cwd: '/w', id: 'solo' })

  await json(['profiles', 'update', 'solo', '--input', '{"name":"Solo","skills":["from-input"]}', '--skills', '["git-commit"]'])
  assert.deepEqual((lastHit()?.body as Record<string, unknown>).skills, ['git-commit'])

  await json(['profiles', 'update', 'solo', '--input', '{"skills":["from-input"]}', '--all-skills'])
  assert.equal('skills' in (lastHit()?.body as Record<string, unknown>), false)

  // Local validation guards (zero Hub calls)
  const hitsBeforeBad = hub.hits.length
  for (const [argv, code] of [
    [['profiles', 'create', 'x', '--skills', '["a"]', '--all-skills'], 'conflicting_flags'],
    [['profiles', 'update', 'x', '--skills', '["a"]', '--all-skills'], 'conflicting_flags'],
    [['profiles', 'create', 'x', '--skills', '[1,2]'], 'invalid_flag_value'],
    [['profiles', 'create', 'x', '--skills', '["a",1]'], 'invalid_flag_value'],
    [['profiles', 'create', 'x', '--skills', '"git-commit"'], 'invalid_flag_value'],
    [['profiles', 'update', 'x', '--skills', '{"a":1}'], 'invalid_flag_value'],
  ] as const) await fail(argv, code)
  assert.equal(hub.hits.length, hitsBeforeBad)

  // --help output
  assertMatches((await ok(['profiles', 'create', '--help'])).out, [/--skills <json>/, /--all-skills\[=true\|false\]/, /mutually exclusive/])
  assertMatches((await ok(['profiles', 'update', '--help'])).out, [/--skills <json>/, /--all-skills\[=true\|false\]/])
})
