/**
 * CLI command tests: `artifacts put` / `send --attach` / `conversations reset|compact|fork`.
 * Uses a real HTTP server mocking Hub contract (same pattern as cli.test.ts): verifies paths, methods,
 * headers (`x-artifact-filename` URL encoding, `x-artifact-mime-type`), binary body byte fidelity,
 * --json output, and error envelopes.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { makeCliEnv, openMockHubCli, runCliCaptured } from './helpers/cli-harness.js'

// ---------------------------------------------------------------------------
// artifacts put
// ---------------------------------------------------------------------------

test('artifacts put: binary stream upload (octet-stream + encoded filename + byte fidelity)', async (t) => {
  const content = Buffer.from('# title\ncontent line', 'utf8')
  const { dir, hub, run } = await openMockHubCli(t, {
    'POST /api/conversations/3/artifacts': () => ({
      status: 201,
      body: { id: 'art-1', conversationId: 3, kind: 'upload', name: 'data report.md', size: content.byteLength, mimeType: 'text/markdown', createdAt: 1 },
    }),
  })
  const file = path.join(dir, 'data report.md')
  await fsp.writeFile(file, content)
  const r = await run(['artifacts', 'put', file, '3', '--json'])
  assert.equal(r.code, 0, r.err)
  assert.equal(JSON.parse(r.out).id, 'art-1')
  const hit = hub.recorded.hits.at(-1)!
  assert.equal(hit.method, 'POST')
  assert.equal(hit.path, '/api/conversations/3/artifacts')
  assert.equal(hit.headers['content-type'], 'application/octet-stream')
  assert.equal(hit.headers['x-artifact-filename'], encodeURIComponent('data report.md'))
  assert.ok(hit.rawBody !== undefined)
  assert.deepEqual([...hit.rawBody!], [...content])
})

test('artifacts put: human output includes [Artifact] id=<id> name=<name> matching timeline detection', async (t) => {
  const { dir, run } = await openMockHubCli(t, {
    'POST /api/conversations/3/artifacts': () => ({
      status: 201,
      body: { id: 'art-img-99', conversationId: 3, kind: 'upload', name: 'output.png', size: 12, mimeType: 'image/png', createdAt: 1 },
    }),
  })
  const file = path.join(dir, 'output.png')
  await fsp.writeFile(file, 'image-binary')
  const r = await run(['artifacts', 'put', file, '3'])
  assert.equal(r.code, 0, r.err)
  assert.ok(r.out.includes('[Artifact] id=art-img-99 name=output.png\n'))
})

test('artifacts put: --name and --mime-type overrides; --current target conversation', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, {
    'POST /api/conversations/7/artifacts': () => ({
      status: 201,
      body: { id: 'x', conversationId: 7, kind: 'upload', name: 'renamed.bin', path: 'artifacts/7/renamed.bin', mimeType: 'application/x-thing', size: 3, createdAt: 1 },
    }),
  })
  const file = path.join(dir, 'plain.txt')
  await fsp.writeFile(file, 'abc')
  const r = await run(
    ['artifacts', 'put', file, '--current', '--name', 'renamed.bin', '--mime-type', 'application/x-thing', '--json'],
    { extraEnv: { HELMX_CONVERSATION_ID: '7' } },
  )
  assert.equal(r.code, 0, r.err)
  const hit = hub.recorded.hits.at(-1)!
  assert.equal(hit.path, '/api/conversations/7/artifacts')
  assert.equal(hit.headers['x-artifact-filename'], 'renamed.bin')
  assert.equal(hit.headers['x-artifact-mime-type'], 'application/x-thing')
})

test('artifacts put: missing file read_failed; directory read_failed; extra positional args error', async (t) => {
  const { dir, run } = await openMockHubCli(t, {})

  const missing = await run(['artifacts', 'put', path.join(dir, 'nope.bin'), '1'])
  assert.equal(missing.code, 1)
  assert.ok(missing.err.includes('failed to read upload file'), `stderr should include read diagnostic: ${missing.err}`)
  const dirTarget = await run(['artifacts', 'put', dir, '1'])
  assert.equal(dirTarget.code, 1)
  assert.ok(dirTarget.err.includes('is not a regular file'))
  const file = path.join(dir, 'ok.txt')
  await fsp.writeFile(file, 'x')
  const extra = await run(['artifacts', 'put', file, '1', 'junk'])
  assert.equal(extra.code, 1)
  assert.ok(extra.err.includes('unexpected positional argument'))
})

test('artifacts put: Hub 413 artifact_too_large envelope exits non-zero', async (t) => {
  const { dir, run } = await openMockHubCli(t, {
    'POST /api/conversations/1/artifacts': () => ({
      status: 413,
      body: { error: { code: 'artifact_too_large', message: 'artifact size exceeds 15 MiB limit' } },
    }),
  })
  const file = path.join(dir, 'big.bin')
  await fsp.writeFile(file, Buffer.alloc(1024))
  const r = await run(['artifacts', 'put', file, '1'])
  assert.equal(r.code, 1)
  assert.ok(r.err.includes('artifact size exceeds 15 MiB limit'), `stderr should include Hub error message: ${r.err}`)
})

// ---------------------------------------------------------------------------
// send --attach
// ---------------------------------------------------------------------------

test('send --attach: comma-separated artifact IDs into body.attachments; empty entries ignored', async (t) => {
  const { hub, run } = await openMockHubCli(t, {
      'POST /api/conversations/5/input': () => ({ status: 202, body: { submissionId: 's-1' } }),
    })
  const r = await run(['send', '5', 'inspect', '--attach', 'art-a, art-b ,,art-c', '--json'])
  assert.equal(r.code, 0, r.err)
  const hit = hub.recorded.hits.at(-1)!
  assert.deepEqual(hit.body, { text: 'inspect', attachments: ['art-a', 'art-b', 'art-c'] })

  // --attach empty string: produces no attachments field.
  const r2 = await run(['send', '5', 'without attachment', '--attach', ' , ,', '--json'])
  assert.equal(r2.code, 0, r2.err)
  const hit2 = hub.recorded.hits.at(-1)!
  assert.deepEqual(hit2.body, { text: 'without attachment' })
})

test('send --references & --references-file: forwards JSON array, allows omitted/empty text, and rejects conflicts or non-array', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, {
      'POST /api/conversations/5/input': () => ({ status: 202, body: { submissionId: 's-refs' } }),
    })
  const refs = [
    { provider: 'core:workspace', id: 'src/index.ts#L1-L20', label: 'index.ts', hint: 'src' },
  ]

  // 1. Inline --references with omitted <text> defaults text to ""
  const r1 = await run(['send', '5', '--references', JSON.stringify(refs), '--json'])
  assert.equal(r1.code, 0, r1.err)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { text: '', references: refs })

  // 2. --references-file reads JSON array from local file with explicit text
  const refsFile = path.join(dir, 'refs.json')
  await fsp.writeFile(refsFile, JSON.stringify(refs), 'utf8')
  const r2 = await run(['send', '5', 'check this', '--references-file', refsFile, '--json'])
  assert.equal(r2.code, 0, r2.err)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { text: 'check this', references: refs })

  // 3. --references-file - reads JSON array from piped stdin
  const r3 = await run(['send', '5', '--references-file', '-', '--json'], { stdin: { isTTY: false, readAll: async () => JSON.stringify(refs) } })
  assert.equal(r3.code, 0, r3.err)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { text: '', references: refs })

  // 4. Conflict between --references and --references-file rejects explicitly
  const rConflict = await run(['send', '5', 'hi', '--references', '[]', '--references-file', refsFile])
  assert.equal(rConflict.code, 1)
  assert.ok(rConflict.err.includes('mutually exclusive'), rConflict.err)

  // 5. Non-array JSON rejects explicitly
  const rBad = await run(['send', '5', 'hi', '--references', '{"provider":"core:workspace"}'])
  assert.equal(rBad.code, 1)
  assert.ok(rBad.err.includes('--references must be a JSON array'), rBad.err)
})

// ---------------------------------------------------------------------------
// send --replace-from / conversations withdraw
// ---------------------------------------------------------------------------

test('send --replace-from: sends positive integer in body.replaceFromEntryId; rejects invalid values; omitted by default', async (t) => {
  const { hub, run } = await openMockHubCli(t, {
      'POST /api/conversations/5/input': () => ({ status: 202, body: { submissionId: 's-1' } }),
    })
  const r = await run(['send', '5', 'rewrite message', '--replace-from', '12', '--json'])
  assert.equal(r.code, 0, r.err)
  const hit = hub.recorded.hits.at(-1)!
  assert.deepEqual(hit.body, { text: 'rewrite message', replaceFromEntryId: 12 })

  // Default: omits replaceFromEntryId.
  const r2 = await run(['send', '5', 'regular submission', '--json'])
  assert.equal(r2.code, 0, r2.err)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { text: 'regular submission' })

  // Invalid values: 0, negative integers, decimals.
  for (const bad of ['0', '-4', '2.5']) {
    const r3 = await run(['send', '5', 'x', '--replace-from', bad])
    assert.equal(r3.code, 1, `--replace-from ${bad} should exit non-zero`)
    assert.ok(r3.err.includes('--replace-from must be a positive integer'), `stderr should contain diagnostic: ${r3.err}`)
  }
})

test('conversations withdraw: requires --submission-id in body; supports --current; rejects invalid values', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, {
      'POST /api/conversations/6/withdraw': () => ({ body: { status: 'withdrawn' } }),
    })
  const r = await run(['conversations', 'withdraw', '6', '--submission-id', '33', '--json'])
  assert.equal(r.code, 0, r.err)
  assert.equal(JSON.parse(r.out).status, 'withdrawn')
  const hit = hub.recorded.hits.at(-1)!
  assert.equal(hit.method, 'POST')
  assert.equal(hit.path, '/api/conversations/6/withdraw')
  assert.deepEqual(hit.body, { submissionId: 33 })

  // --current targets the conversation.
  const r2 = await runCliCaptured(
    ['conversations', 'withdraw', '--current', '--submission-id', '8', '--json'],
    makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '6' }),
  )
  assert.equal(r2.code, 0, r2.err)
  assert.equal(hub.recorded.hits.at(-1)!.path, '/api/conversations/6/withdraw')
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { submissionId: 8 })

  // Missing --submission-id: required option check.
  const r3 = await run(['conversations', 'withdraw', '6'])
  assert.equal(r3.code, 1)
  assert.ok(r3.err.includes('missing required option --submission-id'))

  // Invalid values: 0 / decimal / negative.
  for (const bad of ['0', '1.5', '-2']) {
    const r4 = await run(['conversations', 'withdraw', '6', '--submission-id', bad])
    assert.equal(r4.code, 1, `--submission-id ${bad} should exit non-zero`)
    assert.ok(r4.err.includes('--submission-id must be a positive integer'), `stderr should contain diagnostic: ${r4.err}`)
  }
})

test('conversations promote: requires --submission-id in body; supports --current; rejects invalid values', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, {
      'POST /api/conversations/6/promote': () => ({ body: { status: 'promoted' } }),
    })
  const r = await run(['conversations', 'promote', '6', '--submission-id', '33', '--json'])
  assert.equal(r.code, 0, r.err)
  assert.equal(JSON.parse(r.out).status, 'promoted')
  const hit = hub.recorded.hits.at(-1)!
  assert.equal(hit.method, 'POST')
  assert.equal(hit.path, '/api/conversations/6/promote')
  assert.deepEqual(hit.body, { submissionId: 33 })

  const r2 = await runCliCaptured(
    ['conversations', 'promote', '--current', '--submission-id', '8', '--json'],
    makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '6' }),
  )
  assert.equal(r2.code, 0, r2.err)
  assert.equal(hub.recorded.hits.at(-1)!.path, '/api/conversations/6/promote')
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { submissionId: 8 })

  const r3 = await run(['conversations', 'promote', '6'])
  assert.equal(r3.code, 1)
  assert.ok(r3.err.includes('missing required option --submission-id'))

  for (const bad of ['0', '1.5', '-2']) {
    const r4 = await run(['conversations', 'promote', '6', '--submission-id', bad])
    assert.equal(r4.code, 1, `--submission-id ${bad} should exit non-zero`)
    assert.ok(r4.err.includes('--submission-id must be a positive integer'), `stderr should contain diagnostic: ${r4.err}`)
  }
})

// ---------------------------------------------------------------------------
// conversations reset / compact / fork
// ---------------------------------------------------------------------------

test('conversations reset: sends handoff in body; supports --current; empty body allowed', async (t) => {
  const { hub, run } = await openMockHubCli(t, {
      'POST /api/conversations/9/reset': () => ({ body: { id: 9, status: 'idle' } }),
    })
  const r = await run(['conversations', 'reset', '9', '--handoff', 'handover text', '--json'])
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { handoff: 'handover text' })

  const r2 = await run(['conversations', 'reset', '--current', '--json'], { extraEnv: { HELMX_CONVERSATION_ID: '9' } })
  assert.equal(r2.code, 0, r2.err)
  assert.equal(hub.recorded.hits.at(-1)!.path, '/api/conversations/9/reset')
  // Without handoff: body is an empty object.
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, {})
})

test('conversations compact: sends instructions in body; supports --current', async (t) => {
  const { hub, run } = await openMockHubCli(t, {
      'POST /api/conversations/12/compact': () => ({ status: 202, body: { taskId: 77, conversation: { id: 12 } } }),
    })
  const r = await run(['conversations', 'compact', '12', '--instructions', 'keep architectural decisions', '--json'])
  assert.equal(r.code, 0, r.err)
  assert.equal(JSON.parse(r.out).taskId, 77)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { instructions: 'keep architectural decisions' })

  const r2 = await run(['conversations', 'compact', '--current', '--json'], { extraEnv: { HELMX_CONVERSATION_ID: '12' } })
  assert.equal(r2.code, 0, r2.err)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, {})
})

test('conversations fork: --entry-id and --title optional; omits entryId when unset; supports --current; rejects invalid --entry-id', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, {
      'POST /api/conversations/4/fork': () => ({ status: 201, body: { id: 44, title: 't (fork)' } }),
    })
  const r = await run(['conversations', 'fork', '4', '--entry-id', '33', '--title', 'new fork', '--json'])
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { entryId: 33, title: 'new fork' })

  const r2 = await runCliCaptured(
    ['conversations', 'fork', '--current', '--entry-id', '8', '--json'],
    makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '4' }),
  )
  assert.equal(r2.code, 0, r2.err)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { entryId: 8 })

  // Omitting --entry-id sends {} (clean anchor resolved by server).
  const r3 = await runCliCaptured(
    ['conversations', 'fork', '--current', '--json'],
    makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '4' }),
  )
  assert.equal(r3.code, 0, r3.err)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, {})

  const r4 = await run(['conversations', 'fork', '4', '--title', 'clean title', '--json'])
  assert.equal(r4.code, 0, r4.err)
  assert.deepEqual(hub.recorded.hits.at(-1)!.body, { title: 'clean title' })

  // Explicit invalid --entry-id values still fail client-side validation.
  for (const bad of ['0', '-2', '1.5']) {
    const badRes = await run(['conversations', 'fork', '4', '--entry-id', bad])
    assert.equal(badRes.code, 1)
    assert.ok(badRes.err.includes('--entry-id must be a positive integer'), badRes.err)
  }
})

test('conversations continue: posts to /continue with no body; supports --current, --wait and --json', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, {
      'POST /api/conversations/3/continue': () => ({
        status: 202,
        body: { submissionId: '55' },
      }),
      'POST /api/conversations/7/continue?wait=1': () => ({
        status: 200,
        body: {
          conversationId: 7,
          submissionId: '56',
          text: 'continued reply text',
          entry: { id: '99', kind: 'pi.assistant' },
        },
      }),
    })

  const r = await run(['conversations', 'continue', '3', '--json'])
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(JSON.parse(r.out), { submissionId: '55' })
  const hit1 = hub.recorded.hits.at(-1)!
  assert.equal(hit1.method, 'POST')
  assert.equal(hit1.path, '/api/conversations/3/continue')
  assert.equal(hit1.rawBody, undefined)

  const r2 = await runCliCaptured(
    ['conversations', 'continue', '--current', '--wait'],
    makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '7' }),
  )
  assert.equal(r2.code, 0, r2.err)
  assert.equal(r2.out.trim(), 'continued reply text')
  const hit2 = hub.recorded.hits.at(-1)!
  assert.equal(hit2.method, 'POST')
  assert.equal(hit2.path, '/api/conversations/7/continue?wait=1')
  assert.equal(hit2.rawBody, undefined)
})
