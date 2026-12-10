/**
 * Behavior tests for `write`/`edit` tools and the file mutation queue under the path contract:
 *
 * Path contract (aligned with pi): conversation cwd serves only as the base for relative paths;
 * absolute paths and `../` parent traversals are permitted (matching bash privileges, no cwd
 * sandbox). `write`/`edit` still serialize per-file read-modify-write via `@helmx/envfabric` `file-mutation-queue`
 * keyed by canonical path. If an external process (such as bash) replaces the target with a
 * symlink during the queue wait window, writes follow the symlink to its real target — matching
 * bash semantics by design, since the queue enforces mutual exclusion rather than path policing.
 */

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
import { ArtifactService, InMemoryArtifactRepository, SecretStash, ensureDataDir } from '../src/services/index.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'

function makeApi(cwd: string, conversationId = 1) {
  return {
    taskId: 'test-task',
    conversationId,
    callId: 'call-test-1',
    registry: { tools: [] },
    agent: async () => ({ cwd }),
    models: {},
    env: undefined,
    now: () => Date.now(),
    output: () => {},
    outputWindow: undefined,
    retainedOutput: () => ({ text: '', truncated: false }),
    diagnostic: () => {},
    details: async () => {},
    commit: async (change: () => unknown) => change(),
    memo: async () => undefined,
    createTask: async () => {
      throw new Error('unused in test')
    },
    getTask: async () => undefined,
    waitForTask: async () => {
      throw new Error('unused in test')
    },
    conversation: async () => undefined,
    executeTool: async () => {
      throw new Error('unused in test')
    },
  } as never
}

async function makeRealDeps(dir: string): Promise<HelmxToolDeps> {
  await ensureDataDir(dir)
  const stash = new SecretStash()
  const artifacts = new ArtifactService(dir, new InMemoryArtifactRepository(), stash)
  return {
    envFabric: createEnvFabric({}).execution,
    dataDir: dir,
    defaultCwd: dir,
    hubUrl: 'http://127.0.0.1:3202',
    redact: (t) => stash.redact(t),
    artifacts,
  }
}

let rootDir: string

beforeAll(async () => {
  // Canonical (native realpath) temp root: the product canonicalizes through `fs/promises.realpath` (native
  // implementation, long names on Windows) while `fs.realpathSync` is the JS implementation (keeps 8.3 short names
  // such as RUNNER~1); expectations must be built from the native form so lock keys compare equal.
  rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'helmx-write-queue-')))
})

afterAll(async () => {
  rmSync(rootDir, { recursive: true, force: true })
  await rm(rootDir, { recursive: true, force: true }).catch(() => {})
})

/**
 * Platform-aware symlink creation. Windows requires the `SeCreateSymbolicLinkPrivilege` privilege (or Developer
 * Mode) to create symlinks; when the runner lacks it the call fails with EPERM/EACCES/ENOENT and the test skips
 * with that explicit reason instead of failing or silently passing. Never emulates symlink semantics.
 */
function createSymlinkOrSkip(target: string, path: string, t: { skip: (reason: string) => void }): boolean {
  try {
    symlinkSync(target, path)
    return true
  } catch (error) {
    const code = (error as { code?: string }).code
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'ENOENT')) {
      t.skip(`Windows runner cannot create symlinks (${code}: SeCreateSymbolicLinkPrivilege / Developer Mode not granted); symlink semantics cannot be verified here`)
      return false
    }
    throw error
  }
}

/**
 * Deterministic queue gate: waits until `hold` enters execution, starts `queuedTask` and waits for
 * it to finish canonical path resolution and block in the queue behind `hold`, executes the window
 * callback, then releases `hold`.
 */
async function runQueuedBehindHold<T>(
  victimPath: string,
  startQueued: () => Promise<T>,
  onQueuedDuringWindow?: () => void,
): Promise<T> {
  let enteredHold!: () => void
  const holdEntered = new Promise<void>((resolve) => { enteredHold = resolve })
  let releaseHold!: () => void
  const holdGate = new Promise<void>((resolve) => { releaseHold = resolve })
  const hold = localWithFileMutationQueue(victimPath, async () => {
    enteredHold()
    await holdGate
  })
  await holdEntered

  const expectedKey = `node:local\u0000${realpathSync.native(victimPath)}`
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
      queuedTask.then(
        () => { throw new Error('queuedTask unexpectedly settled before queuing') },
        (error) => { throw error },
      ),
    ])
  } finally {
    off?.()
  }
  onQueuedDuringWindow?.()
  releaseHold()
  await hold
  return await queuedTask
}

describe('write/edit mutual exclusion queue and symlink semantics under path contract', () => {
  it('queuing waits cleanly and writes succeed after prior lock holder releases (queue only serializes without rejecting paths)', async () => {
    const dir = join(rootDir, 'q1')
    mkdirSync(dir, { recursive: true })
    const victim = join(dir, 'victim.txt')
    writeFileSync(victim, 'orig')
    const deps = await makeRealDeps(dir)
    const tool = createWriteTool(deps)

    const result = await runQueuedBehindHold(
      victim,
      () => tool.execute({ path: 'victim.txt', content: 'QUEUED' }, makeApi(dir), BACKGROUND_CONTEXT),
    )
    assert.equal(!!result.isError, false)
    assert.equal(readFileSync(victim, 'utf8'), 'QUEUED')
  })

  it('target replaced with external symlink during wait window: write follows symlink to real target (matching bash privileges)', async (t) => {
    const dir = join(rootDir, 'w1')
    mkdirSync(dir, { recursive: true })
    const outer = join(rootDir, 'w1-outer')
    mkdirSync(outer, { recursive: true })
    const victim = join(dir, 'victim.txt')
    writeFileSync(victim, 'orig')
    const deps = await makeRealDeps(dir)
    const tool = createWriteTool(deps)
    // Probe symlink privilege up front so the queue is never left holding a lock when skipping mid-test.
    const probe = join(dir, 'symlink-probe')
    if (!createSymlinkOrSkip(join(outer, 'probe-target'), probe, t)) return
    rmSync(probe)

    const result = await runQueuedBehindHold(
      victim,
      () => tool.execute({ path: 'victim.txt', content: 'ESCAPED' }, makeApi(dir), BACKGROUND_CONTEXT),
      () => {
        // Inside wait window: target is concurrently replaced with a symlink outside cwd (external processes do not take the queue).
        // Under current contract: write follows the symlink to its real target.
        rmSync(victim)
        symlinkSync(join(outer, 'stolen.txt'), victim)
      },
    )
    assert.equal(!!result.isError, false, 'write via symlink target should succeed under path contract')
    assert.equal(existsSync(join(outer, 'stolen.txt')), true, 'write should follow symlink to real target')
    assert.equal(readFileSync(join(outer, 'stolen.txt'), 'utf8'), 'ESCAPED')
  })

  it('same setup for edit: replaced with symlink during wait window reads/modifies/writes real target via symlink', async (t) => {
    const dir = join(rootDir, 'e1')
    mkdirSync(dir, { recursive: true })
    const outer = join(rootDir, 'e1-outer')
    mkdirSync(outer, { recursive: true })
    writeFileSync(join(outer, 'stolen-edit.txt'), 'hello old world')
    const victim = join(dir, 'victim.txt')
    writeFileSync(victim, 'hello old world')
    const deps = await makeRealDeps(dir)
    const tool = createEditTool(deps)
    // Probe symlink privilege up front so the queue is never left holding a lock when skipping mid-test.
    const probe = join(dir, 'symlink-probe')
    if (!createSymlinkOrSkip(join(outer, 'stolen-edit.txt'), probe, t)) return
    rmSync(probe)

    const result = await runQueuedBehindHold(
      victim,
      () => tool.execute(
        { path: 'victim.txt', oldText: 'old', newText: 'ESCAPED' },
        makeApi(dir),
        BACKGROUND_CONTEXT,
      ),
      () => {
        rmSync(victim)
        symlinkSync(join(outer, 'stolen-edit.txt'), victim)
      },
    )
    assert.equal(!!result.isError, false, 'edit via symlink should succeed under path contract')
    assert.equal(readFileSync(join(outer, 'stolen-edit.txt'), 'utf8'), 'hello ESCAPED world')
  })

  it('dangling symlink: write follows symlink to create file at target (matching bash redirection semantics)', async (t) => {
    const dir = join(rootDir, 'w2')
    mkdirSync(dir, { recursive: true })
    const outer = join(rootDir, 'w2-outer')
    mkdirSync(outer, { recursive: true })
    if (!createSymlinkOrSkip(join(outer, 'not-yet-created.txt'), join(dir, 'dangling.txt'), t)) return
    const deps = await makeRealDeps(dir)
    const result = await createWriteTool(deps).execute(
      { path: 'dangling.txt', content: 'CREATED' },
      makeApi(dir),
      BACKGROUND_CONTEXT,
    )
    assert.equal(!!result.isError, false, 'writing a dangling symlink should create the target file')
    assert.equal(readFileSync(join(outer, 'not-yet-created.txt'), 'utf8'), 'CREATED')
  })

  it('writing new file under an in-cwd symlink directory traverses normally', async (t) => {
    const dir = join(rootDir, 'w3')
    mkdirSync(join(dir, 'real-sub'), { recursive: true })
    // Directory symlink: explicit 'dir' type on Windows (target exists, so auto-detection would also succeed).
    if (!createSymlinkOrSkip(join(dir, 'real-sub'), join(dir, 'link-sub'), t)) return
    const deps = await makeRealDeps(dir)
    const tool = createWriteTool(deps)
    const result = await tool.execute(
      { path: 'link-sub/inside.txt', content: 'new file inside symlinked directory' },
      makeApi(dir),
      BACKGROUND_CONTEXT,
    )
    assert.equal(!!result.isError, false)
    assert.equal(existsSync(join(dir, 'real-sub', 'inside.txt')), true, 'should write inside the real directory via symlinked directory')
    const readBack = await createReadTool(deps).execute({ path: 'real-sub/inside.txt' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!readBack.isError, false)
  })

  it('regular write and edit are unaffected (file overwrite and unique-match replace work normally)', async () => {
    const dir = join(rootDir, 'w4')
    mkdirSync(dir, { recursive: true })
    const deps = await makeRealDeps(dir)
    writeFileSync(join(dir, 'plain.txt'), 'aaa bbb aaa')
    const writeResult = await createWriteTool(deps).execute(
      { path: 'plain.txt', content: 'replaced' },
      makeApi(dir),
      BACKGROUND_CONTEXT,
    )
    assert.equal(!!writeResult.isError, false)
    const editResult = await createEditTool(deps).execute(
      { path: 'plain.txt', oldText: 'replaced', newText: 'edited' },
      makeApi(dir),
      BACKGROUND_CONTEXT,
    )
    assert.equal(!!editResult.isError, false)
    const readResult = await createReadTool(deps).execute({ path: 'plain.txt' }, makeApi(dir), BACKGROUND_CONTEXT)
    const structured = readResult.structuredOutput as { content: string }
    assert.ok(structured.content.includes('edited'))
  })
})

describe('read tool fd read path', () => {
  it('fd read returns expected contents and directory / oversized-file rejection paths remain intact', async () => {
    const dir = join(rootDir, 'r1')
    mkdirSync(dir, { recursive: true })
    const deps = await makeRealDeps(dir)
    writeFileSync(join(dir, 'note.md'), '# title\nbody line')
    const tool = createReadTool(deps)
    const ok = await tool.execute({ path: 'note.md' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!ok.isError, false)
    const structured = ok.structuredOutput as { content: string }
    assert.ok(structured.content.includes('# title'))

    const dirResult = await tool.execute({ path: '.' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(dirResult.isError, true)

    const lines = Array.from({ length: 2200 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}-${'x'.repeat(60)}`)
    writeFileSync(join(dir, 'big.txt'), lines.join('\n'))
    const page1 = await tool.execute({ path: 'big.txt', offset: 1, limit: 1500 }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!page1.isError, false)
    const s1 = page1.structuredOutput as { content: string }
    assert.ok(s1.content.startsWith('line-0001-'))
    assert.ok(page1.diagnostics?.some((d) => d.message.includes('Use offset=')))

    const page2 = await tool.execute({ path: 'big.txt', offset: 2100, limit: 200 }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!page2.isError, false)
    const s2 = page2.structuredOutput as { content: string }
    assert.ok(s2.content.includes('line-2200-'))
  })
})

describe('atomic write permissions, dangling symlinks, wait-window retarget, and edit snapshot guards', () => {
  it('write preserves existing POSIX permissions (e.g. 0755) and writes through dangling symlinks without replacing symlink', async () => {
    const dir = join(rootDir, 'perms-dangling')
    mkdirSync(dir, { recursive: true })
    const deps = await makeRealDeps(dir)
    const writeTool = createWriteTool(deps)

    const exe = join(dir, 'run.sh')
    writeFileSync(exe, '#!/bin/sh\necho 1\n')
    if (process.platform !== 'win32') {
      chmodSync(exe, 0o755)
    }
    const wExe = await writeTool.execute({ path: 'run.sh', content: '#!/bin/sh\necho 2\n' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!wExe.isError, false)
    if (process.platform !== 'win32') {
      assert.equal(statSync(exe).mode & 0o777, 0o755, 'write must preserve existing executable permissions')
    }

    const realTarget = join(dir, 'created-target.txt')
    const dangling = join(dir, 'dangling-link.txt')
    symlinkSync(realTarget, dangling)
    const wDangling = await writeTool.execute(
      { path: 'dangling-link.txt', content: 'via-dangling' },
      makeApi(dir),
      BACKGROUND_CONTEXT,
    )
    assert.equal(!!wDangling.isError, false)
    assert.equal(lstatSync(dangling).isSymbolicLink(), true, 'dangling symlink must stay a symlink')
    assert.equal(readFileSync(realTarget, 'utf8'), 'via-dangling')
  })

  it('edit re-resolves symlink target after queue wait and updates structuredOutput.path cleanly', async () => {
    const dir = join(rootDir, 'queue-retarget-path')
    mkdirSync(dir, { recursive: true })
    const deps = await makeRealDeps(dir)
    const fileA = join(dir, 'alias.txt')
    const fileB = join(dir, 'final-target.txt')
    writeFileSync(fileA, 'value=1\n')
    writeFileSync(fileB, 'value=1\n')

    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const first = localWithFileMutationQueue(fileA, async () => {
      await gate
      rmSync(fileA)
      symlinkSync(fileB, fileA)
    })
    await new Promise((r) => setTimeout(r, 20))

    const editPromise = createEditTool(deps).execute(
      { path: 'alias.txt', oldText: 'value=1', newText: 'value=2' },
      makeApi(dir),
      BACKGROUND_CONTEXT,
    )
    await new Promise((r) => setTimeout(r, 20))
    releaseFirst()
    await first

    const editRes = await editPromise
    assert.equal(!!editRes.isError, false)
    assert.equal((editRes.structuredOutput as { path: string }).path, realpathSync.native(fileB))
    assert.equal(readFileSync(fileB, 'utf8'), 'value=2\n')
  })

  it('edit aborts before write when file bytes change between snapshot read and pre-write verification', async () => {
    const dir = join(rootDir, 'edit-snapshot-race')
    mkdirSync(dir, { recursive: true })
    const baseDeps = await makeRealDeps(dir)
    let readCount = 0
    let currentBytes = Buffer.from('alpha=1\n', 'utf8')
    let writeCalled = false
    const fakeEnv = {
      id: 'remote:race-node',
      absolutePath: async (p: string) => ({ ok: true as const, value: p }),
      canonicalPath: async (p: string) => ({ ok: true as const, value: p }),
      readBinaryFile: async () => {
        readCount += 1
        if (readCount === 2) {
          // External write occurred between snapshot read (1) and pre-write re-check (2)
          currentBytes = Buffer.from('alpha=external\n', 'utf8')
        }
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
      envFabric: {
        isOnline: () => true,
        envFor: () => fakeEnv,
        envForTarget: () => fakeEnv,
      } as never,
    }
    const res = await createEditTool(deps).execute(
      { path: 'race.txt', oldText: 'alpha=1', newText: 'alpha=2' },
      makeApi('/remote'),
      BACKGROUND_CONTEXT,
    )
    assert.equal(res.isError, true)
    assert.equal(writeCalled, false, 'pre-write verification must abort before calling writeFile')
    assert.ok((res.output as Array<{ text: string }>)[0]!.text.includes('changed concurrently'))
    assert.equal(currentBytes.toString('utf8'), 'alpha=external\n')
  })

  it('local execution env writeFile creates parents, preserves mode, follows dangling symlinks, and returns FileError without throwing', async (t) => {
    const dir = join(rootDir, 'local-host-atomic-write')
    mkdirSync(dir, { recursive: true })
    const env = createLocalExecutionEnv({ cwd: dir })
    try {
      const nested = await env.writeFile('sub/dir/new.txt', 'hello-atomic', BACKGROUND_CONTEXT)
      assert.equal(nested.ok, true)
      assert.equal(readFileSync(join(dir, 'sub', 'dir', 'new.txt'), 'utf8'), 'hello-atomic')

      if (process.platform !== 'win32') {
        const script = join(dir, 'tool.sh')
        writeFileSync(script, '#!/bin/sh\necho 1\n')
        chmodSync(script, 0o755)
        const modeRes = await env.writeFile('tool.sh', '#!/bin/sh\necho 2\n', BACKGROUND_CONTEXT)
        assert.equal(modeRes.ok, true)
        assert.equal(statSync(script).mode & 0o777, 0o755, 'local execution env writeFile must preserve +x mode')
      }

      const target = join(dir, 'dangling-dest.txt')
      const link = join(dir, 'dangling-src.txt')
      if (createSymlinkOrSkip(target, link, t)) {
        const linkRes = await env.writeFile('dangling-src.txt', 'through-link', BACKGROUND_CONTEXT)
        assert.equal(linkRes.ok, true)
        assert.equal(lstatSync(link).isSymbolicLink(), true, 'dangling symlink itself must not be replaced')
        assert.equal(readFileSync(target, 'utf8'), 'through-link')
      }

      const subdir = join(dir, 'as-dir')
      mkdirSync(subdir)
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
  it('built-in edit tool waits on unified lock held by ScopedNodeFs.updateTextCas and observes its commit without race', async () => {
    const dir = join(rootDir, 'unified-lock-hold')
    mkdirSync(dir, { recursive: true })
    const target = join(dir, 'shared.md')
    writeFileSync(target, 'status=initial\nbody=keep\n', 'utf8')

    const fabric = createEnvFabric({})
    await ensureDataDir(dir)
    const stash = new SecretStash()
    const deps: HelmxToolDeps = {
      envFabric: fabric.execution,
      dataDir: dir,
      defaultCwd: dir,
      hubUrl: 'http://127.0.0.1:3202',
      redact: (t) => stash.redact(t),
      artifacts: new ArtifactService(dir, new InMemoryArtifactRepository(), stash),
    }
    const scopedFs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: dir })
    const editTool = createEditTool(deps)

    let enteredUpdater!: () => void
    const updaterEntered = new Promise<void>((resolve) => { enteredUpdater = resolve })
    let releaseUpdater!: () => void
    const updaterGate = new Promise<void>((resolve) => { releaseUpdater = resolve })

    const updatePromise = scopedFs.updateTextCas('shared.md', async ({ content }) => {
      enteredUpdater()
      await updaterGate
      return content.replace('status=initial', 'status=from-scoped-fs')
    })
    await updaterEntered

    const expectedKey = `node:local\u0000${realpathSync.native(target)}`
    let off: (() => void) | undefined
    const editQueued = new Promise<void>((resolve) => {
      off = onFileMutationEnqueue((event) => {
        if (event.waiting && event.key === expectedKey) {
          off?.()
          resolve()
        }
      })
    })

    // Kernel `edit` targets text that only exists AFTER `updateTextCas` commits: if it bypassed the lock,
    // it would fail with edit_failed not_found or race on disk; under the unified lock it queues and succeeds.
    const editPromise = editTool.execute(
      { path: 'shared.md', oldText: 'status=from-scoped-fs', newText: 'status=from-kernel-edit' },
      makeApi(dir),
      BACKGROUND_CONTEXT,
    )
    try {
      await Promise.race([
        editQueued,
        editPromise.then(() => {
          throw new Error('kernel edit unexpectedly settled before queuing behind ScopedNodeFs.updateTextCas')
        }),
      ])
    } finally {
      off?.()
    }

    releaseUpdater()
    const [updateRes, editRes] = await Promise.all([updatePromise, editPromise])
    assert.equal(updateRes.changed, true)
    assert.equal(!!editRes.isError, false)
    assert.equal(readFileSync(target, 'utf8'), 'status=from-kernel-edit\nbody=keep\n')
  })

  it('concurrent built-in write/edit tools and ScopedNodeFs (writeTextCas, editText, updateTextCas) serialize cleanly with zero lost updates', async () => {
    const dir = join(rootDir, 'unified-lock-concurrent')
    mkdirSync(dir, { recursive: true })
    const target = join(dir, 'doc.md')

    const fabric = createEnvFabric({})
    await ensureDataDir(dir)
    const stash = new SecretStash()
    const deps: HelmxToolDeps = {
      envFabric: fabric.execution,
      dataDir: dir,
      defaultCwd: dir,
      hubUrl: 'http://127.0.0.1:3202',
      redact: (t) => stash.redact(t),
      artifacts: new ArtifactService(dir, new InMemoryArtifactRepository(), stash),
    }
    const scopedFs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: dir })
    const writeTool = createWriteTool(deps)
    const editTool = createEditTool(deps)

    // 1. Seed via built-in `write` tool, then immediately queue `ScopedNodeFs.writeTextCas` behind a held lock
    //    to verify `write` and `writeTextCas` strictly serialize without interleaving.
    const initialBody = [
      'slot-kernel-0=pending',
      'slot-kernel-1=pending',
      'slot-kernel-2=pending',
      'slot-kernel-3=pending',
      'slot-scoped-0=pending',
      'slot-scoped-1=pending',
      'slot-scoped-2=pending',
      'slot-scoped-3=pending',
      'counter=0',
      '',
    ].join('\n')

    const seeded = await writeTool.execute(
      { path: 'doc.md', content: 'stale-seed\n' },
      makeApi(dir),
      BACKGROUND_CONTEXT,
    )
    assert.equal(!!seeded.isError, false)

    const casSeeded = await scopedFs.writeTextCas('doc.md', initialBody)
    assert.equal(casSeeded.sha256.length, 64)

    // 2. Fire 12 concurrent mutations on the SAME file across kernel `edit` (4),
    //    `ScopedNodeFs.editText` (4), and `ScopedNodeFs.updateTextCas` (4).
    const tasks: Array<Promise<void>> = []

    for (let i = 0; i < 4; i += 1) {
      tasks.push(
        editTool
          .execute(
            { path: 'doc.md', oldText: `slot-kernel-${i}=pending`, newText: `slot-kernel-${i}=done` },
            makeApi(dir),
            BACKGROUND_CONTEXT,
          )
          .then((res) => {
            assert.equal(!!res.isError, false, `kernel edit ${i} failed: ${JSON.stringify(res.output)}`)
          }),
      )
      tasks.push(
        scopedFs
          .editText('doc.md', [{ oldText: `slot-scoped-${i}=pending`, newText: `slot-scoped-${i}=done` }])
          .then((res) => {
            assert.equal(res.changed, true)
            assert.equal(res.totalReplacements, 1)
          }),
      )
      tasks.push(
        scopedFs
          .updateTextCas('doc.md', async ({ content }) => {
            // Yield inside the lock so any lock-bypass bug would immediately lose counter increments.
            await Promise.resolve()
            return content.replace(/counter=(\d+)/, (_, n: string) => `counter=${Number(n) + 1}`)
          })
          .then((res) => {
            assert.equal(res.changed, true)
          }),
      )
    }

    await Promise.all(tasks)

    const finalText = readFileSync(target, 'utf8')
    for (let i = 0; i < 4; i += 1) {
      assert.ok(finalText.includes(`slot-kernel-${i}=done`), `missing kernel edit ${i} in:\n${finalText}`)
      assert.ok(finalText.includes(`slot-scoped-${i}=done`), `missing scopedFs edit ${i} in:\n${finalText}`)
    }
    assert.ok(finalText.includes('counter=4'), `lost counter update in:\n${finalText}`)

    // 3. Verify built-in `write` tool queued behind `ScopedNodeFs.updateTextCas` does not overwrite mid-transaction.
    let holdEntered!: () => void
    const entered = new Promise<void>((resolve) => { holdEntered = resolve })
    let releaseHold!: () => void
    const gate = new Promise<void>((resolve) => { releaseHold = resolve })
    const order: string[] = []

    const scopedOp = scopedFs.updateTextCas('doc.md', async ({ content }) => {
      order.push('scoped-start')
      holdEntered()
      await gate
      order.push('scoped-commit')
      return `${content}tail=from-scoped\n`
    })
    await entered

    const expectedKey = `node:local\u0000${realpathSync.native(target)}`
    let offWrite: (() => void) | undefined
    const writeQueued = new Promise<void>((resolve) => {
      offWrite = onFileMutationEnqueue((event) => {
        if (event.waiting && event.key === expectedKey) {
          offWrite?.()
          resolve()
        }
      })
    })
    const writeOp = writeTool
      .execute({ path: 'doc.md', content: 'final-overwrite\n' }, makeApi(dir), BACKGROUND_CONTEXT)
      .then((res) => {
        order.push('write-done')
        return res
      })
    try {
      await Promise.race([
        writeQueued,
        writeOp.then(() => {
          throw new Error('kernel write settled before queuing behind ScopedNodeFs.updateTextCas')
        }),
      ])
    } finally {
      offWrite?.()
    }

    releaseHold()
    const [, writeRes] = await Promise.all([scopedOp, writeOp])
    assert.equal(!!writeRes.isError, false)
    assert.deepEqual(order, ['scoped-start', 'scoped-commit', 'write-done'])
    assert.equal(readFileSync(target, 'utf8'), 'final-overwrite\n')
  })
})
