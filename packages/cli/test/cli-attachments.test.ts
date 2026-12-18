/**
 * CLI command tests: `artifacts put`, `send --attach/--references/--replace-from`,
 * and `conversations withdraw/promote/reset/compact/fork/continue`.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { openMockHubCli } from './helpers/cli-harness.js'

test('artifacts put: binary upload, encoded filename, human tag, --name/--mime-type/--current, local errors, and 413', async (t) => {
  const content = Buffer.from('# title\ncontent line', 'utf8')
  const { dir, ok, json, run, lastHit } = await openMockHubCli(t, {
    'POST /api/conversations/3/artifacts': (_b, req) => ({
      status: 201,
      body: { id: req.headers['x-artifact-filename'] === 'output.png' ? 'art-img-99' : 'art-1', conversationId: 3, kind: 'upload', name: decodeURIComponent(String(req.headers['x-artifact-filename'] ?? '')), size: content.byteLength, mimeType: 'text/markdown', createdAt: 1 },
    }),
    'POST /api/conversations/7/artifacts': () => ({
      status: 201,
      body: { id: 'x', conversationId: 7, kind: 'upload', name: 'renamed.bin', path: 'artifacts/7/renamed.bin', mimeType: 'application/x-thing', size: 3, createdAt: 1 },
    }),
    'POST /api/conversations/1/artifacts': () => ({ status: 413, body: { error: { code: 'artifact_too_large', message: 'artifact size exceeds 15 MiB limit' } } }),
  })

  const mdFile = path.join(dir, 'data report.md')
  await fsp.writeFile(mdFile, content)
  assert.equal((await json<{ id: string }>(['artifacts', 'put', mdFile, '3'])).id, 'art-1')
  const h1 = lastHit()!
  assert.equal(h1.method, 'POST')
  assert.equal(h1.path, '/api/conversations/3/artifacts')
  assert.equal(h1.headers['content-type'], 'application/octet-stream')
  assert.equal(h1.headers['x-artifact-filename'], encodeURIComponent('data report.md'))
  assert.deepEqual([...h1.rawBody!], [...content])

  const imgFile = path.join(dir, 'output.png')
  await fsp.writeFile(imgFile, 'image-binary')
  assert.ok((await ok(['artifacts', 'put', imgFile, '3'])).out.includes('[Artifact] id=art-img-99 name=output.png\n'))

  const txtFile = path.join(dir, 'plain.txt')
  await fsp.writeFile(txtFile, 'abc')
  await json(['artifacts', 'put', txtFile, '--current', '--name', 'renamed.bin', '--mime-type', 'application/x-thing'], { extraEnv: { HELMX_CONVERSATION_ID: '7' } })
  assert.equal(lastHit()?.path, '/api/conversations/7/artifacts')
  assert.equal(lastHit()?.headers['x-artifact-filename'], 'renamed.bin')
  assert.equal(lastHit()?.headers['x-artifact-mime-type'], 'application/x-thing')

  for (const [argv, errNeedle] of [
    [['artifacts', 'put', path.join(dir, 'nope.bin'), '1'], 'failed to read upload file'],
    [['artifacts', 'put', dir, '1'], 'is not a regular file'],
    [['artifacts', 'put', txtFile, '1', 'junk'], 'unexpected positional argument'],
  ] as const) {
    const r = await run(argv)
    assert.equal(r.code, 1)
    assert.ok(r.err.includes(errNeedle), r.err)
  }

  const bigFile = path.join(dir, 'big.bin')
  await fsp.writeFile(bigFile, Buffer.alloc(1024))
  const tooBig = await run(['artifacts', 'put', bigFile, '1'])
  assert.equal(tooBig.code, 1)
  assert.ok(tooBig.err.includes('artifact size exceeds 15 MiB limit'))
})

test('send --attach, --references/--references-file, and conversations rewrite', async (t) => {
  const { dir, json, run, lastHit } = await openMockHubCli(t, {
    'POST /api/conversations/5/rewrite': () => ({ status: 202, body: { status: 'accepted', submissionId: 1 } }),
    'POST /api/conversations/5/input': () => ({ status: 202, body: { submissionId: 's-1' } }),
  })
  const refs = [{ provider: 'core:workspace', id: 'src/index.ts#L1-L20', label: 'index.ts', hint: 'src' }]
  const refsFile = path.join(dir, 'refs.json')
  await fsp.writeFile(refsFile, JSON.stringify(refs))

  await json(['send', '5', 'inspect', '--attach', 'art-a, art-b ,,art-c'])
  assert.deepEqual(lastHit()?.body, { text: 'inspect', attachments: ['art-a', 'art-b', 'art-c'] })
  await json(['send', '5', 'without attachment', '--attach', ' , ,'])
  assert.deepEqual(lastHit()?.body, { text: 'without attachment' })

  await json(['send', '5', '--references', JSON.stringify(refs)])
  assert.deepEqual(lastHit()?.body, { text: '', references: refs })
  await json(['send', '5', 'check this', '--references-file', refsFile])
  assert.deepEqual(lastHit()?.body, { text: 'check this', references: refs })
  await json(['send', '5', '--references-file', '-'], { stdin: { isTTY: false, readAll: async () => JSON.stringify(refs) } })
  assert.deepEqual(lastHit()?.body, { text: '', references: refs })

  for (const [argv, needle] of [
    [['send', '5', 'hi', '--references', '[]', '--references-file', refsFile], 'mutually exclusive'],
    [['send', '5', 'hi', '--references', '{"provider":"core:workspace"}'], '--references must be a JSON array'],
    [['conversations', 'rewrite', '5', '--text', 'x', '--expected-state-seq', '1', '--entry-id', '0'], '/entryId must be'],
    [['conversations', 'rewrite', '5', '--text', 'x', '--expected-state-seq', '1', '--entry-id', '-4'], '/entryId must be'],
    [['conversations', 'rewrite', '5', '--text', 'x', '--expected-state-seq', '1', '--entry-id', '2.5'], '/entryId must be'],
  ] as const) {
    const r = await run(argv)
    assert.equal(r.code, 1)
    assert.ok(r.err.includes(needle), r.err)
  }

  await json(['conversations', 'rewrite', '5', '--text', 'rewrite message', '--entry-id', '12', '--expected-state-seq', '3'])
  assert.deepEqual(lastHit()?.body, { text: 'rewrite message', entryId: 12, expectedStateSeq: 3 })
  await json(['send', '5', 'regular submission'])
  assert.deepEqual(lastHit()?.body, { text: 'regular submission' })
})

test('conversations withdraw/promote/reset/compact/fork/continue', async (t) => {
  const { ok, json, run, lastHit } = await openMockHubCli(t, {
    'POST /api/conversations/6/withdraw': () => ({ body: { status: 'withdrawn' } }),
    'POST /api/conversations/6/promote': () => ({ body: { status: 'promoted' } }),
    'POST /api/conversations/9/reset': () => ({ body: { id: 9, status: 'idle' } }),
    'POST /api/conversations/12/compact': () => ({ status: 202, body: { taskId: 77, conversation: { id: 12 } } }),
    'POST /api/conversations/4/fork': () => ({ status: 201, body: { id: 44, title: 't (fork)' } }),
    'POST /api/conversations/3/continue': () => ({ status: 202, body: { submissionId: '55' } }),
    'POST /api/conversations/7/continue?wait=1': () => ({ status: 200, body: { conversationId: 7, submissionId: '56', text: 'continued reply text', entry: { id: '99', kind: 'pi.assistant' } } }),
  })

  // withdraw & promote
  for (const [verb, status] of [['withdraw', 'withdrawn'], ['promote', 'promoted']] as const) {
    assert.equal((await json<{ status: string }>(['conversations', verb, '6', '--submission-id', '33'])).status, status)
    assert.equal(lastHit()?.path, `/api/conversations/6/${verb}`)
    assert.deepEqual(lastHit()?.body, { submissionId: 33 })
    await json(['conversations', verb, '--current', '--submission-id', '8'], { extraEnv: { HELMX_CONVERSATION_ID: '6' } })
    assert.deepEqual(lastHit()?.body, { submissionId: 8 })
    const miss = await run(['conversations', verb, '6'])
    assert.equal(miss.code, 1)
    assert.ok(miss.err.includes('missing required option --submission-id'))
    for (const bad of ['0', '1.5', '-2']) {
      const r = await run(['conversations', verb, '6', '--submission-id', bad])
      assert.equal(r.code, 1)
      assert.ok(r.err.includes('--submission-id must be a positive integer'))
    }
  }

  // reset & compact
  await json(['conversations', 'reset', '9', '--handoff', 'handover text'])
  assert.deepEqual(lastHit()?.body, { handoff: 'handover text' })
  await json(['conversations', 'reset', '--current'], { extraEnv: { HELMX_CONVERSATION_ID: '9' } })
  assert.deepEqual(lastHit()?.body, {})

  assert.equal((await json<{ taskId: number }>(['conversations', 'compact', '12', '--instructions', 'keep architectural decisions'])).taskId, 77)
  assert.deepEqual(lastHit()?.body, { instructions: 'keep architectural decisions' })
  await json(['conversations', 'compact', '--current'], { extraEnv: { HELMX_CONVERSATION_ID: '12' } })
  assert.deepEqual(lastHit()?.body, {})

  // fork
  const cur4 = { extraEnv: { HELMX_CONVERSATION_ID: '4' } }
  await json(['conversations', 'fork', '4', '--entry-id', '33', '--title', 'new fork'])
  assert.deepEqual(lastHit()?.body, { entryId: 33, title: 'new fork' })
  await json(['conversations', 'fork', '--current', '--entry-id', '8'], cur4)
  assert.deepEqual(lastHit()?.body, { entryId: 8 })
  await json(['conversations', 'fork', '--current'], cur4)
  assert.deepEqual(lastHit()?.body, {})
  await json(['conversations', 'fork', '4', '--title', 'clean title'])
  assert.deepEqual(lastHit()?.body, { title: 'clean title' })
  for (const bad of ['0', '-2', '1.5']) {
    const r = await run(['conversations', 'fork', '4', '--entry-id', bad])
    assert.equal(r.code, 1)
    assert.ok(r.err.includes('--entry-id must be a positive integer'))
  }

  // continue
  assert.deepEqual(await json(['conversations', 'continue', '3']), { submissionId: '55' })
  assert.equal(lastHit()?.path, '/api/conversations/3/continue')
  assert.equal(lastHit()?.rawBody, undefined)
  assert.equal((await ok(['conversations', 'continue', '--current', '--wait'], { extraEnv: { HELMX_CONVERSATION_ID: '7' } })).out.trim(), 'continued reply text')
  assert.equal(lastHit()?.path, '/api/conversations/7/continue?wait=1')
  assert.equal(lastHit()?.rawBody, undefined)
})
