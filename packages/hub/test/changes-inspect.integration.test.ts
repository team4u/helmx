/**
 * Integration tests for `builtin:changes` (`inspect_workspace` / `inspect_workspace_file`).
 */
import type { GitDiffFileResult, WorkspaceInspectResult } from '@helmx/plugins/contracts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { createGitTemplate, createHubTestApp, isHelmxErr, useTempDir, type GitTemplate } from './helpers/hub-test-env.js'

let gitTemplate: GitTemplate
beforeAll(() => { gitTemplate = createGitTemplate('helmx-changes-inspect-tpl-') })
afterAll(() => { gitTemplate?.cleanup() })

const git = (cwd: string, args: readonly string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' })

describe('builtin:changes read-only workspace inspection actions', () => {
  it('supports working / unpushed / commit (including root commit) / since scopes via real bare remote', async (t) => {
    const root = useTempDir(t, 'helmx-changes-scopes-')
    const repo = gitTemplate.cloneTo(join(root, 'repo'))
    const bare = join(root, 'origin.git')
    git(root, ['init', '--bare', bare])
    git(repo, ['remote', 'add', 'origin', bare])
    const baseBranch = git(repo, ['branch', '--show-current']).trim()
    git(repo, ['push', '-u', 'origin', baseBranch])
    const rootCommit = git(repo, ['rev-parse', 'HEAD']).trim()

    writeFileSync(join(repo, 'a.txt'), 'a1\n'); git(repo, ['add', 'a.txt']); git(repo, ['commit', '-qm', 'feat: pushed'])
    const pushedSha = git(repo, ['rev-parse', 'HEAD']).trim()
    git(repo, ['push'])

    writeFileSync(join(repo, 'a.txt'), 'a2\n'); writeFileSync(join(repo, 'b.txt'), 'b1\n')
    git(repo, ['add', 'a.txt', 'b.txt']); git(repo, ['commit', '-qm', 'feat: unpushed'])
    const unpushedSha = git(repo, ['rev-parse', 'HEAD']).trim()

    writeFileSync(join(repo, 'a.txt'), 'a3-working\n')
    writeFileSync(join(repo, 'staged.txt'), 'staged content\n'); git(repo, ['add', 'staged.txt'])
    writeFileSync(join(repo, 'notes.md'), 'untracked note\n')

    const { app, kernel } = await createHubTestApp({ dataDir: join(root, 'data'), cwd: repo })
    const inspectWs = (input: Record<string, unknown>) => kernel.plugins.invokeAction('builtin:changes', 'inspect_workspace', input) as Promise<WorkspaceInspectResult>
    const inspectFile = (input: Record<string, unknown>) => kernel.plugins.invokeAction('builtin:changes', 'inspect_workspace_file', input) as Promise<GitDiffFileResult>
    try {
      const w = await inspectWs({ conversationId: 1, scope: 'working' })
      assert.ok(w.isGitRepo)
      assert.deepEqual([w.currentBranch, w.commitsAheadOfUpstream, w.summary.dirtyFileCount, w.summary.untrackedCount, w.commits[0]!.oid, w.commits[0]!.unpushed, w.commits[1]!.unpushed], [baseBranch, 1, 3, 1, unpushedSha, true, undefined])
      assert.ok(w.files.some((f) => f.path === 'a.txt' && f.status === 'M') && w.files.some((f) => f.path === 'staged.txt' && f.status === 'A') && w.files.some((f) => f.path === 'notes.md' && f.status === 'U' && f.untracked))
      const un = await inspectFile({ conversationId: 1, filePath: 'notes.md', scope: 'working' })
      assert.ok(un.kind === 'untracked' && un.hunks[0]!.rows[0]!.text === 'untracked note')

      const up = await inspectWs({ conversationId: 1, scope: 'unpushed' })
      assert.ok(up.isGitRepo && up.diffBase === 'upstream' && up.files.some((f) => f.path === 'b.txt' && f.status === 'A') && !up.files.some((f) => f.path === 'notes.md'))
      assert.equal((await inspectFile({ conversationId: 1, filePath: 'b.txt', scope: 'unpushed' })).kind, 'diff')

      const cs = await inspectWs({ conversationId: 1, scope: 'commit', commit: pushedSha })
      assert.ok(cs.isGitRepo && cs.selectedCommit === pushedSha && cs.files.some((f) => f.path === 'a.txt' && f.status === 'A'))
      assert.equal((await inspectFile({ conversationId: 1, filePath: 'README.md', scope: 'commit', commit: rootCommit })).kind, 'diff')

      const since = await inspectWs({ conversationId: 1, scope: 'since', baseCommit: pushedSha })
      assert.ok(since.isGitRepo && since.diffBase === 'baseCommit' && since.baseCommit === pushedSha && since.files.some((f) => f.path === 'b.txt') && since.files.some((f) => f.path === 'notes.md' && f.untracked))
      await assert.rejects(() => inspectWs({ conversationId: 1, scope: 'since' }), isHelmxErr('validation_error'))
    } finally { await app.close() }
  })

  it('handles non-Git dirs, binary files, >1.2 MiB diffs, external symlinks, and stays working when builtin:worktree is disabled', async (t) => {
    const root = useTempDir(t, 'helmx-changes-edges-')
    const repo = gitTemplate.cloneTo(join(root, 'repo'))
    const nonGitDir = join(root, 'plain-dir')
    const outsideFile = join(root, 'outside-secret.txt')
    mkdirSync(nonGitDir, { recursive: true })
    writeFileSync(outsideFile, 'outside content\n')
    writeFileSync(join(repo, 'image.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]))
    writeFileSync(join(repo, 'bundle.js'), `${Array.from({ length: 5_200 }, (_, i) => `l-${String(i).padStart(4, '0')}-${'y'.repeat(250)}`).join('\n')}\n`)
    writeFileSync(join(repo, 'clean-edit.ts'), 'export const ok = true\n')
    git(repo, ['add', 'image.bin', 'bundle.js', 'clean-edit.ts'])
    symlinkSync(outsideFile, join(repo, 'escape-link.txt'))

    const { app, kernel } = await createHubTestApp({ dataDir: join(root, 'data'), cwd: repo })
    const inspectWs = (input: Record<string, unknown>) => kernel.plugins.invokeAction('builtin:changes', 'inspect_workspace', input) as Promise<WorkspaceInspectResult>
    const inspectFile = (input: Record<string, unknown>) => kernel.plugins.invokeAction('builtin:changes', 'inspect_workspace_file', input) as Promise<GitDiffFileResult>
    try {
      const nonGitConv = await kernel.conversations.createConversation({ title: 'plain', cwd: nonGitDir })
      const ng = await inspectWs({ conversationId: nonGitConv.id })
      assert.ok(!ng.isGitRepo && ng.nonGitReason === 'not_a_git_repo')

      const sum = await inspectWs({ conversationId: 1, scope: 'working' })
      assert.ok(sum.isGitRepo && sum.files.some((f) => f.path === 'bundle.js' && f.additions === 5_200) && sum.files.some((f) => f.path === 'image.bin' && f.binary) && sum.files.some((f) => f.path === 'clean-edit.ts' && f.additions === 1))
      assert.equal((await inspectFile({ conversationId: 1, filePath: 'clean-edit.ts' })).kind, 'diff')
      assert.equal((await inspectFile({ conversationId: 1, filePath: 'image.bin' })).kind, 'binary')
      const huge = await inspectFile({ conversationId: 1, filePath: 'bundle.js' })
      assert.ok(huge.kind === 'too_large' && huge.reason === 'line_budget_exceeded')
      const sym = await inspectFile({ conversationId: 1, filePath: 'escape-link.txt' })
      assert.ok(sym.kind === 'special_file' && sym.fileKind === 'symlink_outside_repo')

      await kernel.plugins.disable('builtin:worktree', { force: true })
      assert.equal((await inspectWs({ conversationId: 1, scope: 'working' })).isGitRepo, true)
    } finally { await app.close() }
  })
})
