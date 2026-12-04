/**
 * Unit tests for `notes/git-history.ts`: read-only Git repo detection,
 * `git log --follow` history listing, `git show` revision reading with strict
 * hex SHA & Vault containment checks, and safe opt-in `git init`.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { NOTES_MAX_FILE_BYTES } from '../src/notes/contracts.js'
import {
  detectVaultGitRepo,
  initVaultGitRepo,
  listNoteGitHistory,
  readNoteGitRevision,
} from '../src/notes/git-history.js'
import { assertRejectsCode, cleanupDir, makeTempDir } from './helpers/plugin-test-env.js'

const execFileAsync = promisify(execFile)
const TIMEOUT = { timeout: 60_000 } as const

async function runGit(cwd: string, args: string[]): Promise<string> {
  const env = { ...process.env }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    windowsHide: true,
  })
  return stdout.trim()
}

test('git-history: detectVaultGitRepo & initVaultGitRepo distinguish standalone, nested, non-git, and unavailable git', TIMEOUT, async () => {
  const rootDir = await makeTempDir('helmx-notes-git-detect')
  try {
    // 1. Fresh non-git vault: canInitGit === true.
    const standaloneVault = path.join(rootDir, 'standalone-vault')
    await mkdir(standaloneVault, { recursive: true })
    const beforeInit = await detectVaultGitRepo(standaloneVault)
    assert.equal(beforeInit.gitAvailable, true)
    assert.equal(beforeInit.repoRoot, undefined)
    assert.equal(beforeInit.isVaultOwnRepo, false)
    assert.equal(beforeInit.canInitGit, true)

    // 2. Missing git binary reports gitAvailable: false and rejects init with 501.
    const missingGitInfo = await detectVaultGitRepo(standaloneVault, {
      gitBin: '__helmx_nonexistent_git_binary__',
    })
    assert.deepEqual(missingGitInfo, {
      gitAvailable: false,
      isVaultOwnRepo: false,
      canInitGit: false,
    })
    await assertRejectsCode(
      () =>
        initVaultGitRepo(standaloneVault, {
          gitBin: '__helmx_nonexistent_git_binary__',
        }),
      'notes_git_unavailable',
      501,
    )

    // 3. Safe init succeeds once, then refuses duplicate init with 409.
    const initRes = await initVaultGitRepo(standaloneVault)
    assert.equal(initRes.initialized, true)
    assert.equal(initRes.repoRoot, await realpath(standaloneVault))

    const afterInit = await detectVaultGitRepo(standaloneVault)
    assert.equal(afterInit.gitAvailable, true)
    assert.equal(afterInit.isVaultOwnRepo, true)
    assert.equal(afterInit.canInitGit, false)

    await assertRejectsCode(
      () => initVaultGitRepo(standaloneVault),
      'notes_git_already_initialized',
      409,
    )

    // 4. Vault nested inside an outer git repo: isVaultOwnRepo === false, canInitGit === false, refuses init with 409.
    const nestedVault = path.join(standaloneVault, 'nested-docs')
    await mkdir(nestedVault, { recursive: true })
    const nestedInfo = await detectVaultGitRepo(nestedVault)
    assert.equal(nestedInfo.gitAvailable, true)
    assert.equal(nestedInfo.repoRoot, await realpath(standaloneVault))
    assert.equal(nestedInfo.isVaultOwnRepo, false)
    assert.equal(nestedInfo.canInitGit, false)

    await assertRejectsCode(
      () => initVaultGitRepo(nestedVault),
      'notes_git_already_initialized',
      409,
    )
  } finally {
    await cleanupDir(rootDir)
  }
})

test('git-history: listNoteGitHistory & readNoteGitRevision track renames, read revisions without mutating working tree, and support nested vaults', TIMEOUT, async () => {
  const rootDir = await makeTempDir('helmx-notes-git-log')
  try {
    const repoRoot = path.join(rootDir, 'outer-repo')
    const vaultRoot = path.join(repoRoot, 'docs-vault')
    await mkdir(path.join(vaultRoot, 'topics'), { recursive: true })
    await initVaultGitRepo(repoRoot)

    // Fresh repo with zero commits returns empty entries gracefully.
    const emptyHistory = await listNoteGitHistory(vaultRoot, 'topics/arch.md')
    assert.deepEqual(emptyHistory, { gitAvailable: true, entries: [] })

    const noteV1Path = path.join(vaultRoot, 'topics/draft.md')
    const sharedBody = [
      '## Boundaries',
      '',
      '- Kernel owns durable mechanics only.',
      '- Derived search indexes live strictly inside plugin dataDir.',
      '- Working tree restores always flow through CAS saveVaultNote.',
    ].join('\n')
    const v1Content = `---\ntitle: "Arch v1"\n---\n\n${sharedBody}\n\nFirst draft note.\n`
    await writeFile(noteV1Path, v1Content)
    await runGit(repoRoot, ['add', 'docs-vault/topics/draft.md'])
    await runGit(repoRoot, ['commit', '-m', 'Add initial draft'])
    const rev1 = await runGit(repoRoot, ['rev-parse', 'HEAD'])

    const noteV2Path = path.join(vaultRoot, 'topics/arch.md')
    await runGit(repoRoot, ['mv', 'docs-vault/topics/draft.md', 'docs-vault/topics/arch.md'])
    const v2Content = `---\ntitle: "Arch v2"\n---\n\n${sharedBody}\n\nRenamed and refined note.\n`
    await writeFile(noteV2Path, v2Content)
    await runGit(repoRoot, ['add', 'docs-vault/topics/arch.md'])
    await runGit(repoRoot, ['commit', '-m', 'Rename draft to arch'])
    const rev2 = await runGit(repoRoot, ['rev-parse', 'HEAD'])

    const v3Content = '---\ntitle: "Arch v3"\n---\n\nLatest committed content.\n'
    await writeFile(noteV2Path, v3Content)
    await runGit(repoRoot, ['add', 'docs-vault/topics/arch.md'])
    await runGit(repoRoot, ['commit', '-m', 'Update arch to v3'])
    const rev3 = await runGit(repoRoot, ['rev-parse', 'HEAD'])

    // Uncommitted working-tree edit must NEVER be touched by readNoteGitRevision!
    const dirtyContent = '---\ntitle: "Arch WIP"\n---\n\nUnsaved working tree edit.\n'
    await writeFile(noteV2Path, dirtyContent)

    // `git log --follow` sees all 3 commits including before rename.
    const history = await listNoteGitHistory(vaultRoot, 'topics/arch.md', 10)
    assert.equal(history.gitAvailable, true)
    assert.equal(history.entries.length, 3)
    assert.equal(history.entries[0]!.rev, rev3)
    assert.equal(history.entries[0]!.subject, 'Update arch to v3')
    assert.equal(history.entries[0]!.author, 'Test Author')
    assert.ok(history.entries[0]!.timestamp > 0)
    assert.equal(history.entries[1]!.rev, rev2)
    assert.equal(history.entries[2]!.rev, rev1)

    // Respects `limit`.
    const limited = await listNoteGitHistory(vaultRoot, 'topics/arch.md', 1)
    assert.equal(limited.entries.length, 1)
    assert.equal(limited.entries[0]!.rev, rev3)

    // Read historical revision v2 without mutating working tree.
    const readV2 = await readNoteGitRevision(vaultRoot, 'topics/arch.md', rev2.slice(0, 10))
    assert.equal(readV2.rev, rev2.slice(0, 10))
    assert.equal(readV2.path, 'topics/arch.md')
    assert.equal(readV2.content, v2Content)

    // Working tree remains completely untouched.
    assert.equal(await readFile(noteV2Path, 'utf-8'), dirtyContent)
  } finally {
    await cleanupDir(rootDir)
  }
})

test('git-history: rejects invalid SHAs, path traversal, symlink escapes, missing commits, and oversized revisions', TIMEOUT, async () => {
  const rootDir = await makeTempDir('helmx-notes-git-security')
  try {
    const vaultRoot = path.join(rootDir, 'vault')
    const outsideDir = path.join(rootDir, 'outside')
    await mkdir(path.join(vaultRoot, 'topics'), { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await initVaultGitRepo(vaultRoot)

    const outsideSecret = path.join(outsideDir, 'secret.md')
    await writeFile(outsideSecret, '# Secret\n')
    await symlink(outsideSecret, path.join(vaultRoot, 'topics/escape.md'))

    const okPath = path.join(vaultRoot, 'topics/ok.md')
    await writeFile(okPath, '# Normal\n')
    await runGit(vaultRoot, ['add', 'topics/ok.md'])
    await runGit(vaultRoot, ['commit', '-m', 'Add ok'])
    const okRev = await runGit(vaultRoot, ['rev-parse', 'HEAD'])

    // Strict hex SHA validation.
    for (const badRev of ['HEAD', 'HEAD~1', 'abc123', 'ABCDEF12', '1234567;rm', '../1234567']) {
      await assertRejectsCode(
        () => readNoteGitRevision(vaultRoot, 'topics/ok.md', badRev),
        'validation_error',
        400,
      )
    }

    // Illegal relative paths.
    await assertRejectsCode(
      () => listNoteGitHistory(vaultRoot, '../outside/secret.md'),
      'validation_error',
      400,
    )
    await assertRejectsCode(
      () => readNoteGitRevision(vaultRoot, '.git/config.md', okRev),
      'validation_error',
      400,
    )

    // Symlink escaping Vault boundary.
    await assertRejectsCode(
      () => listNoteGitHistory(vaultRoot, 'topics/escape.md'),
      'notes_path_escape',
      403,
    )
    await assertRejectsCode(
      () => readNoteGitRevision(vaultRoot, 'topics/escape.md', okRev),
      'notes_path_escape',
      403,
    )

    // Non-existent commit SHA -> 404.
    await assertRejectsCode(
      () => readNoteGitRevision(vaultRoot, 'topics/ok.md', 'deadbeefdeadbeef'),
      'not_found',
      404,
    )

    // Oversized file revision exceeds NOTES_MAX_FILE_BYTES -> 413 notes_file_too_large.
    const bigPath = path.join(vaultRoot, 'topics/big.md')
    await writeFile(bigPath, 'a'.repeat(NOTES_MAX_FILE_BYTES + 2048))
    await runGit(vaultRoot, ['add', 'topics/big.md'])
    await runGit(vaultRoot, ['commit', '-m', 'Add oversized note'])
    const bigRev = await runGit(vaultRoot, ['rev-parse', 'HEAD'])

    await assertRejectsCode(
      () => readNoteGitRevision(vaultRoot, 'topics/big.md', bigRev),
      'notes_file_too_large',
      413,
    )
  } finally {
    await cleanupDir(rootDir)
  }
})
