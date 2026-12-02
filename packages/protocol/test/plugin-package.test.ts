/**
 * Shared contract lock tests for external plugin package management (pure type
 * shapes + the source grammar type surface). protocol holds only serializable
 * types; the parser is implemented in the kernel — these tests lock the type
 * contract only:
 * - the PluginPackageSource three-state discriminated union (npm/git/local) and
 *   per-variant fields;
 * - key fields of PluginPackageRecord / PluginInstallResult / PluginUpdateResult /
 *   PluginRemoveResult;
 * - PluginSummary.managed as additive optional metadata (existing contract intact);
 * - CORE_CLI_COMMAND_PATHS includes the plugins install/update/remove command paths.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CORE_CLI_COMMAND_PATHS,
  HelmxError,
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
} from '@helmx/protocol'

test('PluginPackageSource: npm/git/local three-variant discriminated union with type guards', { timeout: 60_000 }, () => {
  function describeSource(src: PluginPackageSource): string {
    switch (src.kind) {
      case 'npm':
        return `npm:${src.spec}`
      case 'git':
        return `git:${src.repo}#${src.ref ?? src.subdirectory ?? 'HEAD'}`
      case 'local':
        return `local:${src.path}`
    }
  }

  assert.equal(
    describeSource({ kind: 'npm', raw: 'npm:helmx-plugin-foo@^1.2.0', spec: 'helmx-plugin-foo@^1.2.0' }),
    'npm:helmx-plugin-foo@^1.2.0',
  )
  assert.equal(
    describeSource({
      kind: 'git',
      raw: 'git:https://github.com/u/helmx-plugin-foo.git@v1.2.0',
      repo: 'https://github.com/u/helmx-plugin-foo.git',
      ref: 'v1.2.0',
    }),
    'git:https://github.com/u/helmx-plugin-foo.git#v1.2.0',
  )
  assert.equal(
    describeSource({
      kind: 'git',
      raw: 'https://github.com/u/monorepo#main',
      repo: 'https://github.com/u/monorepo',
      subdirectory: 'packages/foo',
    }),
    'git:https://github.com/u/monorepo#packages/foo',
  )
  assert.equal(
    describeSource({ kind: 'local', raw: '/abs/helmx-plugin-foo', path: '/abs/helmx-plugin-foo' }),
    'local:/abs/helmx-plugin-foo',
  )
})

test('PluginPackageRecord / install / update / remove result model contract lock', { timeout: 60_000 }, () => {
  type RecordKeys = keyof PluginPackageRecord
  type InstallKeys = keyof PluginInstallResult
  type UpdateKeys = keyof PluginUpdateResult
  type RemoveKeys = keyof PluginRemoveResult

  type RequiredRecord = ['id', 'pluginId', 'source', 'installPath', 'version', 'installedAt', 'updatedAt'][number] extends RecordKeys ? true : false
  type RequiredInstall = ['record', 'summary'][number] extends InstallKeys ? true : false
  type RequiredUpdate = ['record', 'summary', 'changed', 'previousVersion'][number] extends UpdateKeys ? true : false
  type RequiredRemove = ['pluginId', 'installPath', 'wasEnabled', 'installId'][number] extends RemoveKeys ? true : false

  const typeLocks: [RequiredRecord, RequiredInstall, RequiredUpdate, RequiredRemove] = [true, true, true, true]
  assert.deepEqual(typeLocks, [true, true, true, true])
})

test('PluginSummary.managed is an additive optional field (type guards and structural defense)', { timeout: 60_000 }, () => {
  type ManagedOptional = undefined extends PluginSummary['managed'] ? true : false
  const optCheck: ManagedOptional = true
  assert.equal(optCheck, true)

  const legacy: PluginSummary = {
    id: 'builtin:mentions',
    name: 'mentions',
    enabled: true,
    hooks: [],
    actions: [],
    tools: [],
  }
  assert.equal(legacy.managed, undefined)
})

test('CORE_CLI_COMMAND_PATHS includes plugins install/update/remove/build/manifest/types without duplicates', { timeout: 60_000 }, () => {
  const paths: readonly string[] = CORE_CLI_COMMAND_PATHS
  for (const cmd of ['plugins manifest', 'plugins types', 'plugins build', 'plugins install', 'plugins update', 'plugins remove']) {
    assert.ok(paths.includes(cmd), `should include ${cmd}`)
  }
  assert.equal(new Set(paths).size, paths.length, 'command paths must not repeat')
  const sharedExports: readonly string[] = PLUGIN_CLIENT_SHARED_EXPORTS
  const uiExports: readonly string[] = UI_SHARED_EXPORTS
  assert.ok(sharedExports.includes('useHostModels'))
  assert.ok(sharedExports.includes('useHostNodes'))
  assert.ok(sharedExports.includes('useHostProfiles'))
  assert.ok(sharedExports.includes('SchemaForm'))
  assert.ok(sharedExports.includes('extractSchemaFormFields'))
  assert.ok(sharedExports.includes('buildSchemaFormInitialValues'))
  assert.ok(sharedExports.includes('validateAndBuildSchemaFormPayload'))
  assert.ok(uiExports.includes('Button'))
  assert.ok(uiExports.includes('Screen'))
  assert.ok(uiExports.includes('UiScope'))
  assert.ok(uiExports.includes('UiLocaleProvider'))
  assert.equal(new Set(sharedExports).size, sharedExports.length, 'PLUGIN_CLIENT_SHARED_EXPORTS must not repeat')
  assert.equal(new Set(uiExports).size, uiExports.length, 'UI_SHARED_EXPORTS must not repeat')
  const uiSet = new Set(uiExports)
  const overlap = sharedExports.filter((sym) => uiSet.has(sym))
  assert.deepEqual(overlap, [], 'UI_SHARED_EXPORTS and PLUGIN_CLIENT_SHARED_EXPORTS must be strictly disjoint')
})

test('PrebuiltClientManifest validation and chunk path helpers enforce integrity and path containment', { timeout: 60_000 }, () => {
  assert.equal(
    prebuiltChunkFileName('index.tsx-a1b2c3.deadbeef.mjs', 'mermaid.core-123.js'),
    'index.tsx-a1b2c3.deadbeef.chunk.mermaid.core-123.js',
  )
  assert.throws(() => assertPrebuiltChunkName('p', '../escape.js'), (e: unknown) => e instanceof HelmxError && e.code === 'invalid_client_module')
  assert.throws(() => assertPrebuiltRelativeFile('/dist-client', '../secret.mjs', 'entryFile'), (e: unknown) => e instanceof HelmxError && e.code === 'prebuilt_client_invalid')
  assert.throws(() => assertPrebuiltRelativeFile('/dist-client', '/abs.mjs', 'entryFile'), (e: unknown) => e instanceof HelmxError && e.code === 'prebuilt_client_invalid')
  assert.throws(() => assertPrebuiltRelativeFile('/dist-client', 'a\\b.mjs', 'entryFile'), (e: unknown) => e instanceof HelmxError && e.code === 'prebuilt_client_invalid')

  const valid = assertPrebuiltClientManifest(
    {
      version: PREBUILT_CLIENT_MANIFEST_VERSION,
      modules: {
        'index.tsx': {
          entryFile: 'index.tsx-abc.hash1234.mjs',
          contentHash: 'hash1234',
          exports: ['Panel', '__helmxClientCss'],
          chunks: ['chunk-1.js'],
        },
      },
    },
    '/tmp/dist-client',
  )
  assert.equal(valid.version, 1)
  assert.deepEqual(valid.modules['index.tsx']?.chunks, ['chunk-1.js'])

  // Bad versions / missing fields / escaping paths / duplicate chunks fail explicitly
  for (const bad of [
    null,
    [],
    { version: 2, modules: {} },
    { version: 1, modules: null },
    { version: 1, modules: { '../bad.tsx': { entryFile: 'a.mjs', contentHash: 'abc', exports: [] } } },
    { version: 1, modules: { 'index.tsx': { entryFile: '../evil.mjs', contentHash: 'abc', exports: [] } } },
    { version: 1, modules: { 'index.tsx': { entryFile: 'a.mjs', contentHash: '', exports: [] } } },
    { version: 1, modules: { 'index.tsx': { entryFile: 'a.mjs', contentHash: 'abc', exports: [1] } } },
    { version: 1, modules: { 'index.tsx': { entryFile: 'a.mjs', contentHash: 'abc', exports: [], chunks: ['a.js', 'a.js'] } } },
    { version: 1, modules: { 'index.tsx': { entryFile: 'a.mjs', contentHash: 'abc', exports: [], chunks: ['../evil.js'] } } },
  ]) {
    assert.throws(() => assertPrebuiltClientManifest(bad, '/tmp/dist-client'), (e: unknown) => e instanceof HelmxError)
  }
})

test('assertModuleRefShape rejects dot segments, parent escapes, absolute paths, and backslashes', { timeout: 60_000 }, () => {
  assert.doesNotThrow(() => assertModuleRefShape('p', 'client.tsx'))
  assert.doesNotThrow(() => assertModuleRefShape('p', 'sub/panel.tsx'))
  for (const bad of ['./panel.tsx', 'sub/./panel.tsx', '../panel.tsx', 'sub/../panel.tsx', '/abs/panel.tsx', 'a\\panel.tsx']) {
    assert.throws(
      () => assertModuleRefShape('p', bad),
      (e: unknown) => e instanceof HelmxError && e.code === 'invalid_client_module',
      `expected rejection for moduleRef: ${bad}`,
    )
  }
})

test('compareCodeUnit compares strings by UTF-16 code units', { timeout: 60_000 }, () => {
  assert.equal(compareCodeUnit('a', 'b'), -1)
  assert.equal(compareCodeUnit('b', 'a'), 1)
  assert.equal(compareCodeUnit('a', 'a'), 0)
})
