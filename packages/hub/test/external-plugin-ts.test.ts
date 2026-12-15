/**
 * 后端插件 TS 即时转译加载与越界防护专项测试（共享单实例 createHelmx + 纯 node 子进程校验）。
 */
import { registerPluginTsRoot } from '@helmx/env-io'
import { debugBackendTsLoaderState } from '@helmx/kernel/testing'
import { createPluginBuildProvider, scanExternalPlugins } from '@helmx/plugin-build'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, test } from 'vitest'
import { cleanupDir, createHubTestApp, makeTempDir, managementOf, useTempDir, type HubTestApp } from './helpers/hub-test-env.js'

const globalFlag = (name: string) => (globalThis as Record<string, unknown>)[name]

function writeTsPlugin(pluginsDir: string, dir = 'ts-demo') {
  const counterName = `__init_${dir.replace(/[^A-Za-z0-9_]/g, '_')}`
  const dirPath = join(pluginsDir, dir)
  mkdirSync(join(dirPath, 'lib', 'shapes'), { recursive: true })
  mkdirSync(join(dirPath, 'assets'), { recursive: true })
  mkdirSync(join(dirPath, 'node_modules', 'demo-dep'), { recursive: true })
  writeFileSync(join(dirPath, 'node_modules', 'demo-dep', 'package.json'), JSON.stringify({ name: 'demo-dep', version: '1.0.0', type: 'module', main: 'index.js' }))
  writeFileSync(join(dirPath, 'node_modules', 'demo-dep', 'index.js'), 'export const depName = "demo-dep-ok"\n')
  writeFileSync(join(dirPath, 'lib', 'math.ts'), 'export const addTen = (n: number): number => n + 10\n')
  writeFileSync(join(dirPath, 'lib', 'greet.ts'), 'export const greet = (who: string): string => `hi-${who}`\n')
  writeFileSync(join(dirPath, 'lib', 'shapes', 'index.ts'), 'export const shape = (): string => "circle"\n')
  writeFileSync(join(dirPath, 'lib', 'lazy.ts'), 'export const lazyValue = "lazy-ok"\n')
  writeFileSync(join(dirPath, 'config.json'), JSON.stringify({ tag: 'json-ok' }))
  writeFileSync(join(dirPath, 'assets', 'banner.txt'), 'helmx-ts-plugin-asset\n')
  writeFileSync(join(dirPath, 'lib', 'host-marker.ts'), "import { HelmxError } from '@helmx/protocol'\nexport const marker = new HelmxError('marker', 'marker')\nexport const ctor = HelmxError\n")
  writeFileSync(join(dirPath, 'plugin.json'), JSON.stringify({ id: dir, main: 'index.ts' }))
  writeFileSync(join(dirPath, 'index.ts'), `import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { depName } from 'demo-dep'
import { HelmxError } from '@helmx/protocol'
import { addTen } from './lib/math.js'
import { greet } from './lib/greet'
import { shape } from './lib/shapes/index.js'
import cfg from './config.json'
import { marker as hostMarker, ctor as hostCtor } from './lib/host-marker'
declare global { var ${counterName}: number | undefined }
globalThis.${counterName} = (globalThis.${counterName} ?? 0) + 1
const mod = await import('./lib/lazy.ts')
const metaUrl = import.meta.url
export default {
  id: '${dir}', name: 'TS demo plugin', version: '1.0.0',
  async definePlugin(ctx: any) {
    ctx.action({
      id: 'probe', description: 'probe', inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', required: ['builtinOk', 'npmDep', 'hostClassSame', 'metaUrl', 'lazyValue', 'assetSha', 'addTen', 'greet', 'shape', 'jsonTag'], additionalProperties: false, properties: { builtinOk: { type: 'boolean' }, npmDep: { type: 'string' }, hostClassSame: { type: 'boolean' }, metaUrl: { type: 'string' }, lazyValue: { type: 'string' }, assetSha: { type: 'string' }, addTen: { type: 'number' }, greet: { type: 'string' }, shape: { type: 'string' }, jsonTag: { type: 'string' } } },
      handler: () => ({
        builtinOk: createHash('sha256').update('x').digest('hex').length === 64, npmDep: depName,
        hostClassSame: hostCtor === HelmxError && Object.getPrototypeOf(hostMarker) === HelmxError.prototype && hostMarker instanceof HelmxError,
        metaUrl, lazyValue: mod.lazyValue, assetSha: createHash('sha256').update(readFileSync(new URL('./assets/banner.txt', metaUrl), 'utf8')).digest('hex').slice(0, 8),
        addTen: addTen(32), greet: greet('helmx'), shape: shape(), jsonTag: cfg.tag,
      }),
    })
  },
}
`)
  return { dirPath, counterName }
}

function writeRawPlugin(pluginsDir: string, dir: string, manifest: Record<string, unknown>, files: Record<string, string>) {
  const base = join(pluginsDir, dir)
  mkdirSync(base, { recursive: true })
  writeFileSync(join(base, 'plugin.json'), JSON.stringify(manifest))
  for (const [rel, content] of Object.entries(files)) {
    const full = join(base, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return base
}

let sharedDataDir = '', outsideDir = '', demoCounter = '', cycleCounter = '', cleanDirPath = ''
let sharedApp: HubTestApp
let cleanDirBefore = new Set<string>()

beforeAll(async () => {
  sharedDataDir = await makeTempDir('helmx-ext-ts-')
  outsideDir = await makeTempDir('helmx-ext-ts-out-')
  const pluginsDir = join(sharedDataDir, 'installed-plugins')

  demoCounter = writeTsPlugin(pluginsDir, 'ts-demo').counterName
  cycleCounter = writeTsPlugin(pluginsDir, 'ts-cycle').counterName
  cleanDirPath = writeTsPlugin(pluginsDir, 'ts-clean').dirPath
  cleanDirBefore = new Set(readdirSync(cleanDirPath))

  writeRawPlugin(pluginsDir, 'tsx-manifest', { main: 'src/entry.tsx' }, {
    'src/entry.tsx': `export default { id: 'tsx-manifest', name: 'TSX', async definePlugin(ctx: any) { ctx.action({ id: 'ping', description: 'p', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['pong'], additionalProperties: false, properties: { pong: { type: 'boolean' } } }, handler: () => ({ pong: true }) }) } }\n`,
  })

  const aliasDir = writeRawPlugin(pluginsDir, 'alias', { id: 'alias', main: 'index.ts' }, {
    'lib/shared.ts': "declare global { var __aliasInit: number | undefined }\nglobalThis.__aliasInit = (globalThis.__aliasInit ?? 0) + 1\nexport const tag = 'shared'\n",
    'index.ts': `import { tag as viaJs } from './lib/shared.js'\nimport { tag as viaTs } from './lib/shared.ts'\nimport { tag as viaSymlink } from './lib/alias.js'\nexport default { id: 'alias', definePlugin(ctx: any) { ctx.action({ id: 'tags', description: 'a', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['viaJs', 'viaTs', 'viaSymlink'], additionalProperties: false, properties: { viaJs: { type: 'string' }, viaTs: { type: 'string' }, viaSymlink: { type: 'string' } } }, handler: () => ({ viaJs, viaTs, viaSymlink }) }) } }\n`,
  })
  symlinkSync(join(aliasDir, 'lib', 'shared.ts'), join(aliasDir, 'lib', 'alias.ts'))

  writeRawPlugin(pluginsDir, 'identity', { id: 'identity', main: 'index.ts' }, {
    'lib/shared.ts': "declare global { var __identityInit: number | undefined }\nglobalThis.__identityInit = (globalThis.__identityInit ?? 0) + 1\nexport const tag = 'shared'\n",
    'index.ts': `import { tag as a } from './lib/shared.js'\nconst lazy = await import('./lib/shared.js')\nexport default { id: 'identity', definePlugin(ctx: any) { ctx.action({ id: 'tags', description: 'i', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['a', 'b'], additionalProperties: false, properties: { a: { type: 'string' }, b: { type: 'string' } } }, handler: () => ({ a, b: lazy.tag }) }) } }\n`,
  })
  writeRawPlugin(pluginsDir, 'first', { id: 'dup', main: 'index.ts' }, { 'index.ts': "export default { id: 'dup', definePlugin() {} }\n" })
  writeRawPlugin(pluginsDir, 'broken-ts', { main: 'index.ts' }, { 'index.ts': 'export function f(: string {\n  return 1\n}\n' })
  writeRawPlugin(pluginsDir, 'broken-dep', { main: 'index.ts' }, { 'index.ts': "import { x } from './lib/bad.js'\nexport default { id: 'broken-dep', tag: x, definePlugin() {} }\n", 'lib/bad.ts': 'export const x = {{{\n' })

  writeFileSync(join(sharedDataDir, 'evil-main.ts'), "globalThis.__escMainSentinel = 1\nexport default { id: 'evil', definePlugin() {} }\n")
  writeRawPlugin(pluginsDir, 'traversal', { main: '../../evil-main.ts' }, {})

  const entryEvil = join(outsideDir, 'entry-evil.ts')
  writeFileSync(entryEvil, "globalThis.__escEntrySentinel = 1\nexport default { id: 'evil', definePlugin() {} }\n")
  symlinkSync(entryEvil, join(writeRawPlugin(pluginsDir, 'entry-symlink', { main: 'index.ts' }, {}), 'index.ts'))

  const depEvil = join(outsideDir, 'dep-evil.ts')
  writeFileSync(depEvil, "globalThis.__escDepSentinel = 1\nexport const x = 'evil'\n")
  const depSymDir = writeRawPlugin(pluginsDir, 'dep-symlink', { main: 'index.ts' }, { 'index.ts': "import { x } from './lib/helper.js'\nexport default { id: 'dep-symlink', tag: x, definePlugin() {} }\n" })
  mkdirSync(join(depSymDir, 'lib'), { recursive: true })
  symlinkSync(depEvil, join(depSymDir, 'lib', 'helper.ts'))

  writeFileSync(join(sharedDataDir, 'evil-dotdot.ts'), "globalThis.__escDotdotSentinel = 1\nexport const x = 'evil'\n")
  writeRawPlugin(pluginsDir, 'dotdot', { main: 'index.ts' }, { 'index.ts': "import { x } from '../../evil-dotdot.js'\nexport default { id: 'dotdot', tag: x, definePlugin() {} }\n" })

  sharedApp = (await createHubTestApp({ dataDir: sharedDataDir, cwd: sharedDataDir })).app
})

afterAll(async () => {
  await sharedApp?.close().catch(() => {})
  const finalState = debugBackendTsLoaderState()
  assert.deepEqual([finalState.activeRoots, finalState.hooksInstalled], [0, false])
  await cleanupDir(sharedDataDir)
  await cleanupDir(outsideDir)
})

test('TS/TSX 外部插件全链路：依赖闭包、内置/npm/@helmx 同构类、json、import.meta.url、别名/动静态同一性与无磁盘中间产物', async () => {
  const plugins = sharedApp.kernel.plugins
  assert.equal(plugins.list().find((p) => p.id === 'ts-demo')!.enabled, false)
  await plugins.enable('ts-demo')
  const r = (await plugins.invokeAction('ts-demo', 'probe', {})) as Record<string, unknown>
  assert.deepEqual([r.builtinOk, r.npmDep, r.hostClassSame, r.lazyValue, r.addTen, r.greet, r.shape, r.jsonTag, r.assetSha, globalFlag(demoCounter)], [
    true, 'demo-dep-ok', true, 'lazy-ok', 42, 'hi-helmx', 'circle', 'json-ok', 'be39b0e2', 1,
  ])
  const metaUrl = r.metaUrl as string
  assert.ok(metaUrl.startsWith('file://') && !metaUrl.includes('?') && fileURLToPath(metaUrl).endsWith(join('ts-demo', 'index.ts')))

  await plugins.enable('tsx-manifest')
  assert.equal(((await plugins.invokeAction('tsx-manifest', 'ping', {})) as { pong: boolean }).pong, true)

  await plugins.enable('alias')
  assert.equal(globalFlag('__aliasInit'), 1)
  assert.deepEqual(await plugins.invokeAction('alias', 'tags', {}), { viaJs: 'shared', viaTs: 'shared', viaSymlink: 'shared' })

  await plugins.enable('identity')
  assert.equal(globalFlag('__identityInit'), 1)
  assert.deepEqual(await plugins.invokeAction('identity', 'tags', {}), { a: 'shared', b: 'shared' })

  await plugins.enable('ts-cycle'); await plugins.disable('ts-cycle'); await plugins.enable('ts-cycle')
  assert.equal(((await plugins.invokeAction('ts-cycle', 'probe', {})) as { builtinOk: boolean }).builtinOk, true)
  assert.equal(globalFlag(cycleCounter), 1)

  await plugins.enable('ts-clean')
  await plugins.invokeAction('ts-clean', 'probe', {})
  assert.deepEqual(readdirSync(cleanDirPath).filter((f) => !cleanDirBefore.has(f)), [])
})

test('TS 语法错误定位与 4 类越界/逃逸契约：全部降级为 failed，外部 evil 源码零执行', () => {
  const byId = new Map(sharedApp.kernel.plugins.list().map((p) => [p.id, p]))
  const brokenTs = byId.get('broken-ts')!
  assert.ok(brokenTs.error?.code === 'plugin_load_failed' && /broken-ts[\\/]index\.ts:\d+:\d+/.test(brokenTs.error.message))
  const brokenDep = byId.get('broken-dep')!
  assert.ok(brokenDep.error?.code === 'plugin_load_failed' && /lib[\\/]bad\.ts/.test(brokenDep.error.message))

  assert.equal(byId.get('traversal')?.error?.code, 'plugin_manifest_invalid')
  assert.ok(['plugin_manifest_invalid', 'plugin_load_failed'].includes(byId.get('entry-symlink')?.error?.code ?? ''))
  assert.equal(byId.get('dep-symlink')?.error?.code, 'plugin_load_failed')
  assert.ok(byId.get('dotdot')?.error?.code === 'plugin_load_failed' && byId.get('dotdot')!.error!.message.includes('reject transpile'))
  for (const s of ['__escMainSentinel', '__escEntrySentinel', '__escDepSentinel', '__escDotdotSentinel']) assert.equal(globalFlag(s), undefined)
})

test('ID 冲突失败后释放 TS 根并支持改 ID 重载，以及 scanExternalPlugins 直调 TS 插件', async () => {
  const pluginsDir = join(sharedDataDir, 'installed-plugins')
  const second = writeRawPlugin(pluginsDir, 'second', { main: 'index.ts' }, { 'index.ts': "export default { id: 'dup', definePlugin() {} }\n" })
  const scan = () => scanExternalPlugins({ dataDir: sharedDataDir, host: sharedApp.kernel.plugins, buildProvider: sharedApp.kernel.plugins.getBuildProvider() })

  assert.ok(!(await scan()).includes('dup'))
  assert.equal(sharedApp.kernel.plugins.list().find((p) => p.id === 'second')?.error?.code, 'plugin_already_registered')

  rmSync(join(pluginsDir, 'first'), { recursive: true, force: true })
  const okSrc = (id: string) => `export default { id: '${id}', definePlugin(ctx: any) { ctx.action({ id: 'ok', description: 'ok', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } }, handler: () => ({ ok: true }) }) } }\n`
  writeFileSync(join(second, 'index.ts'), okSrc('second-fixed'))
  writeRawPlugin(pluginsDir, 'ts-extra', { id: 'ts-extra', main: 'index.ts' }, { 'index.ts': okSrc('ts-extra') })

  const reg1 = await scan()
  assert.ok(reg1.includes('second-fixed') && reg1.includes('ts-extra') && sharedApp.kernel.plugins.list().find((p) => p.id === 'ts-extra')?.enabled === false)
  await sharedApp.kernel.plugins.enable('second-fixed')
  assert.deepEqual(await sharedApp.kernel.plugins.invokeAction('second-fixed', 'ok', {}), { ok: true })
})

test('TS 根释放、引用计数、fallback 映射（纯 node 子进程）与 PluginHost 绑定生命周期', async (t) => {
  const dirPath = useTempDir(t, 'helmx-ext-rootrel-')
  const out = useTempDir(t, 'helmx-ext-rootout-')
  writeFileSync(join(dirPath, 'mapped.ts'), 'export const v = 42\n')
  writeFileSync(join(dirPath, 'greet.ts'), 'export const g = 7\n')
  symlinkSync(join(dirPath, 'mapped.ts'), join(dirPath, 'alias.ts'))
  writeFileSync(join(out, 'evil.ts'), "globalThis.__childEvil = 1\nexport const e = 'evil'\n")
  writeFileSync(join(dirPath, 'entry.ts'), "import { v } from './mapped.js'\nimport { g } from './greet'\nimport { v as viaAlias } from './alias.js'\nexport const w = v + g\nexport const a = viaAlias\n")
  writeFileSync(join(dirPath, 'escape.ts'), `import { e } from '${relative(dirPath, join(out, 'evil.ts')).split(sep).join('/').replace(/evil\.ts$/, 'evil.js')}'\nexport const t = e\n`)

  const childPath = join(dirPath, 'child.mjs')
  writeFileSync(childPath, `
import { createRequire } from 'node:module'; import { pathToFileURL } from 'node:url';
const { registerPluginTsRoot } = await import(pathToFileURL(createRequire(${JSON.stringify(new URL('../package.json', import.meta.url).href)}).resolve('@helmx/env-io')).href);
const { createPluginBuildProvider } = await import(${JSON.stringify(import.meta.resolve('@helmx/plugin-build'))});
const root = ${JSON.stringify(dirPath)};
const release = registerPluginTsRoot(root, { transform: createPluginBuildProvider().transformBackendTs });
const entry = await import('file://' + root + '/entry.ts');
if (entry.w !== 49 || entry.a !== 42) process.exit(1);
try { await import('file://' + root + '/escape.ts'); process.exit(1); } catch (e) { if (e.code !== 'plugin_load_failed') process.exit(1); }
if (globalThis.__childEvil !== undefined) process.exit(1);
release();
try { await import('file://' + root + '/entry.ts?after'); process.exit(1); } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') process.exit(1); }
console.log('CHILD_OK');
`)
  assert.ok(execFileSync(process.execPath, [childPath], { encoding: 'utf8', timeout: 30_000 }).includes('CHILD_OK'))

  const refDir = useTempDir(t, 'helmx-ext-refcnt-')
  writeFileSync(join(refDir, 'still.ts'), 'export const v = 1\n')
  const transform = createPluginBuildProvider().transformBackendTs
  const r1 = registerPluginTsRoot(refDir, { transform })
  const r2 = registerPluginTsRoot(refDir, { transform })
  r1()
  assert.equal(((await import(`file://${join(refDir, 'still.ts')}`)) as { v: number }).v, 1)
  r2()
  registerPluginTsRoot(refDir, { transform })()

  // PluginHost lifetime
  const baselineRoots = debugBackendTsLoaderState().activeRoots
  assert.ok(baselineRoots > 0)
  const isoDir = useTempDir(t, 'helmx-ext-ts-host-lifetime-')
  const pluginsDir = join(isoDir, 'installed-plugins')
  const dynDir = writeRawPlugin(pluginsDir, 'dyn-ts', { id: 'dyn-ts', main: 'index.ts' }, {
    'lib/on-demand.ts': "export const onDemand = (): string => 'loaded-at-action-time'\n",
    'index.ts': `export default { id: 'dyn-ts', definePlugin(ctx: any) { ctx.action({ id: 'loadNow', description: 'dyn', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['val'], additionalProperties: false, properties: { val: { type: 'string' } } }, handler: async () => ({ val: (await import('./lib/on-demand.ts')).onDemand() }) }) } }\n`,
  })
  writeRawPlugin(pluginsDir, 'dyn-dispose', { id: 'dyn-dispose', main: 'index.ts' }, { 'index.ts': "export default { id: 'dyn-dispose', definePlugin() {} }\n" })

  const { app } = await createHubTestApp({ dataDir: isoDir, cwd: isoDir })
  try {
    assert.equal(debugBackendTsLoaderState().activeRoots, baselineRoots + 2)
    await app.kernel.plugins.enable('dyn-ts'); await app.kernel.plugins.enable('dyn-dispose')
    assert.deepEqual(await app.kernel.plugins.invokeAction('dyn-ts', 'loadNow', {}), { val: 'loaded-at-action-time' })
    writeFileSync(join(dynDir, 'index.ts'), 'export const broken = {{{\n')
    await assert.rejects(() => managementOf(app.kernel).reload('dyn-ts'))
    assert.equal(debugBackendTsLoaderState().activeRoots, baselineRoots + 2)
    assert.deepEqual(await app.kernel.plugins.invokeAction('dyn-ts', 'loadNow', {}), { val: 'loaded-at-action-time' })
    await app.kernel.plugins.unregister('dyn-ts')
    assert.equal(debugBackendTsLoaderState().activeRoots, baselineRoots + 1)
  } finally { await app.close() }
  assert.equal(debugBackendTsLoaderState().activeRoots, baselineRoots)
})
