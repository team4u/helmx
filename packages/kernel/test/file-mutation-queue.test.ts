/**
 * File mutation mutex queue tests (`envWithFileMutationQueue`, `localWithFileMutationQueue`,
 * kernel `edit` tool shared queue, symlink aliasing/redirects, abort chains, reentrancy, and file lock IO errors).
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, beforeAll, describe, test } from 'vitest'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { withProcessFileLock } from '@helmx/env-io'
import { envWithFileMutationQueue, localWithFileMutationQueue } from '@helmx/envfabric'
import { fileMutationQueueSize } from '@helmx/envfabric/testing'
import type { ExecutionTargetPort } from '@helmx/kernel'
import { createEditTool } from '../src/runtime/tools.js'
import { makeMockToolApi, makeTestToolDeps } from './helpers/tool-fixture.js'

let rootDir: string
beforeAll(() => { rootDir = mkdtempSync(join(tmpdir(), 'helmx-file-queue-')) })
afterAll(() => { rmSync(rootDir, { recursive: true, force: true }) })

function makeRecordingEnv(files: Map<string, string>, delays: Map<string, number> = new Map()) {
  const knownDirs = new Set(['/workspace'])
  return {
    id: 'remote:test-node',
    absolutePath: async (p: string) => ({ ok: true as const, value: p }),
    joinPath: async (parts: string[]) => {
      const segs: string[] = []
      for (const seg of parts.join('/').split('/')) {
        if (!seg || seg === '.') continue
        if (seg === '..') segs.pop(); else segs.push(seg)
      }
      return { ok: true as const, value: '/' + segs.join('/') }
    },
    canonicalPath: async (p: string) => (files.has(p) || knownDirs.has(p) ? { ok: true as const, value: p } : { ok: false as const, error: { code: 'not_found', message: `ENOENT: ${p}` } }),
    readTextFile: async (p: string) => {
      const d = delays.get(p); if (d !== undefined) await delay(d)
      const c = files.get(p)
      return c === undefined ? { ok: false as const, error: { code: 'not_found', message: `ENOENT: ${p}` } } : { ok: true as const, value: c }
    },
    writeFile: async (p: string, c: string) => {
      const d = delays.get(p); if (d !== undefined) await delay(d)
      files.set(p, c); return { ok: true as const, value: void 0 }
    },
    createDir: async () => ({ ok: true as const, value: void 0 }),
  }
}

const makeStubFabric = (env: unknown): ExecutionTargetPort => ({
  envFor: () => env as never, envForTarget: () => env as never, isOnline: () => true, waitForOnline: async () => true,
  getNodeHubUrl: () => 'http://10.0.0.5:3202', hubPlatform: () => process.platform, nodePlatformOf: () => undefined, evictConversation: () => undefined,
}) as never

describe('envWithFileMutationQueue core semantics, canonical keys, and cross-node namespaces', () => {
  test('same-file serialization, cross-file parallelism, self-heal after throw, and abort chain/in-flight behavior', async () => {
    const dir = join(rootDir, 'core'); mkdirSync(dir, { recursive: true })
    const env = new NodeExecutionEnv({ cwd: dir })

    // 8 concurrent +1 on same file
    const counter = join(dir, 'counter.txt'); writeFileSync(counter, '0')
    await Promise.all(Array.from({ length: 8 }, () => envWithFileMutationQueue(env, counter, async () => {
      const cur = readFileSync(counter, 'utf8'); await delay(5); writeFileSync(counter, String(Number(cur) + 1))
    }, BACKGROUND_CONTEXT)))
    assert.equal(readFileSync(counter, 'utf8'), '8'); assert.equal(fileMutationQueueSize(), 0)

    // 3 distinct files run in parallel
    const t0 = Date.now()
    await Promise.all(['a.txt', 'b.txt', 'c.txt'].map((n) => envWithFileMutationQueue(env, join(dir, n), async () => { writeFileSync(join(dir, n), 'x'); await delay(120) }, BACKGROUND_CONTEXT)))
    assert.ok(Date.now() - t0 < 300)

    // Self-heal after error
    const heal = join(dir, 'heal.txt'); writeFileSync(heal, 'x')
    await assert.rejects(envWithFileMutationQueue(env, heal, async () => { throw new Error('boom') }, BACKGROUND_CONTEXT), /boom/)
    assert.equal(await envWithFileMutationQueue(env, heal, async () => 'healed', BACKGROUND_CONTEXT), 'healed')

    // 3-task abort chain: A holds, B aborts while queued (immediate reject), C waits for A
    const chain = join(dir, 'chain.txt'); writeFileSync(chain, '0')
    let releaseA!: () => void; const holdA = new Promise<void>((r) => { releaseA = r })
    let aRan = false; let bRan = false; let cRan = false
    const tA = envWithFileMutationQueue(env, chain, async () => { aRan = true; await holdA; return 'A' }, BACKGROUND_CONTEXT)
    await delay(30); assert.ok(aRan)
    const acB = new AbortController()
    const tB = envWithFileMutationQueue(env, chain, async () => { bRan = true; return 'B' }, withAbortSignal(acB.signal, BACKGROUND_CONTEXT))
    await delay(30)
    const abortAt = Date.now(); acB.abort()
    await assert.rejects(tB, (e: unknown) => (e as Error).name === 'AbortError')
    assert.ok(Date.now() - abortAt < 300 && !bRan)
    const tC = envWithFileMutationQueue(env, chain, async () => { cRan = true; return 'C' }, BACKGROUND_CONTEXT)
    await delay(80); assert.equal(cRan, false)
    releaseA(); assert.equal(await tA, 'A'); assert.equal(await tC, 'C'); await delay(10); assert.equal(fileMutationQueueSize(), 0)

    // Mid-run abort delegates to fn and releases cleanly
    const acRun = new AbortController(); let sawAbort = false
    assert.equal(await envWithFileMutationQueue(env, chain, async () => { await delay(30); acRun.abort(); sawAbort = acRun.signal.aborted; return 'ok' }, withAbortSignal(acRun.signal, BACKGROUND_CONTEXT)), 'ok')
    assert.ok(sawAbort)
    assert.equal(await envWithFileMutationQueue(env, chain, async () => 'next', BACKGROUND_CONTEXT), 'next')
    assert.equal(fileMutationQueueSize(), 0)
  })

  test('canonical keys (symlink alias, new file, ENOTDIR), cross-node isolation, and dual-entry local/env prefix sharing', async () => {
    const dir = join(rootDir, 'keys'); mkdirSync(join(dir, 'sub'), { recursive: true })
    const env = new NodeExecutionEnv({ cwd: dir })

    // Symlink alias shares lock with real path
    const real = join(dir, 'real.txt'); writeFileSync(real, '0')
    const alias = join(dir, 'alias.txt')
    let hasSymlink = true
    try { symlinkSync(real, alias) } catch { hasSymlink = false }
    if (hasSymlink) {
      const bump = (p: string) => envWithFileMutationQueue(env, p, async () => { const c = readFileSync(real, 'utf8'); await delay(10); writeFileSync(real, String(Number(c) + 1)) }, BACKGROUND_CONTEXT)
      await Promise.all([bump(alias), bump(real)])
      assert.equal(readFileSync(real, 'utf8'), '2')
    }

    // New file stitches onto canonical parent
    const fresh = join(dir, 'sub', 'fresh.txt')
    assert.equal(await envWithFileMutationQueue(env, fresh, async () => { writeFileSync(fresh, 'v1'); return 'created' }, BACKGROUND_CONTEXT), 'created')
    assert.equal(await envWithFileMutationQueue(env, fresh, async () => { writeFileSync(fresh, 'v2'); return 'mutated' }, BACKGROUND_CONTEXT), 'mutated')
    assert.equal(readFileSync(fresh, 'utf8'), 'v2')

    // ENOTDIR walks upward identically across env and local entries
    const plain = join(dir, 'plain.txt'); writeFileSync(plain, 'x')
    const underFile = join(plain, 'child')
    assert.equal(await envWithFileMutationQueue(env, underFile, async () => 'env-ok', BACKGROUND_CONTEXT), 'env-ok')
    let relHold!: () => void; const held = new Promise<void>((r) => { relHold = r }); let holderRan = false; let localRan = false
    const envHold = envWithFileMutationQueue(env, underFile, async () => { holderRan = true; await held; return 'held' }, BACKGROUND_CONTEXT)
    while (!holderRan) await delay(5)
    const locTask = localWithFileMutationQueue(underFile, async () => { localRan = true; return 'local' })
    await delay(80); assert.equal(localRan, false)
    relHold(); assert.equal(await envHold, 'held'); assert.equal(await locTask, 'local')

    // Cross-node distinct keys run in parallel; dual-entry localWithFileMutationQueue + NodeExecutionEnv share mutex
    const remote = makeRecordingEnv(new Map([['/workspace/shared.txt', '0']]))
    const t0 = Date.now()
    await Promise.all([
      envWithFileMutationQueue(env, '/workspace/hub-local-file.txt', async () => { await delay(150) }, BACKGROUND_CONTEXT),
      envWithFileMutationQueue(remote as never, '/workspace/shared.txt', async () => { await delay(150) }, BACKGROUND_CONTEXT),
    ])
    assert.ok(Date.now() - t0 < 280)

    const dual = join(dir, 'dual.txt'); writeFileSync(dual, '0')
    const bLoc = () => localWithFileMutationQueue(dual, async () => { const c = readFileSync(dual, 'utf8'); await delay(5); writeFileSync(dual, String(Number(c) + 1)) })
    const bEnv = () => envWithFileMutationQueue(env, dual, async () => { const c = readFileSync(dual, 'utf8'); await delay(5); writeFileSync(dual, String(Number(c) + 1)) }, BACKGROUND_CONTEXT)
    await Promise.all([bLoc(), bEnv(), bLoc(), bEnv(), bLoc(), bEnv()])
    assert.equal(readFileSync(dual, 'utf8'), '6')
    assert.equal(fileMutationQueueSize(), 0)
  })
})

describe('kernel edit shared queue, error semantics, reentrancy, and symlink redirect guards', () => {
  test('built-in edit serializes concurrent local & remote-plugin mutations without lost updates', async () => {
    const dir = join(rootDir, 'edit-race'); mkdirSync(dir, { recursive: true })
    const file = join(dir, 'lines.txt'); writeFileSync(file, ['a', 'b', 'c', 'd', 'e', 'f'].join('\n'))
    const tool = createEditTool(await makeTestToolDeps(dir))
    const res = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((w) => tool.execute({ path: file, oldText: w, newText: `${w}!` }, makeMockToolApi(dir), BACKGROUND_CONTEXT)))
    for (const r of res) assert.equal(!!r.isError, false)
    const finalLocal = readFileSync(file, 'utf8')
    for (const w of ['a', 'b', 'c', 'd', 'e', 'f']) assert.ok(finalLocal.includes(`${w}!`))

    // Remote recording env: built-in edit + 5 plugin appends share queue
    const target = '/workspace/journal.md'
    const files = new Map([[target, 'S0\nEND']])
    const rec = makeRecordingEnv(files, new Map([[target, 40]]))
    const remTool = createEditTool(await makeTestToolDeps(join(dir, 'deps'), { envFabric: makeStubFabric(rec), nodeIdOf: () => 'test-node' }))
    const pluginAppend = (k: number) => envWithFileMutationQueue(rec as never, target, async () => { const c = files.get(target)!; await delay(50); files.set(target, `${c}P${k}\n`) }, BACKGROUND_CONTEXT)
    const builtinEdit = async () => { assert.equal(!!(await remTool.execute({ path: target, oldText: 'S0\nEND', newText: 'S1\nEND' }, makeMockToolApi('/workspace'), BACKGROUND_CONTEXT)).isError, false) }
    await Promise.all([pluginAppend(1), pluginAppend(2), pluginAppend(3), builtinEdit(), pluginAppend(4), pluginAppend(5)])
    const finalRem = files.get(target)!
    assert.ok(finalRem.includes('S1\nEND'))
    for (let k = 1; k <= 5; k++) assert.ok(finalRem.includes(`P${k}\n`))
  })

  test('error classification, deep missing walk, reentrancy detection, cross-chain nesting, EISDIR lock, and symlink redirect guard', async () => {
    const dir = join(rootDir, 'errors'); mkdirSync(dir, { recursive: true })
    const env = new NodeExecutionEnv({ cwd: dir })

    // permission_denied propagates verbatim; deep missing path terminates cleanly
    const permEnv = { id: 'remote:perm', absolutePath: async (p: string) => ({ ok: true, value: p }), joinPath: async (ps: string[]) => ({ ok: true, value: ps.join('/') }), canonicalPath: async (p: string) => ({ ok: false, error: { code: 'permission_denied', message: `EACCES: ${p}` } }) } as never
    await assert.rejects(envWithFileMutationQueue(permEnv, '/ws/p.txt', async () => 'x', BACKGROUND_CONTEXT), (e: unknown) => (e as { code?: string }).code === 'permission_denied')
    assert.equal(await localWithFileMutationQueue('/definitely-not-exist-a/b/c/d/e/f.txt', async () => 'ok'), 'ok')

    // Reentrant same-key fails fast & heals; direct write + different-key nesting allowed; cross-chain allowed
    const fA = join(dir, 'a.txt'); const fB = join(dir, 'b.txt'); writeFileSync(fA, 'a0'); writeFileSync(fB, 'b0')
    await assert.rejects(envWithFileMutationQueue(env, fA, () => envWithFileMutationQueue(env, fA, async () => 'in', BACKGROUND_CONTEXT), BACKGROUND_CONTEXT), /file_mutation_queue_reentrant/)
    assert.equal(await envWithFileMutationQueue(env, fA, async () => {
      writeFileSync(fA, 'a1')
      await envWithFileMutationQueue(env, fB, async () => { writeFileSync(fB, 'b1') }, BACKGROUND_CONTEXT)
      return 'a-done'
    }, BACKGROUND_CONTEXT), 'a-done')
    assert.equal(readFileSync(fA, 'utf8'), 'a1'); assert.equal(readFileSync(fB, 'utf8'), 'b1')

    let relOut!: () => void; const hold = new Promise<void>((r) => { relOut = r })
    const outer = envWithFileMutationQueue(env, fA, async () => { await hold; return 'outer' }, BACKGROUND_CONTEXT)
    await delay(30)
    const inner = envWithFileMutationQueue(env, fA, async () => 'inner', BACKGROUND_CONTEXT)
    await delay(50); relOut()
    assert.equal(await outer, 'outer'); assert.equal(await inner, 'inner')

    // Unreadable lock dir preserves EISDIR
    const lockDir = await mkdtemp(join(tmpdir(), 'helmx-file-lock-err-'))
    const lockPath = `${join(lockDir, 'config.json')}.lock`; await mkdir(lockPath)
    let ran = false
    try {
      await assert.rejects(withProcessFileLock(join(lockDir, 'config.json'), async () => { ran = true }), (e: unknown) => (e as NodeJS.ErrnoException).code === 'EISDIR')
      assert.equal(ran, false); assert.equal((await stat(lockPath)).isDirectory(), true)
    } finally { await rm(lockDir, { recursive: true, force: true }) }

    // Symlink swap redirects queued task onto target lock + infinite redirect guard
    const redirDir = join(rootDir, 'redir'); mkdirSync(redirDir, { recursive: true })
    const rA = join(redirDir, 'a.txt'); const rB = join(redirDir, 'b.txt')
    writeFileSync(rA, 'a'); writeFileSync(rB, 'b')
    const events: string[] = []
    let rel1!: () => void; const hold1 = new Promise<void>((r) => { rel1 = r })
    const t1 = localWithFileMutationQueue(rA, async () => { events.push('t1:s'); await hold1; await rm(rA); symlinkSync(rB, rA); events.push('t1:swap') })
    await delay(20)
    const t2 = localWithFileMutationQueue(rA, async () => { events.push('t2:s'); await delay(30); events.push('t2:e') })
    await delay(20); rel1(); await delay(5)
    const t3 = localWithFileMutationQueue(rB, async () => { events.push('t3:s'); events.push('t3:e') })
    await Promise.all([t1, t2, t3])
    assert.ok(events.indexOf('t2:s') > events.indexOf('t1:swap'))
    assert.ok(events.indexOf('t3:s') > events.indexOf('t2:e') || events.indexOf('t2:s') > events.indexOf('t3:e'))

    let n = 0
    const spinEnv = { id: 'remote:spin', absolutePath: async (p: string) => ({ ok: true as const, value: p }), canonicalPath: async (p: string) => ({ ok: true as const, value: `${p}#${++n}` }) } as unknown as ExecutionEnv
    await assert.rejects(() => envWithFileMutationQueue(spinEnv, '/ws/spin.txt', async () => 'x', BACKGROUND_CONTEXT), /file_mutation_queue_redirect_limit/)
    assert.equal(fileMutationQueueSize(), 0)
  })
})
