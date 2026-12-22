/**
 * Upgraded `ctx.route` HTTP routing tests:
 * PATCH/HEAD & :param decoding, static-first precedence, collision/method rejection,
 * SecretStash redaction (text/json/sse/streaming/oversized/pre-compressed) and liveTasks tracking.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { brotliCompressSync, deflateSync, gunzipSync, gzipSync } from 'node:zlib'
import { type PluginDefinition } from '@helmx/protocol'
import { PLUGIN_ROUTE_JSON_REDACT_MAX_BYTES } from '../src/index.js'
import { SecretStash } from '@helmx/kernel'
import { deferred } from '@helmx/test-kit'
import { createPluginHostHarness, isHelmxErr } from './helpers/mock-kernel.js'

const enc = new TextEncoder()
const makeRouteHarness = (
  t: { onTestFinished: (fn: () => void | Promise<void>) => void },
  plugins: PluginDefinition[],
  stash: SecretStash | undefined = new SecretStash(),
) => createPluginHostHarness(t, plugins, { prefix: 'helmx-routes-upgrade-', stash: stash ?? null })

const routePrefix = (id: string) => `/api/plugins/${encodeURIComponent(id)}/routes`

test('HTTP Action handlers receive the user request signal without a conversation envelope', async (t) => {
  const started = deferred<AbortSignal | undefined>()
  const env = await makeRouteHarness(t, [{
    id: 'ext:abort',
    definePlugin(ctx) {
      ctx.action({
        id: 'wait',
        description: 'Observe cancellation',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: { type: 'boolean' },
        async handler(_input, { signal }) {
          started.resolve(signal)
          if (signal === undefined) return false
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
          return signal.aborted
        },
      })
    },
  }])
  const controller = new AbortController()
  const response = env.req('/api/actions/ext%3Aabort/wait', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"input":{}}', signal: controller.signal,
  })
  const signal = await started.promise
  assert.ok(signal)
  assert.equal(signal.aborted, false)
  controller.abort()
  assert.equal(await (await response).json(), true)
})

function gatedStream(head: string, tail: string, gate: Promise<void>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(enc.encode(head))
      await gate
      controller.enqueue(enc.encode(tail))
      controller.close()
    },
  })
}

function hugeJsonStream(secret: string, splitAt: number, fillerChunk: string, count: number, gate: Promise<void>, withTail = false): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(enc.encode(`{"head":"${secret}","pad":"`))
      for (let i = 0; i < count; i++) controller.enqueue(enc.encode(fillerChunk))
      controller.enqueue(enc.encode(`","mid":"${secret.slice(0, splitAt)}`))
      await gate
      controller.enqueue(enc.encode(`${secret.slice(splitAt)}"${withTail ? `,"tail":"${secret}"` : ''},"end":true}`))
      controller.close()
    },
  })
}

test('ctx.route: PATCH/HEAD, decoded :param, static-before-param precedence, 1-arg handlers, and collision rejection', async (t) => {
  const env = await makeRouteHarness(t, [{
    id: 'ext:items',
    definePlugin(ctx) {
      ctx.route({ method: 'GET', path: '/items/:id', handler: (_req, { params }) => Response.json({ kind: 'param', params }) })
      ctx.route({ method: 'GET', path: '/items/latest', handler: () => Response.json({ kind: 'static-latest' }) })
      ctx.route({
        method: 'PATCH', path: '/orgs/:orgId/items/:itemId',
        handler: async (req, { params }) => Response.json({ method: req.method, params, body: await req.json() }, { status: 202 }),
      })
      ctx.route({ method: 'HEAD', path: '/items/:id', public: true, handler: (_req, { params }) => new Response(null, { status: 200, headers: { 'x-item-id': params.id ?? '' } }) })
      ctx.route({ method: 'GET', path: '/legacy', handler: (req) => new Response(`legacy:${new URL(req.url).pathname}`) })
    },
  }])

  const prefix = routePrefix('ext:items')
  const patchRes = await env.req(`${prefix}/orgs/acme%2Fcorp/items/it-42`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'updated' }),
  })
  assert.equal(patchRes.status, 202)
  assert.deepEqual(await patchRes.json(), { method: 'PATCH', params: { orgId: 'acme/corp', itemId: 'it-42' }, body: { title: 'updated' } })

  const headRes = await env.handle(new Request(`http://hub.local${prefix}/items/item-7`, { method: 'HEAD' }))
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('x-item-id'), 'item-7')
  assert.equal(await headRes.text(), '')

  assert.deepEqual(await (await env.req(`${prefix}/items/latest`)).json(), { kind: 'static-latest' })
  assert.deepEqual(await (await env.req(`${prefix}/items/hello%20world`)).json(), { kind: 'param', params: { id: 'hello world' } })
  assert.match(await (await env.req(`${prefix}/legacy`)).text(), /^legacy:\/api\/plugins\//)

  const manifest = env.host.getManifest('ext:items')
  assert.ok(manifest.routes.some((r) => r.method === 'PATCH' && r.path.endsWith('/orgs/:orgId/items/:itemId')))
  assert.ok(manifest.routes.some((r) => r.method === 'HEAD' && r.path.endsWith('/items/:id') && r.public === true))

  // Registration-time validation & collision rejections
  const invalidDefs: Array<[string, Array<{ method: string; path: string }>]> = [
    ['p:dup-param', [{ method: 'GET', path: '/items/:a' }, { method: 'GET', path: '/items/:b' }]],
    ['p:dup-encoded', [{ method: 'POST', path: '/items/foo' }, { method: 'POST', path: '/items/%66oo' }]],
    ['p:same-param', [{ method: 'GET', path: '/a/:id/b/:id' }]],
    ['p:bad-method', [{ method: 'TRACE', path: '/x' }]],
    ...['/items/:', '/items/:__proto__', '/items/:constructor', '/items/:1bad'].map((path, i): [string, Array<{ method: string; path: string }>] => [
      `p:bad-param-${i}`, [{ method: 'GET', path }],
    ]),
  ]
  for (const [id, routes] of invalidDefs) {
    await assert.rejects(
      () => env.host.register({ id, definePlugin(ctx) { for (const r of routes) ctx.route({ method: r.method as never, path: r.path, handler: () => new Response('x') }) } }),
      isHelmxErr('validation_error', 400),
      id,
    )
  }

  // Distinct methods & distinct plugins may share patterns
  await env.host.register({
    id: 'p:ok-a',
    definePlugin(ctx) {
      ctx.route({ method: 'GET', path: '/items/:a', handler: () => new Response('get') })
      ctx.route({ method: 'PATCH', path: '/items/:b', handler: () => new Response('patch') })
      ctx.route({ method: 'HEAD', path: '/items/:c', handler: () => new Response(null) })
    },
  })
  await env.host.register({ id: 'p:ok-b', definePlugin(ctx) { ctx.route({ method: 'GET', path: '/items/:id', handler: () => new Response('other') }) } })
  assert.equal(env.host.listRoutes().length, 9) // 5 from ext:items + 4 from p:ok-a/b
})

test('ctx.route: redacts text/*, +json, SSE across chunks while passing binary unbuffered; liveTasks tracks open SSE', async (t) => {
  const stash = new SecretStash()
  const secretA = 'sk-route-secret-token-12345'
  const secretQuoted = 'secret-"quote"\nnextline'
  stash.addRedaction(secretA)
  stash.addRedaction(secretQuoted)

  const binGate = deferred<void>()
  let sseController: ReadableStreamDefaultController<Uint8Array> | undefined
  let sseCancelled = false

  const env = await makeRouteHarness(t, [{
    id: 'ext:redact',
    definePlugin(ctx) {
      ctx.route({ method: 'GET', path: '/text', handler: () => new Response(`plain leak: ${secretA}`, { status: 201, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-custom': 'keep-me', 'content-length': '999' } }) })
      ctx.route({ method: 'GET', path: '/json', handler: () => new Response(JSON.stringify({ token: secretA, quoted: secretQuoted }), { headers: { 'content-type': 'application/problem+json; charset=utf-8', 'x-problem': 'yes' } }) })
      ctx.route({ method: 'GET', path: '/empty', handler: () => new Response(null, { status: 204 }) })
      ctx.route({
        method: 'GET', path: '/sse-split',
        handler: () => new Response(new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(enc.encode(`data: prefix ${secretA.slice(0, 10)}`)); c.enqueue(enc.encode(`${secretA.slice(10)} suffix\n\n`)); c.close() },
        }), { headers: { 'content-type': 'text/event-stream' } }),
      })
      ctx.route({ method: 'GET', path: '/binary', handler: () => new Response(gatedStream(`BIN:${secretA}:`, 'TAIL', binGate.promise), { headers: { 'content-type': 'application/octet-stream', 'x-bin': '1' } }) })
      ctx.route({
        method: 'GET', path: '/events',
        handler: () => {
          sseCancelled = false
          return new Response(new ReadableStream<Uint8Array>({
            start(c) { sseController = c; c.enqueue(enc.encode(`data: open ${secretA}\n\n`)) },
            cancel() { sseCancelled = true },
          }), { headers: { 'content-type': 'text/event-stream' } })
        },
      })
    },
  }], stash)

  const prefix = routePrefix('ext:redact')
  // Buffered text/+json/empty release liveTasks immediately & redact properly
  const textRes = await env.req(`${prefix}/text`)
  assert.equal(textRes.status, 201)
  assert.equal(textRes.headers.get('x-custom'), 'keep-me')
  assert.equal(textRes.headers.get('content-length'), null)
  assert.equal(env.host.activeTaskCount('ext:redact'), 0)
  assert.equal(await textRes.text(), 'plain leak: [REDACTED]')

  const jsonRes = await env.req(`${prefix}/json`)
  assert.equal(jsonRes.headers.get('x-problem'), 'yes')
  assert.equal(env.host.activeTaskCount('ext:redact'), 0)
  assert.deepEqual(await jsonRes.json(), { token: '[REDACTED]', quoted: '[REDACTED]' })

  assert.equal((await env.req(`${prefix}/empty`)).status, 204)
  assert.equal(env.host.activeTaskCount('ext:redact'), 0)

  const sseSplitBody = await (await env.req(`${prefix}/sse-split`)).text()
  assert.ok(!sseSplitBody.includes(secretA) && sseSplitBody.includes('[REDACTED]'))

  // Binary returns immediately before gate opens & skips redaction
  const binRes = await env.req(`${prefix}/binary`)
  assert.equal(binRes.headers.get('x-bin'), '1')
  binGate.resolve()
  assert.equal(new TextDecoder().decode(new Uint8Array(await binRes.arrayBuffer())), `BIN:${secretA}:TAIL`)

  // Open SSE holds liveTasks & blocks disable (409) until close, cancel, abort, or error
  const sseRes = await env.req(`${prefix}/events`)
  assert.equal(env.host.activeTaskCount('ext:redact'), 1)
  await assert.rejects(() => env.host.disable('ext:redact'), isHelmxErr('plugin_has_live_tasks', 409))
  sseController!.enqueue(enc.encode('data: done\n\n'))
  sseController!.close()
  const sseText = await sseRes.text()
  assert.ok(!sseText.includes(secretA) && sseText.includes('[REDACTED]') && sseText.includes('data: done'))
  assert.equal(env.host.activeTaskCount('ext:redact'), 0)

  const cancelRes = await env.req(`${prefix}/events`)
  assert.equal(env.host.activeTaskCount('ext:redact'), 1)
  await cancelRes.body!.cancel('client-gone')
  assert.equal(env.host.activeTaskCount('ext:redact'), 0)
  assert.equal(sseCancelled, true)

  const abortCtrl = new AbortController()
  const abortRes = await env.req(`${prefix}/events`, { signal: abortCtrl.signal })
  assert.equal(env.host.activeTaskCount('ext:redact'), 1)
  abortCtrl.abort(new Error('disconnect'))
  assert.equal(env.host.activeTaskCount('ext:redact'), 0)
  assert.equal(sseCancelled, true)
  await abortRes.body!.cancel().catch(() => {})

  const errRes = await env.req(`${prefix}/events`)
  assert.equal(env.host.activeTaskCount('ext:redact'), 1)
  sseController!.error(new Error('upstream boom'))
  await assert.rejects(() => errRes.text())
  assert.equal(env.host.activeTaskCount('ext:redact'), 0)

  await env.host.disable('ext:redact')
  assert.equal(env.host.get('ext:redact')?.enabled, false)
})

test('ctx.route: streaming text/ndjson and >4 MiB JSON stream without buffering (identity and gzip)', async (t) => {
  const chunkPayloadSize = 64 * 1024
  const prefixChunkCount = Math.ceil((PLUGIN_ROUTE_JSON_REDACT_MAX_BYTES + chunkPayloadSize) / chunkPayloadSize)
  const fillerChunk = 'a'.repeat(chunkPayloadSize)

  for (const withStash of [true, false]) {
    const secret = 'sk-stream-boundary-secret-0000000000000000000000000000000000999'
    const stash = withStash ? new SecretStash() : undefined
    stash?.addRedaction(secret)
    const textGate = deferred<void>()
    const ndjsonGate = deferred<void>()
    const hugeGate = deferred<void>()

    const env = await makeRouteHarness(t, [{
      id: 'ext:streams',
      definePlugin(ctx) {
        ctx.route({ method: 'GET', path: '/text-stream', handler: () => new Response(gatedStream(`chunk1:${secret.slice(0, 12)}`, `${secret.slice(12)}:chunk2`, textGate.promise), { headers: { 'content-type': 'text/plain; charset=utf-8' } }) })
        ctx.route({ method: 'GET', path: '/ndjson-stream', handler: () => new Response(gatedStream(`{"seq":1,"tok":"${secret.slice(0, 14)}`, `${secret.slice(14)}"}\n{"seq":2,"ok":true}\n`, ndjsonGate.promise), { headers: { 'content-type': 'application/x-ndjson' } }) })
        ctx.route({ method: 'GET', path: '/huge-json', handler: () => new Response(hugeJsonStream(secret, 15, fillerChunk, prefixChunkCount, hugeGate.promise, true), { headers: { 'content-type': 'application/json; charset=utf-8' } }) })
        ctx.route({ method: 'GET', path: '/medium-json', handler: () => Response.json({ pad: 'm'.repeat(4096), ok: true }) })
        ctx.route({ method: 'GET', path: '/tiny-json', handler: () => Response.json({ ok: true }) })
      },
    }], stash)
    const prefix = routePrefix('ext:streams')

    try {
      if (withStash) {
        const textRes = await env.req(`${prefix}/text-stream`)
        assert.equal(env.host.activeTaskCount('ext:streams'), 1)
        textGate.resolve()
        assert.equal(await textRes.text(), 'chunk1:[REDACTED]:chunk2')
        assert.equal(env.host.activeTaskCount('ext:streams'), 0)

        const ndjsonRes = await env.req(`${prefix}/ndjson-stream`)
        assert.equal(env.host.activeTaskCount('ext:streams'), 1)
        ndjsonGate.resolve()
        const lines = (await ndjsonRes.text()).trim().split('\n').map((l) => JSON.parse(l))
        assert.deepEqual(lines, [{ seq: 1, tok: '[REDACTED]' }, { seq: 2, ok: true }])
        assert.equal(env.host.activeTaskCount('ext:streams'), 0)
      }

      // Oversized (>4 MiB) JSON with Accept-Encoding: gzip streams unbuffered & tracks liveTasks
      const hugeRes = await env.req(`${prefix}/huge-json`, { headers: { 'accept-encoding': 'gzip' } })
      assert.equal(hugeRes.status, 200)
      assert.equal(hugeRes.headers.get('content-encoding'), null)
      assert.match(hugeRes.headers.get('vary') ?? '', /Accept-Encoding/i)
      assert.equal(env.host.activeTaskCount('ext:streams'), 1)
      hugeGate.resolve()
      const parsed = JSON.parse(await hugeRes.text()) as { head: string; pad: string; mid: string; tail: string; end: boolean }
      assert.equal(parsed.pad.length, prefixChunkCount * chunkPayloadSize)
      const expectSecret = withStash ? '[REDACTED]' : secret
      assert.deepEqual([parsed.head, parsed.mid, parsed.tail, parsed.end], [expectSecret, expectSecret, expectSecret, true])
      assert.equal(env.host.activeTaskCount('ext:streams'), 0)

      // Medium JSON compresses under gzip; tiny JSON stays identity
      const medRes = await env.req(`${prefix}/medium-json`, { headers: { 'accept-encoding': 'gzip' } })
      assert.equal(medRes.headers.get('content-encoding'), 'gzip')
      const medJson = JSON.parse(gunzipSync(Buffer.from(await medRes.arrayBuffer())).toString('utf8')) as { pad: string; ok: boolean }
      assert.equal(medJson.pad.length, 4096)
      assert.equal(medJson.ok, true)

      const tinyRes = await env.req(`${prefix}/tiny-json`, { headers: { 'accept-encoding': 'gzip' } })
      assert.equal(tinyRes.headers.get('content-encoding'), null)
      assert.deepEqual(await tinyRes.json(), { ok: true })
    } finally {
      textGate.resolve(); ndjsonGate.resolve(); hugeGate.resolve()
    }
  }
})

test('A6-HTTP pre-compressed plugin responses: gzip/deflate/br decompress & redact; bomb/unknown text 502; binary passthrough', async (t) => {
  const stash = new SecretStash()
  const secret = 'sk-PRECOMPRESSED-SECRET-999'
  stash.addRedaction(secret)

  const env = await makeRouteHarness(t, [{
    id: 'ext:precomp',
    definePlugin(ctx) {
      const specs: Array<[string, BodyInit, string, string]> = [
        ['/gzip-json', gzipSync(Buffer.from(JSON.stringify({ token: secret, ok: true }))), 'application/json', 'gzip'],
        ['/deflate-text', deflateSync(Buffer.from(`line:${secret}`)), 'text/plain; charset=utf-8', 'deflate'],
        ['/br-json', brotliCompressSync(Buffer.from(JSON.stringify({ secret }))), 'application/json', 'br'],
        ['/gzip-bomb', gzipSync(Buffer.alloc(17 * 1024 * 1024, 0x20)), 'text/plain', 'gzip'],
        ['/unknown-json', Buffer.from(secret), 'application/json', 'zstd'],
        ['/unknown-bin', Buffer.from([1, 2, 3, 4]), 'application/octet-stream', 'custom'],
      ]
      for (const [path, body, ct, ce] of specs) {
        ctx.route({ method: 'GET', path, handler: () => new Response(body, { headers: { 'content-type': ct, 'content-encoding': ce } }) })
      }
    },
  }], stash)

  const prefix = routePrefix('ext:precomp')
  const gz = await env.req(`${prefix}/gzip-json`)
  assert.equal(gz.headers.get('content-encoding'), null)
  assert.deepEqual(await gz.json(), { token: '[REDACTED]', ok: true })

  const def = await env.req(`${prefix}/deflate-text`)
  assert.equal(def.headers.get('content-encoding'), null)
  assert.equal(await def.text(), 'line:[REDACTED]')

  const br = await env.req(`${prefix}/br-json`)
  assert.equal(br.headers.get('content-encoding'), null)
  assert.deepEqual(await br.json(), { secret: '[REDACTED]' })

  assert.equal((await env.req(`${prefix}/gzip-bomb`)).status, 502)
  const unkJson = await env.req(`${prefix}/unknown-json`)
  assert.equal(unkJson.status, 502)
  assert.equal((await unkJson.text()).includes(secret), false)

  const unkBin = await env.req(`${prefix}/unknown-bin`)
  assert.equal(unkBin.status, 200)
  assert.equal(unkBin.headers.get('content-encoding'), 'custom')
  assert.deepEqual(Array.from(new Uint8Array(await unkBin.arrayBuffer())), [1, 2, 3, 4])
})
