import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { rename as fsRename } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { useTempDir } from '@helmx/test-kit/node'
import { createPackageRunner, createPluginManagement, parsePluginSource, PluginPackageManagerStore, tailLines, type PackageRunner } from '../src/index.js'
import { createJsonConfigPort, FAIL_RUNNER, gitCloneRunner, makeManagementEnv, makeRecordingRunner, stubSummaryOf, type ManagementTestEnv } from './helpers/management-host-stub.js'
import { assertRejectsHelmx, assertThrowsHelmx, PLUGIN_SRC, readJson, readPluginVersionFromDir, writeFiles, writeJson, writeLocalPlugin } from './helpers/plugin-fixtures.js'

const installedDir = (env: ManagementTestEnv, id: string) => join(env.dataDir, 'installed-plugins', id)
const assertStagingClean = (env: ManagementTestEnv) => {
  const staging = join(env.dataDir, 'installed-plugins', '.staging')
  assert.ok(!existsSync(staging) || readdirSync(staging).length === 0)
}

test('parsePluginSource: npm, git (shorthand/SCP/https/@ref/#subdir/strict), local & Windows paths, and tailLines', () => {
  const npm = parsePluginSource('npm:helmx-plugin-foo@^1.2.0', '/wd')
  assert.ok(npm.kind === 'npm' && npm.spec === 'helmx-plugin-foo@^1.2.0' && npm.raw === 'npm:helmx-plugin-foo@^1.2.0')
  const bare = parsePluginSource('npm:@scope/pkg', '/wd')
  assert.ok(bare.kind === 'npm' && bare.spec === '@scope/pkg')
  for (const bad of [
    'npm:', 'npm: ', 'npm:-evil', 'npm:--registry=https://evil.example', 'npm:file:./pkg', 'npm:pkg@file:/etc/passwd',
    'npm:https://evil.example/pkg.tgz', 'npm:../escape', 'npm:./local', 'npm:/abs/path', 'npm:a/b/c', 'npm:@scope/a/b',
    'npm:foo\tbar', 'npm:builtin:evil', 'npm:core:evil', 'builtin:mentions', 'builtin%3Amentions', 'core:conversations',
    'core%3Aconversations', 'core%3aconversations', '', '  ', 'file:///tmp/x', 'http://github.com/u/r',
    'git+https://x.example/r', 'ftp://x/r', 'my-unknown-proto:foo', 'bare-name',
    'git:', 'git:repo@', 'git:repo#', 'git:repo#sub#more', 'git:repo#../escape', 'https://',
    'https://github.com/user/repo#sub#more#extra', 'https://github.com/user/repo@v1#v2',
    'https://github.com/user/repo/../../evil', 'git:repo@ref#sub#x',
    'git:../evil', 'git:..\\..\\evil', 'git:repo/../../evil', 'git:/abs/path', 'git:C:\\repo', 'git:\\\\srv\\share',
    'git:http://plain.example/r', 'git:file:///tmp/r', 'git:ssh://git@host:22/path', 'git:repo with space',
    'git:local-dir', 'git:./relative', 'C:', 'unknownproto:x',
  ]) assertThrowsHelmx(() => parsePluginSource(bad, resolve('/wd')), undefined, 400, undefined, bad)

  for (const tc of [
    { raw: 'git:github.com/user/repo@v1', repo: 'github.com/user/repo', ref: 'v1' },
    { raw: 'git:git@github.com:user/repo.git', repo: 'git@github.com:user/repo.git' },
    { raw: 'https://github.com/user/repo.git', repo: 'https://github.com/user/repo.git' },
    { raw: 'https://github.com/user/repo.git#v2.0.0', ref: 'v2.0.0', subdirectory: undefined },
    { raw: 'https://github.com/user/monorepo#packages/foo', ref: undefined, subdirectory: 'packages/foo' },
    { raw: 'https://github.com/user/monorepo#v1#packages/foo', ref: 'v1', subdirectory: 'packages/foo' },
    { raw: 'git:github.com/user/repo@main#sub/dir', repo: 'github.com/user/repo', ref: 'main', subdirectory: 'sub/dir' },
    { raw: 'https://github.com/user/repo@v1#packages/foo', ref: 'v1', subdirectory: 'packages/foo' },
    { raw: 'git:https://github.com/user/repo.git' },
    { raw: 'git:github.com/user/repo' },
  ]) {
    const p = parsePluginSource(tc.raw, '/wd')
    assert.equal(p.kind, 'git', tc.raw)
    if (p.kind !== 'git') continue
    if (tc.repo !== undefined) assert.equal(p.repo, tc.repo, tc.raw)
    if ('ref' in tc) assert.equal(p.ref, tc.ref, tc.raw)
    if ('subdirectory' in tc) assert.equal(p.subdirectory, tc.subdirectory, tc.raw)
  }

  for (const [raw, cwd, expected] of [
    [resolve('/abs/plugins/foo'), resolve('/wd'), resolve('/abs/plugins/foo')],
    ['./packages/foo', resolve('/wd'), resolve('/wd/packages/foo')],
    ['../foo', resolve('/wd/sub'), resolve('/wd/foo')],
  ] as const) {
    const p = parsePluginSource(raw, cwd)
    assert.ok(p.kind === 'local' && p.path === expected, raw)
  }
  for (const win of ['C:\\Users\\me\\my-plugin', 'C:/Users/me/my-plugin', '\\\\server\\share\\my-plugin']) {
    const p = parsePluginSource(win, resolve('/wd'))
    assert.ok(p.kind === 'local' && p.raw === win && p.path.length > 0, win)
  }
  assert.equal(tailLines('a\nb\nc\nd', 2), 'c\nd')
  assert.equal(tailLines('  only-one  \n', 40), 'only-one')
})

test('createPluginManagement, local install/remove copy & purge semantics, and missing/corrupt/escape install rejections', async (t) => {
  const env = makeManagementEnv(t)
  await assertRejectsHelmx(() => env.manager.install('C:\\Users\\me\\definitely-missing-plugin', {}), 'plugin_package_install_failed', 404, /Hub host/)
  assertStagingClean(env)
  assert.equal(env.registered.size, 0)
  if (existsSync(join(env.dataDir, 'config.json'))) assert.equal(Object.keys(readJson<{ pluginPackages?: Record<string, unknown> }>(join(env.dataDir, 'config.json')).pluginPackages ?? {}).length, 0)

  // createPluginManagement factory
  const open = () => createPluginManagement({ dataDir: env.dataDir, cwd: env.cwd, config: createJsonConfigPort(env.dataDir), host: env.host })
  const factoryMgr = open()
  await factoryMgr.load()
  assert.deepEqual(factoryMgr.listRecords(), [])
  const facInst = await factoryMgr.install(writeLocalPlugin(env.cwd, 'factory-demo', '1.2.3'), { enable: true })
  assert.equal(facInst.record.pluginId, 'factory-demo')
  assert.equal(factoryMgr.getRecord('factory-demo')?.version, '1.2.3')
  assert.equal(factoryMgr.listRecords().length, 1)
  const reloaded = open()
  await reloaded.load()
  assert.equal(reloaded.getRecord('factory-demo')?.id, facInst.record.id)
  await reloaded.remove('factory-demo')
  assert.equal(reloaded.getRecord('factory-demo'), undefined)
  assert.deepEqual(reloaded.listRecords(), [])

  // local copy (non-symlink) + remove purge order + user source intact
  const userSrc = writeLocalPlugin(useTempDir(t, 'helmx-pkg-usersrc-'), 'demo-local')
  writeFileSync(join(userSrc, 'user-notes.md'), 'user-owned file')
  const localRes = await env.manager.install(userSrc, { enable: true })
  assert.equal(localRes.record.pluginId, 'demo-local')
  assert.equal(localRes.record.source.kind, 'local')
  assert.equal(localRes.summary.enabled, true)
  assert.equal(localRes.summary.managed?.installId, localRes.record.id)
  const managed = installedDir(env, 'demo-local')
  assert.ok(existsSync(join(managed, 'index.mjs')))
  assert.ok(readJson<{ pluginPackages: Record<string, unknown> }>(join(env.dataDir, 'config.json')).pluginPackages['demo-local'])
  const removed = await env.manager.remove('demo-local')
  assert.equal(removed.pluginId, 'demo-local')
  assert.equal(removed.wasEnabled, true)
  const removeAt = env.hostCalls.indexOf('remove:demo-local')
  assert.ok(removeAt >= 0 && env.hostCalls.indexOf('purge:demo-local') > removeAt)
  assert.ok(!existsSync(managed) && existsSync(join(userSrc, 'index.mjs')) && existsSync(join(userSrc, 'user-notes.md')))
  assert.equal(readJson<{ pluginPackages?: Record<string, unknown> }>(join(env.dataDir, 'config.json')).pluginPackages?.['demo-local'], undefined)

  // staging fail, doctor fail, missing manifest, self-install inside managed tree
  const failEnv = makeManagementEnv(t, { runner: FAIL_RUNNER })
  await assertRejectsHelmx(() => failEnv.manager.install('git:github.com/user/broken-repo'))
  assertStagingClean(failEnv)
  assert.ok(!existsSync(installedDir(failEnv, 'broken-repo')))

  const badDir = join(useTempDir(t, 'helmx-pkg-bad-'), 'bad-plugin')
  writeFiles(badDir, { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'bad-plugin', main: 'index.ts' }), 'index.ts': 'export default { id: "bad-plugin", definePlugin() { throw new Error("boom") } }\n' })
  await assertRejectsHelmx(() => env.manager.install(badDir), 'plugin_package_doctor_failed')
  assert.ok(!existsSync(installedDir(env, 'bad-plugin')))
  assertStagingClean(env)

  const manifestless = join(env.cwd, 'no-manifest')
  writeFiles(manifestless, { 'index.mjs': PLUGIN_SRC('no-manifest') })
  await assertRejectsHelmx(() => env.manager.install(manifestless), 'plugin_package_doctor_failed')
  assert.ok(!existsSync(installedDir(env, 'no-manifest')) && !existsSync(join(env.dataDir, 'plugins', 'no-manifest')))

  const inside = writeLocalPlugin(join(env.dataDir, 'installed-plugins'), 'inside-plugin')
  await assertRejectsHelmx(() => env.manager.install(inside), undefined, 400)
})

test('incompatible SDK blocks install, reinstall and update before dependency installation, import and directory swap', async t => {
  const { runner, calls } = makeRecordingRunner()
  const env = makeManagementEnv(t, { runner })
  const id = 'sdk-demo'
  const src = writeLocalPlugin(env.cwd, id)
  const marker = join(env.dataDir, 'entry-ran')
  const incompatible = () => writeFiles(src, {
    'plugin.json': JSON.stringify({ id, main: 'index.mjs', sdk: { min: 2, max: 3 } }),
    'package.json': JSON.stringify({ dependencies: { dep: '1.0.0' } }),
    'index.mjs': `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'ran')\n${PLUGIN_SRC(id, '2.0.0')}`,
  })
  incompatible()
  await assertRejectsHelmx(env.manager.install(src, { enable: true }), 'plugin_sdk_incompatible', 422)
  assert.equal(existsSync(installedDir(env, id)), false)
  assert.deepEqual(env.hostCalls, [])
  assert.deepEqual(calls, [])
  writeLocalPlugin(env.cwd, id)
  writeJson(join(src, 'package.json'), {})
  const { record } = await env.manager.install(src, { enable: true })
  env.hostCalls.length = 0
  incompatible()
  await assertRejectsHelmx(env.manager.install(src), 'plugin_sdk_incompatible', 422)
  await assertRejectsHelmx(env.manager.update(id), 'plugin_sdk_incompatible', 422)
  assert.deepEqual(env.manager.getRecord(id), record)
  assert.equal(readFileSync(join(record.installPath, 'index.mjs'), 'utf8'), PLUGIN_SRC(id))
  assert.equal(env.registered.get(id)?.enabled, true)
  assert.deepEqual(env.hostCalls, [`assert-safe:${id}`])
  assert.deepEqual(calls, [])
  assert.equal(existsSync(marker), false)
  assertStagingClean(env)
})

test('git ref/subdir install, staging runtime deps, update resync/409/guards, and purge-fail retryable remove', async (t) => {
  const gitEnv = makeManagementEnv(t, {
    runner: gitCloneRunner((repo) => {
      writeFiles(join(repo, 'packages', 'inner-plugin'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'git-plugin', version: '1.0.0', main: 'index.mjs' }), 'index.mjs': PLUGIN_SRC('git-plugin', '1.0.0'), 'node_modules/junk/x.js': 'junk' })
      writeFiles(join(repo, '.git'), { HEAD: 'ref: refs/heads/main' })
    }),
  })
  const gitRes = await gitEnv.manager.install('git:github.com/user/mono@main#packages/inner-plugin')
  assert.ok(gitRes.record.pluginId === 'git-plugin' && gitRes.record.source.kind === 'git' && gitRes.record.source.repo === 'github.com/user/mono' && gitRes.record.source.ref === 'main' && gitRes.record.source.subdirectory === 'packages/inner-plugin')
  const gitManaged = installedDir(gitEnv, 'git-plugin')
  assert.ok(existsSync(join(gitManaged, 'index.mjs')) && !existsSync(join(gitManaged, 'node_modules')) && !existsSync(join(gitManaged, '.git')))

  const depsInstalled: string[] = []
  const depsEnv = makeManagementEnv(t, {
    runner: async (cmd, args, opts) => {
      if (cmd === 'npm' && args[0] === 'install') { depsInstalled.push(opts.cwd); mkdirSync(join(opts.cwd, 'node_modules'), { recursive: true }) }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const depsSrc = writeLocalPlugin(useTempDir(t, 'helmx-pkg-deps-'), 'deps-plugin', '0.1.0')
  writeJson(join(depsSrc, 'package.json'), { name: 'deps-plugin', version: '0.1.0', main: 'index.mjs', dependencies: { leftpad: '^1.0.0' } })
  assert.equal((await depsEnv.manager.install(depsSrc)).record.pluginId, 'deps-plugin')
  assert.ok(depsInstalled.length === 1 && depsInstalled[0]!.includes('.staging') && !existsSync(join(depsSrc, 'node_modules')) && existsSync(join(installedDir(depsEnv, 'deps-plugin'), 'node_modules')))

  const env = makeManagementEnv(t)
  for (const [op, id, code, status] of [
    ['update', 'never-installed', undefined, 404], ['remove', 'builtin:mentions', 'plugin_locked', 403],
    ['remove', 'core:conversations', 'plugin_locked', 403], ['update', 'builtin:mentions', 'unknown_plugin_package', 404],
    ['update', 'core:conversations', 'unknown_plugin_package', 404], ['remove', 'hand-placed', undefined, 404],
  ] as const) {
    await assertRejectsHelmx(() => (op === 'remove' ? env.manager.remove(id) : env.manager.update(id)), code, status)
  }

  const upSrc = writeLocalPlugin(env.cwd, 'up-plugin', '1.0.0')
  assert.equal((await env.manager.install(upSrc)).record.version, '1.0.0')
  writeLocalPlugin(env.cwd, 'up-plugin', '2.0.0')
  const updated = await env.manager.update('up-plugin')
  assert.ok(updated.record.version === '2.0.0' && updated.previousVersion === '1.0.0' && updated.changed === true)
  assert.equal(readPluginVersionFromDir(installedDir(env, 'up-plugin')), '2.0.0')

  const busySrc = writeLocalPlugin(env.cwd, 'busy-plugin', '1.0.0')
  await env.manager.install(busySrc)
  const busyManaged = installedDir(env, 'busy-plugin')
  const manifestBefore = readFileSync(join(busyManaged, 'plugin.json'), 'utf8')
  writeJson(join(busySrc, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'busy-plugin', version: '2.0.0', main: 'index.mjs' })
  env.updateBlockedIds.add('busy-plugin')
  await assertRejectsHelmx(() => env.manager.update('busy-plugin'), undefined, 409)
  assert.ok(env.hostCalls.includes('assert-safe:busy-plugin') && !env.hostCalls.includes('update:busy-plugin'))
  assert.equal(readFileSync(join(busyManaged, 'plugin.json'), 'utf8'), manifestBefore)
  env.updateBlockedIds.delete('busy-plugin')
  assert.equal((await env.manager.update('busy-plugin')).record.version, '2.0.0')

  await env.manager.install(writeLocalPlugin(env.cwd, 'purge-fail-plugin'))
  const purgeManaged = installedDir(env, 'purge-fail-plugin')
  env.purgeFailIds.add('purge-fail-plugin')
  await assertRejectsHelmx(() => env.manager.remove('purge-fail-plugin'), 'store_flush_failed_simulated')
  assert.ok(existsSync(purgeManaged) && env.store.getRecord('purge-fail-plugin') && !env.registered.has('purge-fail-plugin'))
  env.purgeFailIds.delete('purge-fail-plugin')
  const retried = await env.manager.remove('purge-fail-plugin')
  assert.ok(retried.pluginId === 'purge-fail-plugin' && retried.wasEnabled === false && !existsSync(purgeManaged) && !env.store.getRecord('purge-fail-plugin'))
})

test('install & update rollback contracts: register fail, restore reload fail/success, save+deregister fail, concurrent race', async (t) => {
  const env1 = makeManagementEnv(t)
  const src1 = writeLocalPlugin(env1.cwd, 'rollback-plugin')
  env1.registerFailIds.add('rollback-plugin')
  const err1 = await assertRejectsHelmx(() => env1.manager.install(src1), 'plugin_package_install_failed')
  assert.equal((err1.details as { rolledBack?: boolean } | undefined)?.rolledBack, true)
  assert.ok(!existsSync(installedDir(env1, 'rollback-plugin')) && !env1.registered.has('rollback-plugin') && !env1.store.getRecord('rollback-plugin'))
  env1.registerFailIds.delete('rollback-plugin')
  assert.equal((await env1.manager.install(src1)).record.pluginId, 'rollback-plugin')

  const env2 = makeManagementEnv(t)
  let calls2 = 0
  env2.reloadInstalledPlugin.fn = async (id) => { calls2 += 1; throw new HelmxError('plugin_reload_failed_simulated', `simulated reload failed #${calls2}`, 500, { pluginId: id }) }
  await env2.manager.install(writeLocalPlugin(env2.cwd, 'honest-rollback', '1.0.0'))
  writeLocalPlugin(env2.cwd, 'honest-rollback', '2.0.0')
  const err2 = await assertRejectsHelmx(() => env2.manager.update('honest-rollback'), 'plugin_package_update_failed', 500, /previous directory restored, but reloading the previous plugin instance failed/)
  assert.ok((err2.details as { rolledBack?: boolean }).rolledBack === false && calls2 === 2 && readPluginVersionFromDir(installedDir(env2, 'honest-rollback')) === '1.0.0')

  const env3 = makeManagementEnv(t)
  const origReload3 = env3.reloadInstalledPlugin.fn
  let calls3 = 0
  env3.reloadInstalledPlugin.fn = async (id) => { calls3 += 1; if (calls3 === 1) throw new HelmxError('plugin_reload_failed_simulated', 'commit reload failed', 500, { pluginId: id }); return origReload3(id) }
  await env3.manager.install(writeLocalPlugin(env3.cwd, 'ok-rollback', '1.0.0'))
  writeLocalPlugin(env3.cwd, 'ok-rollback', '2.0.0')
  const err3 = await assertRejectsHelmx(() => env3.manager.update('ok-rollback'), 'plugin_package_update_failed', 500, /rolled back to previous directory and instance/)
  assert.ok((err3.details as { rolledBack?: boolean }).rolledBack === true && calls3 === 2)

  const env4 = makeManagementEnv(t)
  env4.host.unregister = async () => { throw new HelmxError('plugin_has_live_tasks', 'simulated live task blocks removal', 409, { pluginId: 'keep-dir' }) }
  env4.store.failNextSave = true
  const err4 = await assertRejectsHelmx(() => env4.manager.install(writeLocalPlugin(env4.cwd, 'keep-dir', '1.0.0'), { enable: true }), 'plugin_package_install_failed', 500, /directory and instance preserved for manual recovery/)
  assert.ok((err4.details as { rolledBack?: boolean }).rolledBack === false && existsSync(join(installedDir(env4, 'keep-dir'), 'index.mjs')) && !env4.store.getRecord('keep-dir'))

  const env5 = makeManagementEnv(t)
  let registerAttempted = false
  env5.host.register = async (def) => { registerAttempted = true; throw new HelmxError('plugin_already_registered', `plugin already registered: ${def.id}`, 409, { pluginId: def.id }) }
  const origList5 = env5.host.list.bind(env5.host)
  env5.host.list = () => { const base = origList5(); return registerAttempted && !base.some((s) => s.id === 'raced-plugin') ? [...base, stubSummaryOf({ id: 'raced-plugin' }, true)] : base }
  const err5 = await assertRejectsHelmx(() => env5.manager.install(writeLocalPlugin(env5.cwd, 'raced-plugin', '1.0.0')), 'plugin_package_install_failed', 500, /same name plugin registered/)
  assert.ok((err5.details as { rolledBack?: boolean }).rolledBack === false && existsSync(join(installedDir(env5, 'raced-plugin'), 'index.mjs')))
})

test('install idempotency, conflict guards (409), enable-failure recovery, and store hardening', async (t) => {
  const env = makeManagementEnv(t)
  const src = writeLocalPlugin(env.cwd, 'dup-plugin', '1.0.0')
  const first = await env.manager.install(src, { enable: false })
  assert.ok(first.summary.enabled === false && first.record.version === '1.0.0')

  writeLocalPlugin(env.cwd, 'dup-plugin', '1.1.0')
  const second = await env.manager.install(src, { enable: false })
  assert.ok(second.record.id === first.record.id && second.record.installedAt === first.record.installedAt && second.record.version === '1.1.0' && second.summary.version === '1.1.0' && second.summary.enabled === false)

  writeLocalPlugin(env.cwd, 'dup-plugin', '1.2.0')
  const aliasLink = join(env.cwd, 'dup-plugin-link')
  symlinkSync(src, aliasLink)
  const third = await env.manager.install(aliasLink)
  assert.ok(third.record.id === first.record.id && third.record.version === '1.2.0' && third.summary.version === '1.2.0' && third.summary.enabled === true)

  await assertRejectsHelmx(() => env.manager.install(writeLocalPlugin(join(env.cwd, 'alt'), 'dup-plugin', '2.0.0')), 'plugin_package_already_installed', 409)
  const manualSrc = writeLocalPlugin(env.cwd, 'manual-plugin', '1.0.0')
  await env.host.register({ id: 'manual-plugin', version: '1.0.0', definePlugin() {} }, { enabled: true })
  await assertRejectsHelmx(() => env.manager.install(manualSrc), 'plugin_package_already_installed', 409)
  const occupied = installedDir(env, 'occupied-plugin')
  writeFiles(occupied, { 'stale.txt': 'residue' })
  await assertRejectsHelmx(() => env.manager.install(writeLocalPlugin(env.cwd, 'occupied-plugin')), 'plugin_package_target_occupied', 409)
  assert.equal(readFileSync(join(occupied, 'stale.txt'), 'utf8'), 'residue')

  const enSrc = writeLocalPlugin(env.cwd, 'enablefail-plugin', '1.0.0')
  env.enableFailIds.add('enablefail-plugin')
  const res = await env.manager.install(enSrc, { enable: true })
  assert.ok(res.summary.enabled === false && res.enableError?.code === 'plugin_enable_failed_simulated')
  const reloaded = new PluginPackageManagerStore(createJsonConfigPort(env.dataDir))
  await reloaded.load()
  assert.equal(reloaded.getRecord('enablefail-plugin')?.source.kind, 'local')
  env.enableFailIds.delete('enablefail-plugin')
  writeLocalPlugin(env.cwd, 'enablefail-plugin', '1.1.0')
  const recovered = await env.manager.install(enSrc)
  assert.ok(recovered.record.version === '1.1.0' && recovered.summary.enabled === true && recovered.enableError === undefined)
  await assertRejectsHelmx(() => env.manager.install(writeLocalPlugin(join(env.cwd, 'other'), 'enablefail-plugin', '2.0.0')), 'plugin_package_already_installed', 409)

  // Store hardening
  const storeDir = useTempDir(t, 'helmx-pkg-store-')
  const cfgPort = createJsonConfigPort(storeDir)
  const cfgPath = join(storeDir, 'config.json')
  const rec = (id: string, source: Record<string, unknown>) => ({ id: `plugpkg-${id}`, pluginId: id, source, installPath: `/data/installed-plugins/${id}`, version: '1.0.0', installedAt: 1, updatedAt: 1 })
  writeJson(cfgPath, { pluginPackages: 'not-an-object' })
  await assertRejectsHelmx(() => new PluginPackageManagerStore(cfgPort).load(), 'config_corrupt')
  writeJson(cfgPath, { pluginPackages: { 'p-bad-raw': rec('p-bad-raw', { kind: 'npm', raw: 12345, spec: 'foo' }) } })
  await assertRejectsHelmx(() => new PluginPackageManagerStore(cfgPort).load(), 'config_corrupt', 500)
  writeJson(cfgPath, { pluginPackages: { 'p-corrupt': 'not-an-object' } })
  const store = new PluginPackageManagerStore(cfgPort)
  await assertRejectsHelmx(() => store.delete('p-corrupt'), 'config_corrupt', 500)
  rmSync(cfgPath)
  writeJson(cfgPath, { pluginPackages: { 'p-1': rec('p-1', { kind: 'local', raw: '/x', path: '/x' }) } })
  await store.load()
  assert.equal(store.getRecord('p-1')?.id, 'plugpkg-p-1')
  assert.equal((await store.save({ pluginId: 'p-1', source: { kind: 'local', raw: '/x', path: '/x' }, installPath: '/data/installed-plugins/p-1', version: '1.1.0', installedAt: 1, updatedAt: 2 })).id, 'plugpkg-p-1')
  writeJson(cfgPath, {})
  await store.load()
  assert.equal(store.listRecords().length, 0)
})

test('createPackageRunner: resolves npm (Windows-safe), caps output tail, and kills process tree on timeout', async (t) => {
  const workDir = useTempDir(t, 'helmx-pkg-runner-')
  const fakeNpmCli = join(workDir, 'fake-npm-cli.cjs')
  writeFileSync(fakeNpmCli, "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), ignoreScripts: process.env.npm_config_ignore_scripts, pathEnv: process.env.PATH ?? process.env.Path ?? '' }));\n")
  let resolveCalls = 0
  const runner = createPackageRunner(() => { resolveCalls += 1; return { command: process.execPath, args: [fakeNpmCli] } })

  const npmRes = await runner('npm', ['pack', 'demo@1.0.0'], { cwd: workDir, timeoutMs: 10_000 })
  assert.ok(resolveCalls === 1 && npmRes.code === 0 && npmRes.timedOut === false)
  const parsedOut = JSON.parse(npmRes.stdout) as { argv: string[]; ignoreScripts: string; pathEnv: string }
  assert.deepEqual(parsedOut.argv, ['pack', 'demo@1.0.0'])
  assert.equal(parsedOut.ignoreScripts, 'true')
  const norm = (p: string) => (process.platform === 'win32' ? p.replace(/[\\/]+$/, '').toLowerCase() : p.replace(/\/+$/, ''))
  assert.ok(parsedOut.pathEnv.split(process.platform === 'win32' ? ';' : ':').map(norm).includes(norm(dirname(process.execPath))))

  const noisyRes = await runner(process.execPath, ['-e', "process.stdout.write('X'.repeat(5000) + 'END_OUT'); process.stderr.write('Y'.repeat(5000) + 'END_ERR');"], { cwd: workDir, timeoutMs: 10_000, maxOutputChars: 48 })
  assert.ok(resolveCalls === 1 && noisyRes.code === 0 && noisyRes.stdoutTruncated && noisyRes.stderrTruncated && noisyRes.stdout.length === 48 && noisyRes.stderr.length === 48 && noisyRes.stdout.endsWith('END_OUT') && noisyRes.stderr.endsWith('END_ERR'))

  if (process.platform !== 'win32') {
    const grandPidFile = join(workDir, 'grand.pid')
    const hangingCli = join(workDir, 'hang-npm-cli.cjs')
    writeFileSync(hangingCli, `const fs = require('node:fs'), { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(g.pid)); process.stderr.write('HANG_START\\n'); setInterval(() => {}, 1000);\n`)
    const timeoutRunner = createPackageRunner(() => ({ command: process.execPath, args: [hangingCli] }))
    const mgr = makeManagementEnv(t, { runner: timeoutRunner }).makeManager({ runner: timeoutRunner, commandTimeoutMs: 800 })
    const err = await assertRejectsHelmx(() => mgr.install('npm:hanging-plugin'), 'plugin_package_install_failed', undefined, /timed out/)
    assert.equal((err.details as { timedOut?: boolean } | undefined)?.timedOut, true)
    const grandPid = Number(existsSync(grandPidFile) ? readFileSync(grandPidFile, 'utf8').trim() : '')
    assert.ok(Number.isInteger(grandPid) && grandPid > 0)
    let alive = true
    for (let i = 0; i < 20 && alive; i += 1) {
      try { process.kill(grandPid, 0); await new Promise((r) => setTimeout(r, 50)) } catch { alive = false }
    }
    assert.equal(alive, false)
  }
})

test('notify after persistence, unchanged noop update, source switch, npm tarball stripping, doctor-once, stage errors, and A3-2 backup', async (t) => {
  const env = makeManagementEnv(t)
  const observed: Array<{ id: string; version?: string; sourceRaw?: string }> = []
  const origNotify = env.host.notifyPluginChanged.bind(env.host)
  env.host.notifyPluginChanged = (id) => { const rec = env.store.getRecord(id); observed.push({ id, version: rec?.version, sourceRaw: rec?.source.raw }); origNotify(id) }
  const userSrc = writeLocalPlugin(env.cwd, 'notify-plugin', '1.0.0')
  assert.equal((await env.manager.install(userSrc, { enable: true })).record.version, '1.0.0')
  assert.deepEqual(observed.at(-1), { id: 'notify-plugin', version: '1.0.0', sourceRaw: userSrc })
  assert.ok(env.hostCalls.includes('notify:notify-plugin'))

  writeLocalPlugin(env.cwd, 'notify-plugin', '1.1.0')
  await env.manager.install(userSrc)
  assert.deepEqual(observed.at(-1), { id: 'notify-plugin', version: '1.1.0', sourceRaw: userSrc })

  const callsBefore = env.hostCalls.length, notifyBefore = observed.length, recBefore = env.store.getRecord('notify-plugin')!
  const noop = await env.manager.update('notify-plugin')
  assert.ok(noop.changed === false && noop.previousVersion === '1.1.0' && noop.record.updatedAt === recBefore.updatedAt && !env.hostCalls.slice(callsBefore).includes('update:notify-plugin') && observed.length === notifyBefore)

  writeFileSync(join(userSrc, 'index.mjs'), `${PLUGIN_SRC('notify-plugin', '1.1.0')}\n// code edited\n`)
  assert.equal((await env.manager.update('notify-plugin')).changed, true)
  assert.ok(env.hostCalls.slice(callsBefore).includes('update:notify-plugin'))
  assert.deepEqual(observed.at(-1), { id: 'notify-plugin', version: '1.1.0', sourceRaw: userSrc })

  const nextSrc = writeLocalPlugin(join(env.cwd, 'next'), 'notify-plugin', '2.0.0')
  const switched = await env.manager.update('notify-plugin', { source: nextSrc })
  assert.ok(switched.changed && switched.previousVersion === '1.1.0' && switched.record.version === '2.0.0' && switched.record.source.kind === 'local' && switched.record.source.path === nextSrc)
  assert.deepEqual(observed.at(-1), { id: 'notify-plugin', version: '2.0.0', sourceRaw: nextSrc })
  await assertRejectsHelmx(() => env.manager.update('notify-plugin', { source: writeLocalPlugin(join(env.cwd, 'wrong'), 'other-id', '1.0.0') }), 'plugin_package_id_changed', 409)
  await assertRejectsHelmx(() => env.manager.update('notify-plugin', { source: 'file:///bad' }), 'validation_error', 400)

  // npm pack "--", tarball stripping, doctor runs once per install/update
  const rawDir = join(useTempDir(t, 'helmx-npm-tar-'), 'tar-src')
  const packCalls: string[][] = []
  writeFiles(join(rawDir, 'package'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'tar-plugin', version: '1.0.0', main: 'index.mjs' }), 'index.mjs': PLUGIN_SRC('tar-plugin', '1.0.0'), '.git/config': 'secret', 'node_modules/junk/x.js': 'junk' })
  symlinkSync('/etc/passwd', join(rawDir, 'package', 'evil-link'))
  const tarEnv = makeManagementEnv(t, {
    runner: async (cmd, args, opts) => {
      if (cmd === 'npm' && args[0] === 'pack') {
        packCalls.push(args)
        const destDir = args.includes('--pack-destination') ? args[args.indexOf('--pack-destination') + 1]! : opts.cwd
        writeFileSync(join(destDir, 'tar-plugin-1.0.0.tgz'), 'fake-tgz')
        return { code: 0, stdout: 'tar-plugin-1.0.0.tgz\n', stderr: '' }
      }
      if (cmd === 'tar') cpSync(rawDir, args[args.indexOf('-C') + 1]!, { recursive: true, verbatimSymlinks: true })
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  let doctorCalls = 0
  const origDoctor = tarEnv.host.createDoctorHost.bind(tarEnv.host)
  tarEnv.host.createDoctorHost = (dir) => { doctorCalls += 1; return origDoctor(dir) }
  assert.equal((await tarEnv.manager.install('npm:tar-plugin@^1.0.0')).record.pluginId, 'tar-plugin')
  assert.equal(doctorCalls, 1)
  const sepIdx = packCalls[0]!.indexOf('--')
  assert.ok(sepIdx >= 0 && packCalls[0]![sepIdx + 1] === 'tar-plugin@^1.0.0')
  for (const stripped of ['evil-link', '.git', 'node_modules']) assert.equal(existsSync(join(installedDir(tarEnv, 'tar-plugin'), stripped)), false)
  doctorCalls = 0
  await tarEnv.manager.update('tar-plugin', { source: writeLocalPlugin(tarEnv.cwd, 'tar-plugin', '1.1.0') })
  assert.equal(doctorCalls, 1)

  // local reinstall rollback on save fail, corrupt package.json, git update stage error
  const rbSrc = writeLocalPlugin(env.cwd, 'reinstall-rb', '1.0.0')
  await env.manager.install(rbSrc, { enable: true })
  writeLocalPlugin(env.cwd, 'reinstall-rb', '2.0.0')
  env.store.failNextSave = true
  const rbErr = await assertRejectsHelmx(() => env.manager.install(rbSrc), 'plugin_package_update_failed', 500)
  assert.ok((rbErr.details as { rolledBack?: boolean }).rolledBack === true && readPluginVersionFromDir(installedDir(env, 'reinstall-rb')) === '1.0.0')
  env.store.failNextSave = false
  const badPkgSrc = writeLocalPlugin(env.cwd, 'bad-pkg-json', '1.0.0')
  writeFileSync(join(badPkgSrc, 'package.json'), '{not-json')
  await assertRejectsHelmx(() => env.manager.install(badPkgSrc), 'plugin_manifest_invalid', 500)
  const gitStageEnv = makeManagementEnv(t, { runner: gitCloneRunner((repo) => writeFiles(repo, { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'git-stage-test', version: '1.0.0', main: 'index.mjs' }), 'index.mjs': PLUGIN_SRC('git-stage-test', '1.0.0') })) })
  await gitStageEnv.manager.install('git:github.com/u/r')
  await assertRejectsHelmx(() => gitStageEnv.makeManager({ runner: FAIL_RUNNER }).update('git-stage-test'), 'plugin_package_update_failed', 500)

  // A3-2: backup preservation on rename failure + control case cleans staging
  for (const tc of [
    { id: 'swap-fail-up', failReload: false, reinstall: false, fail: (o: string, n: string) => !o.endsWith('swap-fail-up') && n.endsWith('swap-fail-up'), msg: 'simulated EACCES during swap/restore' },
    { id: 'commit-fail-up', failReload: true, reinstall: false, fail: (o: string, n: string) => o.endsWith('backup') && n.endsWith('commit-fail-up'), msg: 'simulated EBUSY restoring backup' },
    { id: 'reinstall-backup', failReload: false, reinstall: true, fail: (o: string, n: string) => !o.endsWith('reinstall-backup') && n.endsWith('reinstall-backup'), msg: 'simulated swap/restore failure in reinstall' },
  ] as const) {
    const bEnv = makeManagementEnv(t)
    const bSrc = writeLocalPlugin(bEnv.cwd, tc.id, '1.0.0')
    await bEnv.manager.install(bSrc)
    writeLocalPlugin(bEnv.cwd, tc.id, '2.0.0')
    if (tc.failReload) bEnv.reloadInstalledPlugin.fn = async (id) => { throw new HelmxError('plugin_reload_failed_simulated', 'simulated reload error', 500, { pluginId: id }) }
    const mgr = bEnv.makeManager({ rename: async (o, n) => { if (tc.fail(o, n)) throw new Error(tc.msg); return fsRename(o, n) } })
    const err = await assertRejectsHelmx(() => (tc.reinstall ? mgr.install(bSrc) : mgr.update(tc.id)), 'plugin_package_update_failed', 500)
    const details = err.details as { rolledBack?: boolean; backupPath?: string } | undefined
    if (tc.failReload) assert.equal(details?.rolledBack, false)
    assert.ok(typeof details?.backupPath === 'string' && details.backupPath.length > 0 && err.message.includes(details.backupPath) && existsSync(details.backupPath), tc.id)
    if (!tc.reinstall) assert.equal(readPluginVersionFromDir(details.backupPath), '1.0.0')
  }
  const ctrlEnv = makeManagementEnv(t)
  await ctrlEnv.manager.install(writeLocalPlugin(ctrlEnv.cwd, 'restore-ok-clean', '1.0.0'))
  writeLocalPlugin(ctrlEnv.cwd, 'restore-ok-clean', '2.0.0')
  const ctrlMgr = ctrlEnv.makeManager({ rename: async (o, n) => { if (o.endsWith('payload') && n.endsWith('restore-ok-clean')) throw new Error('simulated payload rename failure'); return fsRename(o, n) } })
  await assert.rejects(() => ctrlMgr.update('restore-ok-clean'), /simulated payload rename failure/)
  assertStagingClean(ctrlEnv)
  assert.equal(readPluginVersionFromDir(installedDir(ctrlEnv, 'restore-ok-clean')), '1.0.0')
})
