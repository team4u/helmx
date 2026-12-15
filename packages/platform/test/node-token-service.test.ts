/**
 * `NodeTokenService` (`@helmx/platform`) contract: `nodeId:secret` issuance, sha256 digest persistence,
 * restart load & corrupt table rejection, nodeId validation, rotation/removal hooks & redaction lifecycle,
 * persist-before-commit serialization, multi-instance in-lock merging, and beforeRename/retry final guards.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { getJsonConfigGeneration, JsonConfigFile } from '@helmx/env-io'
import { snapshotFiles, useTempDir } from '@helmx/test-kit/node'
import { deferred } from '@helmx/test-kit'
import { NodeTokenService, type NodeTokenConfigPort, type PlatformWriteOptions } from '../src/index.js'
import {
  errnoError,
  guardUntilHostCloses,
  isAtomicWriteTemp,
  isHelmx,
  makeRedactionTracker,
  spyConfigRename,
  spyTempClose,
} from './helpers/platform-fixtures.js'

const sha256 = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex')
const nodesOf = async (dir: string) => (await new JsonConfigFile(join(dir, 'config.json')).get())['nodes'] as Record<string, string>
const NOOP_HOOKS = { beforeRelease: () => undefined, afterRelease: () => undefined }

function harness(dataDir: string, writeOptions?: PlatformWriteOptions) {
  const { live, addRedaction } = makeRedactionTracker()
  const config = new JsonConfigFile(join(dataDir, 'config.json'))
  return { tokens: new NodeTokenService(config, { addRedaction }, writeOptions), live, config }
}

test('issue/load/validate/rotate/remove lifecycle: digest-only persistence, redactions, hooks, and corrupt-table errors', async (t) => {
  const dataDir = useTempDir(t, 'helmx-node-token-life-')
  await new JsonConfigFile(join(dataDir, 'config.json')).update({ model: 'faux/faux-1', auth: { setup: true }, nested: { a: 1 } })
  const { tokens, live, config } = harness(dataDir)

  // Issue + commit hook ordering + redaction + sibling keys preserved
  const order: string[] = []
  const issued = await tokens.issueToken('gpu-box', ({ token, createdAt }) => {
    order.push('afterCommit')
    assert.equal(tokens.digestOf('gpu-box'), sha256(token))
    return { token, createdAt, persisted: config.get() }
  })
  assert.deepEqual(order, ['afterCommit'])
  assert.match(issued.token, /^gpu-box:[A-Za-z0-9_-]{32}$/)
  const persisted = await issued.persisted
  assert.deepEqual(persisted['nodes'], { 'gpu-box': sha256(issued.token) })
  assert.deepEqual([persisted['model'], persisted['auth'], persisted['nested']], ['faux/faux-1', { setup: true }, { a: 1 }])
  assert.ok(!JSON.stringify(persisted).includes(issued.token.slice('gpu-box:'.length)))
  assert.equal(tokens.digestOf('unknown'), undefined)
  assert.deepEqual([...live].sort(), [issued.token, issued.token.slice('gpu-box:'.length)].sort())

  // Restart load + dispose releases redactions
  await tokens.dispose()
  assert.equal(live.size, 0)
  const reloaded = harness(dataDir)
  await reloaded.tokens.load()
  assert.equal(reloaded.tokens.digestOf('gpu-box'), sha256(issued.token))
  assert.equal(reloaded.live.size, 0)

  // Empty & corrupt tables
  const empty = harness(useTempDir(t, 'helmx-nt-empty-'))
  await empty.tokens.load()
  assert.deepEqual([...empty.tokens.nodeIds()], [])
  for (const nodes of [['a'], 'gpu-box', { 'gpu-box': 42 }, { 'gpu-box': '' }]) {
    const dir = useTempDir(t, 'helmx-nt-corrupt-')
    await new JsonConfigFile(join(dir, 'config.json')).update({ nodes } as Record<string, unknown>)
    const h = harness(dir)
    await assert.rejects(() => h.tokens.load(), isHelmx('config_corrupt', 500))
    assert.deepEqual([...h.tokens.nodeIds()], [])
  }

  // NodeId validation
  const dVal = useTempDir(t, 'helmx-nt-val-')
  const hVal = harness(dVal)
  assert.throws(() => hVal.tokens.assertIssuableNodeId('local'), isHelmx('cannot_issue_local', 400))
  for (const bad of ['', '_lead', '-lead', 'has space', 'a'.repeat(129), 'bad/id']) {
    assert.throws(() => hVal.tokens.assertIssuableNodeId(bad), isHelmx('validation_error', 400))
  }
  hVal.tokens.assertIssuableNodeId('A.b_c-1')
  await assert.rejects(() => hVal.tokens.issueToken('local', () => undefined), isHelmx('cannot_issue_local', 400))
  assert.deepEqual(await snapshotFiles(dVal), {})

  // Rotation swaps digest & redactions; removeToken persists before hooks and releases redactions
  const hRot = harness(useTempDir(t, 'helmx-nt-rot-'))
  const first = await hRot.tokens.issueToken('gpu-box', (x) => x)
  const second = await hRot.tokens.issueToken('gpu-box', (x) => x)
  assert.notEqual(first.token, second.token)
  assert.equal(hRot.tokens.digestOf('gpu-box'), sha256(second.token))
  assert.ok(!hRot.live.has(first.token) && hRot.live.has(second.token) && hRot.live.size === 2)

  await hRot.tokens.issueToken('keep-box', () => undefined)
  await assert.rejects(() => hRot.tokens.removeToken('missing', NOOP_HOOKS), isHelmx('not_found', 404))
  await assert.rejects(() => hRot.tokens.removeToken('local', NOOP_HOOKS), isHelmx('cannot_remove_local_node', 400))
  const rmOrder: string[] = []
  await hRot.tokens.removeToken('gpu-box', {
    beforeRelease: () => { rmOrder.push('before'); assert.equal(hRot.tokens.has('gpu-box'), false) },
    afterRelease: () => { rmOrder.push('after'); assert.equal(hRot.live.has(second.token), false) },
  })
  assert.deepEqual(rmOrder, ['before', 'after'])
  assert.equal(hRot.live.size, 2)
})

test('persist-before-commit, serialization, multi-instance in-lock merge, and mid-flight corruption', async (t) => {
  // 1. Failed write commits nothing; concurrent issues serialize
  const d1 = useTempDir(t, 'helmx-nt-atomic-')
  const file = new JsonConfigFile(join(d1, 'config.json'))
  const cfg: NodeTokenConfigPort = { get: () => file.get(), updateBy: (m, o) => file.updateBy(m, o) }
  const { live, addRedaction } = makeRedactionTracker()
  const tokens = new NodeTokenService(cfg, { addRedaction })
  const seeded = await tokens.issueToken('rotate-target', (x) => x)
  const before = await snapshotFiles(d1)

  const orig = cfg.updateBy
  cfg.updateBy = async () => { throw new Error('disk full') }
  try {
    await assert.rejects(() => tokens.issueToken('rotate-target', () => new Error('no')), /disk full/)
    await assert.rejects(() => tokens.issueToken('brand-new', () => new Error('no')), /disk full/)
    await assert.rejects(() => tokens.removeToken('rotate-target', { beforeRelease: () => new Error('no'), afterRelease: () => new Error('no') }), /disk full/)
  } finally { cfg.updateBy = orig }
  assert.equal(tokens.has('brand-new'), false)
  assert.equal(tokens.digestOf('rotate-target'), sha256(seeded.token))
  assert.deepEqual(await snapshotFiles(d1), before)

  const entered = deferred<void>(); const release = deferred<void>()
  let writes = 0
  cfg.updateBy = async (m, o) => { if (++writes === 1) { entered.resolve(); await release.promise } return orig(m, o) }
  const pA = tokens.issueToken('conc-a', () => undefined)
  await entered.promise
  const pB = tokens.issueToken('conc-b', () => undefined)
  assert.equal(writes, 1)
  release.resolve()
  await Promise.all([pA, pB])
  assert.deepEqual(await nodesOf(d1), { 'rotate-target': tokens.digestOf('rotate-target')!, 'conc-a': tokens.digestOf('conc-a')!, 'conc-b': tokens.digestOf('conc-b')! })
  await tokens.dispose()
  assert.equal(live.size, 0)

  // 2. Two independent instances merge in-lock without clobbering sibling nodes or root keys
  const d2 = useTempDir(t, 'helmx-nt-two-')
  const root = { model: 'faux/faux-1', auth: { setup: true, tokens: { t1: 'digest-1' } } }
  await new JsonConfigFile(join(d2, 'config.json')).update({ ...root, nodes: { 'seed-node': sha256('seed-node:old') } })
  const a = harness(d2); const b = harness(d2)
  await a.tokens.load(); await b.tokens.load()
  const iA = await a.tokens.issueToken('a-node', (x) => x)
  const iB = await b.tokens.issueToken('b-node', (x) => x)
  assert.deepEqual(await nodesOf(d2), { 'seed-node': sha256('seed-node:old'), 'a-node': sha256(iA.token), 'b-node': sha256(iB.token) })

  await a.tokens.removeToken('seed-node', NOOP_HOOKS)
  const hooks: string[] = []
  await assert.rejects(() => b.tokens.removeToken('seed-node', { beforeRelease: () => hooks.push('b'), afterRelease: () => hooks.push('a') }), isHelmx('not_found', 404))
  assert.deepEqual(hooks, [])
  const rotA = await a.tokens.issueToken('a-node', (x) => x)
  await b.tokens.removeToken('b-node', NOOP_HOOKS)
  assert.deepEqual(await nodesOf(d2), { 'a-node': sha256(rotA.token) })
  const finalRoot = await new JsonConfigFile(join(d2, 'config.json')).get()
  assert.deepEqual({ model: finalRoot['model'], auth: finalRoot['auth'] }, root)

  // 3. External table corruption after load fails explicitly & commits nothing
  await new JsonConfigFile(join(d2, 'config.json')).update({ nodes: { 'a-node': '', other: 42 } })
  await assert.rejects(() => a.tokens.issueToken('late', () => new Error('no')), isHelmx('config_corrupt', 500))
  await assert.rejects(() => a.tokens.removeToken('a-node', NOOP_HOOKS), isHelmx('config_corrupt', 500))
  assert.equal(a.tokens.digestOf('a-node'), sha256(rotA.token))
})

test('rename & retry windows: host close at temp close or EPERM backoff vetoes commit with zero disk/generation/memory change', async (t) => {
  // 1. Temp-close veto on both issue and remove
  const d1 = useTempDir(t, 'helmx-nt-rename-')
  const seeded = await harness(d1).tokens.issueToken('seeded-node', (x) => x)
  let closed = false
  const h1 = harness(d1, { assertWritable: () => { if (closed) throw new HelmxError('runtime_closed', 'closing', 503) } })
  await h1.tokens.load()
  const canon1 = (await h1.config.getCanonicalPath()) ?? ''
  const gen1 = getJsonConfigGeneration(canon1)
  const openSpy = spyTempClose(() => { closed = true }, isAtomicWriteTemp)
  const ren1 = spyConfigRename(join(d1, 'config.json'))
  try {
    const before = await snapshotFiles(d1)
    await assert.rejects(() => h1.tokens.issueToken('late-node', () => new Error('no')), isHelmx('runtime_closed', 503))
    assert.deepEqual([closed, ren1.attempts(), getJsonConfigGeneration(canon1), h1.tokens.has('late-node'), h1.live.size], [true, 0, gen1, false, 0])
    assert.deepEqual(await snapshotFiles(d1), before)

    closed = false
    await assert.rejects(() => h1.tokens.removeToken('seeded-node', { beforeRelease: () => new Error('no'), afterRelease: () => new Error('no') }), isHelmx('runtime_closed', 503))
    assert.deepEqual([ren1.attempts(), getJsonConfigGeneration(canon1), h1.tokens.digestOf('seeded-node')], [0, gen1, sha256(seeded.token)])
    assert.deepEqual(await snapshotFiles(d1), before)
  } finally { ren1.restore(); openSpy.mockRestore() }

  // 2. EPERM backoff veto
  const d2 = useTempDir(t, 'helmx-nt-retry-')
  const seeded2 = await harness(d2).tokens.issueToken('seeded-node', (x) => x)
  const g2 = guardUntilHostCloses()
  const h2 = harness(d2, g2.options)
  await h2.tokens.load()
  const canon2 = (await h2.config.getCanonicalPath()) ?? ''
  const gen2 = getJsonConfigGeneration(canon2)
  const ren2 = spyConfigRename(join(d2, 'config.json'), () => { g2.close(); throw errnoError('EPERM') })
  try {
    const before2 = await snapshotFiles(d2)
    await assert.rejects(() => h2.tokens.issueToken('retry-node', () => new Error('no')), isHelmx('runtime_closed', 503))
    assert.deepEqual([ren2.attempts(), getJsonConfigGeneration(canon2), h2.tokens.has('retry-node'), h2.live.size], [1, gen2, false, 0])
    assert.deepEqual(await snapshotFiles(d2), before2)
    assert.deepEqual(await nodesOf(d2), { 'seeded-node': sha256(seeded2.token) })
  } finally { ren2.restore() }
})
