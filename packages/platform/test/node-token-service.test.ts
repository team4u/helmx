/**
 * `NodeTokenService` (`@helmx/platform`) contract: node join tokens are issued as `nodeId:secret`, only their
 * sha256 digests land in `config.json.nodes` (every other config key preserved), the in-memory table answers the
 * fail-closed authenticator, malformed persisted tables fail explicitly, plaintext tokens are registered for
 * outbound redaction until rotation / removal / disposal, and every mutation persists BEFORE committing memory,
 * redactions, or the caller's commit hooks (serialized, so concurrent mutations never clobber the snapshot).
 *
 * The service satisfies the kernel's `NodeCredentialPort` structurally; the structural fit itself is checked where
 * the composition root injects `createPlatform` into `KernelRuntime.open` (kernel / hub typecheck).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import { HelmxError } from '@helmx/protocol'
import { JsonConfigFile } from '@helmx/env-io'
import { cleanupDir, makeTempDir, snapshotFiles } from '@helmx/test-kit/node'
import { deferred } from '@helmx/test-kit'
import { NodeTokenService, type NodeTokenConfigPort } from '../src/index.js'

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

function harness(dataDir: string) {
  const live = new Set<string>()
  const tokens = new NodeTokenService(new JsonConfigFile(join(dataDir, 'config.json')), {
    addRedaction: (secret) => {
      live.add(secret)
      return () => {
        live.delete(secret)
      }
    },
  })
  return { tokens, live, config: new JsonConfigFile(join(dataDir, 'config.json')) }
}

const isHelmx = (code: string, status: number) => (err: unknown) => err instanceof HelmxError && err.code === code && err.status === status

test('issueToken: nodeId:secret format, only the sha256 digest lands in config.json.nodes (other keys preserved), plaintext registered for redaction', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-node-token-issue-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  // Another config.json consumer (model defaults / account setup) already owns keys in the same file.
  await new JsonConfigFile(join(dataDir, 'config.json')).update({ model: 'faux/faux-1', auth: { setup: true }, nested: { a: 1 } })
  const { tokens, live, config } = harness(dataDir)

  const hookOrder: string[] = []
  const issued = await tokens.issueToken('gpu-box', ({ token, createdAt }) => {
    hookOrder.push('afterCommit')
    // The commit hook runs after the digest is live, so the authenticator already accepts the new token.
    assert.equal(tokens.digestOf('gpu-box'), sha256(token))
    return { token, createdAt, persisted: config.get() }
  })
  assert.deepEqual(hookOrder, ['afterCommit'])
  assert.match(issued.token, /^gpu-box:[A-Za-z0-9_-]{32}$/, 'token is nodeId:secret with a 24-byte base64url secret')
  assert.ok(Number.isFinite(issued.createdAt) && issued.createdAt <= Date.now())
  const persisted = await issued.persisted
  assert.deepEqual(persisted['nodes'], { 'gpu-box': sha256(issued.token) }, 'config.json.nodes stores the sha256 digest of the whole token')
  assert.equal(persisted['model'], 'faux/faux-1', 'other config.json keys are preserved')
  assert.deepEqual(persisted['auth'], { setup: true })
  assert.deepEqual(persisted['nested'], { a: 1 })
  assert.ok(!JSON.stringify(persisted).includes(issued.token), 'plaintext token is never written to disk')
  assert.ok(!JSON.stringify(persisted).includes(issued.token.slice('gpu-box:'.length)), 'plaintext secret is never written to disk')

  assert.equal(tokens.has('gpu-box'), true)
  assert.equal(tokens.digestOf('gpu-box'), sha256(issued.token))
  assert.equal(tokens.digestOf('unknown'), undefined, 'unregistered nodes have no digest (fail-closed authentication)')
  assert.deepEqual([...tokens.nodeIds()], ['gpu-box'])
  assert.deepEqual([...live].sort(), [issued.token, issued.token.slice('gpu-box:'.length)].sort(), 'token and secret are both redacted')
})

test('load: a fresh instance reads the persisted table (restart semantics); missing table is empty; malformed tables fail explicitly', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-node-token-load-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const first = harness(dataDir)
  const issued = await first.tokens.issueToken('restart-node', (x) => x)
  await first.tokens.dispose()
  assert.equal(first.live.size, 0, 'dispose releases every plaintext redaction')

  const second = harness(dataDir)
  await second.tokens.load()
  assert.equal(second.tokens.digestOf('restart-node'), sha256(issued.token), 'the digest table survives a restart')
  assert.equal(second.live.size, 0, 'loading digests registers no plaintext (none exists anymore)')

  const emptyDir = await makeTempDir('helmx-node-token-empty-')
  t.after(() => cleanupDir(emptyDir), { timeout: 60_000 })
  const empty = harness(emptyDir)
  await empty.tokens.load()
  assert.deepEqual([...empty.tokens.nodeIds()], [])

  for (const [label, nodes] of [
    ['array', ['a']],
    ['string', 'gpu-box'],
    ['non-string digest', { 'gpu-box': 42 }],
    ['empty digest', { 'gpu-box': '' }],
  ] as const) {
    const dir = await makeTempDir(`helmx-node-token-corrupt-${label.replace(/\s+/g, '-')}-`)
    t.after(() => cleanupDir(dir), { timeout: 60_000 })
    await new JsonConfigFile(join(dir, 'config.json')).update({ nodes } as Record<string, unknown>)
    const { tokens } = harness(dir)
    await assert.rejects(() => tokens.load(), isHelmx('config_corrupt', 500), `${label}: must fail explicitly instead of silently dropping`)
    assert.deepEqual([...tokens.nodeIds()], [], 'a corrupt table loads nothing')
  }
})

test('assertIssuableNodeId: local cannot be issued, malformed nodeIds are validation errors', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-node-token-nodeid-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const { tokens } = harness(dataDir)
  assert.throws(() => tokens.assertIssuableNodeId('local'), isHelmx('cannot_issue_local', 400))
  for (const invalid of ['', '_lead', '-lead', 'has space', 'a'.repeat(129), 'bad/id']) {
    assert.throws(() => tokens.assertIssuableNodeId(invalid), isHelmx('validation_error', 400), `${JSON.stringify(invalid)} must be rejected`)
  }
  tokens.assertIssuableNodeId('A.b_c-1')
  await assert.rejects(() => tokens.issueToken('local', () => undefined), isHelmx('cannot_issue_local', 400))
  assert.deepEqual(await snapshotFiles(dataDir), {}, 'rejected issuances write nothing')
})

test('removeToken: persists removal before the hooks, releases redactions; unknown -> 404, local -> 400', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-node-token-remove-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const { tokens, live, config } = harness(dataDir)
  const issued = await tokens.issueToken('gpu-box', (x) => x)
  await tokens.issueToken('keep-box', () => undefined)
  assert.equal(live.size, 4)

  await assert.rejects(() => tokens.removeToken('missing', { beforeRelease: () => undefined, afterRelease: () => undefined }), isHelmx('not_found', 404))
  await assert.rejects(() => tokens.removeToken('local', { beforeRelease: () => undefined, afterRelease: () => undefined }), isHelmx('cannot_remove_local_node', 400))

  const order: string[] = []
  await tokens.removeToken('gpu-box', {
    beforeRelease: () => {
      order.push('beforeRelease')
      assert.equal(tokens.has('gpu-box'), false, 'the removal is live before the listeners run')
    },
    afterRelease: () => {
      order.push('afterRelease')
      assert.equal(live.has(issued.token), false, 'plaintext redactions are released before the connection is severed')
    },
  })
  assert.deepEqual(order, ['beforeRelease', 'afterRelease'])
  assert.equal(tokens.has('gpu-box'), false)
  assert.equal(tokens.digestOf('gpu-box'), undefined)
  assert.deepEqual((await config.get())['nodes'], { 'keep-box': tokens.digestOf('keep-box') })
  assert.equal(live.size, 2, 'only the removed node redactions are released')
})

test('rotation: a re-issued token replaces the digest and swaps the plaintext redactions', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-node-token-rotate-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const { tokens, live, config } = harness(dataDir)
  const first = await tokens.issueToken('gpu-box', (x) => x)
  const second = await tokens.issueToken('gpu-box', (x) => x)
  assert.notEqual(first.token, second.token)
  assert.equal(tokens.digestOf('gpu-box'), sha256(second.token))
  assert.deepEqual((await config.get())['nodes'], { 'gpu-box': sha256(second.token) }, 'one digest per node')
  assert.equal(live.has(first.token), false, 'the rotated-out plaintext is no longer registered')
  assert.equal(live.has(second.token), true)
  assert.equal(live.size, 2)
})

test('persist-before-commit: a failed config.json write commits nothing (memory, redactions, hooks); concurrent issues serialize', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-node-token-atomic-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const file = new JsonConfigFile(join(dataDir, 'config.json'))
  const config: NodeTokenConfigPort = { get: () => file.get(), update: (patch) => file.update(patch) }
  const live = new Set<string>()
  const tokens = new NodeTokenService(config, {
    addRedaction: (secret) => {
      live.add(secret)
      return () => {
        live.delete(secret)
      }
    },
  })
  const issued = await tokens.issueToken('rotate-target', (x) => x)
  const before = await snapshotFiles(dataDir)

  const origUpdate = config.update
  config.update = async () => {
    throw new Error('disk full')
  }
  try {
    await assert.rejects(
      () => tokens.issueToken('rotate-target', () => new Error('commit hook must not run')),
      /disk full/,
    )
    await assert.rejects(
      () => tokens.issueToken('brand-new', () => new Error('commit hook must not run')),
      /disk full/,
    )
    await assert.rejects(
      () => tokens.removeToken('rotate-target', { beforeRelease: () => new Error('must not run'), afterRelease: () => new Error('must not run') }),
      /disk full/,
    )
  } finally {
    config.update = origUpdate
  }
  assert.equal(tokens.has('brand-new'), false, 'a failed issue registers nothing')
  assert.equal(tokens.digestOf('rotate-target'), sha256(issued.token), 'a failed rotation keeps the previous digest')
  assert.deepEqual(await snapshotFiles(dataDir), before, 'failed writes leave config.json byte-identical')
  assert.equal(live.size, 2, 'failed writes keep the previous plaintext redactions registered')

  // Serialization: the second concurrent issue waits for the first write (no stale snapshot clobber).
  const firstWriteEntered = deferred<void>()
  const releaseFirstWrite = deferred<void>()
  let writes = 0
  config.update = async (patch) => {
    writes += 1
    if (writes === 1) {
      firstWriteEntered.resolve()
      await releaseFirstWrite.promise
    }
    return origUpdate(patch)
  }
  const pA = tokens.issueToken('conc-a', () => undefined)
  await firstWriteEntered.promise
  const pB = tokens.issueToken('conc-b', () => undefined)
  assert.equal(writes, 1, 'the second mutation must wait for the first write')
  releaseFirstWrite.resolve()
  await Promise.all([pA, pB])
  assert.deepEqual(
    (await file.get())['nodes'],
    { 'rotate-target': tokens.digestOf('rotate-target'), 'conc-a': tokens.digestOf('conc-a'), 'conc-b': tokens.digestOf('conc-b') },
    'both concurrent digests and the pre-existing one are persisted',
  )
  assert.equal(live.size, 6)
  await tokens.dispose()
  assert.equal(live.size, 0, 'dispose drains the queue and releases every redaction')
})
