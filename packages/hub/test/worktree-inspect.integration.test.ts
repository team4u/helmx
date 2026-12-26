/**
 * Integration tests for `builtin:worktree` two-step read-only managed worktree inspection
 * (`list_worktrees` / `inspect_worktree` / `inspect_worktree_file`).
 */
import { fauxToolMsg } from '@helmx/kernel/testing'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { gitSuite, worktreeOf, type GitRuntime } from './helpers/git-runtime.js'
import type { AgentExecutionInfo, AgentSpawnRequest } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { isHelmxErr } from './helpers/hub-test-env.js'

const workspace = gitSuite('worktree-inspect')
const PROCESS_SCAN_ON = process.platform === 'linux'

async function spawnCleanWorktree(env: GitRuntime) {
  let resolved: AgentExecutionInfo | undefined
  env.faux.setResponses([fauxAssistantMessage('done')])
  await env.kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'task', isolation: 'worktree', onResolved: (i) => { resolved = i } } as AgentSpawnRequest)
  const wt = worktreeOf(resolved)!
  assert.ok(wt.id)
  return { worktreeId: wt.id, path: wt.path, branch: wt.branch }
}

describe('builtin:worktree managed worktree read-only inspection actions', { concurrent: true }, () => {
  it('lists real metadata after spawn and inspects real structured summary, commits, scopes, and file diffs', async () => {
    const env = await workspace('t1').open()
    try {
      let resolved: AgentExecutionInfo | undefined
      env.faux.setResponses([
        fauxToolMsg('bash', { command: 'pwd > .helmx-child-pwd.txt' }),
        fauxAssistantMessage('task complete'),
      ])
      await env.kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'task', isolation: 'worktree', onResolved: (i) => { resolved = i } } as AgentSpawnRequest)
      const wt = worktreeOf(resolved)!
      const childId = resolved!.conversationId!
      const { worktrees: list } = await env.listWorktrees({})
      assert.ok(list.length === 1 && list[0]!.id === wt.id && list[0]!.conversationId === childId)

      writeFileSync(join(wt.path, 'draft.txt'), 'uncommitted draft\n')
      writeFileSync(join(wt.path, 'feature.txt'), 'committed change\nsecond line\n')
      execFileSync('git', ['add', 'feature.txt'], { cwd: wt.path })
      execFileSync('git', ['commit', '-qm', 'feat: one commit'], { cwd: wt.path })

      const ins = await env.inspectWorktree({ worktreeId: wt.id })
      assert.deepEqual([ins.exists, ins.unavailableReason, ins.currentBranch, ins.branchChanged, ins.diffBase, ins.scope, ins.commitsAhead, ins.unmergedCommits, ins.commits.length, ins.commits[0]!.subject], [
        true, undefined, wt.branch, undefined, 'baseCommit', 'all', 1, 1, 1, 'feat: one commit',
      ])
      assert.deepEqual([ins.summary.dirtyFileCount, ins.summary.untrackedCount, ins.summary.totalFiles, ins.summary.additions], [2, 2, 3, 2])
      assert.ok(ins.files.some((f) => f.path === 'feature.txt' && f.status === 'A' && f.additions === 2))
      assert.ok(ins.files.some((f) => f.path === 'draft.txt' && f.status === 'U' && f.untracked))
      assert.ok(ins.files.some((f) => f.path === '.helmx-child-pwd.txt' && f.status === 'U' && f.untracked))

      const tracked = await env.inspectWorktreeFile({ worktreeId: wt.id, filePath: 'feature.txt' })
      assert.ok(tracked.kind === 'diff' && tracked.status === 'A' && tracked.hunks.some((h) => h.rows.some((r) => r.kind === 'add' && r.text === 'committed change')))
      const untracked = await env.inspectWorktreeFile({ worktreeId: wt.id, filePath: 'draft.txt' })
      assert.ok(untracked.kind === 'untracked' && untracked.status === 'U' && untracked.additions === 1 && untracked.hunks[0]!.rows[0]!.text === 'uncommitted draft')

      const committed = await env.inspectWorktree({ worktreeId: wt.id, scope: 'committed' })
      assert.deepEqual(committed.files.map((f) => f.path), ['feature.txt'])
      const uncommitted = await env.inspectWorktree({ worktreeId: wt.id, scope: 'uncommitted' })
      assert.ok(!uncommitted.files.some((f) => f.path === 'feature.txt') && uncommitted.files.some((f) => f.path === 'draft.txt'))
      assert.equal((await env.inspectWorktree({ conversationId: childId })).record.id, wt.id)
      assert.ok(existsSync(join(wt.path, 'draft.txt')) && existsSync(join(wt.path, 'feature.txt')))

      execFileSync('git', ['merge', '--no-ff', wt.branch, '-m', 'merge worker branch'], { cwd: env.repo })
      const afterMerge = await env.inspectWorktree({ worktreeId: wt.id })
      assert.deepEqual([afterMerge.commitsAhead, afterMerge.unmergedCommits], [1, 0])
    } finally { await env.close().catch(() => {}) }
  })

  it('honest boundaries: unregistered 404, invalid selectors 400, path traversal 400, cleaned-up record returns removed', async () => {
    const env = await workspace('t2').open()
    try {
      const { worktreeId, path } = await spawnCleanWorktree(env)
      for (const [input, pat] of [
        [{ path: env.repo }, /\bnot_found\b|未找到路径/],
        [{}, /需提供|validation_error/],
        [{ worktreeId, path }, /互斥|validation_error/],
        [{ nodeId: 'local' }, /需提供|仅与 path 搭配|validation_error/],
      ] as const) {
        await assert.rejects(() => env.inspectWorktree(input), isHelmxErr(undefined, undefined, pat))
      }
      await assert.rejects(() => env.inspectWorktreeFile({ worktreeId, filePath: '../outside.txt' }), isHelmxErr('validation_error'))

      if (!PROCESS_SCAN_ON) {
        await assert.rejects(() => env.cleanupWorktree({ worktreeId, force: true }), isHelmxErr('worktree_usage_unverifiable', 501))
        return
      }
      await env.cleanupWorktree({ worktreeId, force: true })
      const after = await env.inspectWorktree({ worktreeId })
      assert.deepEqual([after.exists, after.unavailableReason, after.record.status, after.files], [false, 'removed', 'removed', []])
      await assert.rejects(() => env.inspectWorktreeFile({ worktreeId, filePath: 'README.md' }), isHelmxErr('worktree_missing'))
    } finally { await env.close().catch(() => {}) }
  })

  it('tracks staged/unstaged/untracked via -z and survives >1.2 MiB diff + >500 untracked files cleanly', async () => {
    const env = await workspace('t3-t5').open()
    try {
      // 1. staged + unstaged + untracked
      const wt1 = await spawnCleanWorktree(env)
      const git1 = (args: string[]) => execFileSync('git', args, { cwd: wt1.path, encoding: 'utf-8' })
      writeFileSync(join(wt1.path, 'feature.txt'), 'v1\n')
      git1(['add', 'feature.txt']); git1(['commit', '-qm', 'feat: tracked'])
      writeFileSync(join(wt1.path, 'feature.txt'), 'v2 unstaged body\n')
      writeFileSync(join(wt1.path, 'staged.txt'), 'staged new body\n'); git1(['add', 'staged.txt'])
      writeFileSync(join(wt1.path, 'README.md'), '# repo modified\n'); git1(['add', 'README.md'])
      writeFileSync(join(wt1.path, 'untracked.txt'), 'only untracked body\n')

      const ins1 = await env.inspectWorktree({ worktreeId: wt1.worktreeId })
      assert.deepEqual([ins1.summary.dirtyFileCount, ins1.summary.untrackedCount, ins1.filesTruncated], [4, 1, false])
      assert.ok(ins1.files.some((f) => f.path === 'feature.txt' && f.status === 'A'))
      assert.ok(ins1.files.some((f) => f.path === 'staged.txt' && f.status === 'A'))
      assert.ok(ins1.files.some((f) => f.path === 'README.md' && f.status === 'M'))
      assert.ok(ins1.files.some((f) => f.path === 'untracked.txt' && f.status === 'U' && f.untracked))
      const fDiff = await env.inspectWorktreeFile({ worktreeId: wt1.worktreeId, filePath: 'feature.txt' })
      assert.ok(fDiff.kind === 'diff' && fDiff.hunks.some((h) => h.rows.some((r) => r.kind === 'add' && r.text === 'v2 unstaged body')))

      // 2. >1.2 MiB diff + 505 untracked files
      const wt2 = await spawnCleanWorktree(env)
      const git2 = (args: string[]) => execFileSync('git', args, { cwd: wt2.path, encoding: 'utf-8' })
      const bigBody = Array.from({ length: 5_200 }, (_, i) => `line-${String(i).padStart(4, '0')}-${'x'.repeat(250)}`).join('\n')
      writeFileSync(join(wt2.path, 'huge-generated.txt'), `${bigBody}\n`)
      writeFileSync(join(wt2.path, 'small-ok.txt'), 'hello small change\n')
      git2(['add', 'huge-generated.txt', 'small-ok.txt']); git2(['commit', '-qm', 'feat: large bundle'])
      for (let i = 0; i < 505; i++) writeFileSync(join(wt2.path, `u-${String(i).padStart(3, '0')}.txt`), 'x\n')

      const ins2 = await env.inspectWorktree({ worktreeId: wt2.worktreeId })
      assert.deepEqual([ins2.exists, ins2.filesTruncated, ins2.files.length, ins2.summary.dirtyFileCount, ins2.summary.totalFiles], [true, true, 500, 505, 507])
      assert.ok(ins2.files.some((f) => f.path === 'huge-generated.txt' && f.additions === 5_200) && ins2.files.some((f) => f.path === 'small-ok.txt' && f.additions === 1))
      const smallDiff = await env.inspectWorktreeFile({ worktreeId: wt2.worktreeId, filePath: 'small-ok.txt' })
      assert.ok(smallDiff.kind === 'diff' && smallDiff.hunks[0]!.rows[0]!.text === 'hello small change')
      const hugeDiff = await env.inspectWorktreeFile({ worktreeId: wt2.worktreeId, filePath: 'huge-generated.txt' })
      assert.ok(hugeDiff.kind === 'too_large' && hugeDiff.reason === 'line_budget_exceeded' && hugeDiff.additions === 5_200)
    } finally { await env.close().catch(() => {}) }
  })
})
