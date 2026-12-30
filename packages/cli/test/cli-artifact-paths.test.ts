/**
 * Regression tests for `artifacts put/get` and `conversations file` local path semantics
 * (in-process fetch stub, zero HTTP listeners).
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  assertMatches,
  jsonResponse,
  openOfflineCli,
  useTempDir,
} from './helpers/cli-harness.js'

interface RecordedFetch {
  method: string
  pathname: string
  headers: Record<string, string>
  body?: unknown
  response: Response
}

type RouteHandler = (init: RequestInit | undefined, url: URL) => Response

const errorResponse = (status: number, code: string, message: string) => jsonResponse({ error: { code, message } }, status)

function makeHubStub(routes: Record<string, RouteHandler>): { fetchImpl: typeof fetch; calls: RecordedFetch[] } {
  const calls: RecordedFetch[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit & { headers?: Record<string, string> }) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const handler = routes[`${method} ${url.pathname}`]
    const response = handler ? handler(init, url) : errorResponse(404, 'not_found', `no route for ${method} ${url.pathname}`)
    calls.push({ method, pathname: url.pathname, headers: { ...(init?.headers ?? {}) }, body: init?.body, response })
    return response
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

const uploadRoute = (conversationId: number, name: string): RouteHandler => (init) => {
  const body = init?.body as Uint8Array
  assert.ok(body instanceof Uint8Array)
  return jsonResponse({ id: 'art-1', conversationId, kind: 'upload', name, path: `artifacts/${conversationId}/${name}`, mimeType: 'application/octet-stream', size: body.byteLength, createdAt: 1 }, 201)
}

test('artifacts put: resolves against CLI cwd, reports structured ENOENT diagnostics, and makes zero fetch calls on read failure', async (t) => {
  const sessionDir = useTempDir(t, 'helmx-cli-art-session-')
  const otherDir = useTempDir(t, 'helmx-cli-art-other-')
  const content = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x89])
  const hub = makeHubStub({ 'POST /api/conversations/3/artifacts': uploadRoute(3, 'report.bin') })
  const cli = openOfflineCli(t, { prefix: 'helmx-cli-art-caller-', defaultRunOptions: { fetch: hub.fetchImpl } })
  const callerDir = cli.dir
  await fsp.writeFile(path.join(callerDir, 'report.bin'), content)
  await fsp.writeFile(path.join(sessionDir, 'only-in-session.bin'), 'x')

  // Upload resolves against caller cwd even when HELMX_ENV=1 and HELMX_CWD differ
  const meta = await cli.json<{ id: string; path: string }>(['artifacts', 'put', 'report.bin', '3'], { cwd: callerDir, extraEnv: { HELMX_ENV: '1', HELMX_CWD: sessionDir } })
  assert.deepEqual([meta.id, meta.path], ['art-1', 'artifacts/3/report.bin'])
  const hit = hub.calls.at(-1)!
  assert.equal(hit.headers['x-artifact-filename'], 'report.bin')
  assert.deepEqual([...(hit.body as Uint8Array)], [...content])

  // Relative path existing only in sessionDir fails without contacting Hub
  const callsBefore = hub.calls.length
  const humanErr = await cli.run(['artifacts', 'put', 'only-in-session.bin', '3'], { cwd: callerDir, extraEnv: { HELMX_ENV: '1', HELMX_CWD: sessionDir } })
  assert.equal(humanErr.code, 1)
  assertMatches(humanErr.err, ['failed to read upload file', 'only-in-session.bin', callerDir, sessionDir])

  // Structured --json ENOENT diagnostics include requestedPath/resolvedPath/cliCwd/sessionCwd
  const { err } = await cli.fail<Record<string, string>>(['artifacts', 'put', 'missing.bin', '3'], 'read_failed', { cwd: callerDir, extraEnv: { HELMX_ENV: '1', HELMX_CWD: sessionDir } })
  assert.deepEqual(err.details, { requestedPath: 'missing.bin', resolvedPath: path.join(callerDir, 'missing.bin'), cliCwd: callerDir, sessionCwd: sessionDir })

  // Omits sessionCwd when HELMX_ENV unset or HELMX_CWD equals caller cwd
  const { res: noEnvRes, err: noEnvErr } = await cli.fail<Record<string, string>>(['artifacts', 'put', 'missing.bin', '3'], 'read_failed', { cwd: callerDir })
  assert.equal(noEnvErr.details?.sessionCwd, undefined)
  assert.ok(!noEnvRes.err.includes('conversation cwd'))

  const { err: sameErr } = await cli.fail<Record<string, string>>(['artifacts', 'put', 'missing.bin', '3'], 'read_failed', { cwd: callerDir, extraEnv: { HELMX_ENV: '1', HELMX_CWD: callerDir } })
  assert.equal(sameErr.details?.sessionCwd, undefined)

  // Missing absolute path makes zero fetch calls
  await cli.fail(['artifacts', 'put', path.join(callerDir, 'abs-missing.bin'), '3'], 'read_failed', { cwd: otherDir })
  assert.equal(hub.calls.length, callsBefore)
})

test('artifacts get --output & conversations file --output: cwd resolution, nested mkdir, byte count, validation, and stream-cancel errors', async (t) => {
  const sessionDir = useTempDir(t, 'helmx-cli-art-session-')
  const content = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), Buffer.from('artifact content-binary')])
  let failDownload = false
  const hub = makeHubStub({
    'GET /api/artifacts/art-9/content': () => failDownload
      ? new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.error(new Error('transfer interrupted')) } }), { headers: { 'content-type': 'application/octet-stream' } })
      : new Response(content, { headers: { 'content-type': 'application/octet-stream' } }),
    'GET /api/conversations/7/files/content': () => new Response(content, { headers: { 'content-type': 'application/octet-stream' } }),
  })
  const cli = openOfflineCli(t, { prefix: 'helmx-cli-art-get-', defaultRunOptions: { fetch: hub.fetchImpl } })
  const callerDir = cli.dir
  await fsp.mkdir(path.join(callerDir, 'out'))

  // get --output counts actual bytes without Content-Length
  const parsed = await cli.json<{ written: string; bytes: number }>(['artifacts', 'get', 'art-9', '--output', 'out/bin.dat'], { cwd: callerDir, extraEnv: { HELMX_ENV: '1', HELMX_CWD: sessionDir } })
  const abs = path.join(callerDir, 'out', 'bin.dat')
  assert.deepEqual(parsed, { written: abs, bytes: content.length })
  assert.equal(hub.calls.at(-1)!.response.headers.get('content-length'), null)
  assert.deepEqual([...(await fsp.readFile(abs))], [...content])

  const humanOut = (await cli.ok(['artifacts', 'get', 'art-9', '--output', 'out/bin2.dat'], { cwd: callerDir })).out
  assertMatches(humanOut, [`wrote ${path.join(callerDir, 'out', 'bin2.dat')}`, `(${content.length} bytes)`])

  // Auto-creates nested parent directories for both commands
  for (const [argv, rel] of [
    [['artifacts', 'get', 'art-9', '--output', 'nested/sub/bin.dat'], path.join('nested', 'sub', 'bin.dat')],
    [['conversations', 'file', '7', 'img/logo.png', '--output', 'ws-nested/deep/logo.png'], path.join('ws-nested', 'deep', 'logo.png')],
  ] as const) {
    const expected = path.join(callerDir, rel)
    assert.deepEqual(await cli.json(argv, { cwd: callerDir }), { written: expected, bytes: content.length })
    assert.deepEqual([...(await fsp.readFile(expected))], [...content])
  }

  const multi = new ReadableStream<Uint8Array>({ start(c) {
    c.enqueue(Uint8Array.of(1)); c.enqueue(new Uint8Array(0)); c.enqueue(Uint8Array.of(2, 3)); c.close()
  } })
  const out = await cli.json(['artifacts', 'get', 'art-9', '--output', 'out/bin.dat'], {
    cwd: callerDir, fetch: (async () => new Response(multi)) as typeof fetch,
  })
  assert.deepEqual(out, { written: abs, bytes: 3 })
  assert.deepEqual([...(await fsp.readFile(abs))], [1, 2, 3])
  assert.equal(multi.locked, false)

  // Invalid empty / trailing-slash --output rejects before Hub call
  const callsBeforeBad = hub.calls.length
  for (const argv of [
    ['artifacts', 'get', 'art-9', '--output', ''],
    ['artifacts', 'get', 'art-9', '--output', '   '],
    ['artifacts', 'get', 'art-9', '--output', 'out-dir/'],
    ['conversations', 'file', '7', 'a.bin', '--output', 'out-dir\\'],
  ]) await cli.fail(argv, 'invalid_flag_value', { cwd: callerDir })
  assert.equal(hub.calls.length, callsBeforeBad)

  // Download failure keeps existing file intact
  const existing = path.join(callerDir, 'existing.bin')
  await fsp.writeFile(existing, 'existing-deliverable')
  failDownload = true
  const { err: dlErr } = await cli.fail<{ resolvedPath: string }>(['artifacts', 'get', 'art-9', '--output', 'existing.bin'], 'download_failed', { cwd: callerDir, match: /transfer interrupted/ })
  assert.equal(dlErr.details?.resolvedPath, existing)
  assert.equal(await fsp.readFile(existing, 'utf8'), 'existing-deliverable')

  // ENOTDIR / EISDIR write failures cancel response stream and include structured details
  await fsp.writeFile(path.join(callerDir, 'blocker'), 'not-a-dir')
  await fsp.mkdir(path.join(callerDir, 'existing-dir'))
  let cancelled = 0
  const cancelFetch = (async () => new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled += 1 } }), { headers: { 'content-type': 'application/octet-stream' } })) as unknown as typeof fetch

  for (const [outRel, msgMatch] of [
    ['blocker/bin.dat', /not a directory|non-directory/],
    ['blocker/sub/bin.dat', /non-directory/],
    ['existing-dir', /existing directory/],
  ] as const) {
    const expectedAbs = path.join(callerDir, outRel)
    const { err } = await cli.fail<Record<string, string>>(['artifacts', 'get', 'art-9', '--output', outRel], 'write_failed', { cwd: callerDir, fetch: cancelFetch, match: msgMatch })
    assert.ok(err.message.includes(expectedAbs))
    assert.equal(err.details?.resolvedPath, expectedAbs)
    assert.equal(err.details?.cliCwd, callerDir)
  }
  assert.equal(cancelled, 3)
})

test('conversations file: plain/json/--current text reads, binary rejection with stream cancellation, and --output write', async (t) => {
  const sessionDir = useTempDir(t, 'helmx-cli-wsfile-session-')
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff])
  const requestedUrls: string[] = []
  const fetchImpl = (async (input: unknown) => {
    const url = new URL(String(input))
    requestedUrls.push(`${url.pathname}${url.search}`)
    const fp = url.searchParams.get('path')
    if (url.pathname === '/api/conversations/7/files/content' && fp === 'src/app.ts') return new Response('export const ok = true\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } })
    if (url.pathname === '/api/conversations/9/files/content' && fp === 'docs/a b.md') return new Response('# Title\n', { headers: { 'content-type': 'text/markdown; charset=utf-8' } })
    if (url.pathname === '/api/conversations/7/files/content' && fp === 'img/logo.png') return new Response(pngBytes, { headers: { 'content-type': 'image/png' } })
    return errorResponse(404, 'file_not_found', `missing ${fp}`)
  }) as unknown as typeof fetch

  const cli = openOfflineCli(t, { prefix: 'helmx-cli-wsfile-caller-', env: { HELMX_ENV: '1', HELMX_CWD: sessionDir, HELMX_CONVERSATION_ID: '9' }, defaultRunOptions: { fetch: fetchImpl } })
  const callerDir = cli.dir

  assert.equal((await cli.ok(['conversations', 'file', '7', 'src/app.ts'], { cwd: callerDir })).out, 'export const ok = true\n')
  const binding = `local:${'a'.repeat(64)}`
  await cli.fail(['conversations', 'file-watch', '--current', 'docs/a b.md', '--expected-workspace', binding], 'file_not_found', { cwd: callerDir, fetch: async (input) => {
    assert.equal(new URL(String(input)).pathname, '/api/conversations/9/files/watch')
    assert.equal(new URL(String(input)).searchParams.get('expectedWorkspace'), binding)
    assert.equal(new URL(String(input)).searchParams.get('path'), 'docs/a b.md')
    return new Response('{"type":"ready","mode":"native"}\n{"type":"error","error":{"code":"file_not_found","message":"removed"}}\n', {
      headers: { 'content-type': 'application/x-ndjson' },
    })
  } })
  assert.deepEqual(
    await cli.json(['conversations', 'file', '--current', 'docs/a b.md'], { cwd: callerDir }),
    { conversationId: 9, path: 'docs/a b.md', contentType: 'text/markdown; charset=utf-8', text: '# Title\n' },
  )
  assert.equal(requestedUrls.at(-1), '/api/conversations/9/files/content?path=docs%2Fa%20b.md')
  await cli.ok(['conversations', 'file', '--current', 'docs/a b.md', '--expected-resolved-path', '/repo/docs/a b.md'])
  assert.equal(requestedUrls.at(-1), '/api/conversations/9/files/content?path=docs%2Fa%20b.md&expectedResolvedPath=%2Frepo%2Fdocs%2Fa%20b.md')

  await cli.ok(['conversations', 'file', '--current', 'docs/a b.md', '--expected-workspace', binding])
  assert.equal(requestedUrls.at(-1), `/api/conversations/9/files/content?path=docs%2Fa%20b.md&expectedWorkspace=${encodeURIComponent(binding)}`)
  await cli.fail(['conversations', 'file', '7', 'img/logo.png'], 'binary_content_requires_output', { cwd: callerDir })

  await fsp.mkdir(path.join(callerDir, 'downloads'))
  const dest = path.join(callerDir, 'downloads', 'logo.png')
  assert.deepEqual(await cli.json(['conversations', 'file', '7', 'img/logo.png', '--output', 'downloads/logo.png'], { cwd: callerDir }), { written: dest, bytes: pngBytes.length })
  assert.deepEqual([...(await fsp.readFile(dest))], [...pngBytes])

  const hitsBefore = requestedUrls.length
  await cli.fail(['conversations', 'file', 'src/app.ts'], 'missing_conversation_target', { cwd: callerDir, extraEnv: { HELMX_CONVERSATION_ID: undefined } })
  assert.equal(requestedUrls.length, hitsBefore)

  // Verify response streams are cancelled on binary_content_requires_output
  let wsCancelled = false
  let artCancelled = false
  const cancelFetch = (async (input: unknown) => {
    const isWs = new URL(String(input)).pathname.startsWith('/api/conversations/')
    return new Response(new ReadableStream<Uint8Array>({ cancel() { if (isWs) wsCancelled = true; else artCancelled = true } }), { headers: { 'content-type': 'application/octet-stream' } })
  }) as unknown as typeof fetch

  await cli.fail(['conversations', 'file', '7', 'bin.dat'], 'binary_content_requires_output', { cwd: callerDir, fetch: cancelFetch })
  await cli.fail(['artifacts', 'get', 'art-bin'], 'binary_content_requires_output', { cwd: callerDir, fetch: cancelFetch })
  assert.deepEqual([wsCancelled, artCancelled], [true, true])
})
