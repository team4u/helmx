/**
 * `NodeTokenService` (`@helmx/platform`) contract: node join tokens are issued as `nodeId:secret`, only their
 * sha256 digests land in `config.json.nodes` (every other config key preserved), the in-memory table answers the
 * fail-closed authenticator, malformed persisted tables fail explicitly, plaintext tokens are registered for
 * outbound redaction until rotation / removal / disposal, and every mutation persists BEFORE committing memory,
 * redactions, or the caller's commit hooks (serialized, so concurrent mutations never clobber the snapshot).
 *
 * * Final-commit guard: the host writability guard is re-checked through `updateBy`'s `beforeRename` right before every
 * committing rename attempt (after the temp write / fsync / close awaits, and again on each transient-lock retry), so a
 * host that turns non-writable while the temp file is being written or during a rename backoff commits nothing — zero
 * rename attempts past the veto, no disk change, no generation bump, no invalidation listener, no memory change, no hook,
 * no redaction.
 *
 * The service satisfies the kernel's `NodeCredentialPort` structurally; the structural fit itself is checked where
 * the composition root injects `createPlatform` into `KernelRuntime.open` (kernel / hub typecheck).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fsp from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { HelmxError } from '@helmx/protocol'
import { getJsonConfigGeneration, JsonConfigFile, onJsonConfigInvalidated } from '@helmx/env-io'
import { cleanupDir, makeTempDir, snapshotFiles } from '@helmx/test-kit/node'
import { deferred } from '@helmx/test-kit'
import { NodeTokenService, type NodeTokenConfigPort, type PlatformWriteOptions } from '../src/index.js'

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
  const config: NodeTokenConfigPort = {
    get: () => file.get(),
    updateBy: (mutate, options) => file.updateBy(mutate, options),
  }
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

  const origUpdate = config.updateBy
  config.updateBy = async () => {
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
    config.updateBy = origUpdate
  }
  assert.equal(tokens.has('brand-new'), false, 'a failed issue registers nothing')
  assert.equal(tokens.digestOf('rotate-target'), sha256(issued.token), 'a failed rotation keeps the previous digest')
  assert.deepEqual(await snapshotFiles(dataDir), before, 'failed writes leave config.json byte-identical')
  assert.equal(live.size, 2, 'failed writes keep the previous plaintext redactions registered')

  // Serialization: the second concurrent issue waits for the first write (no stale snapshot clobber).
  const firstWriteEntered = deferred<void>()
  const releaseFirstWrite = deferred<void>()
  let writes = 0
  config.updateBy = async (mutate, options) => {
    writes += 1
    if (writes === 1) {
      firstWriteEntered.resolve()
      await releaseFirstWrite.promise
    }
    return origUpdate(mutate, options)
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

const nodesOf = async (dataDir: string): Promise<Record<string, string>> =>
  (await new JsonConfigFile(join(dataDir, 'config.json')).get())['nodes'] as Record<string, string>

test('in-lock node-level mutation: two independently loaded instances interleave issue/remove without losing the other node digests or any root field', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-node-token-two-instances-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  // Another config.json consumer owns root keys, and a previously registered node is already on disk.
  const root = { model: 'faux/faux-1', auth: { setup: true, tokens: { t1: 'digest-1' } } }
  await new JsonConfigFile(join(dataDir, 'config.json')).update({ ...root, nodes: { 'seed-node': sha256('seed-node:old') } })
  const a = harness(dataDir)
  const b = harness(dataDir)
  await a.tokens.load()
  await b.tokens.load()
  assert.deepEqual([...a.tokens.nodeIds()], ['seed-node'])
  assert.deepEqual([...b.tokens.nodeIds()], ['seed-node'])

  // Each instance only knows its own commits (no live cross-instance mirror sync), but every write is applied
  // to the latest on-disk table under the lock, so the other instance's entries survive.
  const issuedA = await a.tokens.issueToken('a-node', (x) => x)
  assert.deepEqual(await nodesOf(dataDir), { 'seed-node': sha256('seed-node:old'), 'a-node': sha256(issuedA.token) })
  assert.equal(b.tokens.has('a-node'), false, 'instance B does not mirror entries it did not commit')
  const issuedB = await b.tokens.issueToken('b-node', (x) => x)
  assert.deepEqual(
    await nodesOf(dataDir),
    { 'seed-node': sha256('seed-node:old'), 'a-node': sha256(issuedA.token), 'b-node': sha256(issuedB.token) },
    "B's issue must not drop A's node (no whole-table replacement from a stale local snapshot)",
  )

  // A removes a node both instances know; B's later removal of the same node is decided against the locked disk
  // table (404, nothing written, no hook) rather than against B's stale mirror.
  await a.tokens.removeToken('seed-node', { beforeRelease: () => undefined, afterRelease: () => undefined })
  assert.deepEqual(await nodesOf(dataDir), { 'a-node': sha256(issuedA.token), 'b-node': sha256(issuedB.token) })
  const before = await snapshotFiles(dataDir)
  const hooksRun: string[] = []
  await assert.rejects(
    () =>
      b.tokens.removeToken('seed-node', {
        beforeRelease: () => hooksRun.push('beforeRelease'),
        afterRelease: () => hooksRun.push('afterRelease'),
      }),
    isHelmx('not_found', 404),
  )
  assert.deepEqual(hooksRun, [], 'a removal rejected under the lock runs no hook')
  assert.deepEqual(await snapshotFiles(dataDir), before, 'a rejected removal writes nothing')
  await assert.rejects(() => b.tokens.removeToken('a-node', { beforeRelease: () => undefined, afterRelease: () => undefined }), isHelmx('not_found', 404))

  // Rotation rewrites only the rotated node's digest; B's node survives.
  const rotatedA = await a.tokens.issueToken('a-node', (x) => x)
  assert.deepEqual(await nodesOf(dataDir), { 'a-node': sha256(rotatedA.token), 'b-node': sha256(issuedB.token) })
  await b.tokens.removeToken('b-node', { beforeRelease: () => undefined, afterRelease: () => undefined })
  assert.deepEqual(await nodesOf(dataDir), { 'a-node': sha256(rotatedA.token) })

  // Every root field owned by other writers is preserved byte-for-byte through all node mutations.
  const finalRoot = await new JsonConfigFile(join(dataDir, 'config.json')).get()
  assert.deepEqual({ model: finalRoot['model'], auth: finalRoot['auth'] }, root)
  // A fresh instance (restart) loads exactly the on-disk truth.
  const restarted = harness(dataDir)
  await restarted.tokens.load()
  assert.equal(restarted.tokens.digestOf('a-node'), sha256(rotatedA.token))
  assert.equal(restarted.tokens.has('b-node'), false)
})

test('in-lock node-level mutation: a table corrupted by another writer after load fails explicitly and commits nothing', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-node-token-corrupt-on-write-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const { tokens, live } = harness(dataDir)
  const issued = await tokens.issueToken('seed-node', (x) => x)
  // An external writer corrupts the shared table after this instance loaded it.
  await new JsonConfigFile(join(dataDir, 'config.json')).update({ nodes: { 'seed-node': '', other: 42 } })

  await assert.rejects(() => tokens.issueToken('late-node', () => new Error('commit hook must not run')), isHelmx('config_corrupt', 500))
  await assert.rejects(
    () => tokens.removeToken('seed-node', { beforeRelease: () => new Error('must not run'), afterRelease: () => new Error('must not run') }),
    isHelmx('config_corrupt', 500),
  )
  assert.equal(tokens.has('late-node'), false, 'nothing is committed on a corrupt table')
  assert.equal(tokens.digestOf('seed-node'), sha256(issued.token), 'the local mirror keeps the last committed digest')
  assert.equal(live.size, 2, 'redactions are untouched')
  assert.deepEqual(await nodesOf(dataDir), { 'seed-node': '', other: 42 }, 'the corrupt file is left as found (never reset)')
})

/** The atomic-write temp (`.<uuid>.tmp` sibling of the target), as opposed to the cross-process lock file's own temp. */
function isAtomicWriteTemp(path: string): boolean {
  return /\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(path)
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`simulated system error (${code})`), { code, errno: -4048, syscall: 'rename' })
}

/** Guard that stays permissive until the test flips `closed`; every consultation after that rejects with 503. */
function guardUntilHostCloses(): { options: PlatformWriteOptions; close(): void; checks(): number } {
  let closed = false
  let checks = 0
  return {
    options: {
      assertWritable: () => {
        checks += 1
        if (closed) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      },
    },
    close: () => {
      closed = true
    },
    checks: () => checks,
  }
}

/** Process-wide facts the veto must leave untouched: write generation of the canonical config path + invalidation listener. */
async function observeConfigFacts(file: JsonConfigFile): Promise<{ generation(): number; listenerCalls(): number; release(): void }> {
  const canonical = await file.getCanonicalPath()
  let listenerCalls = 0
  const release = onJsonConfigInvalidated((path) => {
    if (path === canonical) listenerCalls += 1
  })
  return {
    generation: () => getJsonConfigGeneration(canonical ?? ''),
    listenerCalls: () => listenerCalls,
    release,
  }
}

test('rename window: a host that turns non-writable as the temp file closes is vetoed before any rename attempt; bytes, generation, listeners, memory, redactions and hooks stay untouched', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-node-token-rename-window-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  // Seed through a permissive instance so the guarded instance also has a registered node to remove.
  const seeded = await harness(dataDir).tokens.issueToken('seeded-node', (x) => x)
  let hostClosed = false
  const lateGuard: PlatformWriteOptions = {
    assertWritable: () => {
      if (hostClosed) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
    },
  }
  const file = new JsonConfigFile(join(dataDir, 'config.json'))
  const live = new Set<string>()
  const tokens = new NodeTokenService(
    file,
    {
      addRedaction: (secret) => {
        live.add(secret)
        return () => {
          live.delete(secret)
        }
      },
    },
    lateGuard,
  )
  await tokens.load()
  const facts = await observeConfigFacts(file)
  t.after(() => facts.release(), { timeout: 60_000 })
  const generationBefore = facts.generation()
  // The window a mutate-tail or lock-turn check would miss: the host is writable through the lock, the mutate
  // callback and the temp write, and turns non-writable as the config temp handle closes (the last await before
  // the rename). Only the beforeRename checkpoint can observe it, and it must veto before the rename is attempted.
  // (The cross-process lock file is also created through `fsp.open` on its own temp; it closes before the mutate
  // callback runs, so only the atomic-write temp `.<uuid>.tmp` may flip the host here.)
  const realOpen = fsp.open.bind(fsp)
  const openStub = t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
    const handle = await realOpen(...args)
    if (isAtomicWriteTemp(String(args[0]))) {
      const realClose = handle.close.bind(handle)
      handle.close = async () => {
        await realClose()
        hostClosed = true
      }
    }
    return handle
  })
  const realRename = fsp.rename.bind(fsp)
  let configRenameAttempts = 0
  const renameStub = t.mock.method(fsp, 'rename', async (...args: Parameters<typeof fsp.rename>) => {
    if (String(args[1]).endsWith(join(dataDir, 'config.json'))) configRenameAttempts += 1
    return realRename(...args)
  })
  try {
    const before = await snapshotFiles(dataDir)
    await assert.rejects(() => tokens.issueToken('late-node', () => new Error('commit hook must not run')), isHelmx('runtime_closed', 503))
    assert.equal(hostClosed, true, 'the write reached its last pre-rename await')
    assert.equal(configRenameAttempts, 0, 'the veto happened before any rename attempt: the temp file never became the target')
    assert.deepEqual(await snapshotFiles(dataDir), before, 'config.json is byte-identical with no temp or lock residue')
    assert.equal(facts.generation(), generationBefore, 'a vetoed write does not advance the config write generation')
    assert.equal(facts.listenerCalls(), 0, 'a vetoed write notifies no invalidation listener')
    assert.equal(tokens.has('late-node'), false, 'a vetoed issue registers nothing in memory')
    assert.equal(live.size, 0, 'a vetoed issue registers no plaintext redaction')
    assert.deepEqual(await nodesOf(dataDir), { 'seeded-node': sha256(seeded.token) })

    hostClosed = false
    await assert.rejects(
      () =>
        tokens.removeToken('seeded-node', {
          beforeRelease: () => new Error('beforeRelease must not run'),
          afterRelease: () => new Error('afterRelease must not run'),
        }),
      isHelmx('runtime_closed', 503),
    )
    assert.equal(configRenameAttempts, 0, 'the removal was vetoed before any rename attempt too')
    assert.deepEqual(await snapshotFiles(dataDir), before, 'a vetoed removal leaves config.json byte-identical with no residue')
    assert.equal(facts.generation(), generationBefore)
    assert.equal(facts.listenerCalls(), 0)
    assert.equal(tokens.digestOf('seeded-node'), sha256(seeded.token), 'a vetoed removal keeps the registered digest')
  } finally {
    renameStub.mock.restore()
    openStub.mock.restore()
  }
})

test('rename retry window: a transient EPERM backoff during which the host closes is vetoed before the retried rename', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-node-token-rename-retry-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const seeded = await harness(dataDir).tokens.issueToken('seeded-node', (x) => x)
  const guard = guardUntilHostCloses()
  const file = new JsonConfigFile(join(dataDir, 'config.json'))
  const live = new Set<string>()
  const tokens = new NodeTokenService(
    file,
    {
      addRedaction: (secret) => {
        live.add(secret)
        return () => {
          live.delete(secret)
        }
      },
    },
    guard.options,
  )
  await tokens.load()
  const facts = await observeConfigFacts(file)
  t.after(() => facts.release(), { timeout: 60_000 })
  const generationBefore = facts.generation()
  const realRename = fsp.rename.bind(fsp)
  let configRenameAttempts = 0
  const renameStub = t.mock.method(fsp, 'rename', async (...args: Parameters<typeof fsp.rename>) => {
    if (String(args[1]).endsWith(join(dataDir, 'config.json'))) {
      configRenameAttempts += 1
      // First attempt: transient target lock (Windows handle contention) — the host closes during the backoff.
      guard.close()
      throw errnoError('EPERM')
    }
    return realRename(...args)
  })
  try {
    const before = await snapshotFiles(dataDir)
    await assert.rejects(() => tokens.issueToken('retry-node', () => new Error('commit hook must not run')), isHelmx('runtime_closed', 503))
    assert.equal(configRenameAttempts, 1, 'the retried attempt was vetoed by beforeRename before reaching fsp.rename')
    assert.deepEqual(await snapshotFiles(dataDir), before, 'the original file survives the veto and no temp or lock file is left behind')
    assert.equal(facts.generation(), generationBefore, 'a vetoed retry does not advance the config write generation')
    assert.equal(facts.listenerCalls(), 0)
    assert.equal(tokens.has('retry-node'), false, 'a vetoed retry registers nothing in memory')
    assert.equal(live.size, 0, 'a vetoed retry registers no plaintext redaction')
    assert.deepEqual(await nodesOf(dataDir), { 'seeded-node': sha256(seeded.token) })
  } finally {
    renameStub.mock.restore()
  }
})
