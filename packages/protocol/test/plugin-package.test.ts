import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  CORE_CLI_COMMAND_PATHS,
  PLUGIN_CLIENT_SHARED_EXPORTS,
  PREBUILT_CLIENT_MANIFEST_VERSION,
  UI_SHARED_EXPORTS,
  assertModuleRefShape,
  assertPrebuiltChunkName,
  assertPrebuiltClientManifest,
  assertPrebuiltRelativeFile,
  compareCodeUnit,
  prebuiltChunkFileName,
  type PluginInstallResult,
  type PluginPackageRecord,
  type PluginPackageSource,
  type PluginRemoveResult,
  type PluginSummary,
  type PluginUpdateResult,
} from '../src/index.js'
import { assertHelmxError } from './helpers/assert.js'

test('PluginPackageSource, package result models, and PluginSummary.managed type contracts', () => {
  const describeSource = (src: PluginPackageSource): string =>
    src.kind === 'npm' ? `npm:${src.spec}`
    : src.kind === 'git' ? `git:${src.repo}#${src.ref ?? src.subdirectory ?? 'HEAD'}`
    : `local:${src.path}`

  assert.equal(describeSource({ kind: 'npm', raw: 'npm:helmx-plugin-foo@^1.2.0', spec: 'helmx-plugin-foo@^1.2.0' }), 'npm:helmx-plugin-foo@^1.2.0')
  assert.equal(describeSource({ kind: 'git', raw: 'git:https://github.com/u/helmx-plugin-foo.git@v1.2.0', repo: 'https://github.com/u/helmx-plugin-foo.git', ref: 'v1.2.0' }), 'git:https://github.com/u/helmx-plugin-foo.git#v1.2.0')
  assert.equal(describeSource({ kind: 'git', raw: 'https://github.com/u/monorepo#main', repo: 'https://github.com/u/monorepo', subdirectory: 'packages/foo' }), 'git:https://github.com/u/monorepo#packages/foo')
  assert.equal(describeSource({ kind: 'local', raw: '/abs/helmx-plugin-foo', path: '/abs/helmx-plugin-foo' }), 'local:/abs/helmx-plugin-foo')

  const typeLocks: [
    ['id', 'pluginId', 'source', 'installPath', 'version', 'installedAt', 'updatedAt'][number] extends keyof PluginPackageRecord ? true : false,
    ['record', 'summary'][number] extends keyof PluginInstallResult ? true : false,
    ['record', 'summary', 'changed', 'previousVersion'][number] extends keyof PluginUpdateResult ? true : false,
    ['pluginId', 'installPath', 'wasEnabled', 'installId'][number] extends keyof PluginRemoveResult ? true : false,
    undefined extends PluginSummary['managed'] ? true : false,
  ] = [true, true, true, true, true]
  assert.deepEqual(typeLocks, [true, true, true, true, true])

  const legacy: PluginSummary = { id: 'builtin:mentions', name: 'mentions', enabled: true, hooks: [], actions: [], tools: [] }
  assert.equal(legacy.managed, undefined)
})

test('CORE_CLI_COMMAND_PATHS and UI/PLUGIN_CLIENT shared exports stay unique and disjoint', () => {
  const paths: readonly string[] = CORE_CLI_COMMAND_PATHS
  for (const cmd of ['plugins manifest', 'plugins types', 'plugins build', 'plugins install', 'plugins update', 'plugins remove']) {
    assert.ok(paths.includes(cmd), `missing ${cmd}`)
  }
  assert.equal(new Set(paths).size, paths.length)

  const shared: readonly string[] = PLUGIN_CLIENT_SHARED_EXPORTS
  const ui: readonly string[] = UI_SHARED_EXPORTS
  for (const s of ['useHostModels', 'useHostNodes', 'useHostProfiles', 'useConversationLink', 'useConversationComparison', 'SchemaForm', 'extractSchemaFormFields', 'buildSchemaFormInitialValues', 'validateAndBuildSchemaFormPayload']) assert.ok(shared.includes(s))
  for (const s of ['Button', 'Screen', 'UiScope', 'UiLocaleProvider']) assert.ok(ui.includes(s))
  assert.equal(new Set(shared).size, shared.length)
  assert.equal(new Set(ui).size, ui.length)
  const uiSet = new Set(ui)
  assert.deepEqual(shared.filter((sym) => uiSet.has(sym)), [])
})

test('PrebuiltClientManifest, chunk/moduleRef containment, and compareCodeUnit', () => {
  assert.equal(prebuiltChunkFileName('index.tsx-a1b2c3.deadbeef.mjs', 'mermaid.core-123.js'), 'index.tsx-a1b2c3.deadbeef.chunk.mermaid.core-123.js')
  assertHelmxError(() => assertPrebuiltChunkName('p', '../escape.js'), 'invalid_client_module')
  for (const bad of ['../secret.mjs', '/abs.mjs', 'a\\b.mjs']) assertHelmxError(() => assertPrebuiltRelativeFile('/dist-client', bad, 'entryFile'), 'prebuilt_client_invalid')

  const valid = assertPrebuiltClientManifest(
    { version: PREBUILT_CLIENT_MANIFEST_VERSION, modules: { 'index.tsx': { entryFile: 'index.tsx-abc.hash1234.mjs', contentHash: 'hash1234', exports: ['Panel', '__helmxClientCss'], chunks: ['chunk-1.js'] } } },
    '/tmp/dist-client',
  )
  assert.equal(valid.version, 1)
  assert.deepEqual(valid.modules['index.tsx']?.chunks, ['chunk-1.js'])

  for (const bad of [
    null, [], { version: 2, modules: {} }, { version: 1, modules: null },
    { version: 1, modules: { '../bad.tsx': { entryFile: 'a.mjs', contentHash: 'abc', exports: [] } } },
    { version: 1, modules: { 'index.tsx': { entryFile: '../evil.mjs', contentHash: 'abc', exports: [] } } },
    { version: 1, modules: { 'index.tsx': { entryFile: 'a.mjs', contentHash: '', exports: [] } } },
    { version: 1, modules: { 'index.tsx': { entryFile: 'a.mjs', contentHash: 'abc', exports: [1] } } },
    { version: 1, modules: { 'index.tsx': { entryFile: 'a.mjs', contentHash: 'abc', exports: [], chunks: ['a.js', 'a.js'] } } },
    { version: 1, modules: { 'index.tsx': { entryFile: 'a.mjs', contentHash: 'abc', exports: [], chunks: ['../evil.js'] } } },
  ]) {
    assert.throws(() => assertPrebuiltClientManifest(bad, '/tmp/dist-client'))
  }

  for (const ok of ['client.tsx', 'sub/panel.tsx']) assert.doesNotThrow(() => assertModuleRefShape('p', ok))
  for (const bad of ['./panel.tsx', 'sub/./panel.tsx', '../panel.tsx', 'sub/../panel.tsx', '/abs/panel.tsx', 'a\\panel.tsx']) {
    assertHelmxError(() => assertModuleRefShape('p', bad), 'invalid_client_module')
  }
  assert.deepEqual([compareCodeUnit('a', 'b'), compareCodeUnit('b', 'a'), compareCodeUnit('a', 'a')], [-1, 1, 0])
})
