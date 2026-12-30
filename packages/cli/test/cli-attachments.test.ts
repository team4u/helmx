/**
 * CLI command tests: `artifacts put`, `send --attach/--references/--replace-from`,
 * and `conversations withdraw/promote/reset/compact/fork/continue`.
 */
import { workspaceFileRef } from '@helmx/protocol/browser'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { openMockHubCli, pipedStdin } from './helpers/cli-harness.js'

test('artifacts put: binary upload, encoded filename, human tag, --name/--mime-type/--current, local errors, and 413', async (t) => {
  const content = Buffer.from('# title\ncontent line', 'utf8')
  const scope = 'groups:ext:test/roster/a+b&c/子组'
  const scopedPath = `/api/conversations/7/artifacts?expectedScope=${encodeURIComponent(scope)}`
  const { dir, ok, json, humanError, rejectLocal, lastHit } = await openMockHubCli(t, {
    'POST /api/conversations/3/artifacts': (_b, req) => ({
      status: 201,
      body: { id: req.headers['x-artifact-filename'] === 'output.png' ? 'art-img-99' : 'art-1', conversationId: 3, kind: 'upload', name: decodeURIComponent(String(req.headers['x-artifact-filename'] ?? '')), size: content.byteLength, mimeType: 'text/markdown', createdAt: 1 },
    }),
    [`POST ${scopedPath}`]: () => ({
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
  await json(['artifacts', 'put', txtFile, '--current', '--name', 'renamed.bin', '--mime-type', 'application/x-thing', '--expected-scope', scope], { extraEnv: { HELMX_CONVERSATION_ID: '7' } })
  assert.equal(lastHit()?.path, scopedPath)
  assert.equal(lastHit()?.headers['x-artifact-filename'], 'renamed.bin')
  assert.equal(lastHit()?.headers['x-artifact-mime-type'], 'application/x-thing')

  await rejectLocal([
    [[path.join(dir, 'nope.bin'), '1'], /failed to read upload file/],
    [[dir, '1'], /is not a regular file/],
    [[txtFile, '1', 'junk'], /unexpected positional argument/],
  ], ['artifacts', 'put'])

  const bigFile = path.join(dir, 'big.bin')
  await fsp.writeFile(bigFile, Buffer.alloc(1024))
  await humanError(['artifacts', 'put', bigFile, '1'], /artifact size exceeds 15 MiB limit/)
})

test('send --attach, --references/--references-file, and conversations rewrite', async (t) => {
  const { dir, jsonRequest, writes, rejectLocal, humanError } = await openMockHubCli(t, {
    'POST /api/conversations/5/rewrite': () => ({ status: 202, body: { status: 'accepted', submissionId: 1 } }),
    'POST /api/conversations/5/input': () => ({ status: 202, body: { submissionId: 's-1' } }),
  })
  const refs = [{ ...workspaceFileRef({ cwd: '/repo' }, 'src/index.ts'), range: { startLine: 1, endLine: 20 }, expectedRevision: 'a'.repeat(64), label: 'index.ts', hint: 'src' }]
  const refsFile = path.join(dir, 'refs.json')
  await fsp.writeFile(refsFile, JSON.stringify(refs))

  await writes(['send', '5'], 'POST', '/api/conversations/5/input', [
    [['inspect', '--attach', 'art-a, art-b ,,art-c'], { text: 'inspect', attachments: ['art-a', 'art-b', 'art-c'] }],
    [['without attachment', '--attach', ' , ,'], { text: 'without attachment' }],
    [['--references', JSON.stringify(refs)], { text: '', references: refs }],
    [['check this', '--references-file', refsFile], { text: 'check this', references: refs }],
    [['--references-file', '-'], { text: '', references: refs }, { stdin: pipedStdin(JSON.stringify(refs)) }],
  ])
  await rejectLocal([
    [['--references', '[]', '--references-file', refsFile], /mutually exclusive/],
    [['--references', '{"provider":"core:workspace"}'], /--references must be a JSON array/],
  ], ['send', '5', 'hi'])
  for (const id of ['0', '-4', '2.5']) {
    await humanError(['conversations', 'rewrite', '5', '--text', 'x', '--expected-state-seq', '1', '--entry-id', id], /\/entryId must be/)
  }

  await jsonRequest(['conversations', 'rewrite', '5', '--text', 'rewrite message', '--entry-id', '12', '--expected-state-seq', '3'], {
    method: 'POST', path: '/api/conversations/5/rewrite', body: { text: 'rewrite message', entryId: 12, expectedStateSeq: 3 },
  })
  await jsonRequest(['send', '5', 'regular submission'], { method: 'POST', path: '/api/conversations/5/input', body: { text: 'regular submission' } })
})

test('conversations withdraw/promote/reset/compact/fork/continue', async (t) => {
  const { ok, jsonRequest, humanError, lastHit } = await openMockHubCli(t, {
    'POST /api/conversations/6/withdraw': () => ({ body: { status: 'withdrawn' } }),
    'POST /api/conversations/6/promote': () => ({ body: { status: 'promoted' } }),
    'POST /api/conversations/9/reset': () => ({ body: { id: 9, status: 'idle' } }),
    'POST /api/conversations/12/compact': () => ({ status: 202, body: { taskId: 77, conversation: { id: 12 } } }),
    'POST /api/conversations/4/fork': () => ({ status: 201, body: { id: 44, title: 't (fork)' } }),
    'POST /api/conversations/3/continue': () => ({ status: 202, body: { submissionId: '55' } }),
    'POST /api/conversations/7/continue?wait=1': () => ({ status: 200, body: { conversationId: 7, submissionId: '56', text: 'continued reply text', entry: { id: 99, kind: 'pi.assistant' } } }),
  })

  // withdraw & promote
  for (const [verb, status] of [['withdraw', 'withdrawn'], ['promote', 'promoted']] as const) {
    const path = `/api/conversations/6/${verb}`
    const explicit = await jsonRequest<{ status: string }>(['conversations', verb, '6', '--submission-id', '33'], {
      method: 'POST', path, body: { submissionId: 33 },
    })
    assert.equal(explicit.status, status)
    await jsonRequest(['conversations', verb, '--current', '--submission-id', '8', '--require-direct-human'], {
      method: 'POST', path, body: { submissionId: 8, requireDirectHuman: true },
    }, { extraEnv: { HELMX_CONVERSATION_ID: '6' } })
    await humanError(['conversations', verb, '6'], /missing required option --submission-id/)
    for (const bad of ['0', '1.5', '-2']) {
      await humanError(['conversations', verb, '6', '--submission-id', bad], /--submission-id must be a positive integer/)
    }
  }

  for (const [verb, id, args, body, current] of [
    ['reset', '9', ['--handoff', 'handover text'], { handoff: 'handover text' }, false],
    ['reset', '9', [], {}, true],
    ['compact', '12', ['--instructions', 'keep architectural decisions'], { instructions: 'keep architectural decisions' }, false],
    ['compact', '12', [], {}, true],
    ['fork', '4', ['--entry-id', '33', '--title', 'new fork'], { entryId: 33, title: 'new fork' }, false],
    ['fork', '4', ['--entry-id', '8'], { entryId: 8 }, true],
    ['fork', '4', [], {}, true],
    ['fork', '4', ['--title', 'clean title'], { title: 'clean title' }, false],
  ] as const) {
    const result = await jsonRequest<{ taskId?: number }>(['conversations', verb, current ? '--current' : id, ...args], {
      method: 'POST', path: `/api/conversations/${id}/${verb}`, body,
    }, current ? { extraEnv: { HELMX_CONVERSATION_ID: id } } : undefined)
    if (verb === 'compact') assert.equal(result.taskId, 77)
  }
  for (const bad of ['0', '-2', '1.5']) {
    await humanError(['conversations', 'fork', '4', '--entry-id', bad], /--entry-id must be a positive integer/)
  }

  // continue
  const continued = await jsonRequest(['conversations', 'continue', '3'], { method: 'POST', path: '/api/conversations/3/continue' })
  assert.deepEqual(continued, { submissionId: '55' })
  assert.equal(lastHit()?.rawBody, undefined)
  assert.equal((await ok(['conversations', 'continue', '--current', '--wait'], { extraEnv: { HELMX_CONVERSATION_ID: '7' } })).out.trim(), 'continued reply text')
  assert.equal(lastHit()?.path, '/api/conversations/7/continue?wait=1')
  assert.equal(lastHit()?.rawBody, undefined)
})
