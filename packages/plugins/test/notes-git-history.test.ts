/**
 * Tests for `notes/git-history.ts` host adapters (`detectVaultGitRepoViaHost`,
 * `listNoteGitHistoryViaHost`, `readNoteGitRevisionViaHost`, `initVaultGitRepoViaHost`)
 * exercised against the real `@helmx/envfabric` execution port on a local Vault.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { HelmxError, type HelmxHostReadOnlyGitHistoryApi } from '@helmx/protocol'
import { NOTES_MAX_FILE_BYTES } from '../src/notes/contracts.js'
import {
  detectVaultGitRepoViaHost,
  initVaultGitRepoViaHost,
  listNoteGitHistoryViaHost,
  readNoteGitRevisionViaHost,
} from '../src/notes/git-history.js'
import { openNotesFsHost, openNotesTestDir, runGit } from './helpers/notes-test-harness.js'
import { assertRejectsCode } from './helpers/plugin-test-env.js'

const LOCAL = 'local'

function failingGitHost(err: HelmxError): HelmxHostReadOnlyGitHistoryApi {
  const reject = async (): Promise<never> => {
    throw err
  }
  return { detectRepo: reject, listFileHistory: reject, readFileRevision: reject, initRepo: reject, commitPaths: reject }
}

test('git-history: detectVaultGitRepoViaHost & initVaultGitRepoViaHost distinguish standalone, nested, non-git, and unavailable git', async (t) => {
  const { readOnlyGitHistory: git } = await openNotesFsHost(t)
  const rootDir = await openNotesTestDir(t, 'helmx-notes-git-detect')

  // 1. Fresh non-git vault: canInitGit === true and no repoRoot.
  const standaloneVault = path.join(rootDir, 'standalone-vault')
  await mkdir(standaloneVault, { recursive: true })
  const beforeInit = await detectVaultGitRepoViaHost(git, LOCAL, standaloneVault)
  assert.equal(beforeInit.gitAvailable, true)
  assert.equal(beforeInit.repoRoot, undefined)
  assert.equal(beforeInit.isVaultOwnRepo, false)
  assert.equal(beforeInit.canInitGit, true)

  // 2. Host `git_unavailable` maps to `notes_git_unavailable` 501.
  const noGit = failingGitHost(new HelmxError('git_unavailable', 'Git binary is not available on node local', 501, { nodeId: LOCAL }))
  await assertRejectsCode(() => detectVaultGitRepoViaHost(noGit, LOCAL, standaloneVault), 'notes_git_unavailable', 501)
  await assertRejectsCode(() => initVaultGitRepoViaHost(noGit, LOCAL, standaloneVault), 'notes_git_unavailable', 501)

  // 3. Safe init succeeds once, then refuses duplicate init with 409 notes_git_already_initialized.
  const initRes = await initVaultGitRepoViaHost(git, LOCAL, standaloneVault)
  assert.equal(initRes.initialized, true)
  assert.equal(initRes.repoRoot, await realpath(standaloneVault))

  const afterInit = await detectVaultGitRepoViaHost(git, LOCAL, standaloneVault)
  assert.equal(afterInit.gitAvailable, true)
  assert.equal(afterInit.isVaultOwnRepo, true)
  assert.equal(afterInit.canInitGit, false)
  await assertRejectsCode(() => initVaultGitRepoViaHost(git, LOCAL, standaloneVault), 'notes_git_already_initialized', 409)

  // 4. Vault nested inside an outer git repo: isVaultOwnRepo === false, canInitGit === false, refuses init with 409.
  const nestedVault = path.join(standaloneVault, 'nested-docs')
  await mkdir(nestedVault, { recursive: true })
  const nestedInfo = await detectVaultGitRepoViaHost(git, LOCAL, nestedVault)
  assert.equal(nestedInfo.gitAvailable, true)
  assert.equal(nestedInfo.repoRoot, await realpath(standaloneVault))
  assert.equal(nestedInfo.isVaultOwnRepo, false)
  assert.equal(nestedInfo.canInitGit, false)
  await assertRejectsCode(() => initVaultGitRepoViaHost(git, LOCAL, nestedVault), 'notes_git_already_initialized', 409)

  // 5. Generic git failure maps to notes_git_error 500; path validation happens before host call.
  const failing = failingGitHost(new HelmxError('git_error', 'failed to read Git history', 500, { nodeId: LOCAL, path: 'a.md' }))
  await assertRejectsCode(() => listNoteGitHistoryViaHost(failing, LOCAL, standaloneVault, 'topics/a.md'), 'notes_git_error', 500)
  await assertRejectsCode(() => readNoteGitRevisionViaHost(failing, LOCAL, standaloneVault, 'topics/a.md', '1234567'), 'notes_git_error', 500)
  await assertRejectsCode(() => initVaultGitRepoViaHost(failing, LOCAL, standaloneVault), 'notes_git_error', 500)
  await assertRejectsCode(() => listNoteGitHistoryViaHost(git, LOCAL, standaloneVault, '../outside/secret.md'), 'validation_error', 400)
  await assertRejectsCode(() => readNoteGitRevisionViaHost(git, LOCAL, standaloneVault, '.git/config.md', '1234567'), 'validation_error', 400)
})

test('git-history: listNoteGitHistoryViaHost & readNoteGitRevisionViaHost track renames, read revisions without mutating working tree, and support nested vaults', async (t) => {
  const { readOnlyGitHistory: git } = await openNotesFsHost(t)
  const rootDir = await openNotesTestDir(t, 'helmx-notes-git-log')
  const repoRoot = path.join(rootDir, 'outer-repo')
  const vaultRoot = path.join(repoRoot, 'docs-vault')
  await mkdir(path.join(vaultRoot, 'topics'), { recursive: true })
  await initVaultGitRepoViaHost(git, LOCAL, repoRoot)

  assert.deepEqual(await listNoteGitHistoryViaHost(git, LOCAL, vaultRoot, 'topics/arch.md'), {
    gitAvailable: true,
    entries: [],
  })

  const sharedBody = [
    '## Boundaries',
    '',
    '- Kernel owns durable mechanics only.',
    '- Derived search indexes live strictly inside plugin dataDir.',
    '- Working tree restores always flow through CAS saveVaultNoteWithFs.',
  ].join('\n')

  await writeFile(path.join(vaultRoot, 'topics/draft.md'), `---\ntitle: "Arch v1"\n---\n\n${sharedBody}\n\nFirst draft note.\n`)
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

  await writeFile(noteV2Path, '---\ntitle: "Arch v3"\n---\n\nLatest committed content.\n')
  await runGit(repoRoot, ['add', 'docs-vault/topics/arch.md'])
  await runGit(repoRoot, ['commit', '-m', 'Update arch to v3'])
  const rev3 = await runGit(repoRoot, ['rev-parse', 'HEAD'])

  // Uncommitted working-tree edit must NEVER be touched by readNoteGitRevisionViaHost.
  const dirtyContent = '---\ntitle: "Arch WIP"\n---\n\nUnsaved working tree edit.\n'
  await writeFile(noteV2Path, dirtyContent)

  const history = await listNoteGitHistoryViaHost(git, LOCAL, vaultRoot, 'topics/arch.md', 10)
  assert.equal(history.gitAvailable, true)
  assert.deepEqual(history.entries.map((e) => e.rev), [rev3, rev2, rev1])
  assert.equal(history.entries[0]!.subject, 'Update arch to v3')
  assert.equal(history.entries[0]!.author, 'Test Author')
  assert.ok(history.entries[0]!.timestamp > 0)

  const limited = await listNoteGitHistoryViaHost(git, LOCAL, vaultRoot, 'topics/arch.md', 1)
  assert.deepEqual(limited.entries.map((e) => e.rev), [rev3])

  const readV2 = await readNoteGitRevisionViaHost(git, LOCAL, vaultRoot, 'topics/arch.md', rev2.slice(0, 10))
  assert.deepEqual(readV2, { rev: rev2.slice(0, 10), path: 'topics/arch.md', content: v2Content })
  assert.equal(await readFile(noteV2Path, 'utf-8'), dirtyContent)
})

test('git-history: rejects invalid SHAs, path traversal, symlink escapes, missing commits, and oversized revisions via the host port', async (t) => {
  const { readOnlyGitHistory: git } = await openNotesFsHost(t)
  const rootDir = await openNotesTestDir(t, 'helmx-notes-git-security')
  const vaultRoot = path.join(rootDir, 'vault')
  const outsideDir = path.join(rootDir, 'outside')
  await mkdir(path.join(vaultRoot, 'topics'), { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await initVaultGitRepoViaHost(git, LOCAL, vaultRoot)

  const outsideSecret = path.join(outsideDir, 'secret.md')
  await writeFile(outsideSecret, '# Secret\n')
  await symlink(outsideSecret, path.join(vaultRoot, 'topics/escape.md'))

  await writeFile(path.join(vaultRoot, 'topics/ok.md'), '# Normal\n')
  await runGit(vaultRoot, ['add', 'topics/ok.md'])
  await runGit(vaultRoot, ['commit', '-m', 'Add ok'])
  const okRev = await runGit(vaultRoot, ['rev-parse', 'HEAD'])

  for (const badRev of ['HEAD', 'HEAD~1', 'abc123', 'ABCDEF12', '1234567;rm', '../1234567']) {
    await assertRejectsCode(() => readNoteGitRevisionViaHost(git, LOCAL, vaultRoot, 'topics/ok.md', badRev), 'validation_error', 400)
  }
  await assertRejectsCode(() => listNoteGitHistoryViaHost(git, LOCAL, vaultRoot, 'topics/escape.md'), 'notes_path_escape', 403)
  await assertRejectsCode(() => readNoteGitRevisionViaHost(git, LOCAL, vaultRoot, 'topics/escape.md', okRev), 'notes_path_escape', 403)
  await assertRejectsCode(() => readNoteGitRevisionViaHost(git, LOCAL, vaultRoot, 'topics/ok.md', 'deadbeefdeadbeef'), 'not_found', 404)

  await writeFile(path.join(vaultRoot, 'topics/big.md'), 'a'.repeat(NOTES_MAX_FILE_BYTES + 2048))
  await runGit(vaultRoot, ['add', 'topics/big.md'])
  await runGit(vaultRoot, ['commit', '-m', 'Add oversized note'])
  const bigRev = await runGit(vaultRoot, ['rev-parse', 'HEAD'])
  await assertRejectsCode(() => readNoteGitRevisionViaHost(git, LOCAL, vaultRoot, 'topics/big.md', bigRev), 'notes_file_too_large', 413)
})
