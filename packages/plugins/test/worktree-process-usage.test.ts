/**
 * worktree 清理进程占用保护集成测试（真实 git + 真实进程 + 真实 EnvFabric）。
 */
import { afterAll, beforeAll, describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HelmxError, type NodePathUsage } from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import { createGitTemplate, type GitTemplate } from '@helmx/test-kit/git'
import { PROCESS_SCAN_SUPPORTED } from '@helmx/test-kit/node'
import { WorktreeAllocator } from '../src/worktree/worktree.js'
import { MemoryKvStore, assertRejectsCode, createMemoryWorktreeKv } from './helpers/plugin-test-env.js'
import { localNodePorts } from './helpers/native-worktree-harness.js'

let rootDir: string
let gitTemplate: GitTemplate
let sharedRepo: string

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-wt-procusage-'))
  gitTemplate = createGitTemplate('helmx-wt-procusage-template-')
  sharedRepo = gitTemplate.cloneTo(join(rootDir, 'shared-repo'))
})
afterAll(() => { gitTemplate.cleanup(); rmSync(rootDir, { recursive: true, force: true }) })

const makeAllocator = (
  inspectPathUsage: (nodeId: string, path: string, signal?: AbortSignal) => Promise<NodePathUsage>,
  kvStore = new MemoryKvStore(),
  redact?: (t: string) => string,
) => new WorktreeAllocator({ ...localNodePorts(), inspectPathUsage, kv: createMemoryWorktreeKv(kvStore), ...(redact ? { redact } : {}) })

const cleanSnap = (path: string): NodePathUsage => ({ path, processes: [], matchedTotal: 0, processesTruncated: false, complete: true, unobservable: 0, diagnostics: [] })

function holdProcess(target: string) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { cwd: target, stdio: 'ignore' })
  return {
    pid: child.pid!,
    stop: () => new Promise<void>((res) => { child.once('exit', () => res()); child.kill('SIGKILL') }),
  }
}

async function expectCleanupOkOrFailClosed(fn: () => Promise<{ removed: boolean }>) {
  try {
    assert.equal((await fn()).removed, true)
  } catch (err) {
    assert.ok(err instanceof HelmxError && err.code === 'worktree_process_check_failed' && ((err.details as { diagnostics?: string[] })?.diagnostics?.length ?? 0) > 0)
  }
}

async function allocateClean() {
  const fabric = createEnvFabric({})
  const kvStore = new MemoryKvStore()
  const allocator = makeAllocator((n, p, s) => fabric.execution.inspectPathUsage(n, p, s), kvStore)
  const record = await allocator.allocate({ nodeId: 'local', sourceCwd: sharedRepo, parentConversationId: 1 })
  return { record, allocator, fabric, kvStore }
}

describe('worktree 清理进程占用保护', () => {
  it('真实 cwd 与 fd 进程占用拦截（force 不可绕过）、退出后解除，以及脏保护先于进程检查', async () => {
    // 1. 子进程 cwd 占用
    const c1 = await allocateClean()
    if (!PROCESS_SCAN_SUPPORTED) {
      await assertRejectsCode(() => c1.allocator.cleanup({ worktreeId: c1.record.id, force: true }), 'worktree_usage_unverifiable', 501)
    } else {
      const holder = holdProcess(c1.record.path)
      try {
        for (const extra of [{}, { force: true }, { force: true, allowUnverifiedUsage: true }] as const) {
          await assert.rejects(() => c1.allocator.cleanup({ worktreeId: c1.record.id, ...extra }), (err: unknown) => {
            assert.ok(err instanceof HelmxError && err.code === 'worktree_process_in_use')
            const d = err.details as { pids?: number[]; processes?: Array<{ pid: number; name?: string; source: string; path: string }>; nodeId?: string; path?: string }
            const hit = d.processes!.find((p) => p.pid === holder.pid)!
            assert.ok(d.pids!.includes(holder.pid) && hit.source === 'cwd' && hit.path === c1.record.path && typeof hit.name === 'string' && d.nodeId === 'local' && d.path === c1.record.path)
            assert.ok(err.message.includes(`[cwd:${c1.record.path}]`) && !err.message.includes('cmdline') && !err.message.includes('argv'))
            return true
          })
        }
        assert.ok(existsSync(c1.record.path))
      } finally { await holder.stop() }
      await expectCleanupOkOrFailClosed(() => c1.allocator.cleanup({ worktreeId: c1.record.id, deleteBranch: true }))
    }

    // 2. 本进程 fd 占用
    const c2 = await allocateClean()
    if (!PROCESS_SCAN_SUPPORTED) {
      await assertRejectsCode(() => c2.allocator.cleanup({ worktreeId: c2.record.id, force: true }), 'worktree_usage_unverifiable', 501)
    } else {
      const held = join(c2.record.path, 'held.log')
      writeFileSync(held, 'x')
      const fd = openSync(held, 'r')
      try {
        await assert.rejects(() => c2.allocator.cleanup({ worktreeId: c2.record.id, force: true }), (err: unknown) => {
          assert.ok(err instanceof HelmxError && err.code === 'worktree_process_in_use')
          const d = err.details as { processes?: Array<{ pid: number; source: string }> }
          assert.ok(d.processes!.some((p) => p.pid === process.pid && p.source === 'fd') && err.message.includes(`[fd:${held}]`))
          return true
        })
      } finally { closeSync(fd) }
      await expectCleanupOkOrFailClosed(() => c2.allocator.cleanup({ worktreeId: c2.record.id, force: true }))
    }

    // 3. 脏保护先于进程检查（全平台一致）
    const repo = gitTemplate.cloneTo(join(rootDir, 't3', 'repo'))
    writeFileSync(join(repo, '.gitignore'), '.env\n')
    execFileSync('git', ['add', '.gitignore'], { cwd: repo })
    execFileSync('git', ['commit', '-qm', 'ignore'], { cwd: repo })
    const fabric = createEnvFabric({})
    const alloc3 = makeAllocator((n, p, s) => fabric.execution.inspectPathUsage(n, p, s))
    const rec3 = await alloc3.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
    writeFileSync(join(rec3.path, 'draft.txt'), 'uncommitted\n')
    await assertRejectsCode(() => alloc3.cleanup({ worktreeId: rec3.id }), 'worktree_dirty')
    assert.ok(existsSync(join(rec3.path, 'draft.txt')))
    if (PROCESS_SCAN_SUPPORTED) {
      await expectCleanupOkOrFailClosed(() => alloc3.cleanup({ worktreeId: rec3.id, force: true }))
    } else {
      await assertRejectsCode(() => alloc3.cleanup({ worktreeId: rec3.id, force: true }), 'worktree_usage_unverifiable', 501)
      const done = await alloc3.cleanup({ worktreeId: rec3.id, force: true, allowUnverifiedUsage: true })
      assert.deepEqual({ removed: done.removed, usage: done.processUsage, exists: existsSync(rec3.path) }, { removed: true, usage: 'unverified', exists: false })
    }
  })

  it('探测异常（node_offline / complete=false / aborted / validation_error）、复查策略、脱敏与 win32 平台契约', async () => {
    // 1. node_offline & complete=false fail-closed
    const { record: r4, kvStore: kv4 } = await allocateClean()
    const broken = makeAllocator(async () => { throw new HelmxError('node_offline', 'remote-x offline', 409) }, kv4)
    for (const extra of [{ force: true }, { force: true, allowUnverifiedUsage: true }] as const) {
      await assert.rejects(() => broken.cleanup({ worktreeId: r4.id, ...extra }), (e: unknown) => e instanceof HelmxError && e.code === 'worktree_process_check_failed' && (e.details as { cause?: string }).cause!.includes('node_offline'))
    }
    const incomplete = makeAllocator(async (_n, path) => ({ path, processes: [], matchedTotal: 0, processesTruncated: false, complete: false, unobservable: 0, diagnostics: ['pid 999 EACCES'] }), kv4)
    for (const extra of [{ force: true }, { force: true, allowUnverifiedUsage: true }] as const) {
      await assert.rejects(() => incomplete.cleanup({ worktreeId: r4.id, ...extra }), (e: unknown) => e instanceof HelmxError && e.code === 'worktree_process_check_failed' && (e.details as { diagnostics?: string[] }).diagnostics!.some((d) => d.includes('pid 999')))
    }
    assert.equal((await makeAllocator(async (_n, p) => cleanSnap(p), kv4).cleanup({ worktreeId: r4.id })).removed, true)

    // 2. aborted / validation_error 原样透传
    for (const [code, status] of [['aborted', 499], ['validation_error', 400]] as const) {
      const { record, kvStore } = await allocateClean()
      const a = makeAllocator(async () => { throw new HelmxError(code, `sim ${code}`, status) }, kvStore)
      await assertRejectsCode(() => a.cleanup({ worktreeId: record.id, force: true, allowUnverifiedUsage: true }), code, status)
      assert.equal(existsSync(record.path), true)
    }

    // 3. 瞬时拒读复查 2 次成功 / 持续拒读上限 3 次拒绝 / 命中占用不复查直接拒绝
    const rRec = await allocateClean()
    let cOk = 0
    rRec.fabric.execution.inspectPathUsage = async (_n, path) => ({ ...cleanSnap(path), complete: ++cOk === 3, diagnostics: cOk === 3 ? [] : ['EACCES'] })
    assert.equal((await rRec.allocator.cleanup({ worktreeId: rRec.record.id, force: true })).removed, true)
    assert.equal(cOk, 3)

    const rDen = await allocateClean()
    let cDen = 0
    rDen.fabric.execution.inspectPathUsage = async (_n, path) => { cDen++; return { ...cleanSnap(path), complete: false, diagnostics: ['EACCES'] } }
    await assertRejectsCode(() => rDen.allocator.cleanup({ worktreeId: rDen.record.id, force: true }), 'worktree_process_check_failed')
    assert.equal(cDen, 3)

    const rOcc = await allocateClean()
    let cOcc = 0
    rOcc.fabric.execution.inspectPathUsage = async (_n, path) => { cOcc++; return { ...cleanSnap(path), processes: [{ pid: process.pid, source: 'fd', path }], matchedTotal: 1, complete: false, diagnostics: ['EACCES'] } }
    await assert.rejects(() => rOcc.allocator.cleanup({ worktreeId: rOcc.record.id, force: true }), (e: unknown) => e instanceof HelmxError && e.code === 'worktree_process_in_use' && e.message.includes(`${process.pid}[fd:${rOcc.record.path}]`))
    assert.equal(cOcc, 1)

    // 4. redact 脱敏
    const secretSeg = 'TOPSECRET_TOKEN_XYZ'
    const kvRed = new MemoryKvStore()
    const aRed = makeAllocator(async (_n, path) => ({ ...cleanSnap(path), processes: [{ pid: 4321, name: 'holder', source: 'fd', path: `${path}/${secretSeg}.env` }], matchedTotal: 1 }), kvRed, (t) => t.replaceAll(secretSeg, '[REDACTED]'))
    const recRed = await aRed.allocate({ nodeId: 'local', sourceCwd: sharedRepo, parentConversationId: 1 })
    await assert.rejects(() => aRed.cleanup({ worktreeId: recRed.id, force: true }), (e: unknown) => e instanceof HelmxError && e.code === 'worktree_process_in_use' && !e.message.includes(secretSeg) && e.message.includes(`4321(holder)[fd:${recRed.path}/[REDACTED].env]`))

    // 5. win32 非 Linux 平台契约 + fabric 入参校验优先于平台能力
    const winFabric = createEnvFabric({ hubPlatform: () => 'win32' })
    const localFabric = createEnvFabric({})
    try {
      const aWin = makeAllocator((n, p, s) => winFabric.execution.inspectPathUsage(n, p, s))
      const recWin = await aWin.allocate({ nodeId: 'local', sourceCwd: sharedRepo, parentConversationId: 1 })
      await assertRejectsCode(() => winFabric.execution.inspectPathUsage('local', recWin.path), 'path_usage_not_supported')
      await assertRejectsCode(() => winFabric.execution.inspectPathUsage('local', 'C:\\workspace\\repo'), 'path_usage_not_supported')
      await assert.rejects(() => aWin.cleanup({ worktreeId: recWin.id, force: true }), (e: unknown) => e instanceof HelmxError && e.code === 'worktree_usage_unverifiable' && e.status === 501 && (e.details as { platform?: string }).platform === 'win32' && e.message.includes('--allow-unverified-usage') && e.message.includes('allowUnverifiedUsage'))
      const cleaned = await aWin.cleanup({ worktreeId: recWin.id, deleteBranch: true, allowUnverifiedUsage: true })
      assert.ok(cleaned.removed && cleaned.branchDeleted && cleaned.processUsage === 'unverified' && cleaned.processUsageNote?.includes('win32') && !existsSync(recWin.path))
      assert.equal(aWin.list().find((r) => r.id === recWin.id)?.unverifiedUsage, true)
      const again = await aWin.cleanup({ worktreeId: recWin.id })
      assert.deepEqual([again.removed, again.processUsage], [false, undefined])

      // fabric 入参校验
      for (const bad of ['relative/x', '/a\u0000b']) await assertRejectsCode(() => localFabric.execution.inspectPathUsage('local', bad), 'validation_error')
      await assertRejectsCode(() => localFabric.execution.inspectPathUsage('node-nope', '/wt'), 'node_offline')
      for (const bad of ['relative/x', '/a\u0000b', 'C:relative\\x']) await assertRejectsCode(() => winFabric.execution.inspectPathUsage('local', bad), 'validation_error')
      await assertRejectsCode(() => winFabric.execution.inspectPathUsage('node-nope', 'relative/x'), 'validation_error')
    } finally {
      await winFabric.dispose()
      await localFabric.dispose()
    }
  })

  it('ManagedWorktreeHold 优先于进程扫描拦截，释放锁后进程占用继续生效', async () => {
    const { record, allocator, fabric } = await allocateClean()
    allocator.setHold(record.id, { pluginId: 'builtin:swarm', holdId: 'grp:v', label: 'swarm group #7 @verifier' })
    let scans = 0
    const orig = fabric.execution.inspectPathUsage.bind(fabric)
    fabric.execution.inspectPathUsage = async (n, p, s) => { scans++; return orig(n, p, s) }

    await assert.rejects(() => allocator.cleanup({ worktreeId: record.id, force: true, deleteBranch: true }), (e: unknown) => e instanceof HelmxError && e.code === 'worktree_in_use' && e.status === 409 && e.message.includes('swarm group #7 @verifier'))
    assert.equal(scans, 0)
    assert.equal(allocator.releaseHold(record.id, 'builtin:swarm', 'grp:v'), true)

    if (!PROCESS_SCAN_SUPPORTED) {
      await assertRejectsCode(() => allocator.cleanup({ worktreeId: record.id, force: true }), 'worktree_usage_unverifiable')
      return
    }
    const holder = holdProcess(record.path)
    try {
      await assertRejectsCode(() => allocator.cleanup({ worktreeId: record.id, force: true }), 'worktree_process_in_use')
      assert.ok(scans >= 1)
    } finally { await holder.stop() }
    await expectCleanupOkOrFailClosed(() => allocator.cleanup({ worktreeId: record.id, force: true, deleteBranch: true }))
  })
})
