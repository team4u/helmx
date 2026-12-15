/**
 * cleanup_worktree、目录缺失恢复、归属防挪用加固、mergedInto 与 pruneConversation 裁剪测试。
 */
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, validateOrThrow } from '@helmx/protocol'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { removeDirSync } from '@helmx/test-kit/node'
import { type ManagedWorktreeRecord } from '../src/worktree/worktree.js'
import { AGENT_BINDINGS_KV_NAMESPACE, LEASES_KV_NAMESPACE, WORKTREES_KV_NAMESPACE } from '../src/worktree/worktree-store.js'
import { cleanupPresentationMetaSchema } from '../src/worktree/actions.js'
import { MemoryKvStore, createGitTemplate, type GitTemplate } from './helpers/plugin-test-env.js'
import {
  assertHelmxReject,
  bareAllocator,
  cleanupFailClosedThenProceed,
  executeCleanupTool,
  gitCanonicalPath,
  leasesOf,
  openSpawnHarness,
  PROCESS_SCAN_ON,
  rawRecords,
  spawnOneWorktreeRecord,
} from './helpers/native-worktree-harness.js'

let rootDir: string
let gitTemplate: GitTemplate

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-native-worktree-cleanup-'))
  gitTemplate = createGitTemplate('helmx-native-wt-cleanup-tpl-')
})
afterAll(() => { gitTemplate.cleanup(); removeDirSync(rootDir) })

const makeGitRepo = (dir: string) => gitTemplate.cloneTo(dir)
const branchExists = (repo: string, branch: string) => execFileSync('git', ['branch', '--list', branch], { cwd: repo, encoding: 'utf8' }).trim() !== ''
const commitFile = (cwd: string, file: string, content: string, msg: string) => {
  writeFileSync(join(cwd, file), content)
  execFileSync('git', ['add', file], { cwd })
  execFileSync('git', ['commit', '-qm', msg], { cwd })
}

async function withHarness(name: string, fn: (ctx: { dir: string; repo: string; th: Awaited<ReturnType<typeof openSpawnHarness>> }) => Promise<void>) {
  const dir = join(rootDir, name)
  const repo = makeGitRepo(join(dir, 'repo'))
  const th = await openSpawnHarness(repo, join(dir, 'data'))
  try { await fn({ dir, repo, th }) } finally { await th.close() }
}

async function withBare(name: string, fn: (ctx: { dir: string; repo: string; docs: MemoryKvStore; allocator: ReturnType<typeof bareAllocator> }) => Promise<void>) {
  const dir = join(rootDir, name)
  const repo = makeGitRepo(join(dir, 'repo'))
  const docs = new MemoryKvStore()
  const allocator = bareAllocator(docs)
  try { await fn({ dir, repo, docs, allocator }) } finally { removeDirSync(dir) }
}

describe('cleanup_worktree 安全、防挪用、恢复、mergedInto 与 pruneConversation', { concurrent: true }, () => {
  it('脏/未合入拒绝、force+deleteBranch 幂等清理、选择器校验与 cleanup_worktree 工具 presentationMeta', async () => {
    await withHarness('t6-core', async ({ repo, th }) => {
      th.faux.setResponses(['1', '2', '3', '4'].map((t) => fauxAssistantMessage(t)))
      // 1. 脏工作区 & 未合入提交拒绝 worktree_dirty
      const { childId: c1, record: r1 } = await spawnOneWorktreeRecord(th, { markIdle: true })
      writeFileSync(join(r1.path, 'wip.txt'), 'dirty\n')
      await assertHelmxReject(() => th.allocator.cleanup({ conversationId: c1 }), 'worktree_dirty', (e) => assert.ok((e.details as { dirtyFiles?: string[] })?.dirtyFiles?.some((f) => f.includes('wip.txt'))))
      assert.ok(existsSync(r1.path))

      // 2. force+deleteBranch 移除与二次幂等
      const forceIn = await cleanupFailClosedThenProceed((i) => th.allocator.cleanup(i as never), { conversationId: c1, deleteBranch: true, force: true })
      const res = await th.allocator.cleanup(forceIn as never)
      assert.deepEqual([res.removed, res.branchDeleted, res.processUsage, existsSync(r1.path), branchExists(repo, r1.branch)], [true, true, PROCESS_SCAN_ON ? 'verified' : 'unverified', false, false])
      assert.equal(th.allocator.getForConversation(c1)!.status, 'removed')
      assert.equal((await th.allocator.cleanup({ conversationId: c1 })).removed, false)

      // 3. 未合入提交拒绝
      const { childId: c2, record: r2 } = await spawnOneWorktreeRecord(th, { markIdle: true })
      commitFile(r2.path, 'feature.txt', 'x\n', 'feature')
      await assertHelmxReject(() => th.allocator.cleanup({ conversationId: c2, deleteBranch: true }), 'worktree_dirty', (e) => assert.ok(((e.details as { unmergedCommits?: number })?.unmergedCommits ?? 0) >= 1))

      // 4. executeCleanupTool 脏拒 + presentationMeta + 目录缺失恢复 prune meta
      const { childId: c3, record: r3 } = await spawnOneWorktreeRecord(th, { markIdle: true })
      writeFileSync(join(r3.path, 'wip.txt'), 'dirty\n')
      await assertHelmxReject(() => executeCleanupTool(th.kvStore, { conversationId: c3 }), 'worktree_dirty')
      const toolIn = await cleanupFailClosedThenProceed((i) => executeCleanupTool(th.kvStore, i), { conversationId: c3, deleteBranch: true, force: true })
      const toolOk = await executeCleanupTool(th.kvStore, toolIn)
      validateOrThrow(cleanupPresentationMetaSchema, toolOk.presentationMeta, 'cleanup meta')
      assert.deepEqual(toolOk.presentationMeta, { removed: true, worktreeId: r3.id, path: r3.path, branch: r3.branch, nodeId: r3.nodeId, branchDeleted: true, processUsage: PROCESS_SCAN_ON ? 'verified' : 'unverified' })
      assert.equal((await executeCleanupTool(th.kvStore, { worktreeId: r3.id })).structuredOutput?.['removed'], false)

      const { record: r4 } = await spawnOneWorktreeRecord(th, { markIdle: true })
      removeDirSync(r4.path)
      const missRes = await executeCleanupTool(th.kvStore, { worktreeId: r4.id, deleteBranch: true, force: true })
      validateOrThrow(cleanupPresentationMetaSchema, missRes.presentationMeta, 'prune meta')
      assert.deepEqual(missRes.presentationMeta, { removed: true, worktreeId: r4.id, path: r4.path, branch: r4.branch, nodeId: r4.nodeId, branchDeleted: true, removedReason: 'directory_missing_forced', pruneRan: true, pruneOk: true })
      assert.throws(() => validateOrThrow(cleanupPresentationMetaSchema, { ...missRes.presentationMeta, prune: { ran: true, ok: true, output: 'noisy' } }, 'reject raw prune'))
    })

    // 未登记路径 & 选择器校验
    const humanDir = join(rootDir, 't6d', 'human')
    mkdirSync(humanDir, { recursive: true })
    const alloc = bareAllocator(new MemoryKvStore())
    await assertHelmxReject(() => alloc.cleanup({ path: humanDir }), 'not_found')
    assert.ok(existsSync(humanDir))
    for (const bad of [{ worktreeId: 'local:/x', conversationId: 1 }, { worktreeId: 'local:/x', path: '/x' }, { nodeId: 'local' }, { conversationId: 1, path: '/x' }, {}]) {
      await assertHelmxReject(() => alloc.cleanup(bad as never), 'validation_error')
    }
  })

  it('跨节点歧义、索引损坏与归属防挪用（分支改签/主工作树/lock/软链）', async () => {
    // 1. 多节点同名路径歧义
    await withBare('t8', async ({ dir, repo, docs, allocator }) => {
      const sharedPath = join(dir, 'shared-wt')
      execFileSync('git', ['worktree', 'add', sharedPath, '-b', 'helmx/spawn-m001'], { cwd: repo })
      const regPath = gitCanonicalPath(sharedPath)
      const a: ManagedWorktreeRecord = { id: `local:${regPath}`, nodeId: 'local', path: regPath, branch: 'helmx/spawn-m001', repoRoot: gitCanonicalPath(repo), baseCommit: '', parentConversationId: 1, createdAt: 1, status: 'active', origin: 'native', dirtySource: false }
      const b: ManagedWorktreeRecord = { ...a, id: `node-b:${regPath}`, nodeId: 'node-b' }
      docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, a.id, a)
      docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, b.id, b)
      await assertHelmxReject(() => allocator.cleanup({ path: regPath }), 'validation_error', (e) => assert.ok(e.message.includes('local') && e.message.includes('node-b')))
      assert.throws(() => allocator.findActive({ path: regPath }), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error')
      const pin = await cleanupFailClosedThenProceed((i) => allocator.cleanup(i as never), { path: regPath, nodeId: 'local', deleteBranch: true })
      assert.equal((await allocator.cleanup(pin as never)).removed, true)
      assert.deepEqual([rawRecords(docs).find((r) => r.id === a.id)!.status, rawRecords(docs).find((r) => r.id === b.id)!.status], ['removed', 'active'])
    })

    // 2. 索引损坏 + 分支改签 + lock + 软链 + 主工作树篡改
    await withBare('t9-10', async ({ repo, docs, allocator }) => {
      const rIdx = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      const wtGitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: rIdx.path, encoding: 'utf8' }).trim()
      writeFileSync(join(wtGitDir, 'index'), 'garbage')
      await assertHelmxReject(() => allocator.cleanup({ worktreeId: rIdx.id }), 'worktree_check_failed')
      assert.ok(existsSync(rIdx.path))

      const rBr = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      execFileSync('git', ['checkout', '-q', '-b', 'human/other'], { cwd: rBr.path })
      for (const force of [false, true]) {
        await assertHelmxReject(() => allocator.cleanup({ worktreeId: rBr.id, ...(force ? { force: true } : {}) }), 'worktree_owner_mismatch', (e) => assert.equal((e.details as { reason?: string })?.reason, 'branch_changed'))
      }

      const rLock = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      execFileSync('git', ['worktree', 'lock', rLock.path], { cwd: repo })
      await assertHelmxReject(() => allocator.cleanup({ worktreeId: rLock.id, force: true }), 'worktree_locked')
      execFileSync('git', ['worktree', 'unlock', rLock.path], { cwd: repo })
      const uIn = await cleanupFailClosedThenProceed((i) => allocator.cleanup(i as never), { worktreeId: rLock.id })
      assert.equal((await allocator.cleanup(uIn as never)).removed, true)

      const rSym = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      removeDirSync(rSym.path)
      symlinkSync(repo, rSym.path)
      await assertHelmxReject(() => allocator.cleanup({ worktreeId: rSym.id }), 'worktree_owner_mismatch')
      assert.ok(existsSync(repo))

      const mainPath = gitCanonicalPath(repo)
      docs.clearNamespace('builtin:worktree', WORKTREES_KV_NAMESPACE)
      docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, `local:${mainPath}`, { ...rSym, id: `local:${mainPath}`, path: mainPath, branch: 'helmx/spawn-fake1' })
      allocator.invalidateCache()
      execFileSync('git', ['branch', 'helmx/spawn-fake1'], { cwd: repo })
      await assertHelmxReject(() => allocator.cleanup({ worktreeId: `local:${mainPath}` }), 'worktree_owner_mismatch', (e) => assert.equal((e.details as { reason?: string })?.reason, 'main_worktree'))
    })
  })

  it('分支删除部分失败重试、gitignored 放行、目录缺失恢复、mergedInto 优先级与 pruneConversation', async () => {
    // 1. ref 锁致删分支失败 + ignored 产物放行 + 目录缺失恢复
    await withBare('t11-15', async ({ repo, docs, allocator }) => {
      commitFile(repo, '.gitignore', '.env\ndist/\n', 'ignore')
      const rLock = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      const refsDir = join(repo, '.git', 'refs', 'heads', 'helmx')
      mkdirSync(refsDir, { recursive: true })
      const lockPath = join(refsDir, `spawn-${rLock.branch.slice('helmx/spawn-'.length)}.lock`)
      writeFileSync(lockPath, '')
      const delIn = await cleanupFailClosedThenProceed((i) => allocator.cleanup(i as never), { worktreeId: rLock.id, deleteBranch: true })
      await assertHelmxReject(() => allocator.cleanup(delIn as never), 'branch_delete_failed')
      assert.deepEqual([rawRecords(docs).find((r) => r.id === rLock.id)!.status, existsSync(rLock.path)], ['removed', false])
      rmSync(lockPath, { force: true })
      const retry = await allocator.cleanup({ worktreeId: rLock.id, deleteBranch: true })
      assert.deepEqual([retry.removed, retry.branchDeleted, rawRecords(docs).find((r) => r.id === rLock.id)!.branchDeleteError], [false, true, undefined])

      const rIgn = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      mkdirSync(join(rIgn.path, 'dist'), { recursive: true })
      writeFileSync(join(rIgn.path, 'dist', 'bundle.js'), 'x\n')
      writeFileSync(join(rIgn.path, '.env'), 'SECRET=1\n')
      const ignIn = await cleanupFailClosedThenProceed((i) => allocator.cleanup(i as never), { worktreeId: rIgn.id })
      assert.equal((await allocator.cleanup(ignIn as never)).removed, true)

      const rMiss = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      commitFile(rMiss.path, 'feat.txt', 'x\n', 'unmerged')
      removeDirSync(rMiss.path)
      await assertHelmxReject(() => allocator.cleanup({ worktreeId: rMiss.id, deleteBranch: true }), 'worktree_missing', (e) => assert.ok(e.message.includes('force: true')))
      const mRes = await allocator.cleanup({ worktreeId: rMiss.id, force: true, deleteBranch: true })
      assert.deepEqual([mRes.removed, mRes.removedReason, mRes.branchDeleted, mRes.prune?.ok, branchExists(repo, rMiss.branch)], [true, 'directory_missing_forced', true, true, false])
      assert.ok(!existsSync(join(repo, '.git', 'worktrees', basename(rMiss.path))))
    })

    // 2. mergedInto 校验与优先级
    await withBare('t20', async ({ repo, allocator }) => {
      const parent = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      for (const bad of ['a b', 'a..b', 'HEAD~1', 'a^', 'a:b', '-x', '', 'no-such-ref']) {
        await assertHelmxReject(() => allocator.cleanup({ worktreeId: parent.id, mergedInto: bad }), 'validation_error')
      }
      execFileSync('git', ['checkout', '-q', '-b', 'dev'], { cwd: parent.path })
      const c1 = await allocator.allocate({ nodeId: 'local', sourceCwd: parent.path, parentConversationId: 1 })
      assert.deepEqual([c1.baseBranch, c1.parentWorktreeId], ['dev', parent.id])
      commitFile(c1.path, 'f1.txt', 'x\n', 'f1')
      execFileSync('git', ['merge', '-q', c1.branch], { cwd: parent.path })
      await assertHelmxReject(() => allocator.cleanup({ worktreeId: c1.id, mergedInto: 'main' }), 'worktree_dirty')
      const devIn = await cleanupFailClosedThenProceed((i) => allocator.cleanup(i as never), { worktreeId: c1.id, deleteBranch: true })
      assert.deepEqual(await allocator.cleanup(devIn as never).then((r) => [r.removed, r.branchDeleted, branchExists(repo, c1.branch)]), [true, true, false])

      const c2 = await allocator.allocate({ nodeId: 'local', sourceCwd: parent.path, parentConversationId: 1 })
      commitFile(c2.path, 'f2.txt', 'y\n', 'f2')
      execFileSync('git', ['merge', '-q', c2.branch], { cwd: parent.path })
      const keepIn = await cleanupFailClosedThenProceed((i) => allocator.cleanup(i as never), { worktreeId: c2.id, mergedInto: 'dev' })
      assert.equal((await allocator.cleanup(keepIn as never)).branchDeleted, false)
      assert.deepEqual(await allocator.cleanup({ worktreeId: c2.id, mergedInto: 'dev', deleteBranch: true }).then((r) => [r.removed, r.branchDeleted]), [false, true])
    })

    // 3. pruneConversation
    await withHarness('t22-prune', async ({ th }) => {
      th.faux.setResponses(['c1', 'c2', 'c3'].map((t) => fauxAssistantMessage(t)))
      const spawnChild = async (parentId: number, agentId: string) => {
        let cid = 0
        await th.spawnIsolated({ parentConversationId: parentId, prompt: agentId, isolation: 'worktree', agentId, onResolved: (i: { conversationId?: number }) => { cid = i.conversationId ?? 0 } })
        return cid
      }
      const [c1, c2, c3] = [await spawnChild(10, 'ag-c1'), await spawnChild(10, 'ag-c2'), await spawnChild(20, 'ag-c3')]
      const [rec1, rec2, rec3] = [th.isolation.getForConversation(c1)!, th.isolation.getForConversation(c2)!, th.isolation.getForConversation(c3)!]
      th.kvStore.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, rec1.id, { ...rec1, status: 'removed', removedAt: Date.now() })
      const leasedRemId = 'local:/tmp/leased-rem'
      th.kvStore.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, leasedRemId, { ...rec1, id: leasedRemId, path: '/tmp/leased-rem', conversationId: c1, parentConversationId: 10, status: 'removed', removedAt: Date.now() })
      th.isolation.invalidateCache()
      th.kvStore.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, 'fc-lease', { phase: 'running', nodeId: 'local', path: rec2.path, info: { nodeId: 'local', executionId: 'ext-keep' }, worktreeId: rec2.id, createdAt: 1 })
      th.kvStore.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, 'lr-tok', { phase: 'pending', nodeId: 'local', path: '/tmp/leased-rem', info: { nodeId: 'local', executionId: 'ext-lr' }, worktreeId: leasedRemId, createdAt: 2 })

      th.isolation.pruneConversation(99999)
      assert.equal(rawRecords(th.kvStore).length, 4)
      th.isolation.pruneConversation(c1)
      assert.equal(th.kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, 'ag-c1'), undefined)
      assert.ok(!rawRecords(th.kvStore).some((r) => r.id === rec1.id) && rawRecords(th.kvStore).some((r) => r.id === leasedRemId) && Object.keys(leasesOf(th.kvStore)).length === 2)
      th.isolation.pruneConversation(10)
      assert.equal(th.kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, 'ag-c2'), undefined)
      assert.ok(th.kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, 'ag-c3') && rawRecords(th.kvStore).find((r) => r.id === rec2.id)?.status === 'active' && rawRecords(th.kvStore).find((r) => r.id === rec3.id)?.status === 'active')
    })
  })
})
