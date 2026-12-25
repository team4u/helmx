import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { test, vi, type TestContext } from 'vitest'
import type { PluginServiceSpec } from '@helmx/protocol'
import { createNotesPlugin } from '../src/notes.js'
import { NOTES_META_DOC, NOTES_PLUGIN_ID, NOTES_PROFILE_ID, NOTES_VAULT_SUBDIRS, type NotesMetaDoc } from '../src/notes/contracts.js'
import { createSimulatedRemoteFabricFactory, openNotesTestDir, type SimulatedRemoteNodeSpec } from './helpers/notes-test-harness.js'
import { deferred, openMinimalRuntime } from './helpers/plugin-test-env.js'

async function openRemoteNotes(t: TestContext) {
  const dir = await openNotesTestDir(t, 'helmx-notes-events-', { 'a.md': '# Alpha' })
  const remote: SimulatedRemoteNodeSpec = {
    nodeId: 'remote', platform: process.platform === 'win32' ? 'win32' : 'linux', online: true, connectedAt: 100,
  }
  const beforeNode = vi.fn<() => Promise<void> | void>()
  const beforeScan = vi.fn<(signal?: AbortSignal) => Promise<void> | void>()
  const plugin = createNotesPlugin()
  let service!: PluginServiceSpec
  const { kernel } = await openMinimalRuntime([{
    ...plugin,
    definePlugin(ctx) {
      return plugin.definePlugin({ ...ctx, service(spec) { service = spec; ctx.service(spec) } })
    },
  }], {
    t, execution: createSimulatedRemoteFabricFactory([remote]).factory,
    async beforeStart(k) {
      await k.nodes.issueNodeToken(remote.nodeId)
      k.onEvent('node.changed', beforeNode)
    },
  })
  await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { id: 'external', nodeId: remote.nodeId, path: dir })
  const scans: string[] = []
  const scopedFs = kernel.envFabric.scopedFs.bind(kernel.envFabric)
  const spy = vi.spyOn(kernel.envFabric, 'scopedFs').mockImplementation(target => {
    const fs = scopedFs(target)
    const scan = fs.scanTree.bind(fs)
    fs.scanTree = async (...args) => {
      scans.push(target.nodeId)
      await beforeScan(args[1])
      return scan(...args)
    }
    return fs
  })
  t.onTestFinished(() => spy.mockRestore())
  const rev = () => (kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc).rev
  const emit = (connectedAt: number | null, lastSeenAt = connectedAt, removed = false) => {
    remote.online = connectedAt !== null
    if (connectedAt !== null) remote.connectedAt = connectedAt
    const node = kernel.nodes.listNodesSync().find(n => n.id === remote.nodeId)!
    if (lastSeenAt !== null) node.lastSeenAt = lastSeenAt
    return kernel.emitHostEvent('node.changed', { type: 'node.changed', node, removed })
  }
  return { kernel, service, emit, rev, scans, beforeNode, beforeScan }
}

test('Notes ignores heartbeats on an already connected node and after each connection change', async t => {
  const { kernel, emit, rev, scans } = await openRemoteNotes(t)
  const profile = vi.spyOn(kernel.profiles, 'get')
  t.onTestFinished(() => profile.mockRestore())
  const before = rev()
  await emit(100, 15101)
  await emit(100, 30101)
  assert.deepEqual({ scans, rev: rev(), reads: profile.mock.calls.length }, { scans: [], rev: before, reads: 0 })

  await Promise.all([emit(200), emit(200, 201)])
  assert.equal(rev(), before + 1)
  assert.deepEqual(scans, ['remote'])
  await emit(null)
  assert.equal(rev(), before + 2)
  await emit(200)
  assert.equal(rev(), before + 3)
  await emit(null, null, true)
  assert.equal(rev(), before + 4)
  await emit(200)
  await emit(200, 15201)
  assert.equal(rev(), before + 5)
  assert.deepEqual(scans, ['remote', 'remote', 'remote'])
})

test('Notes stops a pending node change before it can access the vault after profile lookup', async t => {
  const { kernel, service, emit, rev, scans } = await openRemoteNotes(t)
  const profile = await kernel.profiles.get(NOTES_PROFILE_ID)
  const started = deferred<void>()
  const resume = deferred<void>()
  const get = vi.spyOn(kernel.profiles, 'get').mockImplementationOnce(async () => {
    started.resolve()
    await resume.promise
    return profile
  })
  t.onTestFinished(() => get.mockRestore())
  const before = rev()
  const change = emit(200)
  await started.promise
  const queued = emit(300)
  const stop = service.stop()
  resume.resolve()
  await Promise.all([change, queued, stop])
  assert.deepEqual({ scans, rev: rev(), reads: get.mock.calls.length }, { scans: [], rev: before, reads: 1 })
  await service.start()
  await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', { vault: 'external' })
  scans.length = 0
  await emit(300, 15301)
  assert.deepEqual({ scans, rev: rev() }, { scans: [], rev: before })
})

test('Notes ignores node events during Hub shutdown, including a profile lookup already in flight', async t => {
  const { kernel, emit, rev, scans } = await openRemoteNotes(t)
  const before = rev()
  const started = deferred<void>()
  const resume = deferred<void>()
  const lookup = vi.spyOn(kernel.profiles, 'get').mockImplementationOnce(async () => {
    started.resolve()
    await resume.promise
    return undefined
  })
  const pending = emit(null)
  await started.promise
  const closing = vi.spyOn(kernel, 'isClosing', 'get').mockReturnValue(true)
  try {
    resume.resolve()
    await pending
    await emit(200)
    assert.deepEqual({ reads: lookup.mock.calls.length, scans, rev: rev() }, { reads: 1, scans: [], rev: before })
  } finally {
    closing.mockRestore()
    lookup.mockRestore()
  }
})

test('Notes restores remote default directories and both indexes across an immediate reconnect', async t => {
  const { kernel, emit, rev, scans } = await openRemoteNotes(t)
  const cwd = await openNotesTestDir(t)
  const profile = await kernel.profiles.get(NOTES_PROFILE_ID)
  assert.ok(profile)
  await kernel.profiles.save({ ...profile, nodeId: 'remote', cwd })
  const before = rev()
  await Promise.all([emit(null), emit(100), emit(100, 15100)])
  assert.equal(rev(), before + 2)
  assert.deepEqual(scans, ['remote', 'remote'])
  assert.deepEqual((await readdir(cwd)).sort(), [...NOTES_VAULT_SUBDIRS].sort())
  const env = vi.spyOn(kernel.envFabric, 'envFor')
  t.onTestFinished(() => env.mockRestore())
  await emit(100, 30100)
  assert.equal(env.mock.calls.length, 0)
  assert.equal(rev(), before + 2)
})

test('Notes aborts a reconnect scan at stop and ignores events captured by the previous subscription', async t => {
  const { kernel, service, emit, rev, scans, beforeNode, beforeScan } = await openRemoteNotes(t)
  const started = deferred<AbortSignal | undefined>()
  const resume = deferred<void>()
  beforeScan.mockImplementationOnce(signal => { started.resolve(signal); return resume.promise })
  const before = rev()
  const change = emit(200)
  const signal = await started.promise
  const captured = deferred<void>()
  const stale = deferred<void>()
  beforeNode.mockImplementationOnce(() => { captured.resolve(); return stale.promise })
  const delayed = emit(300)
  await captured.promise
  const stop = service.stop()
  resume.resolve()
  await Promise.all([change, stop])
  assert.ok(signal?.aborted)
  assert.equal(rev(), before)
  await service.start()
  await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', { vault: 'external' })
  scans.length = 0
  stale.resolve()
  await delayed
  await emit(300, 15300)
  assert.deepEqual({ scans, rev: rev() }, { scans: [], rev: before })
})

test('Notes seeds offline nodes on enable and refreshes only when they come online', async t => {
  const { kernel, emit, rev, scans } = await openRemoteNotes(t)
  await kernel.plugins.disable(NOTES_PLUGIN_ID)
  await emit(null)
  assert.deepEqual(scans, [])
  await kernel.plugins.enable(NOTES_PLUGIN_ID)
  await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', { vault: 'default' })
  scans.length = 0
  const before = rev()
  await emit(null)
  assert.equal(rev(), before)
  await emit(100)
  await emit(100, 15100)
  assert.deepEqual({ scans, rev: rev() }, { scans: ['remote'], rev: before + 1 })
})
