/**
 * Tests for `helmx profiles --starters` semantic flag:
 * - create/update sends starters array and update merge preserves untouched fields;
 * - [] clears starters explicitly (writes empty array rather than deleting key);
 * - invalid values (non-array / wrong shape / over limit) reject locally before sending HTTP requests.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  makeCliEnv,
  runCliCaptured,
  startMockHub,
  useTempDir,
} from './helpers/cli-harness.js'

test('profiles create --starters: writes array to body and prints JSON', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-starters-')
  const hub = await startMockHub({ 'POST /api/profiles': (body) => ({ body }) }, { autoRegisterCleanup: t })
  const r = await runCliCaptured(
    [
      'profiles', 'create', 'helper', '--name', 'Assistant',
      '--starters', '[{"label":"Daily report","prompt":"Please write today\'s daily report"}]',
      '--json',
    ],
    makeCliEnv(hub.url, dir),
  )
  assert.equal(r.code, 0, r.err)
  const posted = hub.hits.find((h) => h.method === 'POST')?.body as Record<string, unknown>
  assert.deepEqual(posted.starters, [{ label: 'Daily report', prompt: "Please write today's daily report" }])
  assert.equal(posted.name, 'Assistant')
})

test('profiles update --starters: GET-merges while keeping runtime/nodeId/tags; [] clears explicitly', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-starters-')
  const existing = {
    id: 'worker',
    name: 'Worker',
    model: 'openai/gpt-4o',
    nodeId: 'gpu-box',
    cwd: '/workspace',
    tags: ['worker'],
    runtime: { kind: 'herdr', agent: 'agy' },
    starters: [{ label: 'Old starter', prompt: 'Old prompt' }],
  }
  const hub = await startMockHub(
    {
      'GET /api/profiles/worker': () => ({ body: existing }),
      'PUT /api/profiles/worker': (body) => ({ body }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  // Semantic flag path: GET-merge before PUT, replaces starters and preserves runtime/nodeId/tags
  const r = await runCliCaptured(
    ['profiles', 'update', 'worker', '--starters', '[{"label":"New starter","prompt":"New prompt"}]', '--json'],
    env,
  )
  assert.equal(r.code, 0, r.err)
  const put = hub.hits.find((h) => h.method === 'PUT')?.body as Record<string, unknown>
  assert.deepEqual(put.starters, [{ label: 'New starter', prompt: 'New prompt' }])
  assert.deepEqual(put.runtime, existing.runtime)
  assert.equal(put.nodeId, 'gpu-box')
  assert.deepEqual(put.tags, ['worker'])

  // [] clears starters: explicitly writes empty array (neither deletes key nor keeps old value)
  hub.hits.length = 0
  const clear = await runCliCaptured(['profiles', 'update', 'worker', '--starters', '[]', '--json'], env)
  assert.equal(clear.code, 0, clear.err)
  const putClear = hub.hits.find((h) => h.method === 'PUT')?.body as Record<string, unknown>
  assert.deepEqual(putClear.starters, [])
  assert.deepEqual(putClear.runtime, existing.runtime)

  // Other flags preserve existing starters via GET merge
  hub.hits.length = 0
  const rename = await runCliCaptured(['profiles', 'update', 'worker', '--name', 'New Name', '--json'], env)
  assert.equal(rename.code, 0, rename.err)
  const putRename = hub.hits.find((h) => h.method === 'PUT')?.body as Record<string, unknown>
  assert.deepEqual(putRename.starters, [{ label: 'Old starter', prompt: 'Old prompt' }])
  assert.equal(putRename.name, 'New Name')
})

test('profiles --starters: invalid values reject locally before any HTTP calls', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-starters-')
  const hub = await startMockHub(
    {
      'GET /api/profiles/worker': () => ({ body: { id: 'worker' } }),
      'PUT /api/profiles/worker': (body) => ({ body }),
      'POST /api/profiles': (body) => ({ body }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const bad: Array<[string[], RegExp]> = [
    [['profiles', 'create', 'w', '--starters', '{"label":"x","prompt":"y"}'], /--starters must be a JSON array/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x"}]'], /--starters\[0\]\.prompt must be a string/],
    [['profiles', 'create', 'w', '--starters', '[{"label":" ","prompt":"y"}]'], /--starters\[0\]\.label cannot be empty after trimming/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":""}]'], /--starters\[0\]\.prompt cannot be pure whitespace/],
    [['profiles', 'create', 'w', '--starters', JSON.stringify([{ label: 'x'.repeat(25), prompt: 'p' }])], /--starters\[0\]\.label at most 24 Unicode code points/],
    [
      ['profiles', 'create', 'w', '--starters', JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ label: `s${i}`, prompt: 'p' })))],
      /--starters at most 20 items/,
    ],
    [['profiles', 'update', 'w', '--starters', '[{"label":"x","prompt":"y","extra":1}]'], /--starters\[0\] may only accept label, prompt, pinToEmpty, autoSend, model, thinkingLevel, and modelScope fields/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":"y","pinToEmpty":"yes"}]'], /pinToEmpty must be a boolean/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":"y","autoSend":"yes"}]'], /autoSend must be a boolean/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":"Check {{topic}}","autoSend":true}]'], /autoSend cannot be enabled when prompt contains template slots/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":"y","model":123}]'], /model must be a string/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":"y","model":"no-slash"}]'], /model must be in provider\/model format or an empty string/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":"y","thinkingLevel":123}]'], /thinkingLevel must be a string/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":"y","thinkingLevel":"ultra"}]'], /thinkingLevel is invalid \(valid values: off \| minimal \| low \| medium \| high \| xhigh \| max\)/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":"y","model":"tier/fast","modelScope":"forever"}]'], /modelScope is invalid \(valid values: nextTurn \| session\)/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":"y","modelScope":"session"}]'], /modelScope requires model or thinkingLevel/],
  ]
  for (const [argv, pattern] of bad) {
    const r = await runCliCaptured(argv, env)
    assert.notEqual(r.code, 0, `expected non-zero exit: ${argv.join(' ')}`)
    assert.match(r.err, pattern)
  }
  // Validation runs before HTTP requests: zero Hub hits
  assert.equal(hub.hits.length, 0, `validation should run before HTTP, got ${JSON.stringify(hub.hits)}`)
})

test('profiles --starters: body carries the normalized starters the Hub would persist (trimmed label, empty presets dropped)', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-starters-normalize-')
  const hub = await startMockHub({ 'POST /api/profiles': (body) => ({ body }) }, { autoRegisterCleanup: t })
  const env = makeCliEnv(hub.url, dir)
  const r = await runCliCaptured(
    [
      'profiles', 'create', 'w',
      '--starters', JSON.stringify([{ label: '  Padded  ', prompt: 'Do it', model: '', thinkingLevel: '', pinToEmpty: false, autoSend: true }]),
      '--json',
    ],
    env,
  )
  assert.equal(r.code, 0, r.err)
  const posted = hub.hits.find((h) => h.method === 'POST')?.body as { starters: unknown[] }
  assert.deepEqual(posted.starters, [{ label: 'Padded', prompt: 'Do it', pinToEmpty: false, autoSend: true }])
})

test('profiles create --starters supports pinToEmpty, model, thinkingLevel, modelScope and up to 20 items; helmx templates list/save/delete work end-to-end', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-templates-')
  const savedTemplates = [
    { id: 'code-review', label: 'Code Review', prompt: 'Review {{目录@directory}}', model: 'tier/reviewer', thinkingLevel: 'high', modelScope: 'session' },
    { id: 'quick-temp', label: 'Quick Temp', prompt: 'Check once', model: 'openai/gpt-4o' },
    { id: 'plain-tpl', label: 'Plain', prompt: 'No model preset' },
  ]
  const hub = await startMockHub(
    {
      'POST /api/profiles': (body) => ({ body }),
      'GET /api/templates': () => ({ body: savedTemplates }),
      'PUT /api/templates/code-review': (body) => ({ body: { id: 'code-review', ...(body as Record<string, unknown>) } }),
      'DELETE /api/templates/code-review': () => ({ body: { ok: true } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // Up to 20 starters with optional pinToEmpty / model / thinkingLevel / modelScope accepted
  const starters20 = Array.from({ length: 20 }, (_, i) => ({
    label: `Template ${i + 1}`,
    prompt: `Run task ${i + 1}`,
    ...(i === 0 ? { pinToEmpty: false, model: 'tier/reviewer', thinkingLevel: 'high', modelScope: 'session' } : {}),
  }))
  const created = await runCliCaptured(
    ['profiles', 'create', 'helper20', '--starters', JSON.stringify(starters20), '--json'],
    env,
  )
  assert.equal(created.code, 0, created.err)
  const postBody = hub.hits.find((h) => h.method === 'POST')?.body as { starters: unknown[] }
  assert.equal(postBody.starters.length, 20)
  assert.deepEqual(postBody.starters[0], {
    label: 'Template 1',
    prompt: 'Run task 1',
    pinToEmpty: false,
    model: 'tier/reviewer',
    thinkingLevel: 'high',
    modelScope: 'session',
  })

  // helmx templates list (JSON & human table with scope column)
  const listed = await runCliCaptured(['templates', 'list', '--json'], env)
  assert.equal(listed.code, 0, listed.err)
  assert.deepEqual(JSON.parse(listed.out), savedTemplates)

  const listedHuman = await runCliCaptured(['templates', 'list'], env)
  assert.equal(listedHuman.code, 0, listedHuman.err)
  assert.match(listedHuman.out, /code-review/)
  assert.match(listedHuman.out, /Code Review/)
  assert.match(listedHuman.out, /\bscope\b/)
  assert.match(listedHuman.out, /\bsession\b/)
  assert.match(listedHuman.out, /\bnextTurn\b/)

  // helmx templates save with --model-scope session
  const saved = await runCliCaptured(
    [
      'templates', 'save', 'code-review',
      '--label', 'Code Review',
      '--prompt', 'Review {{目录@directory}}',
      '--model', 'tier/reviewer',
      '--thinking', 'high',
      '--model-scope', 'session',
      '--json',
    ],
    env,
  )
  assert.equal(saved.code, 0, saved.err)
  const putHit = hub.hits.find((h) => h.method === 'PUT' && h.path === '/api/templates/code-review')
  assert.ok(putHit !== undefined)
  assert.deepEqual(putHit.body, {
    label: 'Code Review',
    prompt: 'Review {{目录@directory}}',
    model: 'tier/reviewer',
    thinkingLevel: 'high',
    modelScope: 'session',
  })

  // helmx templates delete
  const deleted = await runCliCaptured(['templates', 'delete', 'code-review', '--json'], env)
  assert.equal(deleted.code, 0, deleted.err)
  assert.deepEqual(JSON.parse(deleted.out), { ok: true })
  assert.ok(hub.hits.some((h) => h.method === 'DELETE' && h.path === '/api/templates/code-review'))
})
