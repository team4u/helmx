/**
 * Tests for `helmx profiles --starters` semantic flag and `helmx templates list/save/delete`.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { assertMatches, openMockHubCli } from './helpers/cli-harness.js'

test('profiles --starters: create/update/clear/normalization, 20-item limit, validation, and templates CRUD', async (t) => {
  const existing = {
    id: 'worker', name: 'Worker', model: 'openai/gpt-4o', nodeId: 'gpu-box', cwd: '/workspace',
    tags: ['worker'], runtime: { kind: 'herdr', agent: 'agy' },
    starters: [{ label: 'Old starter', prompt: 'Old prompt' }],
  }
  const savedTemplates = [
    { id: 'code-review', label: 'Code Review', prompt: 'Review {{目录@directory}}', model: 'tier/reviewer', thinkingLevel: 'high', modelScope: 'session' },
    { id: 'quick-temp', label: 'Quick Temp', prompt: 'Check once', model: 'openai/gpt-4o' },
    { id: 'plain-tpl', label: 'Plain', prompt: 'No model preset' },
  ]
  const { hub, ok, json, run, lastHit } = await openMockHubCli(t, {
    'POST /api/profiles': (body) => ({ body }),
    'GET /api/profiles/worker': () => ({ body: existing }),
    'PUT /api/profiles/worker': (body) => ({ body }),
    'GET /api/templates': () => ({ body: savedTemplates }),
    'PUT /api/templates/code-review': (body) => ({ body: { id: 'code-review', ...(body as object) } }),
    'DELETE /api/templates/code-review': () => ({ body: { ok: true } }),
  })

  // create + normalization + 20-item payload
  await json(['profiles', 'create', 'helper', '--name', 'Assistant', '--starters', '[{"label":"Daily report","prompt":"Please write today\'s daily report"}]'])
  assert.deepEqual(lastHit()?.body, { id: 'helper', name: 'Assistant', starters: [{ label: 'Daily report', prompt: "Please write today's daily report" }] })

  await json(['profiles', 'create', 'w', '--starters', JSON.stringify([{ label: '  Padded  ', prompt: 'Do it', model: '', thinkingLevel: '', pinToEmpty: false, autoSend: true }])])
  assert.deepEqual((lastHit()?.body as { starters: unknown[] }).starters, [{ label: 'Padded', prompt: 'Do it', pinToEmpty: false, autoSend: true }])

  const starters20 = Array.from({ length: 20 }, (_, i) => ({
    label: `Template ${i + 1}`, prompt: `Run task ${i + 1}`,
    ...(i === 0 ? { pinToEmpty: false, model: 'tier/reviewer', thinkingLevel: 'high', modelScope: 'session' } : {}),
  }))
  await json(['profiles', 'create', 'helper20', '--starters', JSON.stringify(starters20)])
  const posted20 = (lastHit()?.body as { starters: unknown[] }).starters
  assert.equal(posted20.length, 20)
  assert.deepEqual(posted20[0], { label: 'Template 1', prompt: 'Run task 1', pinToEmpty: false, model: 'tier/reviewer', thinkingLevel: 'high', modelScope: 'session' })

  // update: replace, clear with [], preserve on other flag update
  await json(['profiles', 'update', 'worker', '--starters', '[{"label":"New starter","prompt":"New prompt"}]'])
  const put1 = lastHit()?.body as Record<string, unknown>
  assert.deepEqual([put1.starters, put1.runtime, put1.nodeId, put1.tags], [[{ label: 'New starter', prompt: 'New prompt' }], existing.runtime, 'gpu-box', ['worker']])

  await json(['profiles', 'update', 'worker', '--starters', '[]'])
  const putClear = lastHit()?.body as Record<string, unknown>
  assert.deepEqual([putClear.starters, putClear.runtime], [[], existing.runtime])

  await json(['profiles', 'update', 'worker', '--name', 'New Name'])
  const putRename = lastHit()?.body as Record<string, unknown>
  assert.deepEqual([putRename.starters, putRename.name], [[{ label: 'Old starter', prompt: 'Old prompt' }], 'New Name'])

  // Local validation rejects invalid starters with zero Hub hits
  const hitsBeforeBad = hub.hits.length
  const badCases: Array<[string[], RegExp]> = [
    [['profiles', 'create', 'w', '--starters', '{"label":"x","prompt":"y"}'], /--starters must be a JSON array/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x"}]'], /--starters\[0\]\.prompt must be a string/],
    [['profiles', 'create', 'w', '--starters', '[{"label":" ","prompt":"y"}]'], /--starters\[0\]\.label cannot be empty after trimming/],
    [['profiles', 'create', 'w', '--starters', '[{"label":"x","prompt":""}]'], /--starters\[0\]\.prompt cannot be pure whitespace/],
    [['profiles', 'create', 'w', '--starters', JSON.stringify([{ label: 'x'.repeat(25), prompt: 'p' }])], /--starters\[0\]\.label at most 24 Unicode code points/],
    [['profiles', 'create', 'w', '--starters', JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ label: `s${i}`, prompt: 'p' })))], /--starters at most 20 items/],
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
  for (const [argv, pattern] of badCases) {
    const r = await run(argv)
    assert.notEqual(r.code, 0, argv.join(' '))
    assert.match(r.err, pattern)
  }
  assert.equal(hub.hits.length, hitsBeforeBad)

  // templates list / save / delete
  assert.deepEqual(await json(['templates', 'list']), savedTemplates)
  assertMatches((await ok(['templates', 'list'])).out, [/code-review/, /Code Review/, /\bscope\b/, /\bsession\b/, /\bnextTurn\b/])
  await json(['templates', 'save', 'code-review', '--label', 'Code Review', '--prompt', 'Review {{目录@directory}}', '--model', 'tier/reviewer', '--thinking', 'high', '--model-scope', 'session'])
  assert.deepEqual(lastHit()?.body, { label: 'Code Review', prompt: 'Review {{目录@directory}}', model: 'tier/reviewer', thinkingLevel: 'high', modelScope: 'session' })
  assert.deepEqual(await json(['templates', 'delete', 'code-review']), { ok: true })
  assert.equal(lastHit()?.method, 'DELETE')
})
