/**
 * 外部插件生态 DX 闭环（代际加载 / doctorPluginDir / rescan / reload / DX HTTP）与受管包 HTTP 路由集成测试。
 */
import { writeTree, writeExternalPlugin, writeRawPlugin } from './helpers/plugin-files.js'
import { createPluginDoctorHost } from '@helmx/kernel'
import { createPluginBuildProvider, doctorPluginDir } from '@helmx/plugin-build'
import { HelmxError as HostHelmxError, type PluginBuildProvider, type PluginReloadResult, type PluginRescanResult } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { createMentionsPlugin } from '@helmx/plugins/mentions'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, test } from 'vitest'
import {
  createHubTestApp,
  isHelmxErr,
  managementOf,
  openHubTestEnv,
  useTempDir,
  type HubHandlerTestEnv,
} from './helpers/hub-test-env.js'

const doctorDir = (dir: string, buildProvider?: PluginBuildProvider) =>
  doctorPluginDir(dir, { ...(buildProvider ? { buildProvider } : {}), createDoctorHost: (d) => createPluginDoctorHost(d, buildProvider) })

let env: HubHandlerTestEnv

function writeMinimalPlugin(pluginsDir: string, dir: string, probeValue = 'v1') {
  const counterName = `__dx_init_${dir.replace(/[^A-Za-z0-9_]/g, '_')}`
  const dirPath = writeRawPlugin(pluginsDir, dir, { id: dir, main: 'index.ts' }, {
    'index.ts': `import { sharedDep } from './lib/shared.js'
declare global { var ${counterName}: number | undefined }
globalThis.${counterName} = (globalThis.${counterName} ?? 0) + 1
function definePlugin(ctx: any) {
  ctx.action({ id: 'probe', description: 'probe', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['value', 'shared'], additionalProperties: false, properties: { value: { type: 'string' }, shared: { type: 'string' } } }, idempotent: true, handler: () => ({ value: ${JSON.stringify(probeValue)}, shared: sharedDep() }) })
}
export default { id: '${dir}', name: 'DX plugin ${dir}', version: '0.1.0', definePlugin }
`,
    'lib/shared.ts': `import { HelmxError } from '@helmx/protocol'
declare global { var ${counterName}_lib: number | undefined }
globalThis.${counterName}_lib = (globalThis.${counterName}_lib ?? 0) + 1
export const sharedDep = (): string => 'shared:' + (HelmxError ? 'helmx-ok' : 'helmx-missing')
`,
  })
  return { dirPath, counterName }
}

function writeClientPlugin(pluginsDir: string, dir: string, actualExport = 'SamplePanel', declaredExport = actualExport) {
  return writeRawPlugin(pluginsDir, dir, { id: dir, main: 'index.ts', clientRoot: './client' }, {
    'index.ts': `function definePlugin(ctx: any) { ctx.ui.workbenchPanel({ id: 'panel', label: 'panel', client: { module: 'client.tsx', export: ${JSON.stringify(declaredExport)} } }) }\nexport default { id: '${dir}', definePlugin, clientRoot: './client' }\n`,
    'client/client.tsx': `import React from 'react'\nimport { usePluginDoc } from '@helmx/plugin-client'\nexport function ${actualExport}(): React.JSX.Element { const s = usePluginDoc<{ n: number }>('state'); return React.createElement('div', null, 'n=', s?.n ?? 0) }\n`,
  })
}

function writeSlashPlugin(pluginsDir: string, dir: string, slash: string) {
  return writeRawPlugin(pluginsDir, dir, { id: dir, main: 'index.ts' }, {
    'index.ts': `function definePlugin(ctx: any) { ctx.action({ id: 'noop', description: 'empty', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } }, idempotent: true, handler: () => ({ ok: true }) }); ctx.ui.command({ id: 'cmd', label: 'cmd', slash: ${JSON.stringify(slash)}, actionId: 'noop' }) }\nexport default { id: '${dir}', definePlugin }\n`,
  })
}

function writeLocalPackage(parent: string, id: string, version = '1.0.0') {
  return writeExternalPlugin(parent, id, `export default { id: '${id}', version: '${version}', definePlugin(ctx) { ctx.action({ id: 'ping', description: 'p', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'], additionalProperties: false }, handler: () => ({ pong: true }) }) } }\n`, version)
}

function writeStatefulPkg(parent: string, id: string, version: string, tag: string) {
  return writeExternalPlugin(parent, id, `export default { id: '${id}', version: ${JSON.stringify(version)}, definePlugin(ctx) { const notes = ctx.doc('notes', { items: [] }, { public: true }); ctx.action({ id: 'add_note', description: 'Append', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }, outputSchema: { type: 'object', properties: { count: { type: 'number' }, tag: { type: 'string' } }, required: ['count', 'tag'], additionalProperties: false }, async handler(input) { notes.update((c) => ({ items: [...c.items, input.text] })); await notes.flush(); return { count: notes.get().items.length, tag: ${JSON.stringify(tag)} } } }) } }\n`, version)
}

describe('plugin-dx-loop', { concurrent: true }, () => {
test('代际边界加载：?helmxgen 入口重初始化模块图并向相对依赖闭包传播（纯 node 子进程）', async (t) => {
  const { dirPath, counterName } = writeMinimalPlugin(join(useTempDir(t, 'helmx-dx-gen-'), 'plugins'), 'dx-gen')
  const hubPkgUrl = new URL('../package.json', import.meta.url).href
  const childPath = join(dirPath, 'gen-child.mjs')
  writeFileSync(childPath, `
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const { registerPluginTsRoot, nextPluginGeneration } = await import(pathToFileURL(createRequire(${JSON.stringify(hubPkgUrl)}).resolve('@helmx/env-io')).href)
const { createPluginBuildProvider } = await import(${JSON.stringify(import.meta.resolve('@helmx/plugin-build'))})
const entry = ${JSON.stringify(join(dirPath, 'index.ts'))}
const release = registerPluginTsRoot(${JSON.stringify(dirPath)}, { transform: createPluginBuildProvider().transformBackendTs })
const plain = (await import('file://' + entry)).default
if (plain.id !== 'dx-gen' || globalThis[${JSON.stringify(counterName)}] !== 1 || globalThis[${JSON.stringify(`${counterName}_lib`)}] !== 1) process.exit(1)
if ((await import('file://' + entry)).default !== plain || globalThis[${JSON.stringify(counterName)}] !== 1) process.exit(1)
const g1 = nextPluginGeneration(${JSON.stringify(dirPath)})
const gen1 = (await import('file://' + entry + '?helmxgen=' + g1)).default
if (gen1 === plain || globalThis[${JSON.stringify(counterName)}] !== 2 || globalThis[${JSON.stringify(`${counterName}_lib`)}] !== 2) process.exit(1)
const g2 = nextPluginGeneration(${JSON.stringify(dirPath)})
if (g2 <= g1) process.exit(1)
await import('file://' + entry + '?helmxgen=' + g2)
if (globalThis[${JSON.stringify(counterName)}] !== 3 || globalThis[${JSON.stringify(`${counterName}_lib`)}] !== 3) process.exit(1)
release(); console.log('CHILD_OK')
`)
  assert.ok(execFileSync(process.execPath, ['--experimental-strip-types', childPath], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).includes('CHILD_OK'))
})

test('doctorPluginDir：健康插件与前端组件通过，损坏 manifest / TS 语法 / 重复 action / 悬空 client 导出精确定位', async (t) => {
  const pluginsDir = join(useTempDir(t, 'helmx-dx-doc-'), 'plugins')
  const bp = createPluginBuildProvider()

  const healthy = await doctorDir(writeMinimalPlugin(pluginsDir, 'dx-healthy').dirPath, bp)
  assert.deepEqual([healthy.ok, healthy.checks.map((c) => c.id), healthy.summary?.id, healthy.summary?.enabled], [true, ['manifest', 'backend', 'register', 'client'], 'dx-healthy', false])

  const bad = (id: string, source: string) => writeRawPlugin(pluginsDir, id, { id, main: 'index.ts' }, { 'index.ts': source })
  const failures = [
    [writeTree(join(pluginsDir, 'dx-bad-manifest'), { 'plugin.json': '{ not valid json' }), 'manifest', 'plugin_manifest_invalid'],
    [bad('dx-syntax', 'export default { id: "dx-syntax", definePlugin( {}\n'), 'backend', 'plugin_load_failed', 'index.ts'],
    [bad('dx-dup-action', `function definePlugin(ctx: any) { const s = { id: 'dup', description: 'x', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } }, handler: () => ({ ok: true }) }; ctx.action(s); ctx.action(s) }\nexport default { id: 'dx-dup-action', definePlugin }\n`), 'register', 'duplicate_action'],
    [writeClientPlugin(pluginsDir, 'dx-dangling', 'NotThePanelYouWant', 'SamplePanel'), 'client', 'invalid_client_export', 'SamplePanel'],
  ] as const
  const stages = ['manifest', 'backend', 'register', 'client']
  for (const [dir, stage, code, detail] of failures) {
    const report = await doctorDir(dir, bp)
    const error = report.checks.at(-1)?.error
    assert.deepEqual(report.checks.map(check => check.id), stages.slice(0, stages.indexOf(stage) + 1), dir)
    assert.deepEqual([report.ok, error?.code], [false, code], dir)
    if (detail) assert.ok(error?.message.includes(detail), dir)
  }

  const clientOk = await doctorDir(writeClientPlugin(pluginsDir, 'dx-client-ok'), bp)
  assert.deepEqual([clientOk.ok, clientOk.checks.find((c) => c.id === 'client')?.error], [true, undefined])
})

describe.sequential('shared hub env', () => {
beforeAll(async () => { env = await openHubTestEnv({ builtinFactories: [createMentionsPlugin], transport: 'handler', prefix: 'helmx-plugin-dx-' }) })
afterAll(async () => { await env?.close().catch(() => {}) })

test('rescan 与 reload 全路径：增量注册、热重载代际推进、预检失败保活、403/404/409 门禁、停用保持与冲突回滚', async () => {
  const pluginsDir = join(env.dataDir, 'installed-plugins')
  const mgmt = managementOf(env.kernel)
  const probeVal = async (id: string) => ((await env.kernel.plugins.invokeAction(id, 'probe', {})) as { value: string }).value

  writeMinimalPlugin(pluginsDir, 'dx-first')
  assert.ok((await mgmt.rescan()).registered.includes('dx-first'))
  await env.kernel.plugins.enable('dx-first')
  assert.equal(await probeVal('dx-first'), 'v1')

  writeMinimalPlugin(pluginsDir, 'dx-second')
  const scan2 = await mgmt.rescan()
  assert.deepEqual([scan2.registered, scan2.plugins.find((p) => p.id === 'dx-second')?.enabled], [['dx-second'], false])
  assert.equal(await probeVal('dx-first'), 'v1')
  assert.deepEqual((await mgmt.rescan()).registered, [])

  const { dirPath: liveDir, counterName } = writeMinimalPlugin(pluginsDir, 'dx-live')
  await mgmt.rescan()
  await env.kernel.plugins.enable('dx-live')
  const initsBefore = (globalThis as Record<string, unknown>)[counterName] as number
  writeFileSync(join(liveDir, 'index.ts'), readFileSync(join(liveDir, 'index.ts'), 'utf8').replace('v1', 'v2'))
  const reloaded = await mgmt.reload('dx-live')
  assert.ok(reloaded.wasEnabled && reloaded.generation >= 2 && reloaded.summary.enabled && await probeVal('dx-live') === 'v2' && ((globalThis as Record<string, unknown>)[counterName] as number) > initsBefore)

  const { dirPath: keepDir } = writeMinimalPlugin(pluginsDir, 'dx-keep')
  await mgmt.rescan()
  await env.kernel.plugins.enable('dx-keep')
  writeFileSync(join(keepDir, 'index.ts'), 'export default { id: "dx-keep", definePlugin(( {}\n')
  await assert.rejects(mgmt.reload('dx-keep'), (e: unknown) => e instanceof HostHelmxError && e.code === 'plugin_reload_preflight_failed' && e.status === 422 && (e.details as { report?: { ok?: boolean } })?.report?.ok === false)
  assert.equal(await probeVal('dx-keep'), 'v1')

  await assert.rejects(mgmt.reload('builtin:mentions'), isHelmxErr('plugin_locked', 403))
  await assert.rejects(mgmt.reload('dx-never-exists'), isHelmxErr('unknown_plugin'))

  const { dirPath: offDir } = writeMinimalPlugin(pluginsDir, 'dx-off')
  await mgmt.rescan()
  let releaseBusy!: () => void
  const busyGate = new Promise<void>((r) => { releaseBusy = r })
  const inFlight = env.kernel.plugins.withTask('dx-first', 'dx-test-busy', async () => busyGate)
  await assert.rejects(mgmt.reload('dx-first'), isHelmxErr('plugin_has_live_tasks', 409))
  releaseBusy()
  await inFlight
  assert.equal((await mgmt.reload('dx-first')).pluginId, 'dx-first')

  writeFileSync(join(offDir, 'index.ts'), readFileSync(join(offDir, 'index.ts'), 'utf8').replace('v1', 'v2'))
  const offRel = await mgmt.reload('dx-off')
  assert.deepEqual([offRel.wasEnabled, offRel.summary.enabled], [false, false])

  const { dirPath: dirA } = writeMinimalPlugin(pluginsDir, 'dx-a')
  writeSlashPlugin(pluginsDir, 'dx-b', 'dxdupe')
  await mgmt.rescan()
  await env.kernel.plugins.enable('dx-a')
  await env.kernel.plugins.enable('dx-b')
  const origA = readFileSync(join(dirA, 'index.ts'), 'utf8')
  writeFileSync(join(dirA, 'index.ts'), origA.replace('function definePlugin(ctx: any) {', 'function baseDefine(ctx: any) {').replace("export default { id: 'dx-a'", "function definePlugin(ctx: any) { baseDefine(ctx); ctx.ui.command({ id: 'dupe-cmd', label: 'conflict', slash: 'dxdupe', actionId: 'probe' }) }\nexport default { id: 'dx-a'"))
  await assert.rejects(mgmt.reload('dx-a'), (e: unknown) => e instanceof HostHelmxError && e.code === 'plugin_reload_failed' && (e.details as { rolledBack?: boolean })?.rolledBack === true)
  assert.equal(await probeVal('dx-a'), 'v1')
  writeFileSync(join(dirA, 'index.ts'), origA)
  assert.equal((await mgmt.reload('dx-a')).summary.enabled, true)
})

test('DX HTTP 路由契约：POST /api/plugins/doctor | rescan | :id/reload 鉴权、参数校验与 404/422 信封', async () => {
  const pluginsDir = join(env.dataDir, 'installed-plugins')
  const { dirPath } = writeMinimalPlugin(pluginsDir, 'dx-http-pl')
  const mgmt = managementOf(env.kernel)
  await mgmt.rescan()
  await env.kernel.plugins.enable('dx-http-pl')

  const byId = await mgmt.doctor({ id: 'dx-http-pl' })
  assert.ok(byId.ok && byId.requestedId === 'dx-http-pl' && byId.dir.endsWith('dx-http-pl'))
  await assert.rejects(mgmt.doctor({ id: 'dx-not-registered' }), isHelmxErr('plugin_source_missing'))
  await assert.rejects(mgmt.doctor({ id: 'dx-http-pl', dir: '/abs' }), isHelmxErr('validation_error'))

  const okDoc = await env.call<{ ok: boolean; pluginId: string }>('POST', '/api/plugins/doctor', { path: dirPath })
  assert.deepEqual([okDoc.status, okDoc.body.ok, okDoc.body.pluginId], [200, true, 'dx-http-pl'])
  for (const body of [{}, { dir: dirPath }, { path: 'relative/path' }, { path: dirPath, force: true }]) {
    assert.equal((await env.call('POST', '/api/plugins/doctor', body)).status, 400)
  }
  assert.equal((await env.call('POST', '/api/plugins/doctor', undefined, { rawBody: 'not json' })).status, 400)
  assert.equal((await env.call('POST', '/api/plugins/doctor', { path: dirPath }, { auth: false })).status, 401)

  writeMinimalPlugin(pluginsDir, 'dx-http-rescanned')
  const rescanRes = await env.call<PluginRescanResult>('POST', '/api/plugins/rescan', {})
  assert.deepEqual([rescanRes.status, rescanRes.body.registered], [200, ['dx-http-rescanned']])

  const reloadOk = await env.call<PluginReloadResult>('POST', '/api/plugins/dx-http-pl/reload', {})
  assert.deepEqual([reloadOk.status, reloadOk.body.pluginId, reloadOk.body.wasEnabled], [200, 'dx-http-pl', true])
  const reloadMiss = await env.call<{ error: { code: string } }>('POST', '/api/plugins/missing-plugin/reload', {})
  assert.deepEqual([reloadMiss.status, reloadMiss.body.error.code], [404, 'unknown_plugin'])

  writeFileSync(join(dirPath, 'index.ts'), 'export default { id: "dx-http-pl", definePlugin(( {}\n')
  const preflight = await env.call<{ error: { code: string; details: { report: unknown } } }>('POST', '/api/plugins/dx-http-pl/reload', {})
  assert.ok(preflight.status === 422 && preflight.body.error.code === 'plugin_reload_preflight_failed' && Boolean(preflight.body.error.details.report))
})

test('受管包 HTTP 路由：install / update / remove / 同源幂等重装 / 跨源升版 / SSE 事件与跨重启恢复', async (t) => {
  const srcParent = useTempDir(t, 'helmx-pkg-httpsrc-')

  // 1. install / update / remove
  const src1 = writeLocalPackage(srcParent, 'http-demo')
  const inst = await env.call<{ record: { pluginId: string }; summary: { enabled: boolean; managed: { source: { path: string } } } }>('POST', '/api/plugins/install', { source: src1 })
  assert.deepEqual([inst.status, inst.body.record.pluginId, inst.body.summary.enabled, inst.body.summary.managed.source.path], [200, 'http-demo', false, src1])
  assert.ok(existsSync(join(env.dataDir, 'installed-plugins', 'http-demo', 'index.mjs')))
  assert.ok(((await env.call<Array<{ id: string; managed?: unknown }>>('GET', '/api/plugins')).body).find((p) => p.id === 'http-demo')?.managed)

  const inst2 = await env.call<{ summary: { enabled: boolean } }>('POST', '/api/plugins/install', { source: writeLocalPackage(srcParent, 'http-demo-2'), enable: true })
  assert.deepEqual([inst2.status, inst2.body.summary.enabled], [200, true])
  for (const bad of [{ source: '/tmp/x', extra: true }, { source: '' }, { source: 'file:///tmp/x' }, { source: 'builtin:mentions' }]) {
    assert.equal((await env.call('POST', '/api/plugins/install', bad)).status, 400)
  }

  const srcUp = writeLocalPackage(srcParent, 'http-up', '1.0.0')
  assert.equal((await env.call('POST', '/api/plugins/install', { source: srcUp, enable: true })).status, 200)
  writeLocalPackage(srcParent, 'http-up', '2.0.0')
  const up = await env.call<{ record: { version: string }; summary: { version: string; enabled: boolean } }>('POST', '/api/plugins/http-up/update')
  assert.deepEqual([up.status, up.body.record.version, up.body.summary.version, up.body.summary.enabled], [200, '2.0.0', '2.0.0', true])
  assert.equal((await env.call('POST', '/api/plugins/never-installed/update')).status, 404)
  assert.equal((await env.call('POST', '/api/plugins/builtin%3Amentions/update')).status, 404)

  const srcRm = writeLocalPackage(srcParent, 'http-rm')
  await env.call('POST', '/api/plugins/install', { source: srcRm, enable: true })
  const rm = await env.call<{ pluginId: string; wasEnabled: boolean }>('POST', '/api/plugins/http-rm/remove')
  assert.deepEqual([rm.status, rm.body.pluginId, rm.body.wasEnabled, existsSync(join(env.dataDir, 'installed-plugins', 'http-rm')), existsSync(join(srcRm, 'index.mjs'))], [200, 'http-rm', true, false, true])
  assert.equal((JSON.parse(readFileSync(join(env.dataDir, 'config.json'), 'utf8')) as { pluginPackages?: Record<string, unknown> }).pluginPackages?.['http-rm'], undefined)
  assert.equal((await env.call('POST', '/api/plugins/http-rm/remove')).status, 404)

  // 2. 同源幂等重装（保留 ctx.doc）与异源 409
  const srcA = writeStatefulPkg(join(srcParent, 'dir-a'), 'stateful-app', '1.0.0', 'v1')
  const first = await env.call<{ record: { id: string }; summary: { enabled: boolean } }>('POST', '/api/plugins/install', { source: srcA, enable: true })
  assert.deepEqual([first.status, first.body.summary.enabled], [200, true])
  assert.deepEqual((await env.call('POST', '/api/actions/stateful-app/add_note', { input: { text: 'keep-me' } })).body, { count: 1, tag: 'v1' })

  await env.call('POST', '/api/plugins/stateful-app/disable')
  writeStatefulPkg(join(srcParent, 'dir-a'), 'stateful-app', '2.0.0', 'v2')
  const second = await env.call<{ record: { id: string; version: string }; summary: { version: string; enabled: boolean } }>('POST', '/api/plugins/install', { source: srcA })
  assert.deepEqual([second.status, second.body.record.id, second.body.record.version, second.body.summary.version, second.body.summary.enabled], [200, first.body.record.id, '2.0.0', '2.0.0', true])
  assert.deepEqual((await env.call<{ value: unknown }>('GET', '/api/plugins/stateful-app/docs/notes')).body.value, { items: ['keep-me'] })
  assert.deepEqual((await env.call('POST', '/api/actions/stateful-app/add_note', { input: { text: 'after-v2' } })).body, { count: 2, tag: 'v2' })

  const srcB = writeStatefulPkg(join(srcParent, 'dir-b'), 'stateful-app', '3.0.0', 'v3')
  const conflict = await env.call<{ error: { code: string } }>('POST', '/api/plugins/install', { source: srcB, enable: true })
  assert.deepEqual([conflict.status, conflict.body.error.code], [409, 'plugin_package_already_installed'])
  await env.call('POST', '/api/plugins/stateful-app/remove')

  // 3. SSE plugin.changed + noop / bump / cross-source update
  const events: Array<{ id?: string; managed?: { installedVersion?: string; source?: { raw?: string } } }> = []
  const off = env.kernel.onEvent('plugin.changed', (p) => { const pl = (p as { plugin?: typeof events[number] })?.plugin; if (pl?.id === 'sse-up-app') events.push(pl) })
  try {
    const srcV1 = writeStatefulPkg(join(srcParent, 'v1'), 'sse-up-app', '1.0.0', 'v1')
    assert.equal((await env.call('POST', '/api/plugins/install', { source: srcV1, enable: true })).status, 200)
    assert.deepEqual([events.at(-1)?.managed?.installedVersion, events.at(-1)?.managed?.source?.raw], ['1.0.0', srcV1])
    assert.deepEqual((await env.call('POST', '/api/actions/sse-up-app/add_note', { input: { text: 'keep-me' } })).body, { count: 1, tag: 'v1' })
    assert.equal((await env.call<{ changed: boolean }>('POST', '/api/plugins/sse-up-app/update')).body.changed, false)

    writeStatefulPkg(join(srcParent, 'v1'), 'sse-up-app', '1.1.0', 'v1.1')
    const n1 = events.length
    assert.equal((await env.call<{ changed: boolean }>('POST', '/api/plugins/sse-up-app/update')).body.changed, true)
    assert.equal(events.slice(n1).at(-1)?.managed?.installedVersion, '1.1.0')

    assert.equal((await env.call('POST', '/api/plugins/sse-up-app/update', { extra: true })).status, 400)
    assert.equal((await env.call('POST', '/api/plugins/sse-up-app/update', { source: '' })).status, 400)

    const srcV2 = writeStatefulPkg(join(srcParent, 'v2'), 'sse-up-app', '2.0.0', 'v2')
    const n2 = events.length
    const switched = await env.call<{ changed: boolean; record: { version: string; source: { raw: string } } }>('POST', '/api/plugins/sse-up-app/update', { source: srcV2 })
    assert.deepEqual([switched.status, switched.body.changed, switched.body.record.version, switched.body.record.source.raw], [200, true, '2.0.0', srcV2])
    assert.deepEqual([events.slice(n2).at(-1)?.managed?.installedVersion, events.slice(n2).at(-1)?.managed?.source?.raw], ['2.0.0', srcV2])
    assert.deepEqual((await env.call<{ value: unknown }>('GET', '/api/plugins/sse-up-app/docs/notes')).body.value, { items: ['keep-me'] })
    await env.call('POST', '/api/plugins/sse-up-app/remove')
  } finally { off() }

  // 4. 跨重启恢复
  const restartDir = join(useTempDir(t, 'helmx-pkg-restart-'), 'hub')
  const srcR = writeLocalPackage(srcParent, 'restart-demo')
  const app1 = await createHubTestApp({ builtinFactories: [], dataDir: restartDir, cwd: restartDir })
  try { await managementOf(app1.kernel).install(srcR) } finally { await app1.app.close() }
  const app2 = await createHubTestApp({ builtinFactories: [], dataDir: restartDir, cwd: restartDir })
  try {
    const summary = app2.kernel.plugins.list().find((p) => p.id === 'restart-demo')
    assert.equal(summary?.managed?.source.kind, 'local')
    assert.equal((await managementOf(app2.kernel).remove('restart-demo')).pluginId, 'restart-demo')
  } finally { await app2.app.close() }
})
})
})
