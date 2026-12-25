import assert from 'node:assert/strict'
import { mkdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import type { KernelRuntime } from '@helmx/kernel'
import { NOTES_PLUGIN_ID, NOTES_PROFILE_ID, type NotesVaultInfo } from '../src/notes/contracts.js'
import { NOTES_SCOPE_CAPABILITY_ID, type NotesScope, type NotesScopeReader } from '../src/notes/scope-contract.js'
import { createNotesScopeReader } from '../src/notes/scope.js'
import {
  createSimulatedRemoteFabricFactory, openNotesFsHost, openNotesTestDir, openNotesTestVault, openSimulatedRemoteKernel,
} from './helpers/notes-test-harness.js'
import { assertRejectsCode } from './helpers/plugin-test-env.js'

function readerFor(kernel: KernelRuntime) {
  const provider = kernel.plugins.consumeCapability<NotesScopeReader>(NOTES_SCOPE_CAPABILITY_ID).find(p => p.pluginId === NOTES_PLUGIN_ID)
  assert.ok(provider)
  return provider.impl
}

const localScope = (vaultPath: string, folder = ''): NotesScope => ({ vault: 'default', folder, nodeId: 'local', vaultPath })

test('check only probes the source and directory, listings do not read note bodies', async t => {
  const root = await openNotesTestDir(t, 'notes-check-', { 'docs/plan.md': 'private' })
  const { fsFor } = await openNotesFsHost(t)
  let scans = 0
  const fsForScope = (rootPath: string) => {
    const fs = fsFor(rootPath)
    fs.readText = async () => assert.fail('unexpected note read')
    fs.listDir = async () => assert.fail('unexpected directory enumeration')
    const scan = fs.scanTree
    fs.scanTree = (...args) => { scans++; return scan(...args) }
    return fs
  }
  const reader = createNotesScopeReader({
    async resolveVaultTarget() { return { id: 'default', nodeId: 'local', vaultDir: root, label: 'Vault', isDefault: true, fs: fsForScope(root) } },
  }, { run: () => assert.fail('unexpected index operation') }, { scopedFs: t => fsForScope(t.rootPath), redact: s => s })
  await reader.check(localScope(root))
  await reader.check(localScope(root, 'docs'))
  assert.equal(scans, 0)
  assert.match(await reader.read(localScope(root), {}), /docs\/plan\.md/)
  assert.equal(scans, 1)
})

test('scope lists current folders and titles, searches visible paths and bodies and reads only the requested Markdown', async t => {
  const h = await openNotesTestVault(t, { files: {
    'root.md': 'root text', 'Team/Log.md': '今天处理了标签匹配。', 'Team/Design/Draft.MD': 'first draft',
    'TeamArchive/Other.md': '标签匹配 outside', 'Team/.private/Hidden.md': '标签匹配 hidden',
    'Team/Node_Modules/Package.md': '标签匹配 ignored', 'Team/assets/Image.md': '标签匹配 asset',
    'Team/vendor/Build.md': '标签匹配 vendor', 'Team/text.txt': '标签匹配 text',
  } })
  const reader = readerFor(h.kernel)
  const scope = localScope(h.vaultDir, 'Team')
  const whole = localScope(h.vaultDir)
  await mkdir(path.join(h.vaultDir, 'Team/empty'))
  const empty = localScope(h.vaultDir, 'Team/empty')
  await reader.check(empty)
  assert.match(await reader.read(empty, {}), /Team\/empty\//)
  assert.match(await reader.read(whole, {}), /root\.md/)
  const list = await reader.read(scope, {})
  assert.match(list, /Team\/empty\//)
  assert.match(list, /Team\/Design\/Draft\.MD\tDraft/)
  assert.doesNotMatch(list, /root|Archive|Hidden|Package|Image|Build|text|今天|first draft/)
  assert.equal(await reader.read(scope, { path: 'Team/Design/Draft.MD' }), 'first draft')
  assert.equal(await reader.read(whole, { path: 'root.md' }), 'root text')
  for (const query of ['Design', 'Draft', 'first draft']) assert.match(await reader.read(scope, { query }), /Team\/Design\/Draft\.MD/)
  const hits = await reader.read(scope, { query: '标签' })
  assert.match(hits, /Team\/Log\.md\tLog\t今天处理了标签匹配/)
  assert.doesNotMatch(hits, /Other|Hidden|Package|Image|Build|text/)
  await h.seedFiles({ 'Team/empty/New.md': '标签匹配 new file' })
  assert.match(await reader.read(scope, {}), /Team\/empty\/New\.md/)
  assert.match(await reader.read(empty, { query: '标签' }), /Team\/empty\/New\.md/)
  await rm(path.join(h.vaultDir, 'Team/empty/New.md'))
  assert.doesNotMatch(await reader.read(scope, { query: '标签' }), /New\.md/)
  await rm(path.join(h.vaultDir, 'Team/empty'), { recursive: true })
  await assertRejectsCode(() => reader.read(empty, {}), 'not_found', 404)
  await assertRejectsCode(() => reader.check(empty), 'not_found', 404)
})

test('path checks reject aliases, ignored entries, traversal and mixed arguments, with literal SQL wildcards', async t => {
  const h = await openNotesTestVault(t, { files: {
    'Docs_%/one.md': 'keyword chosen', 'Docs12/two.md': 'keyword excluded', 'Docs_%Old/three.md': 'keyword excluded',
    'Docs_%/.secret.md': 'private', 'Docs_%/DIST/out.md': 'private', 'Docs_%/other.txt': 'private',
  } })
  const reader = readerFor(h.kernel)
  const scope = localScope(h.vaultDir, 'Docs_%')
  if (process.platform === 'linux') await h.seedFiles({ 'docs_%/case.md': 'keyword excluded' })
  await h.invoke('index')
  const hits = await reader.read(scope, { query: 'keyword' })
  assert.match(hits, /chosen/)
  assert.doesNotMatch(hits, /excluded/)
  for (const folder of ['/', ' ', 'Docs_%/', 'Docs_%/..', 'Docs_%/.hidden', 'Docs_%/DIST', 'assets', 'Docs*', 'Docs?']) {
    await assertRejectsCode(() => reader.check({ ...scope, folder }), 'validation_error', 400)
  }
  for (const path of ['', '/one.md', 'one.md', 'Docs12/two.md', 'Docs_%Old/three.md', 'docs_%/case.md', 'Docs_%/../Docs12/two.md',
    'Docs_%/.secret.md', 'Docs_%/DIST/out.md', 'Docs_%/other.txt', 'Docs_%/one*.md', 'Docs_%/a\\b.md']) {
    await assertRejectsCode(() => reader.read(scope, { path }), 'notes_path_escape', 403)
  }
  for (const options of [{ query: 'one', path: 'Docs_%/one.md' }, { query: ' ' }, { query: '""' }, { query: '\0' }]) {
    await assertRejectsCode(() => reader.read(scope, options), 'validation_error', 400)
  }
  await assert.rejects(reader.read(scope, { signal: AbortSignal.abort() }))
  await assert.rejects(reader.check(scope, AbortSignal.abort()))
})

test('scope rejects symlinks to vault siblings, hidden notes and a replaced root', async t => {
  const h = await openNotesTestVault(t, { files: {
    'docs/.secret.md': 'classified', 'docs/old.md': 'formerly visible', 'other/private.md': 'classified',
  } })
  const reader = readerFor(h.kernel)
  const scope = localScope(h.vaultDir, 'docs')
  assert.match(await reader.read(scope, { query: 'formerly' }), /old\.md/)
  await rm(path.join(h.vaultDir, 'docs/old.md'))
  await symlink(path.join(h.vaultDir, 'docs/.secret.md'), path.join(h.vaultDir, 'docs/old.md'))
  await symlink(path.join(h.vaultDir, 'other'), path.join(h.vaultDir, 'docs/alias'), 'junction')
  await assertRejectsCode(() => reader.check({ ...scope, folder: 'docs/alias' }), 'notes_path_escape', 403)
  for (const path of ['docs/old.md', 'docs/alias/private.md']) {
    await assertRejectsCode(() => reader.read(scope, { path }), 'notes_path_escape', 403)
  }
  for (const options of [{}, { query: 'formerly' }, { query: 'classified' }]) {
    assert.doesNotMatch(await reader.read(scope, options), /old\.md|alias|classified/)
  }
  const moved = path.join(h.dataDir, 'moved')
  await rename(h.vaultDir, moved)
  await assertRejectsCode(() => reader.read(scope, {}), 'not_found', 404)
  await symlink(moved, h.vaultDir, 'junction')
  await assertRejectsCode(() => reader.check(scope), 'vault_changed', 409)
  await assertRejectsCode(() => reader.read(scope, { query: 'formerly' }), 'vault_changed', 409)
})

test('default vault rebind cannot reuse indexed content with identical path, size and mtime', async t => {
  const h = await openNotesTestVault(t, { files: { 'docs/item.md': 'first source' } })
  const replacement = await openNotesTestDir(t, 'notes-replacement-', { 'docs/item.md': 'other source' })
  for (const root of [h.vaultDir, replacement]) await utimes(path.join(root, 'docs/item.md'), 1000, 1000)
  const reader = readerFor(h.kernel)
  const previous = localScope(h.vaultDir, 'docs')
  assert.match(await reader.read(previous, { query: 'source' }), /first source/)
  const profile = await h.kernel.profiles.get(NOTES_PROFILE_ID)
  assert.ok(profile)
  await h.kernel.profiles.save({ ...profile, cwd: replacement })
  await assertRejectsCode(() => reader.read(previous, { query: 'source' }), 'vault_changed', 409)
  const text = await reader.read(localScope(replacement, 'docs'), { query: 'source' })
  assert.match(text, /other source/)
  assert.doesNotMatch(text, /first source/)
})

test('remote scope rechecks node, root, registration and availability on every operation', async t => {
  const root = await openNotesTestDir(t, 'notes-remote-scope-', { 'win/specs/plan.md': 'original', 'local/specs/plan.md': 'replacement' })
  const sim = createSimulatedRemoteFabricFactory([
    { nodeId: 'win-box', platform: 'win32', online: true, pathMap: [{ virtualRoot: 'D:\\Docs', backingDir: path.join(root, 'win') }] },
  ])
  const { kernel } = await openSimulatedRemoteKernel({ dataDir: path.join(root, 'data'), simFactory: sim.factory, nodeIds: ['win-box'] })
  t.onTestFinished(() => kernel.close())
  const source = await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { id: 'external', nodeId: 'win-box', path: 'D:\\Docs' }) as NotesVaultInfo
  const scope: NotesScope = { vault: source.id, nodeId: source.nodeId, vaultPath: source.path, folder: 'specs' }
  const reader = readerFor(kernel)
  await reader.check(scope)
  assert.equal(await reader.read(scope, { path: 'specs/plan.md' }), 'original')
  assert.match(await reader.read(scope, { query: 'original' }), /specs\/plan\.md/)
  await writeFile(path.join(root, 'win/specs/next.md'), 'fresh')
  assert.match(await reader.read(scope, { query: 'fresh' }), /next\.md/)
  await assertRejectsCode(() => reader.check({ ...scope, nodeId: 'local' }), 'vault_changed', 409)
  await assertRejectsCode(() => reader.read({ ...scope, vaultPath: 'D:\\Other' }, {}), 'vault_changed', 409)
  sim.setOnline('win-box', false)
  await assertRejectsCode(() => reader.check(scope), 'node_offline', 409)
  await assertRejectsCode(() => reader.read(scope, { query: 'original' }), 'node_offline', 409)
  await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'remove_vault', { id: source.id })
  await assertRejectsCode(() => reader.read(scope, {}), 'not_found', 404)
  await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { id: source.id, path: path.join(root, 'local') })
  await assertRejectsCode(() => reader.check(scope), 'vault_changed', 409)
  await assertRejectsCode(() => reader.read(scope, { path: 'specs/plan.md' }), 'vault_changed', 409)
})

test('search reports truncation and protects credentials in queries, snippets and note bodies', async t => {
  const secret = `sensitive_example_${'a'.repeat(160)}`
  const h = await openNotesTestVault(t, { files: {
    'docs/item.md': `safeword ${secret}`,
    ...Object.fromEntries(Array.from({ length: 101 }, (_, n) => [`docs/${n}.md`, 'commonword'])),
  } })
  h.kernel.stash.addRedaction(secret)
  const reader = readerFor(h.kernel)
  const scope = localScope(h.vaultDir, 'docs')
  const hits = await reader.read(scope, { query: 'commonword' })
  assert.match(hits, /截断.*100/)
  assert.equal(hits.split('\n').filter(line => line.includes('.md')).length, 100)
  for (const query of [secret, 'sensitive', 'SENSITIVE']) {
    assert.doesNotMatch(await reader.read(scope, { query }), /item|sensitive|safeword/)
  }
  for (const options of [{ query: 'safeword' }, { path: 'docs/item.md' }]) {
    const result = await reader.read(scope, options)
    assert.match(result, /safeword/)
    assert.doesNotMatch(result, /sensitive/)
  }
})
