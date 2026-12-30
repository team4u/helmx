import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHost, defineFacet, evolve, local, method, obj, opt, int, str, bool } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { atomicWriteFileSync } from '@helmx/env-io'
import type { ResourceAccessPolicy } from '@helmx/platform'
import { assertPin, HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HelmxError, pinAction, resourceKey, s, type ActionManifest, type PluginContextResolver } from '@helmx/protocol'
import { test, vi } from 'vitest'
import { NOTES_DEFAULT_VAULT_ID, NOTES_PLUGIN_ID, type NotesVaultInfo } from '../src/notes/contracts.js'
import { noteResourceChain } from '../src/notes/resources.js'
import { normalizeNoteRelPath } from '../src/notes/vault-path.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import type { CurrentProject } from '../src/projects/actions.js'
import type { Project } from '../src/projects/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { STABLE_ACTIONS, type WorkflowRunSummary } from '../src/contracts.js'
import { inspectRun } from './helpers/workflow-recovery-harness.js'
import { openNotesTestDir, openNotesTestVault } from './helpers/notes-test-harness.js'
import { assertRejectsCode, createTempDir, deferred } from './helpers/plugin-test-env.js'

type VaultRuntime = Awaited<ReturnType<typeof openNotesTestVault>>
const subject = 'agent:1'
const file = 'topics/design.md'

type Grant = ResourceAccessPolicy['subjects'][number]['grants'][number]
const nodeRead: Grant = { scope: { provider: 'core:nodes', kind: 'node', id: 'local' }, role: 'Viewer' }
const nodeEdit: Grant = { ...nodeRead, role: 'Editor' }
function grant(h: VaultRuntime, id: string, grants: Grant[], groups: ResourceAccessPolicy['groups'] = []) {
  const policy: ResourceAccessPolicy = { version: 1, subjects: [{ id, grants, groups: groups.map(g => g.id) }], groups }
  atomicWriteFileSync(join(h.dataDir, 'resource-access', 'policy.json'), JSON.stringify(policy))
}

function locate(vault: NotesVaultInfo, relativePath: string) {
  const path = normalizeNoteRelPath(relativePath)
  const [ref, root] = noteResourceChain({ ...vault, vaultDir: vault.path }, path)
  return { ref, root, path }
}

function resolveAction(h: VaultRuntime, id: string): ActionManifest {
  const action = h.kernel.plugins.listActions().find(item => item.pluginId === NOTES_PLUGIN_ID && item.id === id)
  if (!action || action.visibility !== 'public') throw new HelmxError('provider_unavailable', 'Notes binding unavailable', 409)
  return action
}

// Keep the provider projection separate from the Chord contract. A document consumer never chooses a second target.
function bindDocument(h: VaultRuntime, vault: NotesVaultInfo, relativePath: string, conversationId = 1) {
  const { ref, path } = locate(vault, relativePath)
  const pins = { read_text: pinAction(resolveAction(h, 'read_text')), save: pinAction(resolveAction(h, 'save')) }
  const check = (id: keyof typeof pins) => {
    assertPin(pins[id], pinAction(resolveAction(h, id)))
  }
  const target = { vault: vault.id, path, expectedBindingId: vault.bindingId }
  return {
    ref,
    async read(range: { offset?: number; limit?: number }) {
      const input = { ...target, offset: range.offset, limit: range.limit }
      check('read_text')
      const result = await h.invoke('read_text', input,
        { conversationId, expectedContract: pins.read_text }, { surface: 'run_action', intent: 'query' })
      return { content: result.content, revision: result.sha256, hasMore: result.hasMore,
        start: result.startLine, end: result.endLine, nextOffset: result.nextOffset }
    },
    async save({ content, revision }: { content: string; revision: string }) {
      const input = { ...target, content, expectedSha256: revision }
      check('save')
      const result = await h.invoke('save', input,
        { conversationId, expectedContract: pins.save }, { surface: 'run_action' })
      return result.sha256
    },
  }
}

const text = local('prototype.document', {
  version: 1, params: { key: str() }, members: {
    read: method(obj({ offset: opt(int()), limit: opt(int()) }), obj({
      content: str(), revision: str(), start: int(), end: int(), hasMore: bool(), nextOffset: opt(int()),
    })),
  },
})
const editable = evolve(text, e => e.addMethod('save', obj({ content: str(), revision: str() }), str()))

test('DocumentText: Chord v1 and v2 use the same Notes actions, including pagination, conditional writes and live revocation', async t => {
  const h = await openNotesTestVault(t, { files: { [file]: 'first\nsecond\nthird' } })
  const vault = (await h.invoke('vaults')).vaults.find(v => v.id === NOTES_DEFAULT_VAULT_ID)!
  const doc = bindDocument(h, vault, file)
  grant(h, subject, [{ scope: doc.ref, role: 'Editor' }])
  await assertRejectsCode(() => doc.read({}), 'resource_forbidden', 403)
  grant(h, subject, [nodeEdit, { scope: doc.ref, role: 'Editor' }])
  const invoke = vi.spyOn(h.kernel.plugins, 'invokeAction')
  const calls = (id: string) => invoke.mock.calls.filter(([plugin, action]) => plugin === NOTES_PLUGIN_ID && action === id).length
  const ctx = BACKGROUND_CONTEXT
  const errors: unknown[] = []
  const host = createHost({ onError: error => { errors.push(error) } })
  const key = resourceKey(doc.ref)
  try {
    await host.load([{ name: '@prototype/notes', facet: defineFacet(api => {
      api.serve(editable, params => {
        assert.equal(params.key, key)
        return { read: doc.read, save: doc.save }
      }, { accepts: { 1: {} } })
    }) }], ctx)
    const reader = await host.get(text, { key }, ctx)
    const editor = await host.get(editable, { key }, ctx)
    try {
      assert.ok(!('save' in reader))
      const first = await reader.read({ limit: 1 }, ctx)
      assert.deepEqual([first.content, first.start, first.end, first.hasMore, first.nextOffset], ['first', 1, 1, true, 2])
      const rest = await editor.read({ offset: first.nextOffset }, ctx)
      assert.equal(rest.content, 'second\nthird')
      assert.equal(rest.revision, first.revision)
      assert.equal(rest.hasMore, false)
      assert.equal(calls('read_text'), 2)
      assert.equal(calls('read'), 0)
      const revision = await editor.save({ content: 'new content', revision: first.revision }, ctx)
      assert.notEqual(revision, first.revision)
      assert.equal((await reader.read({}, ctx)).revision, revision)
      assert.equal(calls('save'), 1)
      assert.deepEqual(errors, [])
      await assertRejectsCode(() => doc.save({ content: 'stale', revision: first.revision }), 'conflict', 409)
      grant(h, subject, [{ scope: doc.ref, role: 'Viewer' }])
      await assertRejectsCode(() => doc.save({ content: 'denied', revision }), 'resource_forbidden', 403)
      assert.equal(calls('save'), 3)
      assert.equal(await readFile(join(h.vaultDir, file), 'utf8'), 'new content')
      grant(h, subject, [])
      await assert.rejects(reader.read({}, ctx), /Resource operation denied/)
      assert.equal(calls('read_text'), 4)
    } finally { reader.release(); editor.release() }
  } finally { invoke.mockRestore(); await host.close(ctx) }
})

test('Notes: moving the same vault ID to another root invalidates a grant even for identical relative paths', async t => {
  const h = await openNotesTestVault(t)
  const oldPath = await openNotesTestDir(t, 'notes-original-', { [file]: 'original' })
  const newPath = await openNotesTestDir(t, 'notes-new-', { [file]: 'other' })
  const before = await h.invoke('add_vault', { id: 'team', path: oldPath })
  const doc = bindDocument(h, before, file)
  grant(h, subject, [nodeRead, { scope: locate(before, file).root, role: 'Editor' }])
  const { revision } = await doc.read({})
  await h.invoke('remove_vault', { id: before.id })
  const after = await h.invoke('add_vault', { id: before.id, path: newPath })
  const other = bindDocument(h, after, file)
  assert.notEqual(resourceKey(doc.ref), resourceKey(other.ref))
  await assertRejectsCode(() => doc.read({}), 'resource_changed', 409)
  await assertRejectsCode(() => doc.save({ content: 'wrong', revision }), 'resource_changed', 409)
  await assertRejectsCode(() => other.read({}), 'resource_forbidden', 403)
  assert.equal(await readFile(join(newPath, file), 'utf8'), 'other')
  grant(h, subject, [nodeRead, { scope: other.ref, role: 'Viewer' }])
  assert.equal((await other.read({})).content, 'other')
  await h.kernel.plugins.disable(NOTES_PLUGIN_ID, { force: true })
  await assertRejectsCode(() => other.read({}), 'provider_unavailable', 409)
})

test('Notes publishes distinct document methods, keeps range out of identity and rejects stale pages and blind saves', async t => {
  const h = await openNotesTestVault(t, { files: { [file]: 'one\ntwo\nthree' } })
  const vault = (await h.invoke('vaults')).vaults[0]!
  const { plugins } = h.kernel
  const read = resolveAction(h, 'read_text')
  const save = resolveAction(h, 'save')
  assert.deepEqual(read.resource, { kind: 'note', tick: 'read', interface: { id: 'helmx.document-text', version: 1, method: 'read' } })
  assert.deepEqual(save.resource, { kind: 'note', tick: 'write', interface: { id: 'helmx.document-edit', version: 1, method: 'save' } })
  assert.equal(resolveAction(h, 'read').resource?.interface, undefined)
  assert.equal(read.readOnly, true)
  assert.equal(save.idempotent, false)
  const access = vi.spyOn(plugins, 'assertResourceAccess')
  t.onTestFinished(() => access.mockRestore())
  const rev = h.readRev()
  const first = await h.invoke('read_text', { path: ` ${file} `, limit: 1 }, {}, { surface: 'http', intent: 'query' })
  assert.equal(h.readRev(), rev)
  assert.equal(first.backlinks, undefined)
  assert.equal(first.nextOffset, 2)
  const page = { vault: vault.id, path: file, offset: first.nextOffset, expectedSha256: first.sha256, expectedBindingId: first.bindingId }
  assert.equal((await h.invoke('read_text', page)).content, 'two\nthree')
  const { ref, root } = locate(vault, file)
  assert.ok(access.mock.calls.some(([chain]) => chain[0]?.provider === NOTES_PLUGIN_ID))
  assert.ok(access.mock.calls.some(([chain]) => chain[0]?.provider === 'core:nodes'))
  for (const [chain, tick] of access.mock.calls) {
    assert.deepEqual(chain, chain[0]?.provider === 'core:nodes' ? [nodeRead.scope] : [ref, root])
    assert.equal(tick, 'read')
  }
  await assert.rejects(h.invoke('read', { path: file }, {}, { surface: 'http', intent: 'query' }), { code: 'action_not_read_only' })
  for (const expectedSha256 of [undefined, 'invalid']) {
    await assert.rejects(h.invoke('save', { path: file, content: 'blind', expectedSha256 }), { status: 400 })
  }
  assert.equal(await readFile(join(h.vaultDir, file), 'utf8'), 'one\ntwo\nthree')
  await h.seedFiles({ [file]: 'changed\ntwo\nthree' })
  await assert.rejects(h.invoke('read_text', page), { code: 'notes_stale_reference' })
  await assert.rejects(h.invoke('save', { path: file, content: 'stale', expectedSha256: first.sha256 }), { code: 'conflict' })
  assert.equal(await readFile(join(h.vaultDir, file), 'utf8'), 'changed\ntwo\nthree')
})

test('Notes applies the same per-note visibility before pagination, completion, previews and backlinks', async t => {
  const privatePath = 'topics/private.md'
  const h = await openNotesTestVault(t, { files: {
    [file]: '# Public\nshared', [privatePath]: '# Private\nshared [secret](design.md)',
  } })
  const vault = (await h.invoke('vaults')).vaults[0]!
  const { root } = locate(vault, file)
  const { ref } = locate(vault, privatePath)
  const context = { conversationId: 1 }
  grant(h, subject, [nodeRead, { scope: root, role: 'Viewer' }, { scope: ref, role: 'None' }])
  await assert.rejects(h.invoke('read_text', { path: privatePath }, context), { code: 'resource_forbidden' })
  const note = await h.invoke('read', { path: file }, context)
  assert.deepEqual(note.backlinks, [])
  const index = await h.invoke('index', {}, context)
  assert.deepEqual(index.notes.map(n => n.path), [file])
  assert.ok(!JSON.stringify(index.tree).includes('private.md'))
  for (const query of ['', 'shared']) {
    const page = await h.invoke('search', { query, limit: 1 }, context)
    assert.deepEqual(page.hits.map(hit => hit.path), [file])
    assert.equal(page.hasMore, false)
    assert.deepEqual((await h.invoke('complete_notes', { query }, context)).items.map(item => item.id), [file])
  }
})

test('Notes vault bindings persist across restart and label changes, but never survive a same-path remount', async t => {
  const dataDir = await openNotesTestDir(t, 'notes-binding-')
  const path = await openNotesTestDir(t, 'notes-external-', { [file]: 'unchanged' })
  const h = await openNotesTestVault(t, { dataDir })
  const { id, bindingId } = await h.invoke('add_vault', { id: 'shared', path })
  const catalog = (await h.invoke('vaults')).vaults
  assert.equal((await h.invoke('update_vault', { id, label: 'Display' })).bindingId, bindingId)
  await h.close()
  const next = await openNotesTestVault(t, { dataDir })
  assert.deepEqual((await next.invoke('vaults')).vaults.map(v => v.bindingId), catalog.map(v => v.bindingId))
  const target = { vault: id, path: file, expectedBindingId: bindingId }
  const { sha256 } = await next.invoke('read_text', target)
  const reference = (await next.invoke('complete_notes', { query: 'unchanged' })).items[0]!.reference!
  const resolver = next.kernel.plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)
    .find(entry => entry.pluginId === NOTES_PLUGIN_ID)!.impl
  const conversation = await next.kernel.conversations.createConversation({})
  const resolve = () => resolver.resolve({ purpose: 'input', reference, conversation, maxBytes: 1024 })
  assert.equal((await resolve()).content, 'unchanged')
  resolver.assertBeforeCommit!({ reference, conversationId: conversation.id })
  const save = { ...target, expectedSha256: sha256, content: 'stale' }
  const unbound = { vault: id, path: file, expectedSha256: sha256, content: 'stale' }
  const { target: expectedTarget } = next.kernel.plugins.prepareAction(NOTES_PLUGIN_ID, 'save', unbound)
  assert.ok(expectedTarget)
  assert.equal(next.kernel.plugins.prepareAction(NOTES_PLUGIN_ID, 'read_text', { path: file, vault: id, limit: 1 }).target, expectedTarget)
  await next.invoke('remove_vault', { id })
  const current = await next.invoke('add_vault', { id, path })
  assert.notEqual(current.bindingId, bindingId)
  assert.throws(() => resolver.assertBeforeCommit!({ reference, conversationId: conversation.id }), { code: 'resource_changed' })
  await assert.rejects(resolve(), { code: 'resource_changed' })
  await assert.rejects(next.invoke('read_text', target), { code: 'resource_changed' })
  await assert.rejects(next.invoke('save', save), { code: 'resource_changed' })
  await assert.rejects(next.invoke('save', unbound, { expectedTarget }), { code: 'resource_changed' })
  await assert.rejects(next.invoke('read_text', { vault: id, path: file }, { expectedTarget }), { code: 'resource_changed' })
  assert.equal(await readFile(join(path, file), 'utf8'), 'unchanged')
})

for (const change of ['remount', 'redirect', 'revoke'] as const) test(`Notes ${change} after dispatch blocks delivery and locked commit`, async t => {
  const h = await openNotesTestVault(t)
  const files = { [file]: 'same content' }
  const before = await openNotesTestDir(t, 'notes-first-', files)
  const after = change === 'redirect' ? await openNotesTestDir(t, 'notes-second-', files) : before
  const { id } = await h.invoke('add_vault', { id: 'shared', path: before })
  const target = { vault: id, path: file }
  const { sha256 } = await h.invoke('read_text', target)
  const reading = deferred(), writing = deferred(), resume = deferred()
  const fabric = h.kernel.envFabric
  const fs = fabric.scopedFs({ nodeId: 'local', rootPath: before })
  const { readText, updateTextCas } = fs
  fs.readText = async (...args) => {
    const result = await readText(...args)
    reading.resolve()
    await resume.promise
    return result
  }
  fs.updateTextCas = (path, updater, opts) => updateTextCas(path, async snapshot => {
    writing.resolve()
    await resume.promise
    return updater(snapshot)
  }, opts)
  const spy = vi.spyOn(fabric, 'scopedFs').mockReturnValueOnce(fs).mockReturnValueOnce(fs)
  const read = h.invoke('read_text', target)
  const write = h.invoke('save', { ...target, content: 'must not commit', expectedSha256: sha256 })
  try {
    await Promise.race([Promise.all([reading.promise, writing.promise]), read.then(() => assert.fail('Read returned early')), write.then(() => assert.fail('Write returned early'))])
    if (change === 'revoke') {
      grant(h, 'user:owner', [])
    } else {
      await h.invoke('remove_vault', { id })
      await h.invoke('add_vault', { id, path: after })
    }
    resume.resolve()
    const code = change === 'revoke' ? 'resource_forbidden' : 'resource_changed'
    await Promise.all([assert.rejects(read, { code }), assert.rejects(write, { code })])
    for (const path of [before, after]) assert.equal(await readFile(join(path, file), 'utf8'), files[file])
  } finally {
    resume.resolve()
    await Promise.allSettled([read, write])
    spy.mockRestore()
  }
})

test('Conversation → Workflow → Notes: project run permission and note access are independent', async t => {
  const seen: number[] = []
  const h: VaultRuntime = await openNotesTestVault(t, {
    files: { [file]: 'private text' },
    extraPlugins: [createProjectsPlugin(), createWorkflowPlugin(), {
      id: 'test:documents', name: 'Documents',
      definePlugin(ctx) {
        ctx.action({
          id: 'read', description: 'Read the bound document', idempotent: true,
          inputSchema: s.object({}), outputSchema: s.object({ content: s.string() }),
          async handler(_, { conversationId }) {
            assert.ok(conversationId)
            seen.push(conversationId)
            const { project } = await ctx.host.invokeAction(PROJECTS_PLUGIN_ID, 'current', { conversationId }) as CurrentProject
            ctx.host.assertResourceAccess([{ provider: PROJECTS_PLUGIN_ID, kind: 'project', id: project.id }], 'run', conversationId)
            const doc = bindDocument(h, vault, file, conversationId)
            return { content: (await doc.read({})).content }
          },
        })
      },
    }],
  })
  const vault = (await h.invoke('vaults')).vaults.find(v => v.id === NOTES_DEFAULT_VAULT_ID)!
  const { plugins, conversations } = h.kernel
  const { id } = await plugins.invokeAction(PROJECTS_PLUGIN_ID, 'create', { name: 'Notebook' }) as Project
  const conversation = await conversations.createConversation({ scope: { pluginId: PROJECTS_PLUGIN_ID, id } })
  const agent = `agent:${conversation.id}`
  const project = { provider: PROJECTS_PLUGIN_ID, kind: 'project', id }
  const { ref } = locate(vault, file)
  const script = `export const meta = { name: 'notes', description: 'Read bound document' }
    return await action.withMeta('test:documents.read', {})`
  const launch = async () => {
    const { project: current } = await plugins.invokeAction(PROJECTS_PLUGIN_ID, 'current', { conversationId: conversation.id }) as CurrentProject
    plugins.assertResourceAccess([{ ...project, id: current.id }], 'run', conversation.id)
    const { run } = await plugins.invokeAction('builtin:workflow', 'run', {
      conversationId: conversation.id, script, wait: true,
    }) as { run: { result: { ok: boolean; output: unknown; error?: string } } }
    return run.result
  }
  const runs = { provider: 'builtin:workflow', kind: 'runs', id: 'all' }
  grant(h, agent, [nodeRead, { scope: project, role: 'Participant' }])
  await assertRejectsCode(launch, 'resource_forbidden', 403)
  grant(h, agent, [nodeRead, { scope: project, role: 'Participant' }, { scope: runs, role: 'Participant' }])
  const denied = await launch()
  assert.equal(denied.ok, false)
  assert.match(denied.error!, /Resource operation denied/)
  assert.ok(!JSON.stringify(denied).includes('private text'))
  grant(h, agent, [nodeRead, { scope: project, role: 'Participant' }, { scope: runs, role: 'Participant' }, { scope: ref, role: 'Viewer' }])
  assert.deepEqual((await launch()).output, { content: 'private text' })
  grant(h, agent, [nodeRead, { scope: project, role: 'Viewer' }, { scope: runs, role: 'Participant' }, { scope: ref, role: 'Viewer' }])
  await assertRejectsCode(launch, 'resource_forbidden', 403)
  assert.deepEqual(seen, [conversation.id, conversation.id])
})

test('Workflow rechecks each visible note and the original mount before disclosing an index after restart', async t => {
  const dataDir = createTempDir(t, 'notes-index-receipt-')
  const open = () => openNotesTestVault(t, { dataDir, extraPlugins: [createWorkflowPlugin()] })
  const h = await open()
  const path = await openNotesTestDir(t, 'receipt-index-', { 'one.md': 'first', 'two.md': 'second', 'hidden.md': 'hidden' })
  const vault = await h.invoke('add_vault', { id: 'manuals', path })
  const setVisible = (visible: boolean) => grant(h, subject, [
    { scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Admin' },
    { scope: locate(vault, 'hidden.md').ref, role: 'None' },
    { scope: locate(vault, 'two.md').ref, role: visible ? 'Viewer' : 'None' },
  ])
  setVisible(true)
  const script = `export const meta = { name: 'index', description: 'List notes' }
    return (await action('builtin:notes.index', {vault: 'manuals'})).notes.map(n => n.path).sort()`
  const { run } = await h.kernel.plugins.invokeAction('builtin:workflow', 'run', { conversationId: 1, script, wait: true }) as { run: WorkflowRunSummary }
  assert.deepEqual(run.result, ['one.md', 'two.md'], run.error)
  await h.close()
  setVisible(false)
  const next = await open()
  const inspect = () => inspectRun(next.kernel, run.id)
  const denied = await inspect()
  assert.equal(denied.errorCode, 'workflow_delivery_failed')
  assert.doesNotMatch(JSON.stringify(denied), /two\.md/)
  setVisible(true)
  assert.deepEqual((await inspect()).result, run.result)
  await next.invoke('remove_vault', { id: vault.id })
  await next.invoke('add_vault', { id: vault.id, path })
  assert.equal((await inspect()).errorCode, 'workflow_delivery_failed')
})

test('Notes: group grants combine only at the closest scope and an explicit denial wins over a direct grant', async t => {
  const h = await openNotesTestVault(t)
  const vault = (await h.invoke('vaults')).vaults.find(v => v.id === NOTES_DEFAULT_VAULT_ID)!
  const { ref, root } = locate(vault, file)
  const edit = () => h.kernel.plugins.prepareAction(NOTES_PLUGIN_ID, 'edit', { path: file, append: 'new' }, { conversationId: 1 })
  const denied = { code: 'resource_forbidden' }
  grant(h, subject, [])
  assert.throws(edit, denied)
  const teams: ResourceAccessPolicy['groups'] = [
    { id: 'group:readers', grants: [{ scope: root, role: 'Viewer' }] },
    { id: 'group:writers', grants: [{ scope: root, role: 'Editor' }] },
  ]
  grant(h, subject, [], teams)
  edit()
  grant(h, subject, [{ scope: root, role: 'Viewer' }], teams)
  assert.throws(edit, denied)
  grant(h, subject, [{ scope: ref, role: 'Editor' }], teams)
  edit()
  teams[0]!.grants[0]!.role = 'None'
  grant(h, subject, [{ scope: ref, role: 'Editor' }], teams)
  assert.throws(edit, denied)
})

test('Notes writes once and delivers a trusted receipt before the host rechecks revoked read access', async t => {
  const h = await openNotesTestVault(t, { files: { [file]: 'original' } })
  const { sha256 } = await h.invoke('read_text', { path: file })
  const receipts: unknown[] = []
  const fs = h.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: h.vaultDir })
  const update = fs.updateTextCas
  fs.updateTextCas = async (...args) => {
    const result = await update(...args)
    grant(h, 'plugin:builtin:workflow', [])
    return result
  }
  const spy = vi.spyOn(h.kernel.envFabric, 'scopedFs').mockReturnValueOnce(fs)
  t.onTestFinished(() => spy.mockRestore())
  await assert.rejects(h.invoke('save', { path: file, content: 'committed', expectedSha256: sha256 }, {
    async onCommitted(result) { receipts.push(result) },
  }, { surface: 'plugin', callerPluginId: 'builtin:workflow' }), { code: 'resource_forbidden' })
  assert.equal(receipts.length, 1)
  assert.equal((receipts[0] as { content: string }).content, 'committed')
  assert.equal(await readFile(join(h.vaultDir, file), 'utf8'), 'committed')
})
test('Notes: stable Action identity ignores key order and display metadata but binds the body and operation semantics', async t => {
  const h = await openNotesTestVault(t)
  const manifest = resolveAction(h, 'read_text')
  const original = pinAction(manifest)
  assert.deepEqual(h.kernel.plugins.listActions().filter(m => m.stable).map(m => m.contract), STABLE_ACTIONS)
  await assert.rejects(h.invoke('read_text', { path: file }, {}, { surface: 'http', authKind: 'user' }), { code: 'contract_required' })
  const reordered = Object.fromEntries(Object.entries(manifest.inputSchema).reverse())
  reordered.description = 'New annotation'
  assertPin(original, pinAction({ ...manifest, inputSchema: reordered, description: 'New wording' }))
  const field = (type: string) => pinAction({ ...manifest, inputSchema: { type: 'object', properties: { title: { type } } } })
  assert.throws(() => assertPin(field('string'), field('number')), { code: 'contract_mismatch' })
  for (const changed of [pinAction(manifest, 2), pinAction({ ...manifest, readOnly: false }),
    pinAction({ ...manifest, outputSchema: { type: 'string' } }), pinAction(resolveAction(h, 'read'))]) {
    assert.throws(() => assertPin(original, changed), { code: 'contract_mismatch' })
  }
})
