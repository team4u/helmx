/**
 * Production static hosting tests (`createStaticServe` + `startHub({ webDistDir })`):
 * index/HEAD/hashed assets/SPA fallback/missing extension 404, traversal & symlink escape blocking,
 * invalid dir/ELOOP 500 errors, pure API mode, startHub integration, and static text gzip caching.
 */
import { test, it, beforeAll, afterAll } from 'vitest'
import assert from 'node:assert/strict'
import { mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { join } from 'node:path'
import { ProcessTokenAuthority } from '@helmx/kernel'
import { AccountService } from '@helmx/platform'
import { createHubHandler, type KernelHttpTarget, createStaticServe, startHub } from '../src/index.js'
import { HelmxError, type ApiErrorBody } from '@helmx/protocol'
import { cleanupDir, makeTempDir, useTempDir } from '@helmx/test-kit/node'
import { callHubHandler, createHttpTestKernel, isHelmxErr } from './helpers/mock-kernel.js'

const BASE = 'http://127.0.0.1:3202'
const makeKernel = (dir: string): KernelHttpTarget =>
  createHttpTestKernel({ dataDir: dir, auth: new AccountService(dir), processTokens: new ProcessTokenAuthority(dir) })
const call = (h: (req: Request) => Promise<Response>, method: string, path: string) =>
  callHubHandler(h, method, path, { auth: false })

let dataDir: string
let webDist: string
let handler: (req: Request) => Promise<Response>
let token: string

beforeAll(async () => {
  dataDir = await makeTempDir('helmx-static-')
  webDist = join(dataDir, 'web-dist')
  await mkdir(join(webDist, 'assets'), { recursive: true })
  await writeFile(join(webDist, 'index.html'), '<!doctype html><html><body>helmx web</body></html>')
  await writeFile(join(webDist, 'assets', 'app-B1b2C3.js'), 'console.log("app")')
  await writeFile(join(webDist, 'assets', 'style-D4e5F6.css'), 'body{margin:0}')
  await writeFile(join(webDist, 'favicon.ico'), Buffer.from([0, 0, 1, 0]))
  await writeFile(join(webDist, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  handler = createHubHandler({ kernel: makeKernel(dataDir), staticServe: await createStaticServe(webDist) })
  token = (await new AccountService(dataDir).setup('static-test-password')).token
})

afterAll(async () => { await cleanupDir(dataDir) })

test('static serving: /, HEAD, hashed assets, SPA fallback, missing assets, pure API mode, and non-GET bypass', async () => {
  const root = await call(handler, 'GET', '/')
  assert.equal(root.status, 200)
  assert.equal(root.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(root.headers.get('cache-control'), 'no-cache')
  assert.ok(root.text.includes('helmx web'))

  const head = await handler(new Request(`${BASE}/`, { method: 'HEAD' }))
  assert.equal(head.status, 200)
  assert.ok(Number(head.headers.get('content-length')) > 0)
  assert.ok(head.body === null || (await head.text()) === '')

  for (const [path, ct, cache] of [
    ['/assets/app-B1b2C3.js', 'text/javascript; charset=utf-8', 'public, max-age=31536000, immutable'],
    ['/assets/style-D4e5F6.css', 'text/css; charset=utf-8', 'public, max-age=31536000, immutable'],
    ['/favicon.ico', 'image/x-icon', null],
    ['/logo.svg', 'image/svg+xml', null],
  ] as const) {
    const r = await call(handler, 'GET', path)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('content-type'), ct)
    if (cache) assert.equal(r.headers.get('cache-control'), cache)
  }

  for (const p of ['/conversations/42', '/settings', '/plugins/builtin:superagent/recall-graph', '/some/deep/route']) {
    const r = await call(handler, 'GET', p)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.ok(r.text.includes('helmx web'))
  }
  for (const p of ['/missing.js', '/assets/not-built-aaa.css']) assert.equal((await call(handler, 'GET', p)).status, 404)

  // /api 404 JSON, non-GET POST /, and pure API mode (no staticServe)
  for (const p of ['/api/unknown-endpoint', '/api']) {
    const r = await callHubHandler<ApiErrorBody>(handler, 'GET', p, { token })
    assert.equal(r.status, 404)
    assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(r.body.error.code, 'not_found')
  }
  const postRoot = await call(handler, 'POST', '/')
  assert.equal(postRoot.status, 404)
  assert.equal(postRoot.headers.get('content-type'), 'application/json; charset=utf-8')

  for (const apiOnly of [createHubHandler({ kernel: makeKernel(dataDir) }), createHubHandler(makeKernel(dataDir))]) {
    for (const p of ['/', '/assets/app-B1b2C3.js', '/not-a-real-dist-check']) {
      const r = await call(apiOnly, 'GET', p)
      assert.equal(r.status, 404)
      assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8')
    }
  }
})

it.each([
  ['symlink with extension', 'secret.json', 'leaked.json'],
  ['extensionless symlink', 'secret2.json', 'leaked-noext'],
])('security: traversal and %s escape blocked without leaking', async (_label, secretName, linkName) => {
  assert.equal((await call(handler, 'GET', '/%2e%2e/config.json')).status, 404)
  const rawTrav = await handler(new Request(new URL(`${BASE}/../config.json`)))
  assert.ok(rawTrav.status === 404 || rawTrav.status === 400)
  assert.ok(!rawTrav.headers.get('content-type')?.includes('json'))

  const secretFile = join(dataDir, secretName)
  await writeFile(secretFile, '{"secret":true}')
  await symlink(secretFile, join(webDist, linkName))
  try {
    const res = await call(handler, 'GET', `/${linkName}`)
    assert.equal(res.status, 404)
    assert.ok(!res.text.includes('secret'))
  } finally {
    await rm(join(webDist, linkName), { force: true })
  }
})

test('error contracts: invalid/missing dir, ELOOP 500, and startHub webDistDir integration', async (t) => {
  const filePath = join(dataDir, 'not-a-dir')
  await writeFile(filePath, 'x')
  await assert.rejects(createStaticServe(filePath), /not a directory/)
  await assert.rejects(startHub({ kernel: makeKernel(dataDir), port: 0, webDistDir: filePath }), isHelmxErr('web_dist_invalid', 500))
  await assert.rejects(createStaticServe(join(dataDir, 'no-such-dist')), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT')
  await assert.rejects(
    startHub({ kernel: makeKernel(dataDir), port: 0, webDistDir: join(dataDir, 'no-such-dist') }),
    (e: unknown) => e instanceof HelmxError && e.code === 'web_dist_invalid' && e.status === 500 && e.message.includes('no-such-dist') && JSON.stringify(e.details ?? {}).includes('no-such-dist'),
  )

  // ELOOP -> explicit 500 internal_error
  const eloopRoot = await useTempDir(t, 'helmx-static-eloop-')
  await mkdir(join(eloopRoot, 'assets'), { recursive: true })
  await writeFile(join(eloopRoot, 'index.html'), 'x')
  await symlink(join(eloopRoot, 'assets', 'loop.js'), join(eloopRoot, 'assets', 'loop.js'))
  const h2 = createHubHandler({ kernel: makeKernel(dataDir), staticServe: await createStaticServe(eloopRoot) })
  const loopRes = await call(h2, 'GET', '/assets/loop.js')
  assert.equal(loopRes.status, 500)
  assert.equal(JSON.parse(loopRes.text).error.code, 'internal_error')

  // startHub with webDistDir vs webDistDir: false
  const hub = await startHub({ kernel: makeKernel(dataDir), port: 0, webDistDir: webDist })
  try {
    assert.equal(await (await fetch(`${hub.url}/assets/app-B1b2C3.js`)).text(), 'console.log("app")')
    const head = await fetch(`${hub.url}/`, { method: 'HEAD' })
    assert.ok(Number(head.headers.get('content-length')) > 0 && (await head.text()) === '')
    assert.ok((await (await fetch(`${hub.url}/conversations/42`)).text()).includes('helmx web'))
  } finally { await hub.close() }

  const offHub = await startHub({ kernel: makeKernel(dataDir), port: 0, webDistDir: false })
  try {
    const r = await fetch(`${offHub.url}/`)
    assert.equal(r.status, 404)
    assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal((await fetch(`${offHub.url}/assets/app-B1b2C3.js`)).status, 404)
  } finally { await offHub.close() }
})

test('static text asset gzip: threshold, Vary/Content-Length, cache hit, identity, PNG skip, and HEAD parity', async () => {
  const bigJs = `console.log(${JSON.stringify('v'.repeat(4096))});\n`
  await writeFile(join(webDist, 'assets', 'big-A1b2.js'), bigJs)
  await writeFile(join(webDist, 'assets', 'small-B2c3.js'), 'console.log(1)\n')
  await writeFile(join(webDist, 'assets', 'img-C3d4.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, ...new Array(2048).fill(1)]))
  const req = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    handler(new Request(`${BASE}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...headers } }))

  const gz = await req('/assets/big-A1b2.js', { 'accept-encoding': 'gzip', origin: 'http://x' })
  assert.equal(gz.headers.get('content-encoding'), 'gzip')
  const vary = (gz.headers.get('vary') ?? '').toLowerCase().split(',').map((s) => s.trim())
  assert.ok(vary.includes('accept-encoding') && vary.includes('origin'))
  const gzBytes = new Uint8Array(await gz.arrayBuffer())
  assert.equal(Number(gz.headers.get('content-length')), gzBytes.byteLength)
  assert.equal(gunzipSync(gzBytes).toString('utf8'), bigJs)

  const cached = await req('/assets/big-A1b2.js', { 'accept-encoding': 'gzip' })
  assert.equal(gunzipSync(new Uint8Array(await cached.arrayBuffer())).toString('utf8'), bigJs)

  assert.equal((await req('/assets/small-B2c3.js', { 'accept-encoding': 'gzip' })).headers.get('content-encoding'), null)
  const id = await req('/assets/big-A1b2.js')
  assert.equal(id.headers.get('content-encoding'), null)
  assert.equal(await id.text(), bigJs)

  const png = await req('/assets/img-C3d4.png', { 'accept-encoding': 'gzip' })
  assert.equal(png.headers.get('content-encoding'), null)
  assert.equal(Number(png.headers.get('content-length')), 2052)

  const head = await req('/assets/big-A1b2.js', { 'accept-encoding': 'gzip' }, 'HEAD')
  assert.equal(head.headers.get('content-encoding'), 'gzip')
  assert.ok(head.body === null || (await head.text()) === '')
})
