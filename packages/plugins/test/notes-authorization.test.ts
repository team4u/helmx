import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { atomicWriteFileSync } from '@helmx/env-io'
import type { ResourceAccessPolicy } from '@helmx/platform'
import { conversationResource, type ResourceRef } from '@helmx/protocol'
import { test, vi, type TestContext } from 'vitest'
import { NOTES_PLUGIN_ID } from '../src/notes/contracts.js'
import { NOTES_SCOPE_CAPABILITY_ID, type NotesScopeReader } from '../src/notes/scope-contract.js'
import { assetResourceChain, noteResourceChain, vaultResource } from '../src/notes/resources.js'
import { attachNotesWatch, createNotesAssetsHttpHarness, openNotesTestDir, openNotesTestVault, PNG_BYTES } from './helpers/notes-test-harness.js'
import { deferred, waitFor } from './helpers/plugin-test-env.js'

const denied = { code: 'resource_forbidden', status: 403 }
const asset = 'assets/pic.png'
const source = 'docs/one.md'
const destination = 'archive/one.md'
const backlink = 'other.md'
const markdown = '![image](../assets/pic.png)'
const link = '[one](docs/one.md)'

type Grant = ResourceAccessPolicy['subjects'][number]['grants'][number]
async function fixture(t: TestContext) {
  const h = await openNotesTestVault(t, { files: {
    [asset]: PNG_BYTES, [source]: markdown, [backlink]: link, 'docs/nested/two.md': 'second', 'docs/image.png': PNG_BYTES,
  } })
  const vault = (await h.invoke('vaults')).vaults[0]!
  const binding = { ...vault, vaultDir: vault.path }
  const root = vaultResource(binding)
  const note = (path: string) => noteResourceChain(binding, path)[0]
  const binary = (path: string) => assetResourceChain(binding, path)[0]
  function setPolicy(grants: Grant[], id = 'user:owner') {
    atomicWriteFileSync(join(h.dataDir, 'resource-access', 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{
      id, groups: [], grants: [{ scope: { provider: 'core:nodes', kind: 'node', id: 'local' }, role: 'Editor' }, ...grants],
    }] } satisfies ResourceAccessPolicy))
  }
  const editor = (except?: ResourceRef, role: Grant['role'] = 'None') => setPolicy([
    { scope: root, role: 'Editor' }, ...(except ? [{ scope: except, role }] : []),
  ])
  const disk = (path: string) => readFile(join(h.vaultDir, path), 'utf8')
  const exists = (path: string) => existsSync(join(h.vaultDir, path))
  return { ...h, binding, root, note, binary, setPolicy, editor, disk, exists }
}

test('Notes checks both parent and allocated name, including collision suffixes and every prepared vault target', async t => {
  const h = await fixture(t)
  const create = { folder: 'docs', title: 'one', content: 'new' }
  h.setPolicy([{ scope: h.note(source), role: 'Editor' }])
  await assert.rejects(h.invoke('create', create), denied)
  await assert.rejects(h.invoke('create_folder', { path: 'new' }), denied)
  await assert.rejects(h.invoke('watch', { timeoutMs: 1 }), denied)
  await assert.rejects(h.invoke('index'), denied)
  assert.deepEqual(await h.invoke('vaults'), { vaults: [] })
  h.editor(h.note('docs/one 2.md'))
  await assert.rejects(h.invoke('create', create), denied)
  assert.equal(h.exists('docs/one 2.md'), false)
  assert.equal(h.exists('new'), false)
  await assert.rejects(h.invoke('import', { sourcePath: join(h.vaultDir, source) }), denied)
  await assert.rejects(h.invoke('import_asset', { sourcePath: join(h.vaultDir, asset) }), denied)
  await assert.rejects(h.invoke('add_vault', { path: h.dataDir }), denied)
  await assert.rejects(h.invoke('init_git'), denied)
  h.editor()
  assert.equal((await h.invoke('create', create)).path, 'docs/one 2.md')
  assert.equal(await h.disk(source), markdown)
})

test('Notes scope authorizes a single note independently of the vault catalog and directory', async t => {
  const h = await fixture(t)
  const scope = { nodeId: 'local', vault: 'default', vaultPath: h.vaultDir, bindingId: h.binding.bindingId, folder: 'docs' }
  const reader = h.kernel.plugins.consumeCapability<NotesScopeReader>(NOTES_SCOPE_CAPABILITY_ID)[0]!.impl
  h.setPolicy([{ scope: h.note(source), role: 'Viewer' }])
  assert.deepEqual(reader.resolveAccess(scope, source), [h.note(source), h.root])
  assert.deepEqual(reader.resolveAccess(scope), [h.root])
  assert.deepEqual((await h.invoke('vaults')).vaults, [])
  await h.kernel.plugins.withInvocation({ surface: 'http', authKind: 'user' }, undefined, async () => {
    assert.equal((await reader.read(scope, { path: source })).content, markdown)
    await assert.rejects(reader.read(scope, {}), denied)
    await assert.rejects(reader.read(scope, { query: 'one' }), denied)
  })
})

test('Notes import checks the source even with Hub management and checks the allocated destination for artifacts', async t => {
  const h = await fixture(t)
  const { id } = await h.kernel.conversations.createConversation({})
  const artifact = await h.kernel.artifacts.register(id, join(h.vaultDir, source))
  const admin = { scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Admin' } as const
  for (const scope of [h.note(source), h.binary(asset)]) {
    h.setPolicy([admin, { scope, role: 'None' }])
    if (scope.kind === 'note') await assert.rejects(h.invoke('import', { sourcePath: join(h.vaultDir, source) }), denied)
    else await assert.rejects(h.invoke('import_asset', { sourcePath: join(h.vaultDir, asset) }), denied)
  }
  const input = { artifactId: artifact.id, conversationId: id, folder: 'archive' }
  h.editor()
  await assert.rejects(h.invoke('import', input), denied)
  h.setPolicy([{ scope: h.root, role: 'Editor' }, { scope: conversationResource(id), role: 'Viewer' }, { scope: h.note(destination), role: 'None' }])
  await assert.rejects(h.invoke('import', input), denied)
  assert.ok(!h.exists(destination))
  h.editor(conversationResource(id), 'Viewer')
  assert.equal((await h.invoke('import', input)).path, destination)
})

test('Notes capture stops if access to the conversation is withdrawn during inference', async t => {
  const h = await fixture(t)
  const { id } = await h.kernel.conversations.createConversation({})
  h.faux.setResponses([fauxAssistantMessage('Design confirmed.'), async () => {
    h.editor()
    return fauxAssistantMessage(JSON.stringify({ title: 'Report', summaryBody: '# Report\n\nDesign confirmed.' }))
  }])
  await h.kernel.conversations.submitInput(id, 'Review design.', { origin: 'human' })
  await h.kernel.conversations.waitForIdle(id)
  const capture = () => h.invoke('capture_conversation', { conversationId: id })
  h.editor()
  await assert.rejects(capture(), denied)
  h.editor(conversationResource(id), 'Viewer')
  await assert.rejects(capture(), denied)
  assert.ok(!(await h.invoke('index')).notes.some(n => n.title === 'Report'))
})

test('Notes rejects file and directory aliases to denied paths before reads and mutations', async t => {
  const h = await fixture(t)
  await symlink(join(h.vaultDir, 'docs'), join(h.vaultDir, 'alias'), 'dir')
  await symlink(join(h.vaultDir, source), join(h.vaultDir, 'linked.md'))
  h.editor(h.note(source))
  for (const path of ['alias/one.md', 'linked.md']) {
    await assert.rejects(h.invoke('read', { path }), { code: 'notes_path_escape' })
    await assert.rejects(h.invoke('edit', { path, append: 'extra' }), { code: 'notes_path_escape' })
    await assert.rejects(h.invoke('delete', { path }), { code: 'notes_path_escape' })
  }
  assert.equal(await h.disk(source), markdown)
})

test('Notes refuses denied sources, destinations and read-only incoming links before moving or rewriting any file', async t => {
  const h = await fixture(t)
  for (const path of [source, destination, backlink]) {
    h.editor(h.note(path), path === backlink ? 'Viewer' : 'None')
    await assert.rejects(h.invoke('rename', { path: source, newPath: destination }), denied)
    await assert.rejects(h.invoke('rename_folder', { path: 'docs', newPath: 'archive' }), denied)
    assert.equal(await h.disk(source), markdown)
    assert.equal(await h.disk(backlink), link)
    assert.equal(h.exists('archive'), false)
  }
  h.editor()
  await h.invoke('rename_folder', { path: 'docs', newPath: 'archive' })
  assert.equal(await h.disk(destination), markdown)
  assert.equal(await h.disk(backlink), '[one](archive/one.md)')
})

test('Notes aborts recursive operations on any denied descendant and checks orphan candidates before deletion', async t => {
  const h = await fixture(t)
  for (const scope of [h.note('docs/nested/two.md'), h.binary('docs/image.png')]) {
    h.editor(scope)
    await assert.rejects(h.invoke('delete_folder', { path: 'docs', recursive: true }), denied)
    await assert.rejects(h.invoke('rename_folder', { path: 'docs', newPath: 'archive' }), denied)
  }
  h.editor(h.note(source))
  await assert.rejects(h.invoke('delete', { path: source }), denied)
  h.editor(h.binary(asset))
  await assert.rejects(h.invoke('delete', { path: source, deleteOrphanAssets: true }), denied)
  await assert.rejects(h.invoke('delete_folder', { path: 'docs', recursive: true, deleteOrphanAssets: true }), denied)
  assert.equal(await h.disk(source), markdown)
  assert.ok(h.exists('docs/image.png') && h.exists(asset))
  h.editor(h.note(backlink))
  const result = await h.invoke('delete', { path: source, deleteOrphanAssets: true })
  assert.deepEqual(result.retainedAssets, [{ path: asset, reason: 'reference_scan_incomplete' }])
  assert.ok(h.exists(asset))
})

test('Notes attachment actions and authenticated HTTP routes respect note, asset and destination permissions', async t => {
  const h = await fixture(t)
  const { id } = await h.kernel.conversations.createConversation({})
  const { token } = await h.kernel.auth.setup('notes-resource-assets')
  const { handler, routeBase, authHeaders } = createNotesAssetsHttpHarness(h.kernel, { fullHub: true, token })
  const get = (headers = authHeaders) => handler(new Request(`${routeBase}?path=${asset}`, { headers }))
  const upload = () => handler(new Request(`${routeBase}?name=new.png&notePath=${source}`, { method: 'POST', headers: authHeaders, body: PNG_BYTES }))
  const process = h.kernel.processTokens.createProcessToken()
  t.onTestFinished(() => process.dispose())
  assert.equal((await get({ authorization: `Bearer ${process.token}` })).status, 403)
  h.editor(h.note(source))
  assert.equal((await upload()).status, 403)
  await assert.rejects(h.invoke('list_assets', { notePath: source }), denied)
  const list = await h.invoke('list_assets', { includeReferences: true })
  assert.equal(list.referenceScanComplete, false)
  assert.deepEqual(list.assets[0]?.referencedBy, [])
  await assert.rejects(h.invoke('delete_asset', { path: asset, force: true }), denied)
  h.editor(h.binary(asset))
  assert.equal((await get()).status, 403)
  assert.deepEqual((await h.invoke('list_assets')).assets, [])
  await assert.rejects(h.invoke('delete_asset', { path: asset }), denied)
  const download = () => h.invoke('download_asset', { path: asset, conversationId: id })
  await assert.rejects(download(), denied)
  h.editor(conversationResource(id), 'Viewer')
  await assert.rejects(download(), denied)
  h.editor(conversationResource(id), 'Editor')
  assert.equal((await download()).size, PNG_BYTES.byteLength)
  assert.equal((await upload()).status, 201)
  await h.seedFiles({ [asset]: new Uint8Array(5 * 1024 * 1024) })
  const streaming = await get()
  assert.equal(streaming.status, 200)
  const reader = streaming.body!.getReader()
  assert.ok((await reader.read()).value?.length)
  h.editor(h.binary(asset))
  await assert.rejects(async () => { while (!(await reader.read()).done) { /* drain buffered chunks */ } }, denied)
})

test('Notes rechecks authorization after the rename scan with no mutation on late revocation', async t => {
  const h = await fixture(t)
  h.editor()
  const fabric = h.kernel.envFabric
  const fs = fabric.scopedFs({ nodeId: 'local', rootPath: h.vaultDir })
  const { readText } = fs
  const read = deferred(), release = deferred()
  fs.readText = async (path, opts) => {
    const result = await readText(path, opts)
    if (path === backlink) { read.resolve(); await release.promise }
    return result
  }
  const spy = vi.spyOn(fabric, 'scopedFs').mockReturnValueOnce(fs)
  t.onTestFinished(() => spy.mockRestore())
  const rename = h.invoke('rename', { path: source, newPath: destination })
  try {
    await Promise.race([read.promise, rename.then(() => assert.fail('Rename did not preflight incoming links'))])
    h.editor(h.note(backlink), 'Viewer')
  } finally { release.resolve() }
  await assert.rejects(rename, denied)
  assert.equal(await h.disk(backlink), link)
  assert.equal(await h.disk(source), markdown)
})

test('Notes shared watch projects each event for its subscriber and closes on vault revocation', async t => {
  const h = await fixture(t)
  h.editor(h.note(source))
  const channel = await attachNotesWatch(h, {})
  t.onTestFinished(channel.close)
  await waitFor(() => channel.frames.some(f => f.type === 'ready'))
  const pending = h.invoke('watch', { timeoutMs: 5000 }, { conversationId: 1 }, { surface: 'run_action' })
  await h.seedFiles({ [source]: 'changed' })
  assert.ok((await pending).paths.includes(source))
  await h.seedFiles({ [backlink]: 'visible' })
  await waitFor(() => channel.frames.some(f => f.type === 'changed' && f.paths.includes(backlink)))
  assert.ok(!channel.frames.some(f => f.type === 'changed' && f.paths.includes(source)))
  h.setPolicy([])
  await h.seedFiles({ [backlink]: 'revoked' })
  await waitFor(channel.closed)
  await assert.rejects(attachNotesWatch(h, {}), denied)
})

test('Notes prepared write cannot create in a replacement vault with the same path', async t => {
  const h = await fixture(t)
  const path = await openNotesTestDir(t, 'notes-mount-')
  const vault = 'team'
  await h.invoke('add_vault', { path, id: vault })
  const input = { vault, title: 'new' }
  const { target } = h.kernel.plugins.prepareAction(NOTES_PLUGIN_ID, 'create', input)
  assert.ok(target)
  await h.invoke('remove_vault', { id: vault })
  await h.invoke('add_vault', { path, id: vault })
  await assert.rejects(h.invoke('create', input, { expectedTarget: target }), { code: 'resource_changed' })
  assert.ok(!existsSync(join(path, 'new.md')))
})
