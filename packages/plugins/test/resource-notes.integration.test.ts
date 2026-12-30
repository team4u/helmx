import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHost, defineFacet, evolve, local, method, obj, opt, int, str, bool } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { HelmxError, s, type ActionManifest } from '@helmx/protocol'
import { test, vi } from 'vitest'
import { NOTES_DEFAULT_VAULT_ID, NOTES_PLUGIN_ID, NOTES_SOURCES_DOC, type NotesSourcesDoc, type NotesVaultInfo } from '../src/notes/contracts.js'
import { normalizeNoteRelPath } from '../src/notes/vault-path.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import type { CurrentProject } from '../src/projects/actions.js'
import type { Project } from '../src/projects/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { openNotesTestDir, openNotesTestVault } from './helpers/notes-test-harness.js'
import { assertRejectsCode, deferred } from './helpers/plugin-test-env.js'
import { assertPin, pinAction, resourceKey, ResourcePolicy, type ResourceRef } from './helpers/resource-prototype.js'

type VaultRuntime = Awaited<ReturnType<typeof openNotesTestVault>>
const subject = 'agent:1'
const file = 'topics/design.md'

function locate(vault: NotesVaultInfo, relativePath: string) {
  const path = normalizeNoteRelPath(relativePath)
  const root = { provider: NOTES_PLUGIN_ID, kind: 'vault', id: JSON.stringify([vault.nodeId, vault.id, vault.path]) }
  const ref: ResourceRef = { provider: NOTES_PLUGIN_ID, kind: 'note', id: JSON.stringify([root.id, path]) }
  return { ref, root, path }
}

function resolveAction(h: VaultRuntime, id: string): ActionManifest {
  const action = h.kernel.plugins.listActions().find(item => item.pluginId === NOTES_PLUGIN_ID && item.id === id)
  if (!action || action.visibility !== 'public') throw new HelmxError('provider_unavailable', 'Notes binding unavailable', 409)
  return action
}

// Keep the provider projection separate from the Chord contract. A document consumer never chooses a second target.
function bindDocument(h: VaultRuntime, policy: ResourcePolicy, vault: NotesVaultInfo, relativePath: string, conversationId = 1) {
  const { ref, root, path } = locate(vault, relativePath)
  const pins = { read_text: pinAction(resolveAction(h, 'read_text')), save: pinAction(resolveAction(h, 'save')) }
  const check = (id: keyof typeof pins) => {
    policy.check(`agent:${conversationId}`, [ref, root], id === 'save' ? 'write' : 'read')
    assertPin(pins[id], pinAction(resolveAction(h, id)))
    // An earlier vaults() snapshot may already be stale after an asynchronous filesystem probe.
    if (!vault.isDefault) {
      const sources = h.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_SOURCES_DOC).value as NotesSourcesDoc
      const current = sources.vaults.find(v => v.id === vault.id)
      if (current?.nodeId !== vault.nodeId || current.path !== vault.path) {
        throw new HelmxError('resource_changed', 'Vault binding changed', 409)
      }
    }
  }
  async function target(id: keyof typeof pins) {
    check(id)
    const current = (await h.invoke('vaults')).vaults.find(v => v.id === vault.id)
    if (!current || resourceKey(locate(current, path).ref) !== resourceKey(ref)) {
      throw new HelmxError('resource_changed', 'Vault binding changed', 409)
    }
    return { vault: vault.id, path }
  }
  return {
    ref,
    async read(range: { offset?: number; limit?: number }) {
      const input = { ...await target('read_text'), offset: range.offset, limit: range.limit }
      check('read_text')
      const result = await h.invoke('read_text', input,
        { conversationId }, { surface: 'run_action', intent: 'query' })
      check('read_text')
      return { content: result.content, revision: result.sha256, hasMore: result.hasMore,
        start: result.startLine, end: result.endLine, ...(result.hasMore && { nextOffset: result.endLine + 1 }) }
    },
    async save({ content, revision }: { content: string; revision: string }) {
      if (!/^[a-f0-9]{64}$/.test(revision)) throw new HelmxError('invalid_revision', 'Revision required', 400)
      const input = { ...await target('save'), content, expectedSha256: revision }
      check('save')
      const result = await h.invoke('save', input,
        { conversationId }, { surface: 'run_action' })
      check('read_text')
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
  const policy = new ResourcePolicy()
  const doc = bindDocument(h, policy, vault, file)
  policy.grant(subject, doc.ref, 'editor')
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
      policy.grant(subject, doc.ref, 'viewer')
      await assertRejectsCode(() => doc.save({ content: 'denied', revision }), 'resource_forbidden', 403)
      assert.equal(calls('save'), 2)
      assert.equal(await readFile(join(h.vaultDir, file), 'utf8'), 'new content')
      policy.grant(subject, doc.ref, 'none')
      await assert.rejects(reader.read({}, ctx), /Resource operation denied/)
      assert.equal(calls('read_text'), 3)
    } finally { reader.release(); editor.release() }
  } finally { invoke.mockRestore(); await host.close(ctx) }
})

test('Notes: moving the same vault ID to another root invalidates a grant even for identical relative paths', async t => {
  const h = await openNotesTestVault(t)
  const oldPath = await openNotesTestDir(t, 'notes-original-', { [file]: 'original' })
  const newPath = await openNotesTestDir(t, 'notes-new-', { [file]: 'other' })
  const before = await h.invoke('add_vault', { id: 'team', path: oldPath })
  const policy = new ResourcePolicy()
  const doc = bindDocument(h, policy, before, file)
  policy.grant(subject, locate(before, file).root, 'editor')
  const { revision } = await doc.read({})
  await h.invoke('remove_vault', { id: before.id })
  const after = await h.invoke('add_vault', { id: before.id, path: newPath })
  const other = bindDocument(h, policy, after, file)
  assert.notEqual(resourceKey(doc.ref), resourceKey(other.ref))
  await assertRejectsCode(() => doc.read({}), 'resource_changed', 409)
  await assertRejectsCode(() => doc.save({ content: 'wrong', revision }), 'resource_changed', 409)
  await assertRejectsCode(() => other.read({}), 'resource_forbidden', 403)
  assert.equal(await readFile(join(newPath, file), 'utf8'), 'other')
  policy.grant(subject, other.ref, 'viewer')
  assert.equal((await other.read({})).content, 'other')
  await h.kernel.plugins.disable(NOTES_PLUGIN_ID, { force: true })
  await assertRejectsCode(() => other.read({}), 'provider_unavailable', 409)
})

test('Notes: a rebind after discovery cannot redirect an in-flight read or a conditional save with identical content', async t => {
  const h = await openNotesTestVault(t)
  const files = { [file]: 'same content' }
  const before = await openNotesTestDir(t, 'notes-first-', files)
  const after = await openNotesTestDir(t, 'notes-second-', files)
  const vault = await h.invoke('add_vault', { id: 'shared', path: before })
  const policy = new ResourcePolicy()
  const doc = bindDocument(h, policy, vault, file)
  policy.grant(subject, doc.ref, 'editor')
  const { revision } = await doc.read({})
  const checked = deferred(), release = deferred()
  let snapshots = 0
  const original = h.kernel.plugins.invokeAction.bind(h.kernel.plugins)
  const spy = vi.spyOn(h.kernel.plugins, 'invokeAction').mockImplementation(async (...args) => {
    const result = await original(...args)
    if (args[0] === NOTES_PLUGIN_ID && args[1] === 'vaults') {
      if (++snapshots === 2) checked.resolve()
      await release.promise
    }
    return result
  })
  const read = doc.read({})
  const write = doc.save({ content: 'must not commit', revision })
  try {
    await Promise.race([checked.promise, read.then(() => assert.fail('Read completed before rebind')), write.then(() => assert.fail('Save completed before rebind'))])
    await h.invoke('remove_vault', { id: vault.id })
    await h.invoke('add_vault', { id: vault.id, path: after })
    release.resolve()
    await Promise.all([assertRejectsCode(() => read, 'resource_changed', 409), assertRejectsCode(() => write, 'resource_changed', 409)])
    assert.ok(!spy.mock.calls.some(([, id]) => id === 'read_text' || id === 'save'))
    for (const path of [before, after]) assert.equal(await readFile(join(path, file), 'utf8'), files[file])
  } finally {
    release.resolve()
    await Promise.allSettled([read, write])
    spy.mockRestore()
  }
})

test('Conversation → Workflow → Notes: project run permission and note access are independent', async t => {
  const policy = new ResourcePolicy()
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
            policy.check(`agent:${conversationId}`, [{ provider: PROJECTS_PLUGIN_ID, kind: 'project', id: project.id }], 'run')
            const doc = bindDocument(h, policy, vault, file, conversationId)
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
    policy.check(agent, [{ ...project, id: current.id }], 'run')
    const { run } = await plugins.invokeAction('builtin:workflow', 'run', {
      conversationId: conversation.id, script, wait: true,
    }) as { run: { result: { ok: boolean; output: unknown; error?: string } } }
    return run.result
  }
  policy.grant(agent, project, 'participant')
  const denied = await launch()
  assert.equal(denied.ok, false)
  assert.match(denied.error!, /Resource operation denied/)
  assert.ok(!JSON.stringify(denied).includes('private text'))
  policy.grant(agent, ref, 'viewer')
  assert.deepEqual((await launch()).output, { content: 'private text' })
  policy.grant(agent, project, 'viewer')
  await assertRejectsCode(launch, 'resource_forbidden', 403)
  assert.deepEqual(seen, [conversation.id, conversation.id])
})

test('Notes: group grants combine only at the closest scope and an explicit denial wins over a direct grant', async t => {
  const h = await openNotesTestVault(t)
  const vault = (await h.invoke('vaults')).vaults.find(v => v.id === NOTES_DEFAULT_VAULT_ID)!
  const { ref, root } = locate(vault, file)
  const policy = new ResourcePolicy()
  const teams = ['group:readers', 'group:writers']
  const edit = () => policy.check(subject, [ref, root], 'write', undefined, teams)
  const denied = { code: 'resource_forbidden' }
  assert.throws(edit, denied)
  policy.grant(teams[0]!, root, 'viewer')
  policy.grant(teams[1]!, root, 'editor')
  edit()
  policy.grant(subject, root, 'viewer')
  assert.throws(edit, denied)
  policy.grant(subject, ref, 'editor')
  edit()
  policy.grant(teams[0]!, root, 'none')
  assert.throws(edit, denied)
})

test('Notes: stable Action identity ignores key order and display metadata but binds the body and operation semantics', async t => {
  const h = await openNotesTestVault(t)
  const manifest = resolveAction(h, 'read_text')
  const original = pinAction(manifest)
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
