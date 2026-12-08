/**
 * cleanup_worktree、目录缺失恢复、归属防挪用加固、mergedInto 参考提交优先级与 pruneConversation 裁剪测试。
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
import { createGitTemplate, MemoryKvStore, type GitTemplate } from './helpers/plugin-test-env.js'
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

afterAll(() => {
  gitTemplate.cleanup()
  removeDirSync(rootDir)
})

const makeGitRepo = (dir: string) => gitTemplate.cloneTo(dir)
const branchExists = (repo: string, branch: string) =>
  execFileSync('git', ['branch', '--list', branch], { cwd: repo, encoding: 'utf8' }).trim() !== ''
const commitFile = (cwd: string, file: string, content: string, msg: string) => {
  writeFileSync(join(cwd, file), content)
  execFileSync('git', ['add', file], { cwd })
  execFileSync('git', ['commit', '-qm', msg], { cwd })
}

async function withHarness(name: string, fn: (ctx: { dir: string; repo: string; th: Awaited<ReturnType<typeof openSpawnHarness>> }) => Promise<void>): Promise<void> {
  const dir = join(rootDir, name)
  const repo = makeGitRepo(join(dir, 'repo'))
  const th = await openSpawnHarness(repo, join(dir, 'data'))
  try { await fn({ dir, repo, th }) } finally { await th.close() }
}

async function withBare(name: string, fn: (ctx: { dir: string; repo: string; docs: MemoryKvStore; allocator: ReturnType<typeof bareAllocator> }) => Promise<void>): Promise<void> {
  const dir = join(rootDir, name)
  const repo = makeGitRepo(join(dir, 'repo'))
  const docs = new MemoryKvStore()
  const allocator = bareAllocator(docs)
  try { await fn({ dir, repo, docs, allocator }) } finally { removeDirSync(dir) }
}

describe('cleanup_worktree 安全与清理全链路', { concurrent: true }, () => {
  describe('cleanup_worktree', { concurrent: true }, () => {
    it('脏工作区与未合入提交 force=false 均显式拒绝 worktree_dirty', async () => {
      await withHarness('t6a', async ({ th }) => {
        th.faux.setResponses([fauxAssistantMessage('完成')])
        const { childId, record } = await spawnOneWorktreeRecord(th, { markIdle: true })
        writeFileSync(join(record.path, 'wip.txt'), 'uncommitted\n')
        await assertHelmxReject(() => th.allocator.cleanup({ conversationId: childId }), 'worktree_dirty', (err) => {
          assert.ok((err.details as { dirtyFiles?: string[] })?.dirtyFiles?.some((f) => f.includes('wip.txt')))
        })
        assert.ok(existsSync(record.path))
      })

      await withHarness('t6b', async ({ th }) => {
        th.faux.setResponses([fauxAssistantMessage('完成')])
        const { childId, record } = await spawnOneWorktreeRecord(th, { markIdle: true })
        commitFile(record.path, 'feature.txt', 'x\n', 'feature')
        await assertHelmxReject(() => th.allocator.cleanup({ conversationId: childId, deleteBranch: true }), 'worktree_dirty', (err) => {
          assert.ok(((err.details as { unmergedCommits?: number })?.unmergedCommits ?? 0) >= 1)
        })
      })
    })

    it('force: true + deleteBranch: true 成功移除 worktree 与分支；记录置 removed；二次清理幂等', async () => {
      await withHarness('t6c', async ({ repo, th }) => {
        th.faux.setResponses([fauxAssistantMessage('完成')])
        const { childId, record } = await spawnOneWorktreeRecord(th, { markIdle: true })
        writeFileSync(join(record.path, 'wip.txt'), 'dirty\n')

        const forceInput = await cleanupFailClosedThenProceed((input) => th.allocator.cleanup(input as never), { conversationId: childId, deleteBranch: true, force: true })
        const result = await th.allocator.cleanup(forceInput as never)
        assert.deepEqual([result.removed, result.branchDeleted, result.path, result.processUsage], [true, true, record.path, PROCESS_SCAN_ON ? 'verified' : 'unverified'])
        assert.ok(!existsSync(record.path) && !branchExists(repo, record.branch))

        const after = th.allocator.getForConversation(childId)!
        assert.equal(after.status, 'removed')
        assert.ok(after.removedAt !== undefined)
        assert.equal(after.unverifiedUsage, PROCESS_SCAN_ON ? undefined : true)
        assert.equal((await th.allocator.cleanup({ conversationId: childId })).removed, false)
      })
    })

    it('未登记路径显式 not_found（绝不误删外部目录）；缺参数与冲突选择器 validation_error', async () => {
      const dir = join(rootDir, 't6d')
      const humanDir = join(dir, 'human-stuff')
      mkdirSync(humanDir, { recursive: true })
      const allocator = bareAllocator(new MemoryKvStore())
      try {
        await assertHelmxReject(() => allocator.cleanup({ path: humanDir }), 'not_found')
        assert.ok(existsSync(humanDir))

        for (const bad of [{ worktreeId: 'local:/x', conversationId: 1 }, { worktreeId: 'local:/x', path: '/x' }, { nodeId: 'local' }, { conversationId: 1, path: '/x' }, {}]) {
          await assertHelmxReject(() => allocator.cleanup(bad as never), 'validation_error')
        }
      } finally {
        removeDirSync(dir)
      }
    })

    it('createCleanupWorktreeTool：脏工作区报错、成功返回 presentationMeta；目录缺失 force 恢复仅保留有界 prune 字段', async () => {
      await withHarness('t6e', async ({ th }) => {
        th.faux.setResponses([fauxAssistantMessage('完成')])
        const { childId, record } = await spawnOneWorktreeRecord(th, { markIdle: true })
        writeFileSync(join(record.path, 'wip.txt'), 'dirty\n')

        await assertHelmxReject(() => executeCleanupTool(th.kvStore, { conversationId: childId }), 'worktree_dirty', (err) => {
          assert.ok(err.message.includes('worktree_dirty') || err.message.includes('未提交修改'))
        })

        const forceInput = await cleanupFailClosedThenProceed((input) => executeCleanupTool(th.kvStore, input), { conversationId: childId, deleteBranch: true, force: true })
        const ok = await executeCleanupTool(th.kvStore, forceInput)
        assert.equal(ok.structuredOutput?.['removed'], true)
        assert.ok(ok.output[0]!.text.includes('已移除受管 worktree'))
        validateOrThrow(cleanupPresentationMetaSchema, ok.presentationMeta, 'cleanup success presentationMeta')
        assert.deepEqual(ok.presentationMeta, {
          removed: true, worktreeId: record.id, path: record.path, branch: record.branch, nodeId: record.nodeId,
          branchDeleted: true, processUsage: PROCESS_SCAN_ON ? 'verified' : 'unverified',
        })
      })

      await withHarness('t6f-meta', async ({ th }) => {
        th.faux.setResponses([fauxAssistantMessage('完成')])
        const { record } = await spawnOneWorktreeRecord(th, { markIdle: true })
        removeDirSync(record.path)

        const res = await executeCleanupTool(th.kvStore, { worktreeId: record.id, deleteBranch: true, force: true })
        assert.equal(res.structuredOutput?.['removed'], true)
        assert.equal(res.structuredOutput?.['removedReason'], 'directory_missing_forced')
        assert.equal(typeof res.structuredOutput?.['prune'], 'object')
        assert.ok(res.output[0]!.text.includes('目录缺失恢复路径'))

        validateOrThrow(cleanupPresentationMetaSchema, res.presentationMeta, 'cleanup prune meta')
        assert.equal(res.presentationMeta?.['prune'], undefined)
        assert.deepEqual(res.presentationMeta, {
          removed: true, worktreeId: record.id, path: record.path, branch: record.branch, nodeId: record.nodeId,
          branchDeleted: true, removedReason: 'directory_missing_forced', pruneRan: true, pruneOk: true,
        })
        assert.throws(() => validateOrThrow(cleanupPresentationMetaSchema, { ...res.presentationMeta, prune: { ran: true, ok: true, output: 'noisy' } }, 'reject raw prune'))
      })
    })
  })

  describe('同路径跨节点歧义、索引损坏与归属防挪用加固', () => {
    it('多节点同名路径：未指定 nodeId 显式 validation_error；指定 nodeId 精确清理', async () => {
      await withBare('t8', async ({ dir, repo, docs, allocator }) => {
        const sharedPath = join(dir, 'shared-wt')
        execFileSync('git', ['worktree', 'add', sharedPath, '-b', 'helmx/spawn-m001'], { cwd: repo })
        const registeredPath = gitCanonicalPath(sharedPath)
        const a: ManagedWorktreeRecord = {
          id: `local:${registeredPath}`, nodeId: 'local', path: registeredPath, branch: 'helmx/spawn-m001',
          repoRoot: gitCanonicalPath(repo), baseCommit: '', parentConversationId: 1, createdAt: 1, status: 'active', origin: 'native', dirtySource: false,
        }
        const b: ManagedWorktreeRecord = { ...a, id: `node-b:${registeredPath}`, nodeId: 'node-b' }
        docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, a.id, a)
        docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, b.id, b)

        await assertHelmxReject(() => allocator.cleanup({ path: registeredPath }), 'validation_error', (err) => {
          assert.ok(err.message.includes('local') && err.message.includes('node-b'))
        })
        assert.throws(() => allocator.findActive({ path: registeredPath }), (err: unknown) => err instanceof HelmxError && err.code === 'validation_error')

        const preciseInput = await cleanupFailClosedThenProceed((input) => allocator.cleanup(input as never), { path: registeredPath, nodeId: 'local', deleteBranch: true })
        assert.equal((await allocator.cleanup(preciseInput as never)).removed, true)
        assert.equal(rawRecords(docs).find((r) => r.id === a.id)!.status, 'removed')
        assert.equal(rawRecords(docs).find((r) => r.id === b.id)!.status, 'active')
      })
    })

    it('git status 失败（索引损坏）fail-closed 报 worktree_check_failed，不删目录', async () => {
      await withBare('t9', async ({ repo, docs, allocator }) => {
        const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        const wtGitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: record.path, encoding: 'utf8' }).trim()
        writeFileSync(join(wtGitDir, 'index'), 'garbage-not-an-index')
        await assertHelmxReject(() => allocator.cleanup({ worktreeId: record.id }), 'worktree_check_failed')
        assert.ok(existsSync(record.path))
        assert.equal(rawRecords(docs).find((r) => r.id === record.id)!.status, 'active')
      })
    })

    it('归属防挪用：分支改签 / 主工作树篡改 / worktree lock / 软链跳树 均显式拒绝（force 不可越过）', async () => {
      // 1) 分支改签 -> worktree_owner_mismatch (branch_changed)
      await withBare('t10a', async ({ repo, docs, allocator }) => {
        const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        execFileSync('git', ['checkout', '-q', '-b', 'human/other'], { cwd: record.path })
        for (const force of [false, true]) {
          await assertHelmxReject(() => allocator.cleanup({ worktreeId: record.id, ...(force ? { force: true } : {}) }), 'worktree_owner_mismatch', (err) => {
            assert.equal((err.details as { reason?: string })?.reason, 'branch_changed')
          })
        }
        assert.ok(existsSync(record.path) && rawRecords(docs).find((r) => r.id === record.id)!.status === 'active')
      })

      // 2) 路径篡改为主工作树 -> worktree_owner_mismatch (main_worktree)
      await withBare('t10b', async ({ repo, docs, allocator }) => {
        const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        const mainPath = gitCanonicalPath(repo)
        docs.clearNamespace('builtin:worktree', WORKTREES_KV_NAMESPACE)
        docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, `local:${mainPath}`, { ...record, id: `local:${mainPath}`, path: mainPath, branch: 'helmx/spawn-fake1' })
        allocator.invalidateCache()
        execFileSync('git', ['branch', 'helmx/spawn-fake1'], { cwd: repo })
        await assertHelmxReject(() => allocator.cleanup({ worktreeId: `local:${mainPath}` }), 'worktree_owner_mismatch', (err) => {
          assert.equal((err.details as { reason?: string })?.reason, 'main_worktree')
        })
        assert.ok(existsSync(repo))
      })

      // 3) git worktree lock -> worktree_locked（unlock 后可清理）
      await withBare('t10c', async ({ repo, allocator }) => {
        const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        execFileSync('git', ['worktree', 'lock', record.path], { cwd: repo })
        await assertHelmxReject(() => allocator.cleanup({ worktreeId: record.id, force: true }), 'worktree_locked')
        assert.ok(existsSync(record.path))
        execFileSync('git', ['worktree', 'unlock', record.path], { cwd: repo })
        const unlockedInput = await cleanupFailClosedThenProceed((input) => allocator.cleanup(input as never), { worktreeId: record.id })
        assert.equal((await allocator.cleanup(unlockedInput as never)).removed, true)
      })

      // 4) 软链替换指向主工作树 -> worktree_owner_mismatch
      await withBare('t10e', async ({ repo, allocator }) => {
        const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        removeDirSync(record.path)
        symlinkSync(repo, record.path)
        await assertHelmxReject(() => allocator.cleanup({ worktreeId: record.id }), 'worktree_owner_mismatch')
        assert.ok(existsSync(repo))
      })
    })
  })

  describe('分支删除部分失败、工具透传与 ignored 内容放行', () => {
    it('分支 ref 锁致删除失败先固化 removed，解锁后可幂等重试；工具 worktreeId 透传幂等', async () => {
      await withBare('t11', async ({ repo, docs, allocator }) => {
        const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        const refsDir = join(repo, '.git', 'refs', 'heads', 'helmx')
        mkdirSync(refsDir, { recursive: true })
        const lockPath = join(refsDir, `spawn-${record.branch.slice('helmx/spawn-'.length)}.lock`)
        writeFileSync(lockPath, '')

        const deleteInput = await cleanupFailClosedThenProceed((input) => allocator.cleanup(input as never), { worktreeId: record.id, deleteBranch: true })
        await assertHelmxReject(() => allocator.cleanup(deleteInput as never), 'branch_delete_failed')
        const after = rawRecords(docs).find((r) => r.id === record.id)!
        assert.deepEqual([after.status, after.branchDeleted, existsSync(record.path)], ['removed', false, false])
        assert.ok((after.branchDeleteError ?? '').length > 0)

        rmSync(lockPath, { force: true })
        const retry = await allocator.cleanup({ worktreeId: record.id, deleteBranch: true })
        assert.deepEqual([retry.removed, retry.branchDeleted], [false, true])
        const final = rawRecords(docs).find((r) => r.id === record.id)!
        assert.deepEqual([final.branchDeleted, final.branchDeleteError], [true, undefined])
      })

      await withBare('t14', async ({ repo, docs, allocator }) => {
        const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        const input = await cleanupFailClosedThenProceed((i) => executeCleanupTool(docs, i), { worktreeId: record.id, deleteBranch: true })
        const ok = await executeCleanupTool(docs, input)
        assert.deepEqual(
          [ok.structuredOutput?.['removed'], ok.structuredOutput?.['worktreeId'], ok.structuredOutput?.['branchDeleted']],
          [true, record.id, true],
        )
        assert.equal((await executeCleanupTool(docs, { worktreeId: record.id })).structuredOutput?.['removed'], false)
      })
    })

    it('仅含 gitignored 产物无 force 可清理；未跟踪非 ignored 文件仍拒绝 worktree_dirty', async () => {
      await withBare('t15', async ({ repo, docs, allocator }) => {
        commitFile(repo, '.gitignore', '.env\ndist/\n', 'ignore build artifacts')
        const rClean = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        mkdirSync(join(rClean.path, 'dist'), { recursive: true })
        writeFileSync(join(rClean.path, 'dist', 'bundle.js'), 'console.log(1)\n')
        writeFileSync(join(rClean.path, '.env'), 'SECRET=1\n')

        const ignoredInput = await cleanupFailClosedThenProceed((input) => allocator.cleanup(input as never), { worktreeId: rClean.id })
        const res = await allocator.cleanup(ignoredInput as never)
        assert.deepEqual([res.removed, res.branchDeleted, res.removedReason, res.processUsage], [true, false, undefined, PROCESS_SCAN_ON ? 'verified' : 'unverified'])
        assert.ok(!existsSync(rClean.path) && branchExists(repo, rClean.branch))
        assert.equal(rawRecords(docs).find((r) => r.id === rClean.id)?.status, 'removed')

        const rDirty = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        writeFileSync(join(rDirty.path, 'draft.txt'), 'uncommitted draft\n')
        await assertHelmxReject(() => allocator.cleanup({ worktreeId: rDirty.id }), 'worktree_dirty', (err) => {
          assert.ok(!err.message.includes('被忽略'))
          assert.ok((err.details as { dirtyFiles?: string[] })?.dirtyFiles?.some((f) => f.includes('draft.txt')))
        })
        assert.ok(existsSync(join(rDirty.path, 'draft.txt')))
        assert.equal(rawRecords(docs).find((r) => r.id === rDirty.id)?.status, 'active')
      })
    })
  })

  describe('目录缺失态恢复（force 登记清除）', () => {
    it('默认 worktree_missing 保留登记与分支；force 清登记并 prune；force+deleteBranch 删除未合入分支', async () => {
      await withBare('t15c', async ({ repo, docs, allocator }) => {
        const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        removeDirSync(record.path)

        await assertHelmxReject(() => allocator.cleanup({ worktreeId: record.id, deleteBranch: true }), 'worktree_missing', (err) => {
          assert.ok(err.message.includes('force: true'))
        })
        assert.equal(rawRecords(docs).find((r) => r.id === record.id)?.status, 'active')
        assert.ok(branchExists(repo, record.branch))

        const res = await allocator.cleanup({ worktreeId: record.id, force: true })
        assert.deepEqual([res.removed, res.removedReason, res.branchDeleted, res.prune?.ran, res.prune?.ok], [true, 'directory_missing_forced', false, true, true])
        assert.equal(rawRecords(docs).find((r) => r.id === record.id)?.removedReason, 'directory_missing_forced')
        assert.ok(branchExists(repo, record.branch))
        assert.ok(!execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf-8' }).includes(record.path))
        assert.ok(!existsSync(join(repo, '.git', 'worktrees', basename(record.path))))
        assert.equal((await allocator.cleanup({ worktreeId: record.id, force: true })).removed, false)
      })

      await withBare('t15d', async ({ repo, docs, allocator }) => {
        const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        commitFile(record.path, 'feature.txt', 'content\n', 'feat: unmerged')
        removeDirSync(record.path)

        const res = await allocator.cleanup({ worktreeId: record.id, force: true, deleteBranch: true })
        assert.deepEqual([res.removed, res.removedReason, res.branchDeleted, res.prune?.ran, res.prune?.ok], [true, 'directory_missing_forced', true, true, true])
        assert.ok(!branchExists(repo, record.branch))
        assert.equal(rawRecords(docs).find((r) => r.id === record.id)?.branchDeleted, true)
      })
    })
  })

  describe('cleanup mergedInto 与参考提交优先级', () => {
    it('mergedInto 形状与存在性严格校验；显式 mergedInto 优先于 baseBranch；缺省与重试删除均按参考确认后 -D', async () => {
      await withBare('t20', async ({ repo, docs, allocator }) => {
        const parent = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
        for (const bad of ['a b', 'a..b', 'HEAD~1', 'a^', 'a:b', '-x', '']) {
          await assertHelmxReject(() => allocator.cleanup({ worktreeId: parent.id, mergedInto: bad }), 'validation_error', (err) => {
            assert.ok(err.message.includes('mergedInto'))
          })
        }
        await assertHelmxReject(() => allocator.cleanup({ worktreeId: parent.id, mergedInto: 'no-such-ref' }), 'validation_error', (err) => {
          assert.ok(err.message.includes('不存在'))
        })
        assert.ok(existsSync(parent.path))

        execFileSync('git', ['checkout', '-q', '-b', 'dev'], { cwd: parent.path })

        // child1：已合入 dev 未合入 main -> mergedInto=main 拒绝，缺省走 baseBranch=dev 成功并 -D
        const child1 = await allocator.allocate({ nodeId: 'local', sourceCwd: parent.path, parentConversationId: 1 })
        assert.deepEqual([child1.baseBranch, child1.parentWorktreeId], ['dev', parent.id])
        commitFile(child1.path, 'feature1.txt', 'x\n', 'feature1')
        execFileSync('git', ['merge', '-q', child1.branch], { cwd: parent.path })

        await assertHelmxReject(() => allocator.cleanup({ worktreeId: child1.id, mergedInto: 'main' }), 'worktree_dirty', (err) => {
          assert.ok(((err.details as { unmergedCommits?: number })?.unmergedCommits ?? 0) >= 1)
        })
        const devInput = await cleanupFailClosedThenProceed((input) => allocator.cleanup(input as never), { worktreeId: child1.id, deleteBranch: true })
        const first = await allocator.cleanup(devInput as never)
        assert.deepEqual([first.removed, first.branchDeleted, existsSync(child1.path)], [true, true, false])
        assert.ok(!branchExists(repo, child1.branch) && branchExists(repo, 'dev'))
        assert.equal(rawRecords(docs).find((r) => r.id === child1.id)!.status, 'removed')

        // child2：先删树保留分支，再以 removed 记录路径重试 deleteBranch + mergedInto=dev
        const child2 = await allocator.allocate({ nodeId: 'local', sourceCwd: parent.path, parentConversationId: 1 })
        commitFile(child2.path, 'feature2.txt', 'y\n', 'feature2')
        execFileSync('git', ['merge', '-q', child2.branch], { cwd: parent.path })
        const keepBranchInput = await cleanupFailClosedThenProceed((input) => allocator.cleanup(input as never), { worktreeId: child2.id, mergedInto: 'dev' })
        const removedKeep = await allocator.cleanup(keepBranchInput as never)
        assert.deepEqual([removedKeep.removed, removedKeep.branchDeleted, branchExists(repo, child2.branch)], [true, false, true])
        const retry = await allocator.cleanup({ worktreeId: child2.id, mergedInto: 'dev', deleteBranch: true })
        assert.deepEqual([retry.removed, retry.branchDeleted, branchExists(repo, child2.branch)], [false, true, false])
      })
    })
  })

  describe('pruneConversation：裁剪绑定与已 removed 记录，绝不删 active 记录与租约', () => {
    it('按子会话或父会话裁剪绑定与 removed 记录，严格保留 active 记录与活跃/fail-closed 租约', async () => {
      await withHarness('t22-prune', async ({ th }) => {
        th.faux.setResponses([fauxAssistantMessage('c1'), fauxAssistantMessage('c2'), fauxAssistantMessage('c3')])
        const spawnChild = async (parentConversationId: number, prompt: string, agentId: string) => {
          let cid = 0
          await th.spawnIsolated({ parentConversationId, prompt, isolation: 'worktree', agentId, onResolved: (i: { conversationId?: number }) => { cid = i.conversationId ?? 0 } } as never)
          return cid
        }
        const c1 = await spawnChild(10, 'task-1', 'ag-c1')
        const c2 = await spawnChild(10, 'task-2', 'ag-c2')
        const c3 = await spawnChild(20, 'task-3', 'ag-c3')
        const rec1 = th.isolation.getForConversation(c1)!
        const rec2 = th.isolation.getForConversation(c2)!
        const rec3 = th.isolation.getForConversation(c3)!

        th.kvStore.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, rec1.id, { ...rec1, status: 'removed', removedAt: Date.now() })
        const leasedRemovedId = 'local:/tmp/leased-removed-wt'
        th.kvStore.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, leasedRemovedId, {
          ...rec1, id: leasedRemovedId, path: '/tmp/leased-removed-wt', conversationId: c1, parentConversationId: 10, status: 'removed', removedAt: Date.now(),
        })
        th.isolation.invalidateCache()
        th.kvStore.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, 'fail-closed-lease', {
          phase: 'running', nodeId: 'local', path: rec2.path, info: { nodeId: 'local', executionId: 'ext-keep' }, worktreeId: rec2.id, createdAt: 1,
        })
        th.kvStore.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, 'leased-removed-token', {
          phase: 'pending', nodeId: 'local', path: '/tmp/leased-removed-wt', info: { nodeId: 'local', executionId: 'ext-leased-removed' }, worktreeId: leasedRemovedId, createdAt: 2,
        })

        // 1) 无关会话裁剪无副作用
        th.isolation.pruneConversation(99999)
        assert.equal(rawRecords(th.kvStore).length, 4)

        // 2) 按子会话 c1 裁剪
        th.isolation.pruneConversation(c1)
        assert.equal(th.kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, 'ag-c1'), undefined)
        assert.ok(th.kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, 'ag-c2') !== undefined)
        assert.ok(th.kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, 'ag-c3') !== undefined)
        assert.equal(rawRecords(th.kvStore).some((r) => r.id === rec1.id), false)
        assert.equal(rawRecords(th.kvStore).some((r) => r.id === leasedRemovedId), true)
        assert.equal(rawRecords(th.kvStore).some((r) => r.id === rec2.id), true)
        assert.equal(Object.keys(leasesOf(th.kvStore)).length, 2)

        // 3) 按父会话 10 裁剪
        th.isolation.pruneConversation(10)
        assert.equal(th.kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, 'ag-c2'), undefined)
        assert.ok(th.kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, 'ag-c3') !== undefined)
        assert.equal(rawRecords(th.kvStore).find((r) => r.id === rec2.id)?.status, 'active')
        assert.equal(rawRecords(th.kvStore).find((r) => r.id === rec3.id)?.status, 'active')
        assert.equal(Object.keys(leasesOf(th.kvStore)).length, 2)
      })
    })
  })
})
