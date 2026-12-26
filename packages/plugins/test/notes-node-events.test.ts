import assert from 'node:assert/strict'
import { readdir, rm, utimes } from 'node:fs/promises'
import path from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import type { PluginServiceSpec } from '@helmx/protocol'
import { createNotesPlugin } from '../src/notes.js'
import { NOTES_META_DOC, NOTES_PLUGIN_ID, NOTES_PROFILE_ID, NOTES_VAULT_SUBDIRS, type NotesMetaDoc, type SearchNotesResult } from '../src/notes/contracts.js'
import { createSimulatedRemoteFabricFactory, openNotesTestDir, type SimulatedRemoteNodeSpec } from './helpers/notes-test-harness.js'
import { deferred, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

async function openRemoteNotes(t: TestContext) {
  const dir = await openNotesTestDir(t, 'helmx-notes-events-', { 'a.md': '# Alpha' })
  const remote: SimulatedRemoteNodeSpec = {
    nodeId: 'remote', platform: process.platform === 'win32' ? 'win32' : 'linux', online: true, connectedAt: 100,
  }
  const beforeProfile = vi.fn<() => Promise<void> | void>()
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
      k.onEvent('profile.changed', beforeProfile)
    },
  })
  await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { id: 'external', nodeId: remote.nodeId, path: dir })
  const scans: string[] = []
  const roots: string[] = []
  const scopedFs = kernel.envFabric.scopedFs.bind(kernel.envFabric)
  const spy = vi.spyOn(kernel.envFabric, 'scopedFs').mockImplementation(target => {
    const fs = scopedFs(target)
    const scan = fs.scanTree.bind(fs)
    fs.scanTree = async (...args) => {
      scans.push(target.nodeId)
      roots.push(target.rootPath)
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
  const setDefault = async (cwd: string) => {
    const profile = await kernel.profiles.get(NOTES_PROFILE_ID)
    assert.ok(profile)
    const before = rev()
    await kernel.profiles.save({ ...profile, nodeId: remote.nodeId, cwd })
    await waitFor(() => rev() > before)
  }
  return { kernel, service, emit, rev, scans, roots, beforeNode, beforeScan, beforeProfile, setDefault }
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

  await Promise.all([emit(300), emit(400)])
  assert.equal(rev(), before + 7)
})

function pause<T = void>() {
  const entered = deferred<T>()
  const resume = deferred<void>()
  return {
    started: entered.promise, resume: () => resume.resolve(),
    wait(value: T) {
      entered.resolve(value)
      return resume.promise
    },
  }
}

for (const { stop, name } of [
  { stop: 'service', name: 'Notes stops a pending node change before it can access the vault after profile lookup' },
  { stop: 'hub', name: 'Notes ignores node events during Hub shutdown, including a profile lookup already in flight' },
]) test(name, async t => {
  const { kernel, service, emit, rev, scans } = await openRemoteNotes(t)
  const profile = stop === 'service' ? await kernel.profiles.get(NOTES_PROFILE_ID) : undefined
  const gate = pause()
  const get = vi.spyOn(kernel.profiles, 'get').mockImplementationOnce(async () => {
    await gate.wait()
    return profile
  })
  t.onTestFinished(() => get.mockRestore())
  const before = rev()
  const change = emit(stop === 'service' ? 200 : null)
  await gate.started
  if (stop === 'hub') {
    const closing = vi.spyOn(kernel, 'isClosing', 'get').mockReturnValue(true)
    t.onTestFinished(() => closing.mockRestore())
    gate.resume()
    await change
    await emit(200)
  } else {
    const queued = emit(300)
    const stopping = service.stop()
    gate.resume()
    await Promise.all([change, queued, stopping])
  }
  assert.deepEqual({ scans, rev: rev(), reads: get.mock.calls.length }, { scans: [], rev: before, reads: 1 })
  if (stop === 'hub') return
  await service.start()
  await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', { vault: 'external' })
  scans.length = 0
  await emit(300, 15301)
  assert.deepEqual({ scans, rev: rev() }, { scans: [], rev: before })
})

test('Notes restores remote default directories and both indexes across an immediate reconnect', async t => {
  const { kernel, emit, rev, scans, setDefault } = await openRemoteNotes(t)
  const cwd = await openNotesTestDir(t)
  await setDefault(cwd)
  await rm(cwd, { recursive: true })
  scans.length = 0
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
  const gate = pause<AbortSignal | undefined>()
  beforeScan.mockImplementationOnce(gate.wait)
  const before = rev()
  const change = emit(200)
  const signal = await gate.started
  const stale = pause()
  beforeNode.mockImplementationOnce(() => stale.wait())
  const delayed = emit(300)
  await stale.started
  const stop = service.stop()
  gate.resume()
  await Promise.all([change, stop])
  assert.ok(signal?.aborted)
  assert.equal(rev(), before)
  await service.start()
  await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', { vault: 'external' })
  scans.length = 0
  stale.resume()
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

test('Notes ignores a delayed heartbeat from the previous connection but accepts a real clock rollback', async t => {
  const { emit, rev, scans, beforeNode } = await openRemoteNotes(t)
  const before = rev()
  const gate = pause()
  beforeNode.mockImplementationOnce(() => gate.wait())
  const delayed = emit(100, 15100)
  await gate.started
  await emit(null)
  await emit(200)
  gate.resume()
  await delayed
  await emit(200, 15200)
  assert.deepEqual({ scans, rev: rev() }, { scans: ['remote'], rev: before + 2 })
  await emit(100)
  assert.deepEqual({ scans, rev: rev() }, { scans: ['remote', 'remote'], rev: before + 3 })

  const offline = deferred<void>()
  beforeNode.mockImplementationOnce(() => offline.promise)
  const heartbeat = emit(100, 30100)
  await emit(null)
  offline.resolve()
  await heartbeat
  assert.equal(rev(), before + 4)
  await emit(100)
  assert.deepEqual({ scans, rev: rev() }, { scans: ['remote', 'remote', 'remote'], rev: before + 5 })
})

test('Notes initializes a new default cwd on an already online node without a reconnect', async t => {
  const { kernel, emit, roots, setDefault } = await openRemoteNotes(t)
  const base = await openNotesTestDir(t)
  const cwd = path.join(base, 'new')
  await setDefault(base)
  await setDefault(cwd)
  const profile = await kernel.profiles.get(NOTES_PROFILE_ID)
  assert.ok(profile)
  await kernel.profiles.save({ ...profile, name: 'Renamed' })
  await emit(100, 15100)
  assert.deepEqual((await readdir(cwd)).sort(), [...NOTES_VAULT_SUBDIRS].sort())
  assert.deepEqual(roots, [base, cwd])
})

test('Notes does not let a reconnect waiting on mkdir overwrite the replacement default index', async t => {
  const { kernel, emit, roots, setDefault } = await openRemoteNotes(t)
  const a = await openNotesTestDir(t, 'notes-a-', { 'note.md': '# Before' })
  const b = await openNotesTestDir(t, 'notes-b-', { 'note.md': '# Switch' })
  for (const cwd of [a, b]) await utimes(path.join(cwd, 'note.md'), 1000, 1000)
  await setDefault(a)
  await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', {})
  roots.length = 0
  const gate = pause()
  const env = kernel.envFabric.envFor('remote', a)
  const createDir = env.createDir.bind(env)
  env.createDir = async (...args) => {
    await gate.wait()
    return createDir(...args)
  }
  const spy = vi.spyOn(kernel.envFabric, 'envFor').mockReturnValueOnce(env)
  t.onTestFinished(() => spy.mockRestore())
  const change = emit(200)
  await gate.started
  try {
    await setDefault(b)
  } finally {
    gate.resume()
    await change
  }
  const hits = async (query: string) =>
    (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'search', { vault: 'default', query }) as SearchNotesResult).hits.length
  assert.deepEqual({ old: await hits('Before'), current: await hits('Switch') }, { old: 0, current: 1 })
  assert.equal(roots.includes(a), false)
  assert.equal(roots.filter(root => root === b).length, 1)
})

test('Notes skips a queued default scan when the profile changes during the external scan', async t => {
  const { kernel, emit, roots, rev, setDefault, beforeScan, beforeProfile } = await openRemoteNotes(t)
  const a = await openNotesTestDir(t)
  const b = await openNotesTestDir(t)
  await setDefault(a)
  roots.length = 0
  const before = rev()
  const gate = pause()
  beforeScan.mockImplementationOnce(() => gate.wait())
  const change = emit(200)
  await gate.started
  // Saving persists the new coordinates before all profile.changed listeners have run.
  const deliver = deferred<void>()
  beforeProfile.mockImplementationOnce(() => deliver.promise)
  try {
    const profile = await kernel.profiles.get(NOTES_PROFILE_ID)
    assert.ok(profile)
    await kernel.profiles.save({ ...profile, cwd: b })
  } finally {
    gate.resume()
    await change
    deliver.resolve()
  }
  await waitFor(() => rev() === before + 2)
  assert.deepEqual(roots.slice(1), [b])
})
