/**
 * Dedicated unit tests for external plugin package management in `@helmx/plugin-build`:
 * - parsePluginSource: normalization and rejection across npm / git (shorthand / SCP / https / @ref / #subdir) / local (absolute / relative)
 *   sources (`file://`, `http://`, `git+`, unknown schemes, `builtin:`, whitespace, bare names);
 * - path security: install target escape, local self-install inside managed tree;
 * - staging cleanup on failure: `.staging` leaves zero residue and no half-written artifacts when the runner fails;
 * - local install: copy semantics (no symlinks), and `remove` leaves the user source directory untouched;
 * - full install / update / remove / rollback transactions against the generic host port
 *   (`PluginManagementHost` stub + real 4-stage doctor over a fake dry-run host) and `PluginPackageManagerStore`;
 * - `createPackageRunner`: Windows-safe npm resolution, tail cap, and process-tree timeout termination;
 * - `createPluginManagement` factory and `tailLines`.
 *
 * Every test specifies `{ timeout: 60_000 }` against deadlocks.
 */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { rename as fsRename } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'vitest'
import {
  HelmxError,
  type PluginManagementHost,
  type PluginPackageRecord,
  type PluginSummary,
} from '@helmx/protocol'
import { assertRejectsCode, useTempDir } from '@helmx/test-kit/node'
import { createJsonConfigPort, makeStubDoctorHost } from './helpers/management-host-stub.js'
import { readJson, writeFiles, writeJson } from './helpers/plugin-fixtures.js'
import {
  createPackageRunner,
  createPluginManagement,
  parsePluginSource,
  PluginPackageManager,
  PluginPackageManagerStore,
  tailLines,
  type PackageRunner,
} from '../src/index.js'

const makeDir = useTempDir
// ---------------------------------------------------------------------------
// Source parser & tailLines
// ---------------------------------------------------------------------------

test('parsePluginSource: npm normalization and rejection', () => {
  const npm = parsePluginSource('npm:helmx-plugin-foo@^1.2.0', '/wd')
  assert.equal(npm.kind, 'npm')
  assert.ok(npm.kind === 'npm')
  assert.equal(npm.spec, 'helmx-plugin-foo@^1.2.0')
  assert.equal(npm.raw, 'npm:helmx-plugin-foo@^1.2.0')
  const bare = parsePluginSource('npm:@scope/pkg', '/wd')
  assert.ok(bare.kind === 'npm' && bare.spec === '@scope/pkg')

  for (const bad of [
    'npm:',
    'npm: ',
    'npm:-evil',
    'npm:--registry=https://evil.example',
    'npm:file:./pkg',
    'npm:pkg@file:/etc/passwd',
    'npm:https://evil.example/pkg.tgz',
    'npm:../escape',
    'npm:./local',
    'npm:/abs/path',
    'npm:a/b/c',
    'npm:@scope/a/b',
    'npm:foo\tbar',
    'npm:builtin:evil',
    'npm:core:evil',
    'builtin:mentions',
    'builtin%3Amentions',
    'core:conversations',
    'core%3Aconversations',
    'core%3aconversations',
    '',
    '  ',
    'file:///tmp/x',
    'http://github.com/u/r',
    'git+https://x.example/r',
    'ftp://x/r',
    'my-unknown-proto:foo',
    'bare-name',
  ]) {
    assert.throws(() => parsePluginSource(bad, '/wd'), (err: unknown) => err instanceof HelmxError && err.status === 400, `should reject: ${bad}`)
  }
})

test('parsePluginSource: git shorthand / SCP / https with @ref / #subdirectory', () => {
  for (const tc of [
    { raw: 'git:github.com/user/repo@v1', repo: 'github.com/user/repo', ref: 'v1' },
    { raw: 'git:git@github.com:user/repo.git', repo: 'git@github.com:user/repo.git' },
    { raw: 'https://github.com/user/repo.git', repo: 'https://github.com/user/repo.git' },
    { raw: 'https://github.com/user/repo.git#v2.0.0', ref: 'v2.0.0', subdirectory: undefined },
    { raw: 'https://github.com/user/monorepo#packages/foo', ref: undefined, subdirectory: 'packages/foo' },
    { raw: 'https://github.com/user/monorepo#v1#packages/foo', ref: 'v1', subdirectory: 'packages/foo' },
    { raw: 'git:github.com/user/repo@main#sub/dir', repo: 'github.com/user/repo', ref: 'main', subdirectory: 'sub/dir' },
    { raw: 'https://github.com/user/repo@v1#packages/foo', ref: 'v1', subdirectory: 'packages/foo' },
  ]) {
    const parsed = parsePluginSource(tc.raw, '/wd')
    assert.equal(parsed.kind, 'git', tc.raw)
    if (parsed.kind !== 'git') continue
    if (tc.repo !== undefined) assert.equal(parsed.repo, tc.repo, tc.raw)
    if ('ref' in tc) assert.equal(parsed.ref, tc.ref, tc.raw)
    if ('subdirectory' in tc) assert.equal(parsed.subdirectory, tc.subdirectory, tc.raw)
  }

  for (const bad of [
    'git:', 'git:repo@', 'git:repo#', 'git:repo#sub#more', 'git:repo#../escape',
    'https://', 'https://github.com/user/repo#sub#more#extra', 'https://github.com/user/repo@v1#v2',
    'https://github.com/user/repo/../../evil', 'git:repo@ref#sub#x',
  ]) {
    assert.throws(() => parsePluginSource(bad, '/wd'), (err: unknown) => err instanceof HelmxError, `should reject: ${bad}`)
  }
})

test('parsePluginSource: strict git repo validation (rejects path traversal and local relative paths)', () => {
  for (const ok of ['git:https://github.com/user/repo.git', 'git:github.com/user/repo', 'git:git@github.com:user/repo.git']) {
    const parsed = parsePluginSource(ok, '/wd')
    assert.ok(parsed.kind === 'git', `should accept: ${ok}`)
  }
  for (const bad of ['git:../evil', 'git:..\\..\\evil', 'git:repo/../../evil', 'git:/abs/path', 'git:C:\\repo', 'git:\\\\srv\\share', 'git:http://plain.example/r', 'git:file:///tmp/r', 'git:ssh://git@host:22/path', 'git:repo with space', 'git:local-dir', 'git:./relative']) {
    assert.throws(
      () => parsePluginSource(bad, '/wd'),
      (err: unknown) => err instanceof HelmxError && err.status === 400,
      `should reject: ${bad}`,
    )
  }
})

test('parsePluginSource: resolves absolute and relative local paths', () => {
  // Local paths resolve with the host's native semantics (drive roots and separators on Windows).
  for (const [raw, cwd, expected] of [
    [resolve('/abs/plugins/foo'), resolve('/wd'), resolve('/abs/plugins/foo')],
    ['./packages/foo', resolve('/wd'), resolve('/wd/packages/foo')],
    ['../foo', resolve('/wd/sub'), resolve('/wd/foo')],
  ] as const) {
    const parsed = parsePluginSource(raw, cwd)
    assert.equal(parsed.kind, 'local', raw)
    if (parsed.kind === 'local') assert.equal(parsed.path, expected, raw)
  }

  for (const win of ['C:\\Users\\me\\my-plugin', 'C:/Users/me/my-plugin', '\\\\server\\share\\my-plugin']) {
    const parsed = parsePluginSource(win, resolve('/wd'))
    assert.ok(parsed.kind === 'local', `Windows-style path must parse as local: ${win}`)
    if (parsed.kind !== 'local') return
    assert.equal(parsed.raw, win)
    assert.ok(typeof parsed.path === 'string' && parsed.path.length > 0)
  }

  for (const bad of ['C:', 'unknownproto:x']) {
    assert.throws(
      () => parsePluginSource(bad, resolve('/wd')),
      (err: unknown) => err instanceof HelmxError && err.status === 400,
      `should reject: ${bad}`,
    )
  }
})

test('tailLines: preserves trailing lines and trims surrounding whitespace', () => {
  assert.equal(tailLines('a\nb\nc\nd', 2), 'c\nd')
  assert.equal(tailLines('  only-one  \n', 40), 'only-one')
})

test('install from a Windows-style local path missing on this host fails honestly with 404 (resolved on the Hub)', async (t) => {
  const env = makeEnv(t)
  await assert.rejects(
    env.manager.install('C:\\Users\\me\\definitely-missing-plugin', {}),
    (err: unknown) =>
      err instanceof HelmxError
      && err.status === 404
      && err.code === 'plugin_package_install_failed'
      && err.message.includes('Hub host'),
    'drive-letter source should fail at stat with an honest Hub-host diagnostic, not a protocol rejection',
  )
  const staging = join(env.dataDir, 'installed-plugins', '.staging')
  assert.ok(!existsSync(staging) || readdirSync(staging).length === 0, 'staging must be cleaned up')
  assert.equal(env.registered.size, 0, 'nothing should be registered')
  if (existsSync(join(env.dataDir, 'config.json'))) {
    const config = readJson<{ pluginPackages?: Record<string, unknown> }>(join(env.dataDir, 'config.json'))
    assert.equal(Object.keys(config.pluginPackages ?? {}).length, 0, 'no install record should persist')
  }
})

// ---------------------------------------------------------------------------
// Test harness: fake runner + structural PluginManagementHost stub (real doctor over a fake dry-run host)
// ---------------------------------------------------------------------------

/** Minimal valid external plugin source (conventional entry layout). */
const PLUGIN_SRC = (id: string, version = '0.1.0') => `export default {
  id: '${id}',
  version: '${version}',
  definePlugin(ctx) {
    ctx.action({
      id: 'ping',
      description: 'probe',
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'], additionalProperties: false },
      handler: () => ({ pong: true }),
    })
  },
}
`

/** Package manager store backed by real config.json with toggleable save failure injection. */
class FaultInjectingStore extends PluginPackageManagerStore {
  failNextSave = false
  override async save(
    record: Omit<PluginPackageRecord, 'id'> & { id?: string },
  ): Promise<PluginPackageRecord> {
    if (this.failNextSave) throw new Error('simulated disk write failure')
    return super.save(record)
  }
}

interface TestEnv {
  dataDir: string
  cwd: string
  store: FaultInjectingStore
  host: PluginManagementHost
  /** Reload hook the manager invokes after a directory swap (update commit / rollback restore); tests may replace `fn`. */
  reloadInstalledPlugin: { fn: (pluginId: string) => Promise<PluginSummary> }
  manager: PluginPackageManager
  makeManager(extra?: Partial<ConstructorParameters<typeof PluginPackageManager>[0]>): PluginPackageManager
  hostCalls: string[]
  registered: Map<string, { enabled: boolean }>
  updateBlockedIds: Set<string>
  registerFailIds: Set<string>
  enableFailIds: Set<string>
  purgeFailIds: Set<string>
}

function makeEnv(t: TestContext, runner?: PackageRunner): TestEnv {
  const dataDir = makeDir(t, 'helmx-pkg-mgr-')
  const cwd = makeDir(t, 'helmx-pkg-cwd-')
  const store = new FaultInjectingStore(createJsonConfigPort(dataDir))
  const hostCalls: string[] = []
  const registered = new Map<string, { enabled: boolean }>()
  const summaries = new Map<string, { id: string; version?: string; enabled: boolean }>()
  const updateBlockedIds = new Set<string>()
  const registerFailIds = new Set<string>()
  const enableFailIds = new Set<string>()
  const purgeFailIds = new Set<string>()
  const host: PluginManagementHost = {
    async register(definition, options) {
      const id = definition.id
      hostCalls.push(`register:${id}`)
      if (registerFailIds.has(id)) {
        throw new HelmxError('plugin_register_failed_simulated', `simulated register failed: ${id}`, 500, {
          pluginId: id,
        })
      }
      registered.set(id, { enabled: options?.enabled === true })
      summaries.set(id, { id, version: definition.version, enabled: options?.enabled === true })
    },
    registerFailed() {
      throw new Error('package manager must never record failed placeholders')
    },
    async unregister(pluginId) {
      hostCalls.push(`remove:${pluginId}`)
      registered.delete(pluginId)
      summaries.delete(pluginId)
    },
    async enable(pluginId) {
      hostCalls.push(`enable:${pluginId}`)
      const entry = registered.get(pluginId)
      if (!entry) throw new HelmxError('unknown_plugin', `plugin not registered: ${pluginId}`, 404, { pluginId })
      if (enableFailIds.has(pluginId)) {
        throw new HelmxError('plugin_enable_failed_simulated', `simulated enable failed: ${pluginId}`, 500, {
          pluginId,
        })
      }
      entry.enabled = true
      summaries.set(pluginId, { ...(summaries.get(pluginId) ?? { id: pluginId }), enabled: true })
    },
    notifyPluginChanged(pluginId) {
      hostCalls.push(`notify:${pluginId}`)
    },
    assertPluginUpdateIdle(pluginId) {
      hostCalls.push(`assert-safe:${pluginId}`)
      if (!registered.has(pluginId)) {
        throw new HelmxError('unknown_plugin', `plugin not registered: ${pluginId}`, 404, { pluginId })
      }
      if (updateBlockedIds.has(pluginId)) {
        throw new HelmxError('plugin_has_live_tasks', `plugin ${pluginId} has active tasks; update swap rejected`, 409, {
          pluginId,
        })
      }
    },
    async purgePluginPersistentData(pluginId) {
      hostCalls.push(`purge:${pluginId}`)
      if (purgeFailIds.has(pluginId)) {
        throw new HelmxError('store_flush_failed_simulated', `simulated purge failed: ${pluginId}`, 500, { pluginId })
      }
    },
    list: () => [...summaries.values()].map((s) => toSummary(summaries, s.id)),
    createDoctorHost: (dir) => {
      hostCalls.push(`doctor-host:${dir}`)
      return makeStubDoctorHost()
    },
  }
  const reloadInstalledPlugin: TestEnv['reloadInstalledPlugin'] = {
    async fn(pluginId) {
      hostCalls.push(`update:${pluginId}`)
      const entry = registered.get(pluginId)
      if (!entry) throw new HelmxError('unknown_plugin', `plugin not registered: ${pluginId}`, 404, { pluginId })
      const version = readPluginVersionFromDir(join(dataDir, 'installed-plugins', pluginId))
      summaries.set(pluginId, { id: pluginId, version, enabled: entry.enabled })
      return toSummary(summaries, pluginId)
    },
  }
  const makeManager: TestEnv['makeManager'] = (extra = {}) =>
    new PluginPackageManager({
      dataDir,
      cwd,
      store,
      host,
      reloadInstalledPlugin: (pluginId) => reloadInstalledPlugin.fn(pluginId),
      ...(runner !== undefined ? { runner } : {}),
      ...extra,
    })
  return {
    dataDir,
    cwd,
    store,
    host,
    reloadInstalledPlugin,
    manager: makeManager(),
    makeManager,
    hostCalls,
    registered,
    updateBlockedIds,
    registerFailIds,
    enableFailIds,
    purgeFailIds,
  }
}

function readPluginVersionFromDir(dir: string): string {
  const manifest = join(dir, 'plugin.json')
  return existsSync(manifest) ? (readJson<{ version?: string }>(manifest).version ?? '') : ''
}

function toSummary(summaries: Map<string, { id: string; version?: string; enabled: boolean }>, id: string) {
  const s = summaries.get(id) ?? { id, enabled: false }
  return {
    id: s.id,
    name: s.id,
    enabled: s.enabled,
    hooks: [] as never[],
    actions: s.enabled ? ['ping'] : [],
    tools: [] as string[],
    ...(s.version !== undefined ? { version: s.version } : {}),
  }
}

/** Writes a minimal local plugin source directory (`plugin.json` + `index.mjs`). */
function writeLocalPlugin(parent: string, id: string, version = '0.1.0'): string {
  const dir = join(parent, id)
  writeJson(join(dir, 'plugin.json'), { id, version, main: 'index.mjs' })
  writeFileSync(join(dir, 'index.mjs'), PLUGIN_SRC(id, version))
  return dir
}

/** Fake runner: produces a full cloned repository layout on `git clone` (including `.git` to test exclusion). */
function gitCloneRunner(repoLayout: (repoDir: string) => void): PackageRunner {
  return async (cmd, args) => {
    if (cmd === 'git' && args[0] === 'clone') {
      const target = args[args.length - 1]
      if (typeof target !== 'string' || target.length === 0) {
        return { code: 1, stdout: '', stderr: 'fake runner: clone target missing' }
      }
      mkdirSync(target, { recursive: true })
      repoLayout(target)
      return { code: 0, stdout: '', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

const FAIL_RUNNER: PackageRunner = async (_cmd, _args) => ({
  code: 1,
  stdout: '',
  stderr: 'simulated network failure\n' + 'x'.repeat(100),
})

// ---------------------------------------------------------------------------
// Local install / remove transactions & createPluginManagement
// ---------------------------------------------------------------------------

test('createPluginManagement: builds PluginManagementPort with load/getRecord/listRecords/install/remove', async (t) => {
  const env = makeEnv(t)
  const src = writeLocalPlugin(env.cwd, 'factory-demo', '1.2.3')
  const open = () =>
    createPluginManagement({ dataDir: env.dataDir, cwd: env.cwd, config: createJsonConfigPort(env.dataDir), host: env.host })
  const manager = open()
  await manager.load()
  assert.deepEqual(manager.listRecords(), [])
  const installed = await manager.install(src, { enable: true })
  assert.equal(installed.record.pluginId, 'factory-demo')
  assert.equal(manager.getRecord('factory-demo')?.version, '1.2.3')
  assert.equal(manager.listRecords().length, 1)

  const reloaded = open()
  await reloaded.load()
  assert.equal(reloaded.getRecord('factory-demo')?.id, installed.record.id)

  await reloaded.remove('factory-demo')
  assert.equal(reloaded.getRecord('factory-demo'), undefined)
  assert.deepEqual(reloaded.listRecords(), [])
})

test('local install copies into managed directory (non-symlink), persists record, and remove keeps user source intact', async (t) => {
  const env = makeEnv(t)
  const userSrcParent = useTempDir(t, 'helmx-pkg-usersrc-')
  const userSrc = writeLocalPlugin(userSrcParent, 'demo-local')
  writeFileSync(join(userSrc, 'user-notes.md'), 'user-owned file')

  const result = await env.manager.install(userSrc, { enable: true })
  assert.equal(result.record.pluginId, 'demo-local')
  assert.ok(result.record.source.kind === 'local')
  assert.equal(result.summary.enabled, true)
  assert.ok(result.summary.managed, 'summary should carry managed metadata')
  assert.equal(result.summary.managed?.installId, result.record.id)

  const managed = join(env.dataDir, 'installed-plugins', 'demo-local')
  assert.ok(existsSync(managed), 'managed directory should exist')
  assert.ok(existsSync(join(managed, 'index.mjs')))
  const config = readJson<{ pluginPackages: Record<string, unknown> }>(join(env.dataDir, 'config.json'))
  assert.ok(config.pluginPackages['demo-local'])

  const removed = await env.manager.remove('demo-local')
  assert.equal(removed.pluginId, 'demo-local')
  assert.equal(removed.wasEnabled, true)
  const removeAt = env.hostCalls.indexOf('remove:demo-local')
  const purgeAt = env.hostCalls.indexOf('purge:demo-local')
  assert.ok(removeAt >= 0, 'should call unregister')
  assert.ok(purgeAt > removeAt, 'should call purgePluginPersistentData after unregistering instance')
  assert.ok(!existsSync(managed), 'managed directory should be deleted')
  assert.ok(existsSync(join(userSrc, 'index.mjs')), 'user source directory must stay intact')
  assert.ok(existsSync(join(userSrc, 'user-notes.md')), 'user-owned files must stay intact')
  const after = readJson<{ pluginPackages?: Record<string, unknown> }>(join(env.dataDir, 'config.json'))
  assert.equal(after.pluginPackages?.['demo-local'], undefined, 'record should be deleted')
})

test('staging failure cleanup leaves zero artifacts after failed git clone', async (t) => {
  const env = makeEnv(t, FAIL_RUNNER)
  await assert.rejects(
    env.manager.install('git:github.com/user/broken-repo'),
    (err: unknown) => err instanceof HelmxError,
  )
  const staging = join(env.dataDir, 'installed-plugins', '.staging')
  if (existsSync(staging)) {
    assert.deepEqual(readdirSync(staging), [], 'staging must leave no residue')
  }
  assert.ok(!existsSync(join(env.dataDir, 'installed-plugins', 'broken-repo')), 'must not leave partial install directory')
})

test('doctor failure prevents corrupt plugin from entering managed directory and cleans staging', async (t) => {
  const env = makeEnv(t)
  const badDir = join(useTempDir(t, 'helmx-pkg-bad-'), 'bad-plugin')
  writeFiles(badDir, {
    'plugin.json': JSON.stringify({ id: 'bad-plugin', main: 'index.ts' }),
    'index.ts': 'export default { id: "bad-plugin", definePlugin() { throw new Error("boom") } }\n',
  })
  await assertRejectsCode(() => env.manager.install(badDir), 'plugin_package_doctor_failed')
  assert.ok(!existsSync(join(env.dataDir, 'installed-plugins', 'bad-plugin')), 'broken plugin must not enter managed directory')
  const staging = join(env.dataDir, 'installed-plugins', '.staging')
  if (existsSync(staging)) assert.deepEqual(readdirSync(staging), [])
})

test('git install: ref/subdirectory layout excludes node_modules and .git', async (t) => {
  const env = makeEnv(
    t,
    gitCloneRunner((repo) => {
      writeFiles(join(repo, 'packages', 'inner-plugin'), {
        'plugin.json': JSON.stringify({ id: 'git-plugin', version: '1.0.0', main: 'index.mjs' }),
        'index.mjs': PLUGIN_SRC('git-plugin', '1.0.0'),
        'node_modules/junk/x.js': 'junk',
      })
      writeFiles(join(repo, '.git'), { HEAD: 'ref: refs/heads/main' })
    }),
  )
  const result = await env.manager.install('git:github.com/user/mono@main#packages/inner-plugin')
  assert.equal(result.record.pluginId, 'git-plugin')
  assert.ok(result.record.source.kind === 'git')
  if (result.record.source.kind !== 'git') return
  assert.equal(result.record.source.repo, 'github.com/user/mono')
  assert.equal(result.record.source.ref, 'main')
  assert.equal(result.record.source.subdirectory, 'packages/inner-plugin')
  const managed = join(env.dataDir, 'installed-plugins', 'git-plugin')
  assert.ok(existsSync(join(managed, 'index.mjs')))
  assert.ok(!existsSync(join(managed, 'node_modules')), 'node_modules should be excluded')
  assert.ok(!existsSync(join(managed, '.git')), '.git should be excluded')
})

test('update returns 404 without record and resyncs updated version from local source', async (t) => {
  const env = makeEnv(t)
  await assert.rejects(
    env.manager.update('never-installed'),
    (err: unknown) => err instanceof HelmxError && err.status === 404,
  )
  const userSrc = writeLocalPlugin(env.cwd, 'up-plugin', '1.0.0')
  const installed = await env.manager.install(userSrc)
  assert.equal(installed.record.version, '1.0.0')
  writeLocalPlugin(env.cwd, 'up-plugin', '2.0.0')
  const updated = await env.manager.update('up-plugin')
  assert.equal(updated.record.version, '2.0.0')
  assert.equal(updated.previousVersion, '1.0.0')
  assert.equal(updated.changed, true)
  const managedVersion = readPluginVersionFromDir(join(env.dataDir, 'installed-plugins', 'up-plugin'))
  assert.equal(managedVersion, '2.0.0', 'managed directory should resync to new version')
})

test('remove rejects explicitly when purge fails while keeping directory and record retryable', async (t) => {
  const env = makeEnv(t)
  const src = writeLocalPlugin(env.cwd, 'purge-fail-plugin')
  await env.manager.install(src)
  const managed = join(env.dataDir, 'installed-plugins', 'purge-fail-plugin')
  assert.ok(existsSync(managed), 'precondition: install directory exists')

  env.purgeFailIds.add('purge-fail-plugin')
  await assertRejectsCode(() => env.manager.remove('purge-fail-plugin'), 'store_flush_failed_simulated')
  assert.ok(existsSync(managed), 'managed directory must be preserved when purge fails')
  assert.ok(env.store.getRecord('purge-fail-plugin'), 'install record must be preserved when purge fails')
  assert.ok(!env.registered.has('purge-fail-plugin'), 'first attempt unregistered instance')

  env.purgeFailIds.delete('purge-fail-plugin')
  const removed = await env.manager.remove('purge-fail-plugin')
  assert.equal(removed.pluginId, 'purge-fail-plugin')
  assert.equal(removed.wasEnabled, false, 'wasEnabled is false on retry because instance was already unregistered')
  assert.ok(!existsSync(managed), 'managed directory deleted after successful retry')
  assert.equal(env.store.getRecord('purge-fail-plugin'), undefined, 'install record deleted after successful retry')
})

test('remove protects builtin: and core: namespaces with 403 and rejects unmanaged plugins with 404 (update returns 404 for unmanaged/reserved IDs)', async (t) => {
  const env = makeEnv(t)
  await assertRejectsCode(() => env.manager.remove('builtin:mentions'), 'plugin_locked', 403)
  await assertRejectsCode(() => env.manager.remove('core:conversations'), 'plugin_locked', 403)
  await assertRejectsCode(() => env.manager.update('builtin:mentions'), 'unknown_plugin_package', 404)
  await assertRejectsCode(() => env.manager.update('core:conversations'), 'unknown_plugin_package', 404)
  await assert.rejects(
    env.manager.remove('hand-placed'),
    (err: unknown) => err instanceof HelmxError && err.status === 404,
  )
})

test('path security rejects local self-install targeting inside the managed tree', async (t) => {
  const env = makeEnv(t)
  const inside = writeLocalPlugin(join(env.dataDir, 'installed-plugins'), 'inside-plugin')
  await assert.rejects(env.manager.install(inside), (err: unknown) => err instanceof HelmxError && err.status === 400)
})

test('update safety preflight rejects 409 on active tasks without modifying existing directory contents', async (t) => {
  const env = makeEnv(t)
  const userSrc = writeLocalPlugin(env.cwd, 'busy-plugin', '1.0.0')
  const installed = await env.manager.install(userSrc)
  assert.equal(installed.record.version, '1.0.0')
  const managed = join(env.dataDir, 'installed-plugins', 'busy-plugin')
  const manifestBefore = readFileSync(join(managed, 'plugin.json'), 'utf8')
  writeJson(join(userSrc, 'plugin.json'), { id: 'busy-plugin', version: '2.0.0', main: 'index.mjs' })
  env.updateBlockedIds.add('busy-plugin')
  await assert.rejects(env.manager.update('busy-plugin'), (err: unknown) => err instanceof HelmxError && err.status === 409)
  assert.ok(env.hostCalls.includes('assert-safe:busy-plugin'), 'should run safety preflight')
  assert.equal(readFileSync(join(managed, 'plugin.json'), 'utf8'), manifestBefore, 'old directory contents must remain completely unchanged')
  assert.ok(!env.hostCalls.includes('update:busy-plugin'), 'must not enter reload swap')
  env.updateBlockedIds.delete('busy-plugin')
  const updated = await env.manager.update('busy-plugin')
  assert.equal(updated.record.version, '2.0.0')
})

test('runtime dependencies install in staging before doctor passes for local plugins with package.json', async (t) => {
  const depsInstalled: string[] = []
  const runner: PackageRunner = async (cmd, args, opts) => {
    if (cmd === 'npm' && args[0] === 'install') {
      depsInstalled.push(opts.cwd)
      mkdirSync(join(opts.cwd, 'node_modules'), { recursive: true })
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  const env = makeEnv(t, runner)
  const src = writeLocalPlugin(useTempDir(t, 'helmx-pkg-deps-'), 'deps-plugin', '0.1.0')
  writeJson(join(src, 'package.json'), {
    name: 'deps-plugin',
    version: '0.1.0',
    main: 'index.mjs',
    dependencies: { leftpad: '^1.0.0' },
  })
  const result = await env.manager.install(src)
  assert.equal(result.record.pluginId, 'deps-plugin')
  assert.equal(depsInstalled.length, 1, 'install should execute npm install exactly once')
  assert.ok(depsInstalled[0]!.includes('.staging'), 'dependency install must happen inside staging')
  assert.ok(!existsSync(join(src, 'node_modules')), 'user source directory must not have dependencies installed into it')
  assert.ok(
    existsSync(join(env.dataDir, 'installed-plugins', 'deps-plugin', 'node_modules')),
    'managed directory should contain installed dependencies',
  )
})

test('install transaction rolls back and deletes newly copied target directory when registration fails', async (t) => {
  const env = makeEnv(t)
  const src = writeLocalPlugin(env.cwd, 'rollback-plugin')
  env.registerFailIds.add('rollback-plugin')
  const err = (await assertRejectsCode(() => env.manager.install(src), 'plugin_package_install_failed')) as HelmxError
  assert.equal((err.details as { rolledBack?: boolean } | undefined)?.rolledBack, true)
  const target = join(env.dataDir, 'installed-plugins', 'rollback-plugin')
  assert.ok(!existsSync(target), 'newly copied target must be deleted after registration fails')
  assert.ok(!env.registered.has('rollback-plugin'), 'must leave no registered instance')
  assert.equal(env.store.getRecord('rollback-plugin'), undefined, 'must leave no leftover record')
  env.registerFailIds.delete('rollback-plugin')
  const ok = await env.manager.install(src)
  assert.equal(ok.record.pluginId, 'rollback-plugin')
})

test('honest update rollback: failed restore reload no longer falsely reports old version active', async (t) => {
  const env = makeEnv(t)
  let updateCalls = 0
  env.reloadInstalledPlugin.fn = async (pluginId) => {
    updateCalls += 1
    throw new HelmxError('plugin_reload_failed_simulated', `simulated reload failed #${updateCalls}`, 500, { pluginId })
  }
  const userSrc = writeLocalPlugin(env.cwd, 'honest-rollback', '1.0.0')
  await env.manager.install(userSrc)
  writeLocalPlugin(env.cwd, 'honest-rollback', '2.0.0')

  const err = (await assertRejectsCode(() => env.manager.update('honest-rollback'), 'plugin_package_update_failed', 500)) as HelmxError
  const details = err.details as { rolledBack?: boolean; rollbackError?: { message: string } }
  assert.equal(details.rolledBack, false, 'failed restore reload must report rolledBack:false')
  assert.match(err.message, /previous directory restored, but reloading the previous plugin instance failed/, 'error message must clarify directory restored while instance did not')
  assert.equal(updateCalls, 2, 'rollback path must genuinely attempt restore reload')
  assert.equal(readPluginVersionFromDir(join(env.dataDir, 'installed-plugins', 'honest-rollback')), '1.0.0')
})

test('successful update rollback path: restore reload success still reports rolledBack:true', async (t) => {
  const env = makeEnv(t)
  const original = env.reloadInstalledPlugin.fn
  let calls = 0
  env.reloadInstalledPlugin.fn = async (pluginId) => {
    calls += 1
    if (calls === 1) throw new HelmxError('plugin_reload_failed_simulated', 'commit reload failed', 500, { pluginId })
    return original(pluginId)
  }
  const userSrc = writeLocalPlugin(env.cwd, 'ok-rollback', '1.0.0')
  await env.manager.install(userSrc)
  writeLocalPlugin(env.cwd, 'ok-rollback', '2.0.0')
  const err = (await assertRejectsCode(() => env.manager.update('ok-rollback'), 'plugin_package_update_failed', 500)) as HelmxError
  assert.equal((err.details as { rolledBack?: boolean }).rolledBack, true)
  assert.match(err.message, /rolled back to previous directory and instance/)
  assert.equal(calls, 2, 'commit reload plus exactly one restore reload')
})

test('install record save fails and rollback deregister fails: keeps directory and instance, rolledBack:false', async (t) => {
  const env = makeEnv(t)
  env.host.unregister = async () => {
    throw new HelmxError('plugin_has_live_tasks', 'simulated live task blocks removal', 409, { pluginId: 'keep-dir' })
  }
  const userSrc = writeLocalPlugin(env.cwd, 'keep-dir', '1.0.0')
  env.store.failNextSave = true
  const err = (await assertRejectsCode(() => env.manager.install(userSrc, { enable: true }), 'plugin_package_install_failed', 500)) as HelmxError
  const details = err.details as { rolledBack?: boolean; rollbackError?: { message: string } }
  assert.equal(details.rolledBack, false, 'failed rollback deregister must report rolledBack:false')
  assert.match(err.message, /directory and instance preserved for manual recovery/, 'error message must warn that state remains preserved for manual handling')
  assert.ok(existsSync(join(env.dataDir, 'installed-plugins', 'keep-dir', 'index.mjs')), 'must not rm directory backing a live registered instance')
  assert.ok(!env.store.getRecord('keep-dir'), 'install record not persisted')
})

test('install register fails due to concurrent same-name instance: preserves directory for that instance, rolledBack:false', async (t) => {
  const env = makeEnv(t)
  let registerAttempted = false
  env.host.register = async (definition) => {
    registerAttempted = true
    throw new HelmxError('plugin_already_registered', `plugin already registered: ${definition.id}`, 409, { pluginId: definition.id })
  }
  const originalList = env.host.list.bind(env.host)
  env.host.list = () => {
    const base = originalList()
    return registerAttempted && !base.some((s) => s.id === 'raced-plugin')
      ? [...base, toSummary(new Map([['raced-plugin', { id: 'raced-plugin', enabled: true }]]), 'raced-plugin')]
      : base
  }
  const userSrc = writeLocalPlugin(env.cwd, 'raced-plugin', '1.0.0')
  const err = (await assertRejectsCode(() => env.manager.install(userSrc), 'plugin_package_install_failed', 500)) as HelmxError
  assert.equal((err.details as { rolledBack?: boolean }).rolledBack, false)
  assert.match(err.message, /same name plugin registered/)
  assert.ok(existsSync(join(env.dataDir, 'installed-plugins', 'raced-plugin', 'index.mjs')), 'directory must remain intact for concurrently registered instance')
})

test('install: same canonical local source hot-updates idempotently; different source / unmanaged / occupied return 409', async (t) => {
  const env = makeEnv(t)
  const src = writeLocalPlugin(env.cwd, 'dup-plugin', '1.0.0')
  const first = await env.manager.install(src, { enable: false })
  assert.equal(first.summary.enabled, false)
  assert.equal(first.record.version, '1.0.0')

  writeLocalPlugin(env.cwd, 'dup-plugin', '1.1.0')
  const second = await env.manager.install(src, { enable: false })
  assert.equal(second.record.id, first.record.id, 'reinstall preserves record id')
  assert.equal(second.record.installedAt, first.record.installedAt, 'reinstall preserves installedAt')
  assert.equal(second.record.version, '1.1.0')
  assert.equal(second.summary.version, '1.1.0')
  assert.equal(second.summary.enabled, false, 'explicit enable: false does not force-enable')

  writeLocalPlugin(env.cwd, 'dup-plugin', '1.2.0')
  const aliasLink = join(env.cwd, 'dup-plugin-link')
  symlinkSync(src, aliasLink)
  const third = await env.manager.install(aliasLink)
  assert.equal(third.record.id, first.record.id)
  assert.equal(third.record.version, '1.2.0')
  assert.equal(third.summary.version, '1.2.0')
  assert.equal(third.summary.enabled, true, 'same canonical local source reinstall ensures enabled when enable !== false')

  const src2 = writeLocalPlugin(join(env.cwd, 'alt'), 'dup-plugin', '2.0.0')
  await assertRejectsCode(() => env.manager.install(src2), 'plugin_package_already_installed', 409)

  const manualSrc = writeLocalPlugin(env.cwd, 'manual-plugin', '1.0.0')
  await env.host.register({ id: 'manual-plugin', version: '1.0.0', definePlugin() {} }, { enabled: true })
  await assertRejectsCode(() => env.manager.install(manualSrc), 'plugin_package_already_installed', 409)

  const occupied = join(env.dataDir, 'installed-plugins', 'occupied-plugin')
  writeFiles(occupied, { 'stale.txt': 'residue' })
  const src3 = writeLocalPlugin(env.cwd, 'occupied-plugin')
  await assertRejectsCode(() => env.manager.install(src3), 'plugin_package_target_occupied', 409)
  assert.equal(readFileSync(join(occupied, 'stale.txt'), 'utf8'), 'residue', 'pre-existing directory must not be deleted')
})

test('install when enable fails keeps plugin disabled, reports enableError, and recovers on same-source reinstall', async (t) => {
  const env = makeEnv(t)
  const src = writeLocalPlugin(env.cwd, 'enablefail-plugin', '1.0.0')
  env.enableFailIds.add('enablefail-plugin')
  const result = await env.manager.install(src, { enable: true })
  assert.equal(result.record.pluginId, 'enablefail-plugin')
  assert.equal(result.summary.enabled, false, 'plugin must remain disabled when enable fails')
  assert.ok(result.enableError, 'enableError must pass through')
  assert.equal(result.enableError.code, 'plugin_enable_failed_simulated')

  const reloaded = new PluginPackageManagerStore(createJsonConfigPort(env.dataDir))
  await reloaded.load()
  const record = reloaded.getRecord('enablefail-plugin')
  assert.ok(record, 'enable failure does not prevent persisting record across restarts')
  assert.equal(record.source.kind, 'local')

  env.enableFailIds.delete('enablefail-plugin')
  writeLocalPlugin(env.cwd, 'enablefail-plugin', '1.1.0')
  const recovered = await env.manager.install(src)
  assert.equal(recovered.record.version, '1.1.0')
  assert.equal(recovered.summary.enabled, true)
  assert.equal(recovered.enableError, undefined)

  const otherSrc = writeLocalPlugin(join(env.cwd, 'other'), 'enablefail-plugin', '2.0.0')
  await assertRejectsCode(() => env.manager.install(otherSrc), 'plugin_package_already_installed', 409)
})

// ---------------------------------------------------------------------------
// Package record store: corrupt state rejected explicitly; restart recovery
// ---------------------------------------------------------------------------

test('store: corrupt pluginPackages throws config_corrupt explicitly; update save preserves existing id', async (t) => {
  const dataDir = useTempDir(t, 'helmx-pkg-store-')
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ pluginPackages: 'not-an-object' }))
  const store = new PluginPackageManagerStore(createJsonConfigPort(dataDir))
  await assert.rejects(store.load(), (err: unknown) => err instanceof HelmxError && err.code === 'config_corrupt')

  rmSync(join(dataDir, 'config.json'))
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ pluginPackages: { 'p-1': { id: 'plugpkg-p-1', pluginId: 'p-1', source: { kind: 'local', raw: '/x', path: '/x' }, installPath: '/data/installed-plugins/p-1', version: '1.0.0', installedAt: 1, updatedAt: 1 } } }))
  const store2 = new PluginPackageManagerStore(createJsonConfigPort(dataDir))
  await store2.load()
  assert.equal(store2.getRecord('p-1')?.id, 'plugpkg-p-1')
  const saved = await store2.save({ pluginId: 'p-1', source: { kind: 'local', raw: '/x', path: '/x' }, installPath: '/data/installed-plugins/p-1', version: '1.1.0', installedAt: 1, updatedAt: 2 })
  assert.equal(saved.id, 'plugpkg-p-1', 're-save preserves existing record id')
})

// ---------------------------------------------------------------------------
// Controlled package runner: Windows npm resolution, output cap, process-tree timeout
// ---------------------------------------------------------------------------

test('createPackageRunner: routes npm through resolveNpmCommand (Windows-safe), caps output tail, and kills process tree on timeout', async (t) => {
  const workDir = useTempDir(t, 'helmx-pkg-runner-')
  const fakeNpmCli = join(workDir, 'fake-npm-cli.cjs')
  writeFileSync(
    fakeNpmCli,
    "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), ignoreScripts: process.env.npm_config_ignore_scripts, pathEnv: process.env.PATH ?? process.env.Path ?? '' }));\n",
    'utf8',
  )
  let resolveCalls = 0
  const runner = createPackageRunner(() => {
    resolveCalls += 1
    return { command: process.execPath, args: [fakeNpmCli] }
  })

  const npmRes = await runner('npm', ['pack', 'demo@1.0.0'], { cwd: workDir, timeoutMs: 10_000 })
  assert.equal(resolveCalls, 1, 'npm invocation must delegate to resolveNpmCommand')
  assert.equal(npmRes.code, 0)
  assert.equal(npmRes.timedOut, false)
  const parsedOut = JSON.parse(npmRes.stdout) as { argv: string[]; ignoreScripts: string; pathEnv: string }
  assert.deepEqual(parsedOut.argv, ['pack', 'demo@1.0.0'])
  assert.equal(parsedOut.ignoreScripts, 'true')
  const sep = process.platform === 'win32' ? ';' : ':'
  const expectedExecDir = dirname(process.execPath)
  const normalizedExecDir = process.platform === 'win32' ? expectedExecDir.toLowerCase() : expectedExecDir
  const pathEntries = parsedOut.pathEnv
    .split(sep)
    .map((p) => (process.platform === 'win32' ? p.replace(/[\\/]+$/, '').toLowerCase() : p.replace(/\/+$/, '')))
  assert.ok(pathEntries.includes(normalizedExecDir), `child PATH must include dirname(process.execPath) (${expectedExecDir})`)

  const noisyRes = await runner(
    process.execPath,
    ['-e', "process.stdout.write('X'.repeat(5000) + 'END_OUT'); process.stderr.write('Y'.repeat(5000) + 'END_ERR');"],
    { cwd: workDir, timeoutMs: 10_000, maxOutputChars: 48 },
  )
  assert.equal(resolveCalls, 1, 'non-npm commands must not invoke resolveNpmCommand')
  assert.equal(noisyRes.code, 0)
  assert.equal(noisyRes.stdoutTruncated, true)
  assert.equal(noisyRes.stderrTruncated, true)
  assert.equal(noisyRes.stdout.length, 48)
  assert.equal(noisyRes.stderr.length, 48)
  assert.ok(noisyRes.stdout.endsWith('END_OUT'))
  assert.ok(noisyRes.stderr.endsWith('END_ERR'))

  if (process.platform !== 'win32') {
    const grandPidFile = join(workDir, 'grand.pid')
    const hangingCli = join(workDir, 'hang-npm-cli.cjs')
    writeFileSync(
      hangingCli,
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });",
        `fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(g.pid));`,
        "process.stderr.write('HANG_START\\n');",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    )
    const timeoutRunner = createPackageRunner(() => ({ command: process.execPath, args: [hangingCli] }))
    const env = makeEnv(t, timeoutRunner)
    const mgr = env.makeManager({ runner: timeoutRunner, commandTimeoutMs: 800 })
    await assert.rejects(
      mgr.install('npm:hanging-plugin'),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'plugin_package_install_failed' &&
        err.message.includes('timed out') &&
        (err.details as { timedOut?: boolean } | undefined)?.timedOut === true,
    )
    const rawPid = existsSync(grandPidFile) ? readFileSync(grandPidFile, 'utf8').trim() : ''
    const grandPid = Number(rawPid)
    assert.ok(Number.isInteger(grandPid) && grandPid > 0, `grandchild pid should be recorded before timeout (got ${JSON.stringify(rawPid)})`)
    let alive = true
    for (let i = 0; i < 20 && alive; i += 1) {
      try {
        process.kill(grandPid, 0)
        await new Promise((r) => setTimeout(r, 50))
      } catch {
        alive = false
      }
    }
    assert.equal(alive, false, 'timed-out npm install descendant must be killed cleanly')
  }
})

test('install, local reinstall, and update notify host after record persistence; unchanged source skips reload with changed:false', async (t) => {
  const env = makeEnv(t)
  const observedOnNotify: Array<{ id: string; version?: string; sourceRaw?: string }> = []
  const origNotify = env.host.notifyPluginChanged.bind(env.host)
  env.host.notifyPluginChanged = (pluginId: string) => {
    const rec = env.store.getRecord(pluginId)
    observedOnNotify.push({ id: pluginId, version: rec?.version, sourceRaw: rec?.source.raw })
    origNotify(pluginId)
  }
  const userSrc = writeLocalPlugin(env.cwd, 'notify-plugin', '1.0.0')
  const installed = await env.manager.install(userSrc, { enable: true })
  assert.equal(installed.record.version, '1.0.0')
  assert.deepEqual(observedOnNotify.at(-1), { id: 'notify-plugin', version: '1.0.0', sourceRaw: userSrc })
  assert.ok(env.hostCalls.includes('notify:notify-plugin'))

  writeLocalPlugin(env.cwd, 'notify-plugin', '1.1.0')
  await env.manager.install(userSrc)
  assert.deepEqual(observedOnNotify.at(-1), { id: 'notify-plugin', version: '1.1.0', sourceRaw: userSrc })

  const callsBeforeNoop = env.hostCalls.length
  const notifyCountBeforeNoop = observedOnNotify.length
  const recordBeforeNoop = env.store.getRecord('notify-plugin')!
  const noop = await env.manager.update('notify-plugin')
  assert.equal(noop.changed, false)
  assert.equal(noop.previousVersion, '1.1.0')
  assert.equal(noop.record.updatedAt, recordBeforeNoop.updatedAt)
  assert.ok(!env.hostCalls.slice(callsBeforeNoop).includes('update:notify-plugin'), 'unchanged update must skip reload')
  assert.equal(observedOnNotify.length, notifyCountBeforeNoop)

  writeFileSync(join(userSrc, 'index.mjs'), `${PLUGIN_SRC('notify-plugin', '1.1.0')}\n// code edited\n`)
  const codeEdited = await env.manager.update('notify-plugin')
  assert.equal(codeEdited.changed, true)
  assert.ok(env.hostCalls.slice(callsBeforeNoop).includes('update:notify-plugin'), 'edited files must trigger reload')
  assert.deepEqual(observedOnNotify.at(-1), { id: 'notify-plugin', version: '1.1.0', sourceRaw: userSrc })

  const nextSrc = writeLocalPlugin(join(env.cwd, 'next'), 'notify-plugin', '2.0.0')
  const switched = await env.manager.update('notify-plugin', { source: nextSrc })
  assert.equal(switched.changed, true)
  assert.equal(switched.previousVersion, '1.1.0')
  assert.equal(switched.record.version, '2.0.0')
  assert.equal(switched.record.source.kind, 'local')
  if (switched.record.source.kind === 'local') {
    assert.equal(switched.record.source.path, nextSrc)
  }
  assert.deepEqual(observedOnNotify.at(-1), { id: 'notify-plugin', version: '2.0.0', sourceRaw: nextSrc })

  const otherSrc = writeLocalPlugin(join(env.cwd, 'wrong'), 'other-id', '1.0.0')
  await assertRejectsCode(() => env.manager.update('notify-plugin', { source: otherSrc }), 'plugin_package_id_changed', 409)
  await assertRejectsCode(() => env.manager.update('notify-plugin', { source: 'file:///bad' }), 'validation_error', 400)
})

test('install rejects local source missing explicit manifest (plugin.json or package.json#helmx) and isolates code under installed-plugins', async (t) => {
  const env = makeEnv(t)
  const manifestless = join(env.cwd, 'no-manifest')
  writeFiles(manifestless, { 'index.mjs': PLUGIN_SRC('no-manifest') })
  await assertRejectsCode(() => env.manager.install(manifestless), 'plugin_package_doctor_failed')
  assert.ok(!existsSync(join(env.dataDir, 'installed-plugins', 'no-manifest')))
  assert.ok(!existsSync(join(env.dataDir, 'plugins', 'no-manifest')))
})

test('npm install passes "--" before spec, strips tarball symlinks/dotfiles/node_modules, and runs the doctor once per install/update', async (t) => {
  const scratch = useTempDir(t, 'helmx-npm-tar-')
  const packCalls: string[][] = []
  const rawDir = join(scratch, 'tar-src')
  const pkgDir = join(rawDir, 'package')
  writeFiles(pkgDir, {
    'plugin.json': JSON.stringify({ id: 'tar-plugin', version: '1.0.0', main: 'index.mjs' }),
    'index.mjs': PLUGIN_SRC('tar-plugin', '1.0.0'),
    '.git/config': 'secret',
    'node_modules/junk/x.js': 'junk',
  })
  symlinkSync('/etc/passwd', join(pkgDir, 'evil-link'))

  const runner: PackageRunner = async (cmd, args, opts) => {
    if (cmd === 'npm' && args[0] === 'pack') {
      packCalls.push(args)
      const destIdx = args.indexOf('--pack-destination')
      const destDir = destIdx >= 0 ? args[destIdx + 1]! : opts.cwd
      writeFileSync(join(destDir, 'tar-plugin-1.0.0.tgz'), 'fake-tgz')
      return { code: 0, stdout: 'tar-plugin-1.0.0.tgz\n', stderr: '' }
    }
    if (cmd === 'tar') {
      const targetExtract = args[args.indexOf('-C') + 1]!
      cpSync(rawDir, targetExtract, { recursive: true, verbatimSymlinks: true })
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  const env = makeEnv(t, runner)
  let doctorCalls = 0
  const origDoctor = env.host.createDoctorHost.bind(env.host)
  env.host.createDoctorHost = (dir) => {
    doctorCalls += 1
    return origDoctor(dir)
  }
  const installed = await env.manager.install('npm:tar-plugin@^1.0.0')
  assert.equal(installed.record.pluginId, 'tar-plugin')
  assert.equal(doctorCalls, 1, 'install must run the doctor only once')
  const packArgs = packCalls[0]!
  const sepIdx = packArgs.indexOf('--')
  assert.ok(sepIdx >= 0 && packArgs[sepIdx + 1] === 'tar-plugin@^1.0.0', 'npm pack must pass -- before spec')
  const managed = join(env.dataDir, 'installed-plugins', 'tar-plugin')
  assert.equal(existsSync(join(managed, 'evil-link')), false, 'symlink in npm tarball must be stripped')
  assert.equal(existsSync(join(managed, '.git')), false, '.git in npm tarball must be stripped')
  assert.equal(existsSync(join(managed, 'node_modules')), false, 'node_modules in npm tarball must be stripped')

  doctorCalls = 0
  const src = writeLocalPlugin(env.cwd, 'tar-plugin', '1.1.0')
  await env.manager.update('tar-plugin', { source: src })
  assert.equal(doctorCalls, 1, 'update must run the doctor only once')
})

test('local reinstall rolls back when store.save fails; corrupt package.json rejects with plugin_manifest_invalid; update errors label update stage', async (t) => {
  const env = makeEnv(t)
  const src = writeLocalPlugin(env.cwd, 'reinstall-rb', '1.0.0')
  await env.manager.install(src, { enable: true })
  writeLocalPlugin(env.cwd, 'reinstall-rb', '2.0.0')
  env.store.failNextSave = true
  const err = (await assertRejectsCode(() => env.manager.install(src), 'plugin_package_update_failed', 500)) as HelmxError
  assert.equal((err.details as { rolledBack?: boolean }).rolledBack, true, 'store.save failure during local reinstall must roll back')
  assert.equal(readPluginVersionFromDir(join(env.dataDir, 'installed-plugins', 'reinstall-rb')), '1.0.0')

  const badPkgSrc = writeLocalPlugin(env.cwd, 'bad-pkg-json', '1.0.0')
  writeFileSync(join(badPkgSrc, 'package.json'), '{not-json')
  await assertRejectsCode(() => env.manager.install(badPkgSrc), 'plugin_manifest_invalid', 500)

  const envFailUpdate = makeEnv(
    t,
    gitCloneRunner((repo) => {
      writeFiles(repo, {
        'plugin.json': JSON.stringify({ id: 'git-stage-test', version: '1.0.0', main: 'index.mjs' }),
        'index.mjs': PLUGIN_SRC('git-stage-test', '1.0.0'),
      })
    }),
  )
  await envFailUpdate.manager.install('git:github.com/u/r')
  const failingMgr = envFailUpdate.makeManager({ runner: FAIL_RUNNER })
  await assertRejectsCode(() => failingMgr.update('git-stage-test'), 'plugin_package_update_failed', 500)
})

test('store: assertSourceShape rejects non-string fields, delete throws config_corrupt on corrupt record, load clears mirror when undefined', async (t) => {
  const dataDir = useTempDir(t, 'helmx-pkg-store-hard-')
  const cfgPort = createJsonConfigPort(dataDir)
  const cfgPath = join(dataDir, 'config.json')
  const sampleRecord = (id: string, source: Record<string, unknown>) => ({
    id: `plugpkg-${id}`,
    pluginId: id,
    source,
    installPath: `/data/installed-plugins/${id}`,
    version: '1.0.0',
    installedAt: 1,
    updatedAt: 1,
  })
  writeJson(cfgPath, { pluginPackages: { 'p-bad-raw': sampleRecord('p-bad-raw', { kind: 'npm', raw: 12345, spec: 'foo' }) } })
  await assertRejectsCode(() => new PluginPackageManagerStore(cfgPort).load(), 'config_corrupt', 500)

  writeJson(cfgPath, { pluginPackages: { 'p-corrupt': 'not-an-object' } })
  const store2 = new PluginPackageManagerStore(cfgPort)
  await assertRejectsCode(() => store2.delete('p-corrupt'), 'config_corrupt', 500)

  writeJson(cfgPath, { pluginPackages: { 'p-ok': sampleRecord('p-ok', { kind: 'local', raw: '/x', path: '/x' }) } })
  await store2.load()
  assert.equal(store2.listRecords().length, 1)
  writeJson(cfgPath, {})
  await store2.load()
  assert.equal(store2.listRecords().length, 0, 'load() must clear mirror when pluginPackages is undefined')
})

test('A3-2: update and same-source reinstall preserve staging backup and report backupPath when rollback rename fails', async (t) => {
  const backupCases = [
    {
      id: 'swap-fail-up',
      failReload: false,
      reinstall: false,
      shouldFailRename: (oldPath: string, newPath: string) =>
        !oldPath.endsWith('swap-fail-up') && newPath.endsWith('swap-fail-up'),
      errMsg: 'simulated EACCES during swap/restore',
    },
    {
      id: 'commit-fail-up',
      failReload: true,
      reinstall: false,
      shouldFailRename: (oldPath: string, newPath: string) =>
        oldPath.endsWith('backup') && newPath.endsWith('commit-fail-up'),
      errMsg: 'simulated EBUSY restoring backup',
    },
    {
      id: 'reinstall-backup',
      failReload: false,
      reinstall: true,
      shouldFailRename: (oldPath: string, newPath: string) =>
        !oldPath.endsWith('reinstall-backup') && newPath.endsWith('reinstall-backup'),
      errMsg: 'simulated swap/restore failure in reinstall',
    },
  ] as const

  for (const tc of backupCases) {
    const env = makeEnv(t)
    const src = writeLocalPlugin(env.cwd, tc.id, '1.0.0')
    await env.manager.install(src)
    writeLocalPlugin(env.cwd, tc.id, '2.0.0')
    if (tc.failReload) {
      env.reloadInstalledPlugin.fn = async (pluginId) => {
        throw new HelmxError('plugin_reload_failed_simulated', 'simulated reload error', 500, { pluginId })
      }
    }
    const mgr = env.makeManager({
      rename: async (oldPath, newPath) => {
        if (tc.shouldFailRename(oldPath, newPath)) throw new Error(tc.errMsg)
        return fsRename(oldPath, newPath)
      },
    })
    const action = () => (tc.reinstall ? mgr.install(src) : mgr.update(tc.id))
    const err = (await assertRejectsCode(action, 'plugin_package_update_failed', 500)) as HelmxError
    const details = err.details as { rolledBack?: boolean; backupPath?: string } | undefined
    if (tc.failReload) assert.equal(details?.rolledBack, false)
    const backupPath = details?.backupPath
    assert.ok(typeof backupPath === 'string' && backupPath.length > 0, `${tc.id}: details.backupPath must be populated`)
    assert.ok(err.message.includes(backupPath), `${tc.id}: error message must include backupPath`)
    assert.ok(existsSync(backupPath), `${tc.id}: staging backup must be preserved`)
    if (!tc.reinstall) assert.equal(readPluginVersionFromDir(backupPath), '1.0.0')
  }

  // Control: when swap fails (payload -> target) and restore (backup -> target) succeeds, staging IS cleaned up.
  const env = makeEnv(t)
  const src = writeLocalPlugin(env.cwd, 'restore-ok-clean', '1.0.0')
  await env.manager.install(src)
  writeLocalPlugin(env.cwd, 'restore-ok-clean', '2.0.0')
  const mgr = env.makeManager({
    rename: async (oldPath, newPath) => {
      if (oldPath.endsWith('payload') && newPath.endsWith('restore-ok-clean')) {
        throw new Error('simulated payload rename failure')
      }
      return fsRename(oldPath, newPath)
    },
  })
  await assert.rejects(() => mgr.update('restore-ok-clean'), /simulated payload rename failure/)
  const staging = join(env.dataDir, 'installed-plugins', '.staging')
  assert.ok(!existsSync(staging) || readdirSync(staging).length === 0, 'staging must be cleaned once backup was restored')
  assert.equal(readPluginVersionFromDir(join(env.dataDir, 'installed-plugins', 'restore-ok-clean')), '1.0.0')
})
