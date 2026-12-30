import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'vitest'
import {
  HelmxError,
  PREBUILT_CLIENT_DIR_NAME,
  PREBUILT_CLIENT_MANIFEST_FILE,
  assertPrebuiltClientManifest,
} from '@helmx/protocol'
import { useTempDir } from '@helmx/test-kit/node'
import {
  STANDALONE_BUNDLE_SIZE_WARNING_BYTES,
  buildPluginClientBundleDir,
  buildPluginStandaloneBundle,
  createPluginBuildProvider,
} from '../src/index.js'
import {
  assertRejectsHelmx,
  listFilesRecursive,
  readJson,
  writeFakePkg,
  writeFiles,
  writeJson,
  writeMinimalTsPlugin,
} from './helpers/plugin-fixtures.js'

test('buildPluginStandaloneBundle: bundles TS backend + ESM/CJS/UI deps + plaintext dist-client, strips clientRoot/npmDependencies, and rebuilds cleanly', async (t) => {
  const workDir = useTempDir(t, 'helmx-standalone-bundle-')
  const pluginDir = join(workDir, 'rich-plugin')
  const outDir = join(workDir, 'rich-bundle')
  const nm = join(pluginDir, 'node_modules')
  writeFakePkg(nm, 'tiny-esm-dep', { 'index.js': 'export function formatGreeting(name) { return `hello:${name}` }\n' }, { main: 'index.js' })
  writeFakePkg(nm, 'tiny-cjs-dep', { 'index.js': 'const path = require("node:path"); module.exports = { joinSegments: (a, b) => path.posix.join(a, b) };\n' }, { type: undefined, main: 'index.js' })
  writeFakePkg(nm, 'tiny-ui-dep', { 'index.js': 'export const uiBadgeLabel = "bundled-ui-dep-ok";\n' }, { main: 'index.js' })
  writeJson(join(pluginDir, 'plugin.json'), {
    id: 'rich-plugin', name: { en: 'Rich Plugin', 'zh-CN': '富插件' }, description: 'Demo standalone bundle',
    version: '1.2.3', sdk: { min: 1, max: 3 }, main: 'index.ts', clientRoot: './client', clientDependencies: ['tiny-ui-dep'], dependencies: ['builtin:notes'],
  })
  writeJson(join(pluginDir, 'package.json'), {
    name: 'rich-plugin', version: '1.2.3',
    dependencies: { 'tiny-esm-dep': '^1.0.0', 'tiny-cjs-dep': '^1.0.0', 'tiny-ui-dep': '^1.0.0' },
  })
  writeFiles(pluginDir, {
    'index.ts': `import { HelmxError, type PluginDefinition } from '@helmx/protocol'
import { formatGreeting } from 'tiny-esm-dep'
import cjsDep from 'tiny-cjs-dep'
export default {
  id: 'rich-plugin', name: { en: 'Rich Plugin', 'zh-CN': '富插件' }, version: '1.2.3',
  clientRoot: './client', npmDependencies: { 'tiny-ui-dep': '/should/be/stripped' },
  definePlugin(ctx) {
    ctx.action({ id: 'greet', description: 'Greet', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false }, outputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'], additionalProperties: false }, idempotent: true, handler(input: { name: string }) { if (!input.name) throw new HelmxError('validation_error', 'empty', 400); return { message: cjsDep.joinSegments(formatGreeting(input.name), 'ok') } } })
    ctx.ui.workbenchPanel({ id: 'rich-panel', label: 'Rich Panel', client: { module: 'index.tsx', export: 'RichPanel' } })
  },
} satisfies PluginDefinition\n`,
    'client/styles.css': '@media (hover: hover) { .rich-card:hover { opacity: 0.9; } }\n',
    'client/index.tsx': "import { uiBadgeLabel } from 'tiny-ui-dep'\nimport './styles.css'\nexport function RichPanel() { return uiBadgeLabel }\n",
  })

  const provider = createPluginBuildProvider()
  assert.equal(typeof provider.buildPluginStandaloneBundle, 'function')
  const result = await provider.buildPluginStandaloneBundle!({ pluginDir, outDir })
  assert.equal(result.pluginId, 'rich-plugin')
  assert.equal(result.outDir, outDir)
  assert.equal(result.hasClient, true)
  assert.equal(result.sizeWarning, undefined)

  const diskFiles = listFilesRecursive(outDir)
  assert.deepEqual([...result.files].sort(), diskFiles)
  assert.equal(diskFiles.some((f) => f.endsWith('.gz')), false)
  assert.equal(existsSync(join(outDir, 'package.json')), false)
  assert.equal(existsSync(join(outDir, 'node_modules')), false)
  assert.deepEqual(readJson(join(outDir, 'plugin.json')), {
    id: 'rich-plugin', name: { en: 'Rich Plugin', 'zh-CN': '富插件' }, description: 'Demo standalone bundle',
    version: '1.2.3', sdk: { min: 1, max: 3 }, main: 'index.mjs', clientDist: './dist-client', dependencies: ['builtin:notes'],
  })

  const backendCode = readFileSync(join(outDir, 'index.mjs'), 'utf8')
  assert.match(backendCode, /@helmx\/protocol/)
  assert.match(backendCode, /hello:/)
  assert.match(backendCode, /joinSegments/)

  const clientManifest = assertPrebuiltClientManifest(readJson(join(outDir, PREBUILT_CLIENT_DIR_NAME, PREBUILT_CLIENT_MANIFEST_FILE)), join(outDir, PREBUILT_CLIENT_DIR_NAME))
  const panelEntry = clientManifest.modules['index.tsx']!
  assert.ok(panelEntry.exports.includes('RichPanel'))
  assert.match(readFileSync(join(outDir, PREBUILT_CLIENT_DIR_NAME, panelEntry.entryFile), 'utf8'), /bundled-ui-dep-ok/)

  const protocolUrl = import.meta.resolve('@helmx/protocol')
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      return specifier === '@helmx/protocol' ? { url: protocolUrl, shortCircuit: true } : next(specifier, ctx)
    },
  })
  let imported: { default: { id: string; clientRoot?: string; npmDependencies?: unknown; prebuiltClientDir?: string; definePlugin: (ctx: unknown) => void } }
  try {
    imported = (await import(`${pathToFileURL(join(outDir, 'index.mjs')).href}?t=1`)) as typeof imported
  } finally {
    hooks.deregister()
  }
  assert.equal(imported.default.id, 'rich-plugin')
  assert.equal(imported.default.clientRoot, undefined)
  assert.equal(imported.default.npmDependencies, undefined)
  assert.equal(imported.default.prebuiltClientDir, './dist-client')
  let capturedHandler: ((input: { name: string }) => { message: string }) | undefined
  imported.default.definePlugin({ action: (s: { handler: typeof capturedHandler }) => { capturedHandler = s.handler }, ui: { workbenchPanel: () => {} } })
  assert.deepEqual(capturedHandler!({ name: 'helmx' }), { message: 'hello:helmx/ok' })
  assert.equal(result.totalBytes, diskFiles.reduce((sum, rel) => sum + statSync(join(outDir, rel)).size, 0))

  const rebuilt = await buildPluginStandaloneBundle({ pluginDir, outDir })
  assert.equal(rebuilt.pluginId, 'rich-plugin')
  assert.deepEqual([...rebuilt.files].sort(), listFilesRecursive(outDir))
})

test('buildPluginStandaloneBundle: backend-only, already-prebuilt (strips .gz), and package.json#helmx with named export', async (t) => {
  const workDir = useTempDir(t, 'helmx-standalone-bundle-')

  const beDir = writeMinimalTsPlugin(workDir, 'backend-only', {
    'index.ts': 'export default { id: "backend-only", definePlugin(ctx: any) { ctx.action({ id: "ping", description: "p", inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: () => ({}) }) } }\n',
  })
  writeJson(join(beDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'backend-only', version: '0.2.0', main: 'index.ts' })
  const beOut = join(workDir, 'backend-only-out')
  const beRes = await buildPluginStandaloneBundle({ pluginDir: beDir, outDir: beOut })
  assert.equal(beRes.hasClient, false)
  assert.deepEqual(beRes.files, ['index.mjs', 'plugin.json'])
  assert.equal(readJson(join(beOut, 'plugin.json'))['clientDist'], undefined)

  const preSrc = join(workDir, 'tmp-src-client')
  const preDir = join(workDir, 'prebuilt-plugin')
  const preOut = join(workDir, 'prebuilt-bundle-out')
  writeFiles(preSrc, { 'index.tsx': 'export function PrebuiltPanel() { return "prebuilt-ok" }\n' })
  await buildPluginClientBundleDir({ pluginId: 'prebuilt-plugin', clientRoot: preSrc, outDir: join(preDir, PREBUILT_CLIENT_DIR_NAME), emitGzip: true })
  assert.ok(readdirSync(join(preDir, PREBUILT_CLIENT_DIR_NAME)).some((f) => f.endsWith('.gz')))
  writeJson(join(preDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'prebuilt-plugin', main: 'index.mjs', clientDist: './dist-client' })
  writeFileSync(join(preDir, 'index.mjs'), 'export default { id: "prebuilt-plugin", definePlugin() {} }\n')
  const copiedRes = await buildPluginStandaloneBundle({ pluginDir: preDir, outDir: preOut })
  assert.equal(copiedRes.hasClient, true)
  const copiedFiles = listFilesRecursive(preOut)
  assert.equal(copiedFiles.some((f) => f.endsWith('.gz')), false)
  assert.ok(copiedFiles.includes('dist-client/manifest.json') && copiedFiles.some((f) => f.startsWith('dist-client/') && f.endsWith('.mjs')))

  const helmxDir = join(workDir, 'helmx-field-plugin')
  const helmxOut = join(workDir, 'helmx-field-out')
  writeJson(join(helmxDir, 'package.json'), { name: 'helmx-field-plugin', version: '0.4.0', description: 'From package.json#helmx', helmx: { sdk: { min: 1, max: 1 }, main: 'index.js', clientRoot: '.' } })
  writeFiles(helmxDir, {
    'index.ts': 'import { readFileSync } from "node:fs"\nexport const plugin = { id: "helmx-field-plugin", definePlugin() { void readFileSync } }\n',
    'client.tsx': 'export function RootPanel() { return "root-client-ok" }\n',
  })
  const helmxRes = await buildPluginStandaloneBundle({ pluginDir: helmxDir, outDir: helmxOut })
  assert.equal(helmxRes.pluginId, 'helmx-field-plugin')
  assert.equal(helmxRes.hasClient, true)
  const helmxManifest = assertPrebuiltClientManifest(readJson(join(helmxOut, PREBUILT_CLIENT_DIR_NAME, PREBUILT_CLIENT_MANIFEST_FILE)), join(helmxOut, PREBUILT_CLIENT_DIR_NAME))
  assert.deepEqual(Object.keys(helmxManifest.modules), ['client.tsx'])
  const importedNamed = (await import(`${pathToFileURL(join(helmxOut, 'index.mjs')).href}?t=named`)) as { default: { id: string; prebuiltClientDir?: string } }
  assert.equal(importedNamed.default.id, 'helmx-field-plugin')
  assert.equal(importedNamed.default.prebuiltClientDir, './dist-client')
})

test('buildPluginStandaloneBundle: rejects native/private deps (422), emits >512 KiB sizeWarning, and preserves outDir on verifyDir fail', async (t) => {
  const workDir = useTempDir(t, 'helmx-standalone-bundle-')
  const unsupported: ReadonlyArray<{ id: string; source: string; setup?: (dir: string) => void; expectMsg?: string }> = [
    { id: 'native-direct', source: 'import addon from "./addon.node"\nexport default { id: "native-direct", definePlugin() { void addon } }\n', setup: (d) => writeFileSync(join(d, 'addon.node'), 'ELF-fake-binary'), expectMsg: 'addon.node' },
    { id: 'native-pkg', source: 'import sqlite from "fake-sqlite"\nexport default { id: "native-pkg", definePlugin() { void sqlite } }\n', setup: (d) => { writeFakePkg(join(d, 'node_modules'), 'fake-sqlite', { 'binding.node': 'fake-binary' }, { main: 'binding.node' }) } },
    { id: 'native-bindings', source: 'import bindings from "bindings"\nexport default { id: "native-bindings", definePlugin() { void bindings } }\n' },
    { id: 'private-helmx', source: 'import { KernelRuntime } from "@helmx/kernel"\nexport default { id: "private-helmx", definePlugin() { void KernelRuntime } }\n' },
  ]
  for (const tc of unsupported) {
    const dir = writeMinimalTsPlugin(workDir, tc.id, { 'index.ts': tc.source })
    const outDir = join(workDir, `${tc.id}-out`)
    tc.setup?.(dir)
    const err = await assertRejectsHelmx(() => buildPluginStandaloneBundle({ pluginDir: dir, outDir }), 'plugin_bundle_unsupported', 422)
    if (tc.expectMsg) assert.ok(err.message.includes(tc.expectMsg))
    assert.equal(existsSync(outDir), false)
  }

  const bigDir = writeMinimalTsPlugin(workDir, 'big-plugin', {
    'index.ts': `const PAYLOAD = ${JSON.stringify('A'.repeat(540 * 1024))};\nexport default { id: "big-plugin", definePlugin(ctx: any) { ctx.action({ id: "size", description: "s", inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: () => ({ len: PAYLOAD.length }) }) } }\n`,
  })
  const bigRes = await buildPluginStandaloneBundle({ pluginDir: bigDir, outDir: join(workDir, 'big-plugin-out') })
  assert.ok(bigRes.totalBytes > STANDALONE_BUNDLE_SIZE_WARNING_BYTES && bigRes.sizeWarning?.includes('512 KiB'))

  const verifyDir = writeMinimalTsPlugin(workDir, 'verify-pl', { 'index.ts': 'export default { id: "verify-pl", version: "1.0.0", definePlugin() {} }\n' })
  writeJson(join(verifyDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'verify-pl', version: '1.0.0', main: 'index.ts' })
  const verifyOut = join(workDir, 'verify-out')
  await assertRejectsHelmx(() => buildPluginStandaloneBundle({ pluginDir: verifyDir, outDir: verifyOut, verifyDir: async () => { throw new Error('simulated doctor failure') } }), 'plugin_bundle_doctor_failed', 422)
  assert.equal(existsSync(verifyOut), false)

  await buildPluginStandaloneBundle({ pluginDir: verifyDir, outDir: verifyOut })
  const v1Manifest = readFileSync(join(verifyOut, 'plugin.json'), 'utf8')
  writeJson(join(verifyDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'verify-pl', version: '2.0.0', main: 'index.ts' })
  await assertRejectsHelmx(() => buildPluginStandaloneBundle({
    pluginDir: verifyDir,
    outDir: verifyOut,
    verifyDir: async (staged) => {
      assert.ok(existsSync(join(staged, 'index.mjs')))
      throw new HelmxError('plugin_bundle_doctor_failed', 'explicit doctor fail', 422)
    },
  }), 'plugin_bundle_doctor_failed', 422)
  assert.equal(readFileSync(join(verifyOut, 'plugin.json'), 'utf8'), v1Manifest)
})

test('buildPluginStandaloneBundle: guards manifest/import escapes, invalid pluginIds, scoped name fallback, and non-bundle outDir overwrite', async (t) => {
  const workDir = useTempDir(t, 'helmx-standalone-bundle-')
  const outsideFile = join(workDir, 'outside.ts')
  writeFiles(workDir, { 'outside.ts': 'export default { id: "esc", definePlugin() {} }\n', 'index.ts': 'export default { id: "parent-escape", definePlugin() {} }\n' })

  const escPlugin = join(workDir, 'esc-plugin')
  writeJson(join(escPlugin, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'esc-plugin', main: '../outside.ts' })
  await assertRejectsHelmx(() => buildPluginStandaloneBundle({ pluginDir: escPlugin, outDir: join(workDir, 'esc-out') }), 'plugin_manifest_invalid')

  for (const [name, source] of [
    ['rel-esc-plugin', 'import x from "../outside.ts"\nexport default x\n'],
    ['dotdot-esc-plugin', 'import x from ".."\nexport default x\n'],
    ['abs-esc-plugin', `import x from ${JSON.stringify(outsideFile)}\nexport default x\n`],
    ['fileurl-esc-plugin', `import x from ${JSON.stringify(pathToFileURL(outsideFile).href)}\nexport default x\n`],
  ] as const) {
    const dir = writeMinimalTsPlugin(workDir, name, { 'index.ts': source })
    await assertRejectsHelmx(() => buildPluginStandaloneBundle({ pluginDir: dir, outDir: join(workDir, `${name}-out`) }), 'plugin_manifest_invalid', 400, undefined, name)
  }

  const idCheckDir = writeMinimalTsPlugin(workDir, 'valid-dir-name')
  for (const badId of ['../../evil', 'a/b', '@scope/pkg', 'a.b', '-leading-dash', 'builtin:foo', 'core:bar', 'has space', '']) {
    writeJson(join(idCheckDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: badId, main: 'index.ts' })
    await assertRejectsHelmx(() => buildPluginStandaloneBundle({ pluginDir: idCheckDir, outDir: join(workDir, 'bad-id-out') }), 'invalid_plugin_definition', 400, undefined, `manifest id=${badId}`)
    writeJson(join(idCheckDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'valid-dir-name', main: 'index.ts' })
    await assertRejectsHelmx(() => buildPluginStandaloneBundle({ pluginDir: idCheckDir, outDir: join(workDir, 'bad-opt-id-out'), pluginId: badId }), 'invalid_plugin_definition', 400, undefined, `option id=${badId}`)
  }

  writeJson(join(idCheckDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, main: 'index.ts' })
  writeJson(join(idCheckDir, 'package.json'), { name: '@scope/pkg', version: '1.0.0' })
  assert.equal((await buildPluginStandaloneBundle({ pluginDir: idCheckDir, outDir: join(workDir, 'scoped-fallback-out') })).pluginId, 'valid-dir-name')

  const goodPlugin = writeMinimalTsPlugin(workDir, 'good-plugin')
  const nonBundleDir = join(workDir, 'user-folder')
  writeFiles(nonBundleDir, { 'README.md': 'keep me\n' })
  const symOut = join(workDir, 'sym-out')
  symlinkSync(nonBundleDir, symOut, 'junction')
  for (const badOut of [goodPlugin, workDir, nonBundleDir, symOut]) {
    await assertRejectsHelmx(() => buildPluginStandaloneBundle({ pluginDir: goodPlugin, outDir: badOut }), 'invalid_plugin_definition', undefined, undefined, badOut)
  }
  assert.equal(readFileSync(join(nonBundleDir, 'README.md'), 'utf8'), 'keep me\n')
})
