import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { FileError } from '@earendil-works/pi-durable/env'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { afterAll, beforeAll, describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { createEditTool, createReadTool, createWriteTool } from '../src/runtime/tools.js'
import { createLocalExecutionEnv, localWithFileMutationQueue, createEnvFabric } from '@helmx/envfabric'
import { onFileMutationEnqueue } from '@helmx/envfabric/testing'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import { makeMockToolApi, makeTestToolDeps } from './helpers/tool-fixture.js'

const makeApi = (cwd: string, conversationId = 1) => makeMockToolApi(cwd, conversationId)
const makeRealDeps = (dir: string, envFabric = createEnvFabric({}).execution) => makeTestToolDeps(dir, { envFabric })

let rootDir: string
beforeAll(() => {
  rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'helmx-write-queue-')))
})
afterAll(async () => {
  rmSync(rootDir, { recursive: true, force: true })
  await rm(rootDir, { recursive: true, force: true }).catch(() => {})
})

function createSymlinkOrSkip(target: string, path: string, t: { skip: (reason: string) => void }): boolean {
  try {
    symlinkSync(target, path)
    return true
  } catch (error) {
    const code = (error as { code?: string }).code
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'ENOENT')) {
      t.skip(`Windows runner cannot create symlinks (${code})`)
      return false
    }
    throw error
  }
}

async function waitForQueueEntry<T>(targetPath: string, startQueued: () => Promise<T>): Promise<{ task: Promise<T> }> {
  const expectedKey = `node:local\u0000${realpathSync.native(targetPath)}`
  let off: (() => void) | undefined
  const queued = new Promise<void>((resolve) => {
    off = onFileMutationEnqueue((event) => {
      if (event.waiting && event.key === expectedKey) {
        off?.()
        resolve()
      }
    })
  })
  const queuedTask = startQueued()
  try {
    await Promise.race([
      queued,
      queuedTask.then(() => { throw new Error('queuedTask unexpectedly settled before queuing') }, (err) => { throw err }),
    ])
  } finally {
    off?.()
  }
  return { task: queuedTask }
}

async function runQueuedBehindHold<T>(victimPath: string, startQueued: () => Promise<T>, onQueued?: () => void): Promise<T> {
  let enteredHold!: () => void
  const holdEntered = new Promise<void>((resolve) => { enteredHold = resolve })
  let releaseHold!: () => void
  const holdGate = new Promise<void>((resolve) => { releaseHold = resolve })
  const hold = localWithFileMutationQueue(victimPath, async () => { enteredHold(); await holdGate })
  await holdEntered

  const { task: queuedTask } = await waitForQueueEntry(victimPath, startQueued)
  onQueued?.()
  releaseHold()
  await hold
  return await queuedTask
}

function subDir(name: string): string {
  const dir = join(rootDir, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

describe('write/edit mutual exclusion queue, symlink semantics, and read fd path', () => {
  it('queuing serializes writes cleanly; regular write/edit and read fd path (normal, dir error, paginated) work', async () => {
    const dir = subDir('q1')
    const victim = join(dir, 'victim.txt')
    writeFileSync(victim, 'orig')
    const deps = await makeRealDeps(dir)

    const queuedRes = await runQueuedBehindHold(
      victim,
      () => createWriteTool(deps).execute({ path: 'victim.txt', content: 'QUEUED' }, makeApi(dir), BACKGROUND_CONTEXT),
    )
    assert.equal(!!queuedRes.isError, false)
    assert.equal(readFileSync(victim, 'utf8'), 'QUEUED')

    writeFileSync(join(dir, 'plain.txt'), 'aaa bbb aaa')
    assert.equal(!!(await createWriteTool(deps).execute({ path: 'plain.txt', content: 'replaced' }, makeApi(dir), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(!!(await createEditTool(deps).execute({ path: 'plain.txt', oldText: 'replaced', newText: 'edited' }, makeApi(dir), BACKGROUND_CONTEXT)).isError, false)
    const readTool = createReadTool(deps)
    assert.ok(((await readTool.execute({ path: 'plain.txt' }, makeApi(dir), BACKGROUND_CONTEXT)).structuredOutput as { content: string }).content.includes('edited'))

    writeFileSync(join(dir, 'note.md'), '# title\nbody line')
    assert.ok(((await readTool.execute({ path: 'note.md' }, makeApi(dir), BACKGROUND_CONTEXT)).structuredOutput as { content: string }).content.includes('# title'))
    assert.equal((await readTool.execute({ path: '.' }, makeApi(dir), BACKGROUND_CONTEXT)).isError, true)

    const lines = Array.from({ length: 2200 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}-${'x'.repeat(60)}`)
    writeFileSync(join(dir, 'big.txt'), lines.join('\n'))
    const p1 = await readTool.execute({ path: 'big.txt', offset: 1, limit: 1500 }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!p1.isError, false)
    assert.ok((p1.structuredOutput as { content: string }).content.startsWith('line-0001-'))
    assert.ok(p1.diagnostics?.some((d) => d.message.includes('Use offset=')))
    const p2 = await readTool.execute({ path: 'big.txt', offset: 2100, limit: 200 }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!p2.isError, false)
    assert.ok((p2.structuredOutput as { content: string }).content.includes('line-2200-'))
  })

  it('symlink semantics: wait-window symlink replacement (write & edit), dangling symlink, and symlinked directory', async (t) => {
    const dir = subDir('sym')
    const outer = subDir('sym-outer')
    const probe = join(dir, 'symlink-probe')
    if (!createSymlinkOrSkip(join(outer, 'probe-target'), probe, t)) return
    rmSync(probe)
    const deps = await makeRealDeps(dir)

    // Write replaced with external symlink during queue wait
    const wVictim = join(dir, 'w-victim.txt')
    writeFileSync(wVictim, 'orig')
    const wRes = await runQueuedBehindHold(
      wVictim,
      () => createWriteTool(deps).execute({ path: 'w-victim.txt', content: 'ESCAPED' }, makeApi(dir), BACKGROUND_CONTEXT),
      () => { rmSync(wVictim); symlinkSync(join(outer, 'stolen.txt'), wVictim) },
    )
    assert.equal(!!wRes.isError, false)
    assert.equal(readFileSync(join(outer, 'stolen.txt'), 'utf8'), 'ESCAPED')

    // Edit replaced with external symlink during queue wait
    writeFileSync(join(outer, 'stolen-edit.txt'), 'hello old world')
    const eVictim = join(dir, 'e-victim.txt')
    writeFileSync(eVictim, 'hello old world')
    const eRes = await runQueuedBehindHold(
      eVictim,
      () => createEditTool(deps).execute({ path: 'e-victim.txt', oldText: 'old', newText: 'ESCAPED' }, makeApi(dir), BACKGROUND_CONTEXT),
      () => { rmSync(eVictim); symlinkSync(join(outer, 'stolen-edit.txt'), eVictim) },
    )
    assert.equal(!!eRes.isError, false)
    assert.equal(readFileSync(join(outer, 'stolen-edit.txt'), 'utf8'), 'hello ESCAPED world')

    // Dangling symlink creates target while keeping symlink intact
    const dangling = join(dir, 'dangling.txt')
    symlinkSync(join(outer, 'not-yet-created.txt'), dangling)
    assert.equal(!!(await createWriteTool(deps).execute({ path: 'dangling.txt', content: 'CREATED' }, makeApi(dir), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(lstatSync(dangling).isSymbolicLink(), true)
    assert.equal(readFileSync(join(outer, 'not-yet-created.txt'), 'utf8'), 'CREATED')

    // New file under in-cwd symlink directory
    mkdirSync(join(dir, 'real-sub'), { recursive: true })
    symlinkSync(join(dir, 'real-sub'), join(dir, 'link-sub'))
    assert.equal(!!(await createWriteTool(deps).execute({ path: 'link-sub/inside.txt', content: 'inside' }, makeApi(dir), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(existsSync(join(dir, 'real-sub', 'inside.txt')), true)
    assert.equal(!!(await createReadTool(deps).execute({ path: 'real-sub/inside.txt' }, makeApi(dir), BACKGROUND_CONTEXT)).isError, false)
  })
})

describe('atomic write permissions, edit retarget/snapshot guards, and local execution env writeFile', () => {
  it('write preserves POSIX 0755 permissions; edit re-resolves symlink target after queue wait and updates structuredOutput.path', async (t) => {
    const dir = subDir('perms-retarget')
    const deps = await makeRealDeps(dir)
    const exe = join(dir, 'run.sh')
    writeFileSync(exe, '#!/bin/sh\necho 1\n')
    if (process.platform !== 'win32') chmodSync(exe, 0o755)
    assert.equal(!!(await createWriteTool(deps).execute({ path: 'run.sh', content: '#!/bin/sh\necho 2\n' }, makeApi(dir), BACKGROUND_CONTEXT)).isError, false)
    if (process.platform !== 'win32') assert.equal(statSync(exe).mode & 0o777, 0o755)

    const fileA = join(dir, 'alias.txt')
    const fileB = join(dir, 'final-target.txt')
    writeFileSync(fileA, 'value=1\n')
    writeFileSync(fileB, 'value=1\n')
    const probe = join(dir, 'probe')
    if (!createSymlinkOrSkip(fileB, probe, t)) return
    rmSync(probe)

    const editRes = await runQueuedBehindHold(
      fileA,
      () => createEditTool(deps).execute({ path: 'alias.txt', oldText: 'value=1', newText: 'value=2' }, makeApi(dir), BACKGROUND_CONTEXT),
      () => { rmSync(fileA); symlinkSync(fileB, fileA) },
    )
    assert.equal(!!editRes.isError, false)
    assert.equal((editRes.structuredOutput as { path: string }).path, realpathSync.native(fileB))
    assert.equal(readFileSync(fileB, 'utf8'), 'value=2\n')
  })

  it('edit aborts before write when file bytes change between snapshot read and pre-write verification', async () => {
    const dir = subDir('edit-snapshot-race')
    const baseDeps = await makeRealDeps(dir)
    let readCount = 0
    let currentBytes = Buffer.from('alpha=1\n', 'utf8')
    let writeCalled = false
    const fakeEnv = {
      id: 'remote:race-node',
      absolutePath: async (p: string) => ({ ok: true as const, value: p }),
      canonicalPath: async (p: string) => ({ ok: true as const, value: p }),
      readBinaryFile: async () => {
        if (++readCount === 2) currentBytes = Buffer.from('alpha=external\n', 'utf8')
        return { ok: true as const, value: new Uint8Array(currentBytes) }
      },
      writeFile: async (_p: string, content: string) => {
        writeCalled = true
        currentBytes = Buffer.from(content, 'utf8')
        return { ok: true as const, value: undefined }
      },
      createDir: async () => ({ ok: true as const, value: undefined }),
    }
    const deps: HelmxToolDeps = {
      ...baseDeps,
      nodeIdOf: () => 'race-node',
      envFabric: { isOnline: () => true, envFor: () => fakeEnv, envForTarget: () => fakeEnv } as never,
    }
    const res = await createEditTool(deps).execute({ path: 'race.txt', oldText: 'alpha=1', newText: 'alpha=2' }, makeApi('/remote'), BACKGROUND_CONTEXT)
    assert.equal(res.isError, true)
    assert.equal(writeCalled, false)
    assert.ok((res.output as Array<{ text: string }>)[0]!.text.includes('changed concurrently'))
    const conflict = res.structuredOutput as { error: { code: string }, revision: string }
    assert.equal(conflict.error.code, 'revision_conflict')
    assert.match(conflict.revision, /^[0-9a-f]{64}$/)
    assert.equal(readCount, 2)
    assert.equal(currentBytes.toString('utf8'), 'alpha=external\n')
  })

  it('local execution env writeFile creates parents, preserves mode, follows dangling symlinks, and returns FileError on dir/abort', async (t) => {
    const dir = subDir('local-host-atomic-write')
    const env = createLocalExecutionEnv({ cwd: dir })
    try {
      assert.equal((await env.writeFile('sub/dir/new.txt', 'hello-atomic', BACKGROUND_CONTEXT)).ok, true)
      assert.equal(readFileSync(join(dir, 'sub', 'dir', 'new.txt'), 'utf8'), 'hello-atomic')

      if (process.platform !== 'win32') {
        const script = join(dir, 'tool.sh')
        writeFileSync(script, '#!/bin/sh\necho 1\n')
        chmodSync(script, 0o755)
        assert.equal((await env.writeFile('tool.sh', '#!/bin/sh\necho 2\n', BACKGROUND_CONTEXT)).ok, true)
        assert.equal(statSync(script).mode & 0o777, 0o755)
      }

      const target = join(dir, 'dangling-dest.txt')
      const link = join(dir, 'dangling-src.txt')
      if (createSymlinkOrSkip(target, link, t)) {
        assert.equal((await env.writeFile('dangling-src.txt', 'through-link', BACKGROUND_CONTEXT)).ok, true)
        assert.equal(lstatSync(link).isSymbolicLink(), true)
        assert.equal(readFileSync(target, 'utf8'), 'through-link')
      }

      mkdirSync(join(dir, 'as-dir'))
      const dirErr = await env.writeFile('as-dir', 'nope', BACKGROUND_CONTEXT)
      assert.equal(dirErr.ok, false)
      if (!dirErr.ok) {
        assert.ok(dirErr.error instanceof FileError)
        assert.equal(dirErr.error.code, 'is_directory')
      }

      const ac = new AbortController()
      ac.abort()
      const abortErr = await env.writeFile('aborted.txt', 'nope', withAbortSignal(ac.signal, BACKGROUND_CONTEXT))
      assert.equal(abortErr.ok, false)
      if (!abortErr.ok) {
        assert.ok(abortErr.error instanceof FileError)
        assert.equal(abortErr.error.code, 'aborted')
      }
      assert.equal(existsSync(join(dir, 'aborted.txt')), false)
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT)
    }
  })
})

describe('unified file lock between built-in write/edit tools and ScopedNodeFs', () => {
  it('built-in edit/write tools and ScopedNodeFs serialize cleanly under unified lock with zero lost updates', async () => {
    const dir = subDir('unified-lock')
    const shared = join(dir, 'shared.md')
    writeFileSync(shared, 'status=initial\nbody=keep\n', 'utf8')
    const fabric = createEnvFabric({})
    const deps = await makeRealDeps(dir, fabric.execution)
    const scopedFs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: dir })
    const writeTool = createWriteTool(deps)
    const editTool = createEditTool(deps)

    // 1. Kernel edit waits behind ScopedNodeFs.updateTextCas and observes its commit
    let entered!: () => void
    const updaterEntered = new Promise<void>((r) => { entered = r })
    let release!: () => void
    const updaterGate = new Promise<void>((r) => { release = r })
    const updatePromise = scopedFs.updateTextCas('shared.md', async ({ content }) => {
      entered()
      await updaterGate
      return content.replace('status=initial', 'status=from-scoped-fs')
    })
    await updaterEntered

    const { task: editPromise } = await waitForQueueEntry(shared, () =>
      editTool.execute({ path: 'shared.md', oldText: 'status=from-scoped-fs', newText: 'status=from-kernel-edit' }, makeApi(dir), BACKGROUND_CONTEXT),
    )
    release()
    const [updateRes, editRes] = await Promise.all([updatePromise, editPromise])
    assert.equal(updateRes.changed, true)
    assert.equal(!!editRes.isError, false)
    assert.equal(readFileSync(shared, 'utf8'), 'status=from-kernel-edit\nbody=keep\n')

    // 2. 12 concurrent mutations across kernel edit (4), ScopedNodeFs.editText (4), and updateTextCas (4)
    const doc = join(dir, 'doc.md')
    assert.equal(!!(await writeTool.execute({ path: 'doc.md', content: 'stale-seed\n' }, makeApi(dir), BACKGROUND_CONTEXT)).isError, false)
    const initialBody = [
      ...[0, 1, 2, 3].map((i) => `slot-kernel-${i}=pending`),
      ...[0, 1, 2, 3].map((i) => `slot-scoped-${i}=pending`),
      'counter=0',
      '',
    ].join('\n')
    assert.equal((await scopedFs.writeTextCas('doc.md', initialBody)).sha256.length, 64)

    await Promise.all([0, 1, 2, 3].flatMap((i) => [
      editTool.execute({ path: 'doc.md', oldText: `slot-kernel-${i}=pending`, newText: `slot-kernel-${i}=done` }, makeApi(dir), BACKGROUND_CONTEXT)
        .then((res) => assert.equal(!!res.isError, false)),
      scopedFs.editText('doc.md', [{ oldText: `slot-scoped-${i}=pending`, newText: `slot-scoped-${i}=done` }])
        .then((res) => { assert.equal(res.changed, true); assert.equal(res.totalReplacements, 1) }),
      scopedFs.updateTextCas('doc.md', async ({ content }) => {
        await Promise.resolve()
        return content.replace(/counter=(\d+)/, (_, n: string) => `counter=${Number(n) + 1}`)
      }).then((res) => assert.equal(res.changed, true)),
    ]))

    const finalText = readFileSync(doc, 'utf8')
    for (let i = 0; i < 4; i++) {
      assert.ok(finalText.includes(`slot-kernel-${i}=done`))
      assert.ok(finalText.includes(`slot-scoped-${i}=done`))
    }
    assert.ok(finalText.includes('counter=4'))

    // 3. Built-in write queued behind ScopedNodeFs.updateTextCas preserves transaction order
    let entered2!: () => void
    const enteredP2 = new Promise<void>((r) => { entered2 = r })
    let release2!: () => void
    const gate2 = new Promise<void>((r) => { release2 = r })
    const order: string[] = []
    const scopedOp = scopedFs.updateTextCas('doc.md', async ({ content }) => {
      order.push('scoped-start')
      entered2()
      await gate2
      order.push('scoped-commit')
      return `${content}tail=from-scoped\n`
    })
    await enteredP2
    const { task: writeOp } = await waitForQueueEntry(doc, () =>
      writeTool.execute({ path: 'doc.md', content: 'final-overwrite\n' }, makeApi(dir), BACKGROUND_CONTEXT).then((r) => { order.push('write-done'); return r }),
    )
    release2()
    const [, writeRes] = await Promise.all([scopedOp, writeOp])
    assert.equal(!!writeRes.isError, false)
    assert.deepEqual(order, ['scoped-start', 'scoped-commit', 'write-done'])
    assert.equal(readFileSync(doc, 'utf8'), 'final-overwrite\n')
  })
})
