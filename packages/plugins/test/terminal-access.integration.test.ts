import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HELMX_SEARCH_CAPABILITY_ID, conversationResource, workspaceFileRef,
  type PluginContextResolver, type PluginSearchProvider, type ResourceRef,
} from '@helmx/protocol'
import { cleanupTestTmuxServers } from '@helmx/test-kit/node'
import { createProjectsPlugin } from '../src/projects.js'
import { TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID, type TerminalWorkspaceResolverCapability } from '../src/contracts.js'
import { createTerminalPlugin, TERMINAL_PLUGIN_ID as provider, type TerminalViewItem } from '../src/terminal.js'
import { TerminalActor } from '../src/terminal/actor.js'
import { assertRejectsCode, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

const hub = { provider: 'core:hub', kind: 'hub', id: 'local' }
const node = { provider: 'core:nodes', kind: 'node', id: 'local' }
const terminal = (id: string) => ({ provider, kind: 'terminal', id })
const preset = (id: string) => ({ provider, kind: 'preset', id })
const forbidden = (run: () => Promise<unknown>) => assertRejectsCode(run, 'resource_forbidden', 403)

async function fixture(t: TestContext) {
  const { kernel, dataDir } = await openMinimalRuntime([createProjectsPlugin(), createTerminalPlugin()], { t })
  const { plugins } = kernel
  const conversation = await kernel.conversations.createConversation({ title: 'Terminal' })
  const conversationId = conversation.id
  const dir = join(dataDir, 'resource-access')
  const cwd = join(dataDir, 'workspace')
  mkdirSync(dir)
  mkdirSync(cwd)
  const policy = (role: string, denied: ResourceRef[] = [], subject = `agent:${conversationId}`) => {
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{ id: subject, groups: [],
      grants: [{ scope: hub, role }, ...denied.map(scope => ({ scope, role: 'None' }))],
    }] }))
  }
  policy('Admin')
  const call = <T = unknown>(id: string, input = {}) => plugins.invokeAction(provider, id, input, { conversationId }) as Promise<T>
  const doc = <T = unknown>(name: string) => plugins.withInvocation({ surface: 'run_action' }, conversationId,
    () => plugins.getPublicDoc(provider, name).value as T)
  const owners = new Set<string>()
  t.onTestFinished(() => cleanupTestTmuxServers([...owners]))
  async function create(title: string) {
    if (process.platform === 'win32' || spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status !== 0) t.skip('requires POSIX tmux')
    const { item } = await call<{ item: TerminalViewItem }>('create', { nodeId: 'local', cwd, title, requestId: title, command: '/bin/sh' })
    owners.add(`helmx-${item.ownerId}`)
    return item.id
  }
  const ids = async (action: string, input = {}) => (await call<{ items: { id: string }[] }>(action, input)).items.map(i => i.id)
  return { kernel, plugins, conversation, conversationId, cwd, policy, call, create, ids, doc }
}

test('Terminal 按管理权保存和删除预设与偏好，列表与模型探测按预设和节点过滤', async t => {
  const { call, ids, policy, cwd, doc } = await fixture(t)
  const custom = { id: 'private', name: 'Private', command: 'sh', probeBinary: 'sh' }
  await call('preset_save', custom)
  await call('preferences_save', { mobileToolbarIds: ['esc'] })
  policy('Editor', [preset(custom.id), preset('codex'), { provider, kind: 'preferences', id: 'all' }])
  assert.deepEqual(doc('preferences'), { keybindings: [], mobileToolbarIds: [], updatedAt: 0 })
  await forbidden(() => call('preferences_get'))
  assert.deepEqual(doc('presets'), { items: [], hiddenBuiltinIds: ['codex'] })
  policy('Editor', [preset(custom.id), preset('codex')])
  assert.deepEqual(await ids('presets_list'), ['shell', 'agy', 'claude'])
  await forbidden(() => call('preset_models', { presetId: custom.id }))
  await forbidden(() => call('create', { nodeId: 'local', cwd, presetId: custom.id }))
  await forbidden(() => call('preset_save', { id: 'other', name: 'Other' }))
  await forbidden(() => call('preset_delete', { id: 'agy' }))
  await forbidden(() => call('preferences_save', { mobileToolbarIds: ['tab'] }))
  assert.deepEqual((await call<{ mobileToolbarIds: string[] }>('preferences_get')).mobileToolbarIds, ['esc'])
  policy('Admin', [node])
  await forbidden(() => call('probe_node', { nodeId: 'local' }))
  await forbidden(() => call('preset_models', { presetId: 'shell' }))
  await forbidden(() => call('create', { nodeId: 'local', cwd }))
  await call('preset_delete', { id: custom.id })
  assert.ok(!(await ids('presets_list')).includes(custom.id))
})

test('Terminal 对列表、补全、引用、工作区、请求去重及批量操作逐项授权，关闭后可交付结果', async t => {
  const { plugins, conversation, conversationId, create, ids, call, policy, cwd, doc } = await fixture(t)
  const first = await create('Visible')
  const second = await create('Hidden')
  const search = plugins.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID).find(p => p.pluginId === provider)!.impl
  const resolver = plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find(p => p.pluginId === provider)!.impl
  const workspace = plugins.consumeCapability<TerminalWorkspaceResolverCapability>(TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID)[0]!.impl
  const signal = new AbortController().signal
  const reference = { ...terminal(first), label: 'Visible' }
  const resolve = () => resolver.resolve({ reference, conversation, maxBytes: 512, purpose: 'input' })
  const commit = () => resolver.assertBeforeCommit!({ reference, conversationId })
  policy('Viewer', [terminal(second)])
  assert.deepEqual(await ids('list'), [first])
  assert.deepEqual(doc<{ items: TerminalViewItem[] }>('sessions').items.map(i => i.id), [first])
  assert.deepEqual(doc<{ terminals: { id: string }[] }>('summary').terminals.map(i => i.id), [first])
  assert.deepEqual(await ids('complete_terminals', { limit: 1 }), [first])
  assert.deepEqual(await search.search({ query: 'Hidden', limit: 1, conversationId }, signal), [])
  assert.deepEqual((await search.suggest!({ surface: { kind: 'conversation', conversationId }, limit: 1 }, signal)).map(i => i.id), [`terminal:${first}`])
  const recent = await call<{ items: { activeTerminalCount: number }[] }>('recent_workspaces')
  assert.equal(recent.items[0]?.activeTerminalCount, 1)
  const lookup = (id: string) => plugins.withInvocation({ surface: 'run_action' }, conversationId, () => workspace.resolveWorkspace(id))
  assert.equal(lookup(first)?.cwd, cwd)
  assert.throws(() => lookup(second), { code: 'resource_forbidden' })
  assert.ok((await resolve()).content.includes(first))
  commit()
  await forbidden(() => call('read', { id: second }))
  await forbidden(() => call('send', { id: first, text: 'blocked' }))
  await forbidden(() => call('mark_read', { id: first }))
  assert.deepEqual(await call('mark_read', { all: true }), { cleared: 0 })
  assert.deepEqual(await call('prune_exited'), { closedIds: [], tombstonedIds: [], skippedCount: 0 })
  policy('Participant', [terminal(second)])
  await call('send', { id: first, text: 'echo ACCESS_OK', enter: true })
  await forbidden(() => call('resize', { id: first, cols: 80, rows: 20 }))
  await forbidden(() => call('rename', { id: first, title: 'Denied' }))
  policy('Admin', [node])
  assert.deepEqual(await ids('list'), [])
  assert.deepEqual(doc('summary'), { attentionCount: 0, attentionTone: 'neutral', hasWorking: false, terminals: [] })
  assert.deepEqual(doc('sessions'), { items: [] })
  assert.throws(commit, { code: 'resource_forbidden' })
  await forbidden(resolve)
  await forbidden(() => call('send', { id: first, text: 'blocked' }))
  policy('Admin', [{ provider, kind: 'node', id: 'local' }])
  await forbidden(() => call('duplicate', { id: first }))
  policy('Admin', [terminal(second)])
  await forbidden(() => call('create', { nodeId: 'local', cwd, requestId: 'Hidden' }))
  await forbidden(() => call('duplicate', { id: first, requestId: 'Hidden' }))
  await forbidden(() => call('close', { id: second }))
  const { item } = await call<{ item: TerminalViewItem }>('duplicate', { id: first })
  assert.deepEqual(await call('close', { id: item.id }), { id: item.id, closed: true, tombstoned: false })
  const original = TerminalActor.prototype.readOutput
  const spy = vi.spyOn(TerminalActor.prototype, 'readOutput').mockImplementationOnce(async function (this: TerminalActor, input) {
    const result = await original.call(this, input)
    policy('Admin', [terminal(first)])
    return result
  })
  try { await forbidden(resolve) } finally { spy.mockRestore() }
  assert.throws(commit, { code: 'resource_forbidden' })
  policy('Admin')
  assert.deepEqual(await ids('list'), [first, second])
  assert.deepEqual(doc<{ items: TerminalViewItem[] }>('sessions').items.map(i => i.id), [first, second])
})

test('Terminal 创建中撤权回收未提交进程，关闭后撤权保留清理结果，批量清理只动可控实例', async t => {
  const { kernel, create, call, policy, ids } = await fixture(t)
  const keep = await create('Keep')
  const fabric = kernel.envFabric
  const open = fabric.openPipeProcess.bind(fabric)
  let revokedAt = 'new-session'
  const spy = vi.spyOn(fabric, 'openPipeProcess').mockImplementation(async (nodeId, input, signal) => {
    const pipe = await open(nodeId, input, signal)
    if (input.args?.includes(revokedAt)) policy('Admin', [node])
    return pipe
  })
  try {
    await forbidden(() => create('Aborted'))
    policy('Admin')
    const { items } = await call<{ items: TerminalViewItem[] }>('list')
    assert.deepEqual(items.map(i => i.id), [keep])
    const remaining = spawnSync('tmux', ['-L', `helmx-${items[0]!.ownerId}`, 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' })
    assert.equal(remaining.stdout.trim(), items[0]!.tmuxSessionName)
    revokedAt = 'kill-session'
    const closed = await create('Close')
    await forbidden(() => call('close', { id: closed }))
    policy('Admin')
    assert.deepEqual(await ids('list'), [keep])
  } finally { spy.mockRestore() }
  const prune = await create('Prune')
  for (const id of [keep, prune]) {
    await call('send', { id, text: 'exit', enter: true })
    await call('wait', { id, targets: ['exited'], timeoutMs: 5000 })
  }
  policy('Admin', [terminal(keep)])
  assert.deepEqual(await call('prune_exited'), { closedIds: [prune], tombstonedIds: [], skippedCount: 0 })
  policy('Admin')
  assert.deepEqual(await ids('list'), [keep])
})

test('Terminal 多步输入与等待期间撤权阻断后续指令及结果交付', async t => {
  const { create, call, policy, kernel, conversationId } = await fixture(t)
  const id = await create('Async')
  const send = call('send', { id, steps: [{ text: 'echo FIRST_STEP', delayMs: 1000 }, { text: 'SECOND_STEP' }] })
  const waiting = call('wait', { id, matchText: 'WAKE_EVENT', timeoutMs: 5000, includeTailLines: 10 })
  const read = () => kernel.plugins.invokeAction(provider, 'read', { id }) as Promise<{ content: string }>
  await waitFor(async () => (await read()).content.includes('FIRST_STEP'))
  policy('Admin', [terminal(id)])
  const denied = Promise.all([forbidden(() => send), forbidden(() => waiting)])
  await kernel.plugins.invokeAction(provider, 'send', { id, text: ' WAKE_EVENT', enter: true })
  await denied
  assert.doesNotMatch((await read()).content, /SECOND_STEP/)
  policy('Admin', [conversationResource(conversationId)])
  await forbidden(() => call('read', { id }))
})

test('Terminal 上传同时检查文件、产物来源、实例与节点，缓存不能保留已撤销文件', async t => {
  const { plugins, conversationId, kernel, create, call, cwd, policy } = await fixture(t)
  const id = await create('Upload')
  const sourcePath = 'example.txt'
  writeFileSync(join(cwd, sourcePath), 'terminal')
  const file = workspaceFileRef({ nodeId: 'local', cwd }, sourcePath)
  const artifact = await kernel.conversations.createArtifact(conversationId, { name: 'artifact.txt', bytes: Buffer.from('artifact') })
  const upload = () => call<{ path: string }>('upload_attachment', { id, sourcePath })
  const list = () => call<{ items: unknown[] }>('list_workspace_files', { id })
  assert.equal((await list()).items.length, 1)
  const stored = await upload()
  assert.ok(existsSync(stored.path))
  await call('upload_attachment', { id, artifactId: artifact.id })
  policy('Admin', [file])
  assert.deepEqual((await list()).items, [])
  await forbidden(upload)
  for (const scope of [terminal(id), node]) {
    policy('Admin', [scope])
    await forbidden(upload)
    await forbidden(() => call('upload_attachment', { id, artifactId: artifact.id }))
  }
  policy('Admin', [conversationResource(conversationId)], 'user:owner')
  await forbidden(() => plugins.invokeAction(provider, 'upload_attachment', { id, conversationId, artifactId: artifact.id }))
  policy('Admin')
  await call('close', { id })
  assert.ok(!existsSync(stored.path))
})
