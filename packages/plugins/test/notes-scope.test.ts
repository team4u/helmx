import assert from 'node:assert/strict'
import { mkdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { HelmxError, type ScopedFileChange, type ScopedNodeFs } from '@helmx/protocol'
import type { KernelRuntime } from '@helmx/kernel'
import { NOTES_MAX_FILE_BYTES, NOTES_MAX_SCAN_FILES, NOTES_PLUGIN_ID, type NotesVaultInfo } from '../src/notes/contracts.js'
import { NOTES_SCOPE_CAPABILITY_ID, type NotesScope, type NotesScopeReader } from '../src/notes/scope-contract.js'
import { createNotesScopeReader } from '../src/notes/scope.js'
import {
  attachNotesWatch, createSimulatedRemoteFabricFactory, openNotesFsHost, openNotesTestDir, openNotesTestVault, openSimulatedRemoteKernel,
} from './helpers/notes-test-harness.js'
import { assertRejectsCode, deferred, waitFor } from './helpers/plugin-test-env.js'

function readerFor(kernel: KernelRuntime) {
  const provider = kernel.plugins.consumeCapability<NotesScopeReader>(NOTES_SCOPE_CAPABILITY_ID).find(p => p.pluginId === NOTES_PLUGIN_ID)
  assert.ok(provider)
  return provider.impl
}

const localScope = (vaultPath: string, folder = '', bindingId = '1'.repeat(32)): NotesScope => ({ vault: 'default', bindingId, folder, nodeId: 'local', vaultPath })

function localReader(root: string, fsFor: (path: string) => ScopedNodeFs) {
  const binding = { id: 'default', bindingId: '1'.repeat(32), nodeId: 'local', vaultDir: root, label: 'Vault', isDefault: true }
  return createNotesScopeReader({
    resolveVaultBinding: () => binding,
    async resolveVaultTarget() { return { ...binding, fs: fsFor(root) } },
  }, {
    scopedFs: t => fsFor(t.rootPath), redact: s => s,
    assertResourceAccess(chain, tick) {
      assert.deepEqual(chain.map(ref => ref.kind), chain.length === 1 ? ['vault'] : ['note', 'vault'])
      assert.equal(tick, 'read')
    },
  })
}

async function openScope(t: TestContext, folder: string, files: Record<string, string>) {
  const h = await openNotesTestVault(t, { files })
  return { ...h, reader: readerFor(h.kernel), scope: localScope(h.vaultDir, folder, (await h.invoke('vaults')).vaults[0]!.bindingId) }
}

async function localFiles(t: TestContext, prefix: string, files: Record<string, string>) {
  const root = await openNotesTestDir(t, prefix, files)
  const { fsFor } = await openNotesFsHost(t)
  const fs = fsFor(root)
  return { root, fs, reader: localReader(root, () => fs), scope: localScope(root) }
}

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
  const reader = localReader(root, fsForScope)
  await reader.check(localScope(root))
  await reader.check(localScope(root, 'docs'))
  assert.equal(scans, 0)
  assert.match((await reader.read(localScope(root), {})).content, /docs\/plan\.md/)
  assert.equal(scans, 1)
})

test('scope lists current folders and titles, searches visible paths and bodies and reads only the requested Markdown', async t => {
  const { reader, scope, ...h } = await openScope(t, 'Team', {
    'root.md': 'root text', 'Team/Log.md': '今天处理了标签匹配。', 'Team/Design/Draft.MD': 'first draft',
    'TeamArchive/Other.md': '标签匹配 outside', 'Team/.private/Hidden.md': '标签匹配 hidden',
    'Team/Node_Modules/Package.md': '标签匹配 ignored', 'Team/assets/Image.md': '标签匹配 asset',
    'Team/vendor/Build.md': '标签匹配 vendor', 'Team/text.txt': '标签匹配 text',
  })
  const whole = { ...scope, folder: '' }
  await mkdir(path.join(h.vaultDir, 'Team/empty'))
  const empty = { ...scope, folder: 'Team/empty' }
  await reader.check(empty)
  assert.deepEqual(await reader.read(empty, {}), { content: '目录\tTeam/empty/', truncated: false })
  assert.match((await reader.read(whole, {})).content, /root\.md/)
  const { content: list } = await reader.read(scope, {})
  assert.match(list, /Team\/empty\//)
  assert.match(list, /Team\/Design\/Draft\.MD\tDraft/)
  assert.doesNotMatch(list, /root|Archive|Hidden|Package|Image|Build|text|今天|first draft/)
  assert.equal((await reader.read(scope, { path: 'Team/Design/Draft.MD' })).content, 'first draft')
  assert.deepEqual(await reader.read(whole, { path: 'root.md' }), { content: 'root text', truncated: false })
  for (const query of ['Design', 'Draft', 'first draft']) assert.match((await reader.read(scope, { query })).content, /Team\/Design\/Draft\.MD/)
  const { content: hits } = await reader.read(scope, { query: '标签' })
  assert.match(hits, /Team\/Log\.md\tLog\t今天处理了标签匹配/)
  assert.doesNotMatch(hits, /Other|Hidden|Package|Image|Build|text/)
  await h.seedFiles({ 'Team/empty/New.md': '标签匹配 new file' })
  assert.match((await reader.read(scope, {})).content, /Team\/empty\/New\.md/)
  assert.match((await reader.read(empty, { query: '标签' })).content, /Team\/empty\/New\.md/)
  await rm(path.join(h.vaultDir, 'Team/empty/New.md'))
  assert.doesNotMatch((await reader.read(scope, { query: '标签' })).content, /New\.md/)
  await rm(path.join(h.vaultDir, 'Team/empty'), { recursive: true })
  await assertRejectsCode(() => reader.read(empty, {}), 'not_found', 404)
  await assertRejectsCode(() => reader.check(empty), 'not_found', 404)
})

test('path checks reject aliases, ignored entries, traversal and mixed arguments, with literal SQL wildcards', async t => {
  const { reader, scope, ...h } = await openScope(t, 'Docs_%', {
    'Docs_%/one.md': 'keyword chosen', 'Docs12/two.md': 'keyword excluded', 'Docs_%Old/three.md': 'keyword excluded',
    'Docs_%/.secret.md': 'private', 'Docs_%/DIST/out.md': 'private', 'Docs_%/other.txt': 'private',
  })
  if (process.platform === 'linux') await h.seedFiles({ 'docs_%/case.md': 'keyword excluded' })
  await h.invoke('index')
  const { content: hits } = await reader.read(scope, { query: 'keyword' })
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
  const { reader, scope, ...h } = await openScope(t, 'docs', {
    'docs/.secret.md': 'classified', 'docs/old.md': 'formerly visible', 'other/private.md': 'classified',
  })
  assert.match((await reader.read(scope, { query: 'formerly' })).content, /old\.md/)
  await rm(path.join(h.vaultDir, 'docs/old.md'))
  await symlink(path.join(h.vaultDir, 'docs/.secret.md'), path.join(h.vaultDir, 'docs/old.md'))
  await symlink(path.join(h.vaultDir, 'other'), path.join(h.vaultDir, 'docs/alias'), 'junction')
  await assertRejectsCode(() => reader.check({ ...scope, folder: 'docs/alias' }), 'notes_path_escape', 403)
  for (const path of ['docs/old.md', 'docs/alias/private.md']) {
    await assertRejectsCode(() => reader.read(scope, { path }), 'notes_path_escape', 403)
  }
  for (const options of [{}, { query: 'formerly' }, { query: 'classified' }]) {
    assert.doesNotMatch((await reader.read(scope, options)).content, /old\.md|alias|classified/)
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
  const previous = localScope(h.vaultDir, 'docs', (await h.invoke('vaults')).vaults[0]!.bindingId)
  assert.match((await reader.read(previous, { query: 'source' })).content, /first source/)
  await h.kernel.plugins.setConfig(NOTES_PLUGIN_ID, { vaultDir: replacement })
  await assertRejectsCode(() => reader.read(previous, { query: 'source' }), 'vault_changed', 409)
  const { content: text } = await reader.read(localScope(replacement, 'docs', (await h.invoke('vaults')).vaults[0]!.bindingId), { query: 'source' })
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
  const scope: NotesScope = { vault: source.id, nodeId: source.nodeId, vaultPath: source.path, bindingId: source.bindingId, folder: 'specs' }
  const reader = readerFor(kernel)
  await reader.check(scope)
  assert.equal((await reader.read(scope, { path: 'specs/plan.md' })).content, 'original')
  assert.match((await reader.read(scope, { query: 'original' })).content, /specs\/plan\.md/)
  await writeFile(path.join(root, 'win/specs/next.md'), 'fresh')
  assert.match((await reader.read(scope, { query: 'fresh' })).content, /next\.md/)
  await assertRejectsCode(() => reader.check({ ...scope, nodeId: 'local' }), 'vault_changed', 409)
  await assertRejectsCode(() => reader.read({ ...scope, vaultPath: 'D:\\Other' }, {}), 'vault_changed', 409)
  const fs = kernel.envFabric.scopedFs({ nodeId: source.nodeId, rootPath: source.path })
  const read = fs.readText
  fs.readText = async (...args) => {
    const result = await read(...args)
    sim.setOnline('win-box', false)
    return result
  }
  const spy = vi.spyOn(kernel.envFabric, 'scopedFs').mockReturnValueOnce(fs)
  t.onTestFinished(() => spy.mockRestore())
  await assertRejectsCode(() => reader.read({ ...scope, folder: '' }, { path: 'specs/plan.md' }), 'node_offline', 409)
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
  const { reader, scope, ...h } = await openScope(t, 'docs', {
    'docs/item.md': `safeword ${secret}`,
    'docs/long.md': `${'x'.repeat(720)}needle ${secret}\nsecond-half`,
    ...Object.fromEntries(Array.from({ length: 101 }, (_, n) => [`docs/${n}.md`, 'commonword'])),
  })
  h.kernel.stash.addRedaction(secret)
  h.kernel.stash.addRedaction(`${secret}\nsecond-half`)
  const { content: hits, truncated, readMoreHint } = await reader.read(scope, { query: 'commonword' })
  assert.ok(truncated)
  assert.match(readMoreHint ?? '', /100.*缩小/)
  assert.match(hits, /截断.*100/)
  assert.equal(hits.split('\n').filter(line => line.includes('.md')).length, 100)
  const long = await reader.read(scope, { query: 'needle' })
  assert.match(long.content, /needle/)
  assert.doesNotMatch(long.content, /sensitive|second-half/)
  for (const query of [secret, 'sensitive', 'SENSITIVE', 'second-half']) {
    assert.deepEqual(await reader.read(scope, { query }), { content: '未找到匹配的笔记。', truncated: false })
  }
  for (const options of [{ query: 'safeword' }, { path: 'docs/item.md' }]) {
    const { content: result } = await reader.read(scope, options)
    assert.match(result, /safeword/)
    assert.doesNotMatch(result, /sensitive/)
  }
})

test('unmount and same-ID remount during canonicalRoot invalidate in-flight reads and checks', async t => {
  const h = await openNotesTestVault(t)
  const root = await openNotesTestDir(t, 'notes-inflight-', { 'item.md': 'old body' })
  const replacement = await openNotesTestDir(t, 'notes-other-', { 'item.md': 'new body' })
  const reader = readerFor(h.kernel)
  const fabric = h.kernel.envFabric
  const spy = vi.spyOn(fabric, 'scopedFs')
  t.onTestFinished(() => spy.mockRestore())
  for (const mode of ['remove', 'remount', 'same-root', 'check']) {
    const { bindingId } = await h.invoke('add_vault', { id: 'external', path: root })
    const scope = { ...localScope(root), vault: 'external', bindingId }
    const fs = fabric.scopedFs({ nodeId: 'local', rootPath: root })
    const entered = deferred(), resume = deferred()
    const canonicalRoot = fs.canonicalRoot
    fs.canonicalRoot = async signal => {
      const result = await canonicalRoot(signal)
      entered.resolve()
      await resume.promise
      return result
    }
    spy.mockReturnValueOnce(fs)
    const pending = mode === 'check' ? reader.check(scope) : reader.read(scope, { path: 'item.md' })
    await entered.promise
    await h.invoke('remove_vault', { id: scope.vault })
    const remounted = mode === 'remount' || mode === 'same-root'
    if (remounted) await h.invoke('add_vault', { id: scope.vault, path: mode === 'same-root' ? root : replacement })
    resume.resolve()
    await assertRejectsCode(() => pending, remounted ? 'vault_changed' : 'not_found')
    if (remounted) await h.invoke('remove_vault', { id: scope.vault })
  }
})

test('switching the default during root resolution, enumeration or a final body read rejects the old result', async t => {
  const h = await openNotesTestVault(t, { files: { 'item.md': 'old body' } })
  await h.invoke('index')
  const replacement = await openNotesTestDir(t, 'notes-new-default-')
  const reader = readerFor(h.kernel)
  const fabric = h.kernel.envFabric
  const spy = vi.spyOn(fabric, 'scopedFs')
  t.onTestFinished(() => spy.mockRestore())
  for (const stage of ['resolve', 'list', 'search', 'note']) {
    const scope = localScope(h.vaultDir, '', (await h.invoke('vaults')).vaults[0]!.bindingId)
    const fs = fabric.scopedFs({ nodeId: scope.nodeId, rootPath: h.vaultDir })
    const { canonicalRoot, scanTree, readText } = fs
    const switchVault = async <T>(result: T) => {
      await h.kernel.plugins.setConfig(NOTES_PLUGIN_ID, { vaultDir: replacement })
      return result
    }
    if (stage === 'resolve') fs.canonicalRoot = async (...args) => switchVault(await canonicalRoot(...args))
    else if (stage === 'list') fs.scanTree = async (...args) => switchVault(await scanTree(...args))
    else fs.readText = async (...args) => switchVault(await readText(...args))
    spy.mockReturnValueOnce(fs)
    const options = stage === 'search' ? { query: 'old' } : stage === 'list' ? {} : { path: 'item.md' }
    await assertRejectsCode(() => reader.read(scope, options), 'vault_changed', 409)
    await h.kernel.plugins.setConfig(NOTES_PLUGIN_ID, { vaultDir: null })
  }
})

test('a warm index with 505 higher-ranked case siblings and stale entries cannot hide a live match', async t => {
  if (process.platform !== 'linux') return t.skip('Requires a case-sensitive filesystem for Team and team')
  const { reader, scope, ...h } = await openScope(t, 'Team', {
    'Team/one.md': '唯一标签', 'Team/gone.md': '标签残留',
    ...Object.fromEntries(Array.from({ length: 505 }, (_, i) => [`team/标签-${i}.md`, 'outside'])),
  })
  await h.invoke('index')
  await rm(path.join(h.vaultDir, 'Team/gone.md'))
  for (const query of ['标签', 'one 签']) {
    assert.deepEqual(await reader.read(scope, { query }), { content: 'Team/one.md\tone\t唯一标签', truncated: false })
  }
  await h.seedFiles({ 'Team/one.md': '已更新' })
  assert.deepEqual(await reader.read(scope, { query: '标签' }), { content: '未找到匹配的笔记。', truncated: false })
})

test('scope search leaves live change detection to the watcher', async t => {
  const h = await openNotesTestVault(t, { files: { 'note.md': 'before' } })
  await h.invoke('index')
  const fs = h.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: h.vaultDir })
  let notify!: (event: ScopedFileChange) => void
  fs.watch = async (_, listener) => { notify = listener; return { mode: 'native', async stop() {} } }
  const spy = vi.spyOn(h.kernel.envFabric, 'scopedFs').mockReturnValueOnce(fs)
  t.onTestFinished(() => spy.mockRestore())
  const { frames, close } = await attachNotesWatch(h, { vault: 'default' })
  t.onTestFinished(close)
  await waitFor(() => frames[0]?.type === 'ready')
  await h.seedFiles({ 'note.md': 'changed text' })
  const result = await readerFor(h.kernel).read(localScope(h.vaultDir, '', (await h.invoke('vaults')).vaults[0]!.bindingId), { query: 'changed' })
  assert.match(result.content, /changed text/)
  notify({ kind: 'paths', paths: ['note.md'] })
  await waitFor(() => frames.some(frame => frame.type === 'changed' && frame.paths.includes('note.md')))
})

test('search propagates scan and read failures and reports files lost after a successful scan', async t => {
  const { root, fs, reader, scope } = await localFiles(t, 'notes-errors-', { 'one.md': '标签', 'two.md': '标签' })
  const { scanTree, readText } = fs
  const search = () => reader.read(scope, { query: '标签' })
  fs.readText = async (...args) => ({ ...await readText(...args), canonicalPath: path.join(root, '.hidden.md') })
  await assertRejectsCode(search, 'notes_path_escape', 403)
  await assertRejectsCode(() => reader.read(scope, { path: 'one.md' }), 'notes_path_escape', 403)
  for (const [code, status] of [['permission_denied', 403], ['node_draining', 409]] as const) {
    const fail = async () => { throw new HelmxError(code, 'unavailable', status) }
    fs.scanTree = fail
    await assertRejectsCode(search, code, status)
    fs.scanTree = scanTree
    fs.readText = (path, options) => path === 'two.md' ? fail() : readText(path, options)
    await assertRejectsCode(search, code, status)
  }
  fs.readText = readText
  fs.scanTree = async (...args) => {
    const tree = await scanTree(...args)
    await rm(path.join(root, 'two.md'))
    return tree
  }
  const partial = await search()
  assert.ok(partial.truncated)
  assert.match(partial.readMoreHint ?? '', /消失.*重新搜索/)
  assert.match(partial.content, /不完整.*\none\.md/)
  assert.doesNotMatch(partial.content, /two\.md/)
  await assertRejectsCode(() => reader.read(scope, { path: 'two.md' }), 'not_found', 404)
})

test('scope reports scan limits and oversized notes for both listing and search, even without hits', async t => {
  const { fs, reader, scope } = await localFiles(t, 'notes-partial-', { 'large.md': 'x'.repeat(NOTES_MAX_FILE_BYTES + 1) })
  const scan = fs.scanTree
  fs.scanTree = async (...args) => ({ ...await scan(...args), truncated: true })
  for (const options of [{}, { query: 'none' }]) {
    const result = await reader.read(scope, options)
    assert.ok(result.truncated)
    assert.match(result.content, /扫描不完整/)
    assert.match(result.readMoreHint ?? '', /2000.*缩小范围.*跳过 1 篇/)
    assert.doesNotMatch(result.content, /large\.md|未找到匹配/)
  }
})

test('search reads once per path in bounded batches and stops at the 101st hit in path order', async t => {
  const { root, fs, reader, scope } = await localFiles(t, 'notes-limit-', { 'seed.md': 'short 词' })
  const note = await fs.readText('seed.md')
  const paths = Array.from({ length: NOTES_MAX_SCAN_FILES }, (_, i) => `${String(i).padStart(4, '0')}.md`)
  const entries = paths.map(relPath => ({ relPath, size: note.size, mtimeMs: note.mtimeMs })).reverse()
  const reads: string[] = []
  let active = 0, peak = 0
  fs.scanTree = async () => ({ entries, truncated: false })
  fs.readText = async relPath => {
    reads.push(relPath)
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    return { ...note, canonicalPath: path.join(root, relPath) }
  }
  const search = () => reader.read(scope, { query: 'SH 词' })
  const result = await search()
  assert.ok(peak > 1 && peak <= 8)
  assert.deepEqual(reads, paths.slice(0, 101))
  assert.ok(result.truncated)
  assert.deepEqual(result.content.split('\n').slice(1).map(line => line.split('\t')[0]), paths.slice(0, 100))
  entries.splice(0, entries.length - 100)
  const exact = await search()
  assert.deepEqual(exact, { content: result.content.split('\n').slice(1).join('\n'), truncated: false })
})
