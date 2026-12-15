/**
 * Tests for `notes/git-history.ts` host adapters against the real `@helmx/envfabric` execution port.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { HelmxError, type HelmxHostReadOnlyGitHistoryApi } from '@helmx/protocol'
import { NOTES_MAX_FILE_BYTES } from '../src/notes/contracts.js'
import { detectVaultGitRepoViaHost, initVaultGitRepoViaHost, listNoteGitHistoryViaHost, readNoteGitRevisionViaHost } from '../src/notes/git-history.js'
import { openNotesFsHost, openNotesTestDir, runGit } from './helpers/notes-test-harness.js'
import { assertRejectsCode } from './helpers/plugin-test-env.js'

const LOCAL = 'local'
const failingGitHost = (err: HelmxError): HelmxHostReadOnlyGitHistoryApi => {
  const reject = async (): Promise<never> => { throw err }
  return { detectRepo: reject, listFileHistory: reject, readFileRevision: reject, initRepo: reject, commitPaths: reject }
}

test('git-history: detect/init/nested/unavailable/error mapping, rename tracking, non-mutating revision read, and security guards', async (t) => {
  const { readOnlyGitHistory: git } = await openNotesFsHost(t)
  const rootDir = await openNotesTestDir(t, 'helmx-notes-git-')
  const standalone = path.join(rootDir, 'standalone')
  const nested = path.join(standalone, 'nested-docs')
  const outside = path.join(rootDir, 'outside')
  await Promise.all([path.join(nested, 'topics'), outside].map((d) => mkdir(d, { recursive: true })))

  // Detect, git_unavailable -> 501, safe init + duplicate 409, nested repo 409, generic error -> 500
  assert.deepEqual(await detectVaultGitRepoViaHost(git, LOCAL, standalone), { gitAvailable: true, isVaultOwnRepo: false, canInitGit: true })
  const noGit = failingGitHost(new HelmxError('git_unavailable', 'no git', 501))
  await assertRejectsCode(() => detectVaultGitRepoViaHost(noGit, LOCAL, standalone), 'notes_git_unavailable', 501)
  await assertRejectsCode(() => initVaultGitRepoViaHost(noGit, LOCAL, standalone), 'notes_git_unavailable', 501)

  const initRes = await initVaultGitRepoViaHost(git, LOCAL, standalone)
  assert.ok(initRes.initialized && initRes.repoRoot === await realpath(standalone))
  assert.deepEqual(await detectVaultGitRepoViaHost(git, LOCAL, standalone), { gitAvailable: true, repoRoot: await realpath(standalone), isVaultOwnRepo: true, canInitGit: false })
  await assertRejectsCode(() => initVaultGitRepoViaHost(git, LOCAL, standalone), 'notes_git_already_initialized', 409)
  assert.deepEqual(await detectVaultGitRepoViaHost(git, LOCAL, nested), { gitAvailable: true, repoRoot: await realpath(standalone), isVaultOwnRepo: false, canInitGit: false })
  await assertRejectsCode(() => initVaultGitRepoViaHost(git, LOCAL, nested), 'notes_git_already_initialized', 409)

  const failing = failingGitHost(new HelmxError('git_error', 'fail', 500))
  await assertRejectsCode(() => listNoteGitHistoryViaHost(failing, LOCAL, standalone, 'topics/a.md'), 'notes_git_error', 500)
  await assertRejectsCode(() => readNoteGitRevisionViaHost(failing, LOCAL, standalone, 'topics/a.md', '1234567'), 'notes_git_error', 500)
  await assertRejectsCode(() => initVaultGitRepoViaHost(failing, LOCAL, standalone), 'notes_git_error', 500)
  await assertRejectsCode(() => listNoteGitHistoryViaHost(git, LOCAL, standalone, '../outside/secret.md'), 'validation_error', 400)
  await assertRejectsCode(() => readNoteGitRevisionViaHost(git, LOCAL, standalone, '.git/config.md', '1234567'), 'validation_error', 400)

  // Nested vault rename history & non-mutating revision read
  assert.deepEqual(await listNoteGitHistoryViaHost(git, LOCAL, nested, 'topics/arch.md'), { gitAvailable: true, entries: [] })
  const shared = '## Boundaries\n- Kernel owns mechanics.\n- Plugin owns derived index.\n- Restores flow via CAS.'
  await writeFile(path.join(nested, 'topics/draft.md'), `${shared}\nv1\n`)
  await runGit(standalone, ['add', 'nested-docs/topics/draft.md']); await runGit(standalone, ['commit', '-m', 'Add draft'])
  const rev1 = await runGit(standalone, ['rev-parse', 'HEAD'])

  const v2Path = path.join(nested, 'topics/arch.md')
  await runGit(standalone, ['mv', 'nested-docs/topics/draft.md', 'nested-docs/topics/arch.md'])
  const v2 = `${shared}\nv2\n`
  await writeFile(v2Path, v2)
  await runGit(standalone, ['add', 'nested-docs/topics/arch.md']); await runGit(standalone, ['commit', '-m', 'Rename'])
  const rev2 = await runGit(standalone, ['rev-parse', 'HEAD'])

  await writeFile(v2Path, 'v3\n')
  await runGit(standalone, ['add', 'nested-docs/topics/arch.md']); await runGit(standalone, ['commit', '-m', 'Update v3'])
  const rev3 = await runGit(standalone, ['rev-parse', 'HEAD'])
  await writeFile(v2Path, 'dirty\n')

  const hist = await listNoteGitHistoryViaHost(git, LOCAL, nested, 'topics/arch.md', 10)
  assert.deepEqual(hist.entries.map((e) => e.rev), [rev3, rev2, rev1])
  assert.deepEqual((await listNoteGitHistoryViaHost(git, LOCAL, nested, 'topics/arch.md', 1)).entries.map((e) => e.rev), [rev3])
  assert.deepEqual(await readNoteGitRevisionViaHost(git, LOCAL, nested, 'topics/arch.md', rev2.slice(0, 10)), { rev: rev2.slice(0, 10), path: 'topics/arch.md', content: v2 })
  assert.equal(await readFile(v2Path, 'utf-8'), 'dirty\n')

  // Security: bad SHAs, symlink escape, missing commit, oversized revision
  await writeFile(path.join(outside, 'secret.md'), '# Secret\n')
  await symlink(path.join(outside, 'secret.md'), path.join(nested, 'topics/escape.md'))
  for (const bad of ['HEAD', 'HEAD~1', 'abc123', 'ABCDEF12', '1234567;rm', '../1234567']) {
    await assertRejectsCode(() => readNoteGitRevisionViaHost(git, LOCAL, nested, 'topics/arch.md', bad), 'validation_error', 400)
  }
  await assertRejectsCode(() => listNoteGitHistoryViaHost(git, LOCAL, nested, 'topics/escape.md'), 'notes_path_escape', 403)
  await assertRejectsCode(() => readNoteGitRevisionViaHost(git, LOCAL, nested, 'topics/escape.md', rev3), 'notes_path_escape', 403)
  await assertRejectsCode(() => readNoteGitRevisionViaHost(git, LOCAL, nested, 'topics/arch.md', 'deadbeefdeadbeef'), 'not_found', 404)

  await writeFile(path.join(nested, 'topics/big.md'), 'a'.repeat(NOTES_MAX_FILE_BYTES + 2048))
  await runGit(standalone, ['add', 'nested-docs/topics/big.md']); await runGit(standalone, ['commit', '-m', 'big'])
  const bigRev = await runGit(standalone, ['rev-parse', 'HEAD'])
  await assertRejectsCode(() => readNoteGitRevisionViaHost(git, LOCAL, nested, 'topics/big.md', bigRev), 'notes_file_too_large', 413)
})
