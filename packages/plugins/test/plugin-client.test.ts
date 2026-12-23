/**
 * client.tsx 轨道内核测试：真实 esbuild 编译 + PluginHost getClientModule +
 * HTTP GET /api/plugins/:id/client.mjs + prebuiltClientDir + builtinCacheDir + mermaid-loader。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { afterAll, beforeAll, test } from 'vitest'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { createPluginDoctorHost, PluginHost, ProcessTokenAuthority } from '@helmx/kernel'
import { createHubHandler, type HttpEventHub, type KernelHttpTarget } from '@helmx/hub-http'
import { AccountService } from '@helmx/platform'
import {
  buildPluginClientBundleDir,
  clearClientCompilerMemoryCache,
  createPluginBuildProvider,
  doctorPluginDir,
  resolveDefaultBuiltinClientCacheDir,
  safeDirName,
  safeFileName,
  scanExternalPlugins,
} from '@helmx/plugin-build'
import {
  HelmxError,
  PREBUILT_CLIENT_DIR_NAME,
  PREBUILT_CLIENT_MANIFEST_FILE,
  prebuiltChunkFileName,
} from '@helmx/protocol'
import { createMermaidPlugin } from '../src/mermaid.js'
import { createMermaidLoader, renderMermaidSvg } from '../src/mermaid/client/mermaid-loader.js'
import { MemoryDocStore, assertRejectsCode, deferred, useTempDir } from './helpers/plugin-test-env.js'
import { WorkflowPluginBackendStub } from './helpers/workflow-plugin-host-harness.js'

let dataDir: string
let clientRoot: string
let pluginHost: PluginHost
let token: string | undefined
let procToken: { token: string; dispose(): void } | undefined
let handler: (req: Request) => Promise<Response>

const makeBackend = () => new WorkflowPluginBackendStub({ initialConversations: [1] })

async function call(
  method: string,
  path: string,
  opts?: { auth?: boolean; headers?: Record<string, string> },
): Promise<{ status: number; text: string; buffer: Buffer; headers: Headers }> {
  const headers: Record<string, string> = { ...(opts?.headers ?? {}) }
  if (opts?.auth !== false && token !== undefined) headers.authorization = `Bearer ${token}`
  const res = await handler(new Request(`http://127.0.0.1:3202${path}`, { method, headers }))
  const buffer = Buffer.from(await res.arrayBuffer())
  return { status: res.status, text: buffer.toString('utf8'), buffer, headers: res.headers }
}

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'helmx-plugin-client-'))
  clientRoot = join(dataDir, 'fixture-plugin-src')
  await mkdir(clientRoot, { recursive: true })
  await writeFile(join(clientRoot, 'helper.tsx'), `import { useState } from 'react'\nexport function useCounter(): [number, () => void] {\n  const [n, setN] = useState(0)\n  return [n, () => setN(n + 1)]\n}\n`)
  await writeFile(join(clientRoot, 'client.tsx'), `import { useCounter } from './helper'\nimport { useState } from 'react'\nexport function Panel(props: { title: string }) {\n  const [n] = useCounter()\n  const [label] = useState(props.title)\n  return label + ':' + n\n}\n`)

  pluginHost = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: makeBackend(), docs: new MemoryDocStore() })
  await pluginHost.register({
    id: 'test:client-fixture', name: 'client 夹具插件', clientRoot,
    definePlugin(ctx) { ctx.ui.screen({ id: 'panel', label: '夹具面板', client: { module: 'client.tsx', export: 'Panel' } }) },
  })
  await pluginHost.register(createMermaidPlugin())
  await Promise.all([
    pluginHost.getClientModule('builtin:mermaid', 'mermaid-loader.ts'),
    pluginHost.getClientModule('builtin:mermaid', 'MermaidPreviewModal.tsx'),
  ])

  const processTokens = new ProcessTokenAuthority(dataDir)
  handler = createHubHandler({
    dataDir, auth: new AccountService(dataDir), processTokens,
    events: { openStream(): never { throw new HelmxError('not_implemented', 'not wired', 501) } } satisfies HttpEventHub,
    plugins: pluginHost,
  } as unknown as KernelHttpTarget)
  procToken = processTokens.createProcessToken()
  token = procToken.token
})

afterAll(async () => {
  procToken?.dispose()
  await rm(dataDir, { recursive: true, force: true })
})

test('真实编译、缓存命中、依赖与 export * 失效、失败重试与停用 epoch 守卫', async () => {
  const first = await pluginHost.getClientModule('test:client-fixture', 'client.tsx')
  assert.ok(first.code.length > 0)
  assert.match(first.code, /__helmx_shared_react/)
  assert.doesNotMatch(first.code, /['"]\.\/helper['"]/)
  assert.doesNotMatch(first.code, /useState\s*\(\)\s*\{/)
  assert.match(first.contentHash, /^[0-9a-f]{24}$/)

  const second = await pluginHost.getClientModule('test:client-fixture', 'client.tsx')
  assert.deepEqual({ hash: second.contentHash, code: second.code }, { hash: first.contentHash, code: first.code })

  await writeFile(join(clientRoot, 'helper.tsx'), `import { useState } from 'react'\nexport function useCounter(): [number, () => void] {\n  const [n, setN] = useState(10)\n  return [n, () => setN(n + 2)]\n}\n`)
  const after = await pluginHost.getClientModule('test:client-fixture', 'client.tsx')
  assert.notEqual(first.contentHash, after.contentHash)
  assert.notEqual(first.code, after.code)

  // export * from 本地依赖变更失效
  await writeFile(join(clientRoot, 're-export.ts'), "export * from './values'\nexport const local = 1\n")
  await writeFile(join(clientRoot, 'values.ts'), 'export const fromValues = 1\n')
  await writeFile(join(clientRoot, 'entry-export-star.ts'), "export { local } from './re-export'\n")
  try {
    const b1 = await pluginHost.getClientModule('test:client-fixture', 'entry-export-star.ts')
    await writeFile(join(clientRoot, 'values.ts'), 'export const fromValues = 2\n')
    const b2 = await pluginHost.getClientModule('test:client-fixture', 'entry-export-star.ts')
    assert.notEqual(b1.contentHash, b2.contentHash)
  } finally {
    await Promise.all(['re-export.ts', 'values.ts', 'entry-export-star.ts'].map((f) => rm(join(clientRoot, f), { force: true })))
  }

  // 编译失败不缓存，修复后可重试
  await writeFile(join(clientRoot, 'retry.ts'), 'export const x = (((\n')
  try {
    await assert.rejects(pluginHost.getClientModule('test:client-fixture', 'retry.ts'))
    await writeFile(join(clientRoot, 'retry.ts'), 'export const x = 1\n')
    assert.ok((await pluginHost.getClientModule('test:client-fixture', 'retry.ts')).code.length > 0)
  } finally {
    await rm(join(clientRoot, 'retry.ts'), { force: true })
  }

  // 停用插件拒绝提供（409）+ 并发停用 epoch 守卫
  await writeFile(join(clientRoot, 'late.ts'), "import { useCounter } from './helper'\nexport const v = 1\n")
  try {
    const [lateRes] = await Promise.allSettled([pluginHost.getClientModule('test:client-fixture', 'late.ts'), pluginHost.disable('test:client-fixture')])
    if (lateRes.status === 'rejected') assert.equal((lateRes.reason as HelmxError).code, 'plugin_client_unavailable')
    await assertRejectsCode(() => pluginHost.getClientModule('test:client-fixture', 'late.ts'), 'plugin_client_unavailable', 409)
    await assertRejectsCode(() => pluginHost.getClientModule('test:client-fixture', 'client.tsx'), 'plugin_client_unavailable', 409)
  } finally {
    await pluginHost.enable('test:client-fixture')
    await rm(join(clientRoot, 'late.ts'), { force: true })
  }
  assert.ok((await pluginHost.getClientModule('test:client-fixture', 'client.tsx')).code.length > 0)
})

test('路径逃逸、符号链接、缺失模块与注册边界（跨平台 clientRoot）', async (t) => {
  for (const bad of ['../secrets.ts', '/etc/passwd.ts', 'client.js']) {
    await assertRejectsCode(() => pluginHost.getClientModule('test:client-fixture', bad), 'invalid_client_module')
  }
  await assertRejectsCode(() => pluginHost.getClientModule('test:client-fixture', 'missing.ts'), 'client_root_invalid')

  const outsideFile = join(useTempDir(t, 'helmx-plugin-client-outside-'), 'evil.ts')
  await writeFile(outsideFile, 'export const x = 1\n')
  await symlink(outsideFile, join(clientRoot, 'linked.ts'))
  await assert.rejects(
    pluginHost.getClientModule('test:client-fixture', 'linked.ts'),
    (e: unknown) => e instanceof HelmxError && (e.code === 'client_module_out_of_root' || e.code === 'invalid_client_module'),
  )

  await assertRejectsCode(
    () => pluginHost.register({ id: 'test:no-root', definePlugin(ctx) { ctx.ui.screen({ id: 's', label: 's', client: { module: 'client.tsx', export: 'X' } }) } }),
    'invalid_ui_spec',
  )
  for (const bad of ['../x.ts', '/abs.ts', 'mod.js', 'a/../b.tsx']) {
    await assertRejectsCode(
      () => pluginHost.register({ id: `test:bad-${bad.replace(/[^a-z]/gi, '_')}`, clientRoot, definePlugin(ctx) { ctx.ui.screen({ id: 's', label: 's', client: { module: bad, export: 'X' } }) } }),
      'invalid_client_module',
    )
  }

  // 跨平台绝对路径：foo..bar 与 Windows 盘符合法，相对路径/.. 段拒绝
  const dotDotDir = join(dataDir, 'foo..bar')
  await mkdir(dotDotDir, { recursive: true })
  await pluginHost.register({ id: 'test:dotdot-root', clientRoot: dotDotDir, definePlugin() {} })
  await pluginHost.register({ id: 'test:win-root', clientRoot: 'C:\\helmx\\plugins\\demo\\client', definePlugin() {} })
  await assertRejectsCode(() => pluginHost.register({ id: 'test:rel-root', clientRoot: 'relative/dir', definePlugin() {} }), 'invalid_plugin_definition')
  await assertRejectsCode(() => pluginHost.register({ id: 'test:seg-root', clientRoot: `${dataDir}/a/../b`, definePlugin() {} }), 'invalid_plugin_definition')
})

test('HTTP 端点：鉴权、304 ETag、gzip、HEAD、参数错误、停用 409、编译错误 422 与无 clientRoot 404', async () => {
  const url = '/api/plugins/test%3Aclient-fixture/client.mjs?module=client.tsx'
  assert.equal((await call('GET', url, { auth: false })).status, 401)

  const ok = await call('GET', url)
  const hash = ok.headers.get('x-helmx-client-hash')!
  const etag = ok.headers.get('etag')!
  assert.equal(ok.status, 200)
  assert.match(ok.headers.get('content-type') ?? '', /text\/javascript/)
  assert.match(hash, /^[0-9a-f]{24}$/)
  assert.equal(etag, `"${hash}"`)
  assert.equal(ok.headers.get('vary'), 'Accept-Encoding')
  assert.match(ok.text, /__helmx_shared_react/)

  // 304 强 ETag 匹配；裸 hash 不返回 304
  const r304 = await call('GET', url, { headers: { 'if-none-match': etag } })
  assert.deepEqual({ st: r304.status, text: r304.text, etag: r304.headers.get('etag'), hash: r304.headers.get('x-helmx-client-hash'), vary: r304.headers.get('vary') },
    { st: 304, text: '', etag, hash, vary: 'Accept-Encoding' })
  assert.equal((await call('GET', url, { headers: { 'if-none-match': hash } })).status, 200)

  // gzip & HEAD
  const gz = await call('GET', url, { headers: { 'accept-encoding': 'gzip, deflate, br' } })
  assert.equal(gz.status, 200)
  assert.equal(gz.headers.get('content-encoding'), 'gzip')
  assert.equal(gunzipSync(gz.buffer).toString('utf8'), ok.text)

  const head = await call('HEAD', url)
  assert.equal(head.status, 200)
  assert.equal(head.text, '')
  assert.match(head.headers.get('content-type') ?? '', /text\/javascript/)
  assert.equal(head.headers.get('x-helmx-client-hash'), hash)

  // 400 缺参/越根
  assert.equal((await call('GET', '/api/plugins/test%3Aclient-fixture/client.mjs')).status, 400)
  assert.equal((await call('GET', '/api/plugins/test%3Aclient-fixture/client.mjs?module=..%2Fsecrets.ts')).status, 400)

  // 409 停用
  await pluginHost.disable('test:client-fixture')
  try {
    const dis = await call('GET', url)
    assert.deepEqual({ st: dis.status, code: JSON.parse(dis.text).error?.code }, { st: 409, code: 'plugin_client_unavailable' })
  } finally {
    await pluginHost.enable('test:client-fixture')
  }

  // 422 编译错误
  await writeFile(join(clientRoot, 'broken.ts'), 'export const x = (((\n')
  try {
    const brk = await call('GET', '/api/plugins/test%3Aclient-fixture/client.mjs?module=broken.ts')
    const body = JSON.parse(brk.text) as { error?: { code?: string; message?: string } }
    assert.equal(brk.status, 422)
    assert.equal(body.error?.code, 'client_compile_failed')
    assert.match(body.error?.message ?? '', /broken\.ts/)
  } finally {
    await rm(join(clientRoot, 'broken.ts'), { force: true })
  }

  // 404 无 clientRoot
  await pluginHost.register({ id: 'test:no-client', definePlugin() {} })
  const noClient = await call('GET', '/api/plugins/test%3Ano-client/client.mjs?module=client.tsx')
  assert.deepEqual({ st: noClient.status, code: JSON.parse(noClient.text).error?.code }, { st: 404, code: 'plugin_client_unavailable' })
})

test('builtin:mermaid 代码分割、HTTP Chunk 端点（gzip/immutable/304/400/404/409）与 loader 并发/串行渲染', async () => {
  const view = await pluginHost.getClientModule('builtin:mermaid', 'index.tsx')
  assert.deepEqual(view.exports.filter((n) => n !== '__helmxClientCss'), ['MermaidCodeBlock'])
  assert.ok(!Object.keys(view.chunks ?? {}).some((name) => name.includes('mermaid.esm.min')))
  const result = await pluginHost.getClientModule('builtin:mermaid', 'mermaid-loader.ts')
  assert.ok(result.code.length > 0 && result.gzipped && result.gzipped.length < 20 * 1024)
  assert.doesNotMatch(result.code, /mermaidAPI|getRegisteredDiagramsMetadata/)
  assert.match(result.code, /__helmx_import_chunk/)
  assert.ok(result.exports.includes('renderMermaidSvg'))

  const chunks = result.chunks ?? {}
  const entries = Object.entries(chunks)
  const coreEntry = entries.find(([n]) => n.includes('mermaid.esm.min'))!
  const flowEntry = entries.find(([n]) => n.includes('flowDiagram'))!
  const pieEntry = entries.find(([n]) => n.includes('pieDiagram'))!
  assert.ok(coreEntry && flowEntry && pieEntry)
  assert.ok((flowEntry[1].gzipped?.length ?? Infinity) < 35 * 1024 && (pieEntry[1].gzipped?.length ?? Infinity) < 35 * 1024)
  const totalGz = entries.reduce((sum, [, c]) => sum + (c.gzipped?.length ?? 0), result.gzipped.length)
  assert.ok(totalGz < 1.8 * 1024 * 1024)

  // HTTP Chunk 200 / gzip / immutable / 304 / 裸 hash 与其他 chunk ETag 隔离
  const { contentHash } = result
  const [flowName, pieName] = [flowEntry[0], pieEntry[0]]
  const flowUrl = `/api/plugins/builtin%3Amermaid/client.mjs?module=mermaid-loader.ts&chunk=${flowName}&hash=${contentHash}`
  const pieUrl = `/api/plugins/builtin%3Amermaid/client.mjs?module=mermaid-loader.ts&chunk=${pieName}&hash=${contentHash}`
  const r200 = await call('GET', flowUrl, { headers: { 'accept-encoding': 'gzip' } })
  assert.deepEqual(
    { st: r200.status, enc: r200.headers.get('content-encoding'), cc: r200.headers.get('cache-control'), etag: r200.headers.get('etag'), h: r200.headers.get('x-helmx-client-hash') },
    { st: 200, enc: 'gzip', cc: 'private, max-age=31536000, immutable', etag: `"${contentHash}:${flowName}"`, h: contentHash },
  )
  assert.equal(gunzipSync(r200.buffer).toString('utf8'), flowEntry[1].code)

  const r304 = await call('GET', flowUrl, { headers: { 'if-none-match': `"${contentHash}:${flowName}"` } })
  assert.deepEqual({ st: r304.status, text: r304.text, etag: r304.headers.get('etag') }, { st: 304, text: '', etag: `"${contentHash}:${flowName}"` })
  assert.equal((await call('GET', flowUrl, { headers: { 'if-none-match': contentHash } })).status, 200)
  assert.equal((await call('GET', pieUrl, { headers: { 'if-none-match': `"${contentHash}:${flowName}"` } })).status, 200)
  assert.equal((await call('GET', '/api/plugins/builtin%3Amermaid/client.mjs?module=mermaid-loader.ts', { headers: { 'if-none-match': `"${contentHash}"` } })).status, 304)
  assert.equal((await call('GET', '/api/plugins/builtin%3Amermaid/client.mjs?module=mermaid-loader.ts', { headers: { 'if-none-match': contentHash } })).status, 200)

  for (const bad of ['../escape.js', 'a/../b.js', 'bad..js', 'noext', 'chunk.mjs', '/abs.js', 'dir/sub.js']) {
    const r = await call('GET', `/api/plugins/builtin%3Amermaid/client.mjs?module=mermaid-loader.ts&chunk=${encodeURIComponent(bad)}&hash=${contentHash}`)
    assert.deepEqual({ st: r.status, code: JSON.parse(r.text).error?.code }, { st: 400, code: 'invalid_client_module' })
  }
  const stale = await call('GET', `/api/plugins/builtin%3Amermaid/client.mjs?module=mermaid-loader.ts&chunk=${flowName}&hash=000000000000000000000000`)
  assert.deepEqual({ st: stale.status, code: JSON.parse(stale.text).error?.code }, { st: 409, code: 'client_chunk_stale' })
  const miss = await call('GET', `/api/plugins/builtin%3Amermaid/client.mjs?module=mermaid-loader.ts&chunk=nonexistent_chunk_404.js&hash=${contentHash}`)
  assert.deepEqual({ st: miss.status, code: JSON.parse(miss.text).error?.code }, { st: 404, code: 'client_chunk_not_found' })

  await pluginHost.disable('builtin:mermaid')
  try {
    const dis = await call('GET', flowUrl)
    assert.deepEqual({ st: dis.status, code: JSON.parse(dis.text).error?.code }, { st: 409, code: 'plugin_client_unavailable' })
  } finally {
    await pluginHost.enable('builtin:mermaid')
  }

  assert.equal((await pluginHost.getClientModule('builtin:mermaid', 'mermaid-loader.ts', { chunk: flowName })).code, flowEntry[1].code)
  await assertRejectsCode(() => pluginHost.getClientModule('builtin:mermaid', 'mermaid-loader.ts', { chunk: '../bad.js' }), 'invalid_client_module')
  await assertRejectsCode(() => pluginHost.getClientModule('builtin:mermaid', 'mermaid-loader.ts', { chunk: flowName, hash: 'badhash' }), 'client_chunk_stale')
  await assertRejectsCode(() => pluginHost.getClientModule('builtin:mermaid', 'mermaid-loader.ts', { chunk: 'missing.js' }), 'client_chunk_not_found')

  // createMermaidLoader 并发去重/失败清缓存/同步抛错重试
  const fakeMermaid = { initialize: () => {}, render: async () => ({ svg: '<svg></svg>' }) } as unknown as typeof import('mermaid').default
  const gate = deferred<{ default: typeof fakeMermaid }>()
  let calls = 0
  const l1 = createMermaidLoader(() => { calls += 1; return gate.promise })
  const [p1, p2, p3] = [l1.load(), l1.load(), l1.load()]
  assert.ok(calls === 1 && p1 === p2 && p2 === p3)
  gate.resolve({ default: fakeMermaid })
  assert.ok((await Promise.all([p1, p2, p3])).every((m) => m === fakeMermaid) && (await l1.load()) === fakeMermaid && calls === 1)

  let attempt = 0
  const l2 = createMermaidLoader(async () => { if (++attempt === 1) throw new Error('chunk fetch timeout'); return { default: fakeMermaid } })
  const [r1, r2] = await Promise.allSettled([l2.load(), l2.load()])
  assert.ok(r1.status === 'rejected' && r2.status === 'rejected')
  assert.equal(attempt, 1)
  assert.ok((await Promise.all([l2.load(), l2.load()])).every((m) => m === fakeMermaid))
  assert.equal(attempt, 2)

  let syncAttempt = 0
  const l3 = createMermaidLoader(() => {
    if (++syncAttempt === 1) throw new Error('sync load failure')
    if (syncAttempt === 2) return Promise.resolve({} as never)
    return Promise.resolve(fakeMermaid)
  })
  await assert.rejects(() => l3.load(), /sync load failure/)
  await assert.rejects(() => l3.load(), /missing initialize\/render/)
  assert.ok((await l3.load()) === fakeMermaid && syncAttempt === 3)

  // renderMermaidSvg 严格串行 & 仅主题变化时 initialize
  const initThemes: string[] = []
  const renderOrder: string[] = []
  let active = 0
  let maxConcurrent = 0
  const rGates = [deferred(), deferred(), deferred()]
  let idx = 0
  const serLoader = createMermaidLoader(async () => ({
    default: {
      initialize(cfg: Record<string, unknown>) { initThemes.push(String(cfg['theme'])) },
      async render(id: string, code: string) {
        const i = idx++
        renderOrder.push(id)
        maxConcurrent = Math.max(maxConcurrent, ++active)
        await rGates[i]!.promise
        if (i === 0) setTimeout(() => renderOrder.push('browser task'), 0)
        active -= 1
        return { svg: `<svg id="${id}">${code}</svg>` }
      },
    } as never,
  }))
  serLoader.reset()
  const rp1 = renderMermaidSvg({ id: 'r1', code: 'graph TD; A-->B', theme: 'dark', loader: serLoader })
  const rp2 = renderMermaidSvg({ id: 'r2', code: 'graph TD; B-->C', theme: 'dark', loader: serLoader })
  const rp3 = renderMermaidSvg({ id: 'r3', code: 'graph TD; C-->D', theme: 'light', loader: serLoader })
  for (const [i, rp, exp] of [[0, rp1, '<svg id="r1">graph TD; A-->B</svg>'], [1, rp2, '<svg id="r2">graph TD; B-->C</svg>'], [2, rp3, '<svg id="r3">graph TD; C-->D</svg>']] as const) {
    await new Promise((r) => setImmediate(r))
    rGates[i]!.resolve()
    assert.equal(await rp, exp)
  }
  assert.equal(maxConcurrent, 1)
  assert.deepEqual(renderOrder, ['r1', 'browser task', 'r2', 'r3'])
  assert.deepEqual(initThemes, ['dark', 'neutral'])
})

test('双轨 prebuiltClientDir、严格损坏/符号链接拒绝与外部插件 dist-client-only 分发', async (t) => {
  const scratch = useTempDir(t, 'helmx-prebuilt-')
  const srcRoot = join(scratch, 'client-src')
  const outDir = join(scratch, PREBUILT_CLIENT_DIR_NAME)
  await mkdir(srcRoot, { recursive: true })
  await writeFile(join(srcRoot, 'styles.css'), '.prebuilt-badge { font-weight: 600 }\n')
  await writeFile(join(srcRoot, 'lazy.ts'), 'export const answer = () => "prebuilt-chunk-ok"\n')
  await writeFile(join(srcRoot, 'index.tsx'), "import './styles.css'\nexport function PrebuiltPanel() { return 'panel' }\nexport const loadChunk = async () => (await import('./lazy')).answer()\n")

  const built = await buildPluginClientBundleDir({ pluginId: 'test:prebuilt-only', clientRoot: srcRoot, outDir, modules: ['index.tsx'] })
  const expectedHash = built.manifest.modules['index.tsx']!.contentHash
  const chunkNames = built.manifest.modules['index.tsx']!.chunks ?? []
  assert.ok(chunkNames.length > 0)

  // 1. 无源码、无 buildProvider 正常服务
  const outDirStrict = join(scratch, 'dist-client-strict')
  const outDirSym = join(scratch, 'dist-client-sym')
  await cp(outDir, outDirStrict, { recursive: true })
  await cp(outDir, outDirSym, { recursive: true })
  await rm(srcRoot, { recursive: true, force: true })

  const host = new PluginHost({ dataDir: join(scratch, 'host-data'), docs: new MemoryDocStore(), host: makeBackend() })
  try {
    await host.register({
      id: 'test:prebuilt-only', name: 'Prebuilt Only', version: '0.1.0', prebuiltClientDir: outDir,
      definePlugin(ctx) { ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'PrebuiltPanel' } }) },
    }, { enabled: true })
    assert.deepEqual(host.list().find((p) => p.id === 'test:prebuilt-only')?.clientHashes, { 'index.tsx': expectedHash })
    const main = await host.getClientModule('test:prebuilt-only', 'index.tsx', { hash: expectedHash })
    assert.ok(main.contentHash === expectedHash && /PrebuiltPanel/.test(main.code) && /prebuilt-badge/.test(main.code))
    assert.equal(gunzipSync(main.gzipped!).toString('utf-8'), main.code)
    const ch = await host.getClientModule('test:prebuilt-only', 'index.tsx', { chunk: chunkNames[0]!, hash: expectedHash })
    assert.ok(/prebuilt-chunk-ok/.test(ch.code) && ch.gzipped!.length > 0)
    await assertRejectsCode(() => host.getClientModule('test:prebuilt-only', 'index.tsx', { hash: 'stale-hash' }), 'client_module_stale', 409)
    await assertRejectsCode(() => host.getClientModule('test:prebuilt-only', 'index.tsx', { chunk: 'missing.js', hash: 'stale-hash' }), 'client_chunk_stale', 409)
    await assertRejectsCode(() => host.getClientModule('test:prebuilt-only', 'index.tsx', { chunk: 'missing.js', hash: expectedHash }), 'client_chunk_not_found', 404)
  } finally {
    await host.dispose()
  }

  // 2. 损坏/缺失导出/符号链接逃逸绝不静默降级
  const expectStrictReject = async (suffix: string, id: string, prebuiltDir: string, expName: string, code: string) => {
    const h = new PluginHost({ dataDir: join(scratch, suffix), docs: new MemoryDocStore(), host: makeBackend(), buildProvider: createPluginBuildProvider() })
    try {
      await assertRejectsCode(
        () => h.register({ id, name: 'Strict', version: '0.1.0', prebuiltClientDir: prebuiltDir, definePlugin(ctx) { ctx.ui.screen({ id: 's', label: 'S', client: { module: 'index.tsx', export: expName } }) } }),
        code,
      )
    } finally {
      await h.dispose()
    }
  }
  await expectStrictReject('h1', 'test:strict-1', outDirStrict, 'MissingExport', 'invalid_client_export')
  const entry = built.manifest.modules['index.tsx']!
  await rm(join(outDirStrict, prebuiltChunkFileName(entry.entryFile, entry.chunks![0]!)))
  await expectStrictReject('h2', 'test:strict-2', outDirStrict, 'PrebuiltPanel', 'prebuilt_client_invalid')

  const outsideFile = join(scratch, 'outside-secret.mjs')
  await writeFile(outsideFile, 'export function PrebuiltPanel() { return "evil" }\n')
  const entryRel = JSON.parse(await readFile(join(outDirSym, PREBUILT_CLIENT_MANIFEST_FILE), 'utf8')).modules['index.tsx'].entryFile
  await rm(join(outDirSym, entryRel))
  await symlink(outsideFile, join(outDirSym, entryRel))
  await expectStrictReject('h3', 'test:strict-sym', outDirSym, 'PrebuiltPanel', 'client_module_out_of_root')

  // 3. 外部插件 dist-client-only 分发与越根 clientDist 拒绝
  const extSrc = join(scratch, 'author-client')
  const pluginDir = join(scratch, 'ext-data', 'installed-plugins', 'my-prebuilt-ext')
  await mkdir(extSrc, { recursive: true })
  await mkdir(pluginDir, { recursive: true })
  await writeFile(join(extSrc, 'index.tsx'), 'export function ExtScreen() { return "ext-prebuilt" }\n')
  await writeFile(join(pluginDir, 'plugin.json'), JSON.stringify({ id: 'my-prebuilt-ext', main: 'index.mjs', clientDist: 'custom-dist' }))
  await writeFile(join(pluginDir, 'index.mjs'), `export default { id: 'my-prebuilt-ext', name: 'Ext', version: '0.1.0', definePlugin(ctx) { ctx.ui.screen({ id: 'home', label: 'Home', client: { module: 'index.tsx', export: 'ExtScreen' } }) } }\n`)
  await buildPluginClientBundleDir({ pluginId: 'my-prebuilt-ext', clientRoot: extSrc, outDir: join(pluginDir, 'custom-dist'), modules: ['index.tsx'] })

  assert.equal((await doctorPluginDir(pluginDir, { createDoctorHost: (d) => createPluginDoctorHost(d) })).ok, true)
  const extHost = new PluginHost({ dataDir: join(scratch, 'ext-data'), docs: new MemoryDocStore(), host: makeBackend() })
  try {
    await scanExternalPlugins({ dataDir: join(scratch, 'ext-data'), host: extHost })
    await extHost.enable('my-prebuilt-ext')
    assert.match((await extHost.getClientModule('my-prebuilt-ext', 'index.tsx')).code, /ExtScreen/)
  } finally {
    await extHost.dispose()
  }

  const outsideDist = join(scratch, 'outside-dist')
  const escapeDir = join(scratch, 'escape-ext')
  await mkdir(outsideDist, { recursive: true })
  await mkdir(escapeDir, { recursive: true })
  await writeFile(join(outsideDist, PREBUILT_CLIENT_MANIFEST_FILE), JSON.stringify({ version: 1, modules: {} }))
  await writeFile(join(escapeDir, 'plugin.json'), JSON.stringify({ id: 'escape-ext', main: 'index.mjs' }))
  await writeFile(join(escapeDir, 'index.mjs'), 'export default { id: "escape-ext", name: "E", version: "0.1.0", definePlugin() {} }\n')
  await symlink(outsideDist, join(escapeDir, PREBUILT_CLIENT_DIR_NAME))
  const escReport = await doctorPluginDir(escapeDir, { createDoctorHost: (d) => createPluginDoctorHost(d) })
  assert.ok(!escReport.ok && escReport.checks.some((c) => c.error?.code === 'invalid_plugin_definition'))
})

test('builtinCacheDir 共享/关闭/失效 与 跨进程并发冷编译死锁回收', async (t) => {
  assert.throws(() => createPluginBuildProvider({ builtinCacheDir: '   ' }), (e: unknown) => e instanceof HelmxError && e.code === 'invalid_plugin_definition')
  const scratch = useTempDir(t, 'helmx-cache-mp-')
  const srcRoot = join(scratch, 'client-src')
  const sharedCache = join(scratch, 'shared-cache')
  const [hostA, hostB] = [join(scratch, 'host-a'), join(scratch, 'host-b')]
  await mkdir(srcRoot, { recursive: true })
  await writeFile(join(srcRoot, 'index.tsx'), 'export const version = "v1"\n')

  const provider = createPluginBuildProvider({ builtinCacheDir: sharedCache })
  const compile = (p: ReturnType<typeof createPluginBuildProvider>, pluginId: string, cacheDir: string) =>
    p.compileClientModule({ pluginId, clientRoot: srcRoot, moduleRef: 'index.tsx', cacheDir, npmRoots: [] })
  const first = await compile(provider, 'builtin:cache-routing-test', hostA)
  const ext = await compile(provider, 'ext:cache-routing-test', hostA)
  const baseName = safeFileName('index.tsx')
  assert.ok(existsSync(join(sharedCache, 'plugin-staging', safeDirName('builtin:cache-routing-test'), `${baseName}.deps.json`)))
  assert.equal(existsSync(join(hostA, 'plugin-staging', safeDirName('builtin:cache-routing-test'))), false)
  assert.ok(existsSync(join(hostA, 'plugin-staging', safeDirName('ext:cache-routing-test'), `${baseName}.deps.json`)))
  assert.equal(ext.contentHash, first.contentHash)

  clearClientCompilerMemoryCache()
  const warmB = await compile(provider, 'builtin:cache-routing-test', hostB)
  assert.deepEqual({ h: warmB.contentHash, c: warmB.code, staged: existsSync(join(hostB, 'plugin-staging')) }, { h: first.contentHash, c: first.code, staged: false })

  await writeFile(join(srcRoot, 'index.tsx'), 'export const version = "v2"\n')
  clearClientCompilerMemoryCache()
  const edited = await compile(provider, 'builtin:cache-routing-test', hostB)
  assert.ok(edited.contentHash !== first.contentHash && /v2/.test(edited.code))
  assert.ok(resolveDefaultBuiltinClientCacheDir()?.includes('helmx-plugin-clients'))
  await compile(createPluginBuildProvider(), 'builtin:temp-outside-workspace', join(scratch, 'iso'))
  assert.ok(existsSync(join(scratch, 'iso', 'plugin-staging', safeDirName('builtin:temp-outside-workspace'), `${baseName}.deps.json`)))
  await compile(createPluginBuildProvider({ builtinCacheDir: false }), 'builtin:disabled-cache', join(scratch, 'dis'))
  assert.ok(existsSync(join(scratch, 'dis', 'plugin-staging', safeDirName('builtin:disabled-cache'), `${baseName}.deps.json`)))

  // 跨进程并发冷编译 & 死 PID 残留锁回收
  const mpSrc = join(scratch, 'mp-src')
  const mpCache = join(scratch, 'mp-cache')
  const mpId = 'builtin:mp-lock-test'
  await mkdir(mpSrc, { recursive: true })
  await writeFile(join(mpSrc, 'lazy.ts'), 'export const lazyValue = () => "mp-chunk-ok"\n')
  await writeFile(join(mpSrc, 'index.tsx'), 'export const load = async () => (await import("./lazy")).lazyValue()\nexport const tag = "mp-ok"\n')

  const deadPid = await new Promise<number>((res, rej) => {
    const p = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    p.once('error', rej)
    p.once('exit', () => res(p.pid!))
  })
  const stagingDir = join(mpCache, 'plugin-staging', safeDirName(mpId))
  await mkdir(stagingDir, { recursive: true })
  await writeFile(join(stagingDir, `.${baseName}.compile.lock`), `${deadPid} stale-dead-holder\n`)

  const script = [
    `import { compilePluginClientModule } from ${JSON.stringify(import.meta.resolve('@helmx/plugin-build'))};`,
    `const res = await compilePluginClientModule(${JSON.stringify(mpId)}, ${JSON.stringify(mpSrc)}, 'index.tsx', ${JSON.stringify(mpCache)});`,
    'process.stdout.write(JSON.stringify({ hash: res.contentHash, len: res.code.length, chunks: Object.keys(res.chunks ?? {}).sort() }));',
  ].join('\n')
  const runWorker = () => new Promise<{ hash: string; len: number; chunks: string[] }>((res, rej) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', (c) => { out += String(c) })
    child.stderr.on('data', (c) => { err += String(c) })
    child.once('error', rej)
    child.once('close', (code) => code === 0 ? res(JSON.parse(out)) : rej(new Error(`worker exited ${code}: ${err}`)))
  })

  const results = await Promise.all([runWorker(), runWorker(), runWorker(), runWorker()])
  assert.ok(results[0]!.hash.length === 24 && results[0]!.len > 0 && results[0]!.chunks.length > 0)
  for (const r of results) assert.deepEqual(r, results[0])
  const files = readdirSync(stagingDir)
  assert.ok(!files.some((f) => f.endsWith('.compile.lock') || f.endsWith('.tmp')) && existsSync(join(stagingDir, `${baseName}.deps.json`)))
})
