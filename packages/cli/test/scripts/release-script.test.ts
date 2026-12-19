/** End-to-end tests for `scripts/release.mjs` and `scripts/lib/release-notes.mjs` in isolated Git repos. */
import assert from 'node:assert/strict'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { isStrictSemver } from '@helmx/protocol'
import { afterAll, test } from 'vitest'
import { sanitizedHostEnv, useTempDir } from '../helpers/cli-harness.js'
import { gitExec, runScriptSync, scriptsDir, writeTree } from './helpers.js'

const releaseScriptSrc = path.join(scriptsDir, 'release.mjs')
const releaseNotesSrc = path.join(scriptsDir, 'lib', 'release-notes.mjs')
const { assertPnpmArgsShellSafe, bumpSemver, parseSemverStrict, resolveTargetVersion } = await import(pathToFileURL(releaseScriptSrc).href)
const { assembleReleaseNotes } = await import(pathToFileURL(releaseNotesSrc).href)

const fixtureTemplates = new Map<string, string>()
afterAll(() => { for (const dir of fixtureTemplates.values()) rmSync(dir, { recursive: true, force: true }); fixtureTemplates.clear() })
const gitEnv = (dir: string): NodeJS.ProcessEnv => ({ ...sanitizedHostEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, '.empty-gitconfig') })

function getFixtureTemplate(initialVersion: string, withChangelog: boolean): string {
  const key = `${initialVersion}:${withChangelog ? '1' : '0'}`
  const existing = fixtureTemplates.get(key)
  if (existing !== undefined) return existing
  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-release-tpl-'))
  const env = gitEnv(dir)
  writeTree(dir, {
    '.empty-gitconfig': '', 'notes.txt': 'initial\n',
    'packages/payload/package.json': `${JSON.stringify({ name: '@helmx/payload', private: true, version: initialVersion }, null, 2)}\n`,
    'packages/cli/package.json': `${JSON.stringify({ name: '@helmx/cli', private: true, version: initialVersion }, null, 2)}\n`,
    ...(withChangelog ? { 'CHANGELOG.md': `# Changelog\n\n## v${initialVersion} (2026-01-01)\n\n- init\n` } : {}),
  })
  mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true })
  copyFileSync(releaseScriptSrc, path.join(dir, 'scripts', 'release.mjs'))
  copyFileSync(releaseNotesSrc, path.join(dir, 'scripts', 'lib', 'release-notes.mjs'))
  for (const args of [
    ['init', '-b', 'main'], ['config', 'maintenance.auto', 'false'], ['config', 'user.email', 'release-test@example.com'],
    ['config', 'user.name', 'Release Test'], ['config', 'commit.gpgsign', 'false'], ['config', 'tag.gpgsign', 'false'],
    ['add', '.'], ['commit', '-m', 'feat(core): initial commit'],
  ]) gitExec(dir, args, env)
  fixtureTemplates.set(key, dir)
  return dir
}

function makeFixtureRepo(dir: string, initialVersion = '0.1.1', opts: { withChangelog?: boolean } = {}) {
  cpSync(getFixtureTemplate(initialVersion, opts.withChangelog === true), dir, { recursive: true })
  const env = gitEnv(dir)
  const git = (args: readonly string[]) => gitExec(dir, args, env)
  return {
    dir, env, git,
    commitFile: (rel: string, content: string, msg: string) => { writeFileSync(path.join(dir, rel), content); git(['add', rel]); git(['commit', '-m', msg]) },
    runRelease: (args: readonly string[]) => runScriptSync(path.join(dir, 'scripts', 'release.mjs'), args, { cwd: dir, env, timeout: 30_000 }),
  }
}

test('release.mjs: enforces strict SemVer 2.0.0 without build metadata', (t) => {
  for (const bad of ['01.2.3', '1.02.3', '1.2.03', '1.2.3-', '1.2.3-.', '1.2.3-.1', '1.2.3-beta.', '1.2.3-beta..1', '1.2.3-01', '1.2.3-beta.01', '1.2.3+build.1', '1.2.3-beta.1+build.1', '1.2.3-beta_1']) {
    assert.throws(() => parseSemverStrict(bad), /严格 SemVer/, bad)
    assert.throws(() => resolveTargetVersion('0.1.1', { version: bad }), /严格 SemVer/, bad)
  }
  assert.throws(() => resolveTargetVersion('0.1.1', { bumpType: 'prerelease', preId: '01' }), /严格 SemVer/)

  for (const ok of ['0.1.2', '1.2.3-beta.1', '1.2.3-0', '1.2.3-0alpha', '1.2.3-rc-1.0']) {
    assert.equal(isStrictSemver(ok), true)
    assert.doesNotThrow(() => parseSemverStrict(ok))
    assert.equal(resolveTargetVersion('0.1.1', { version: ok }), ok)
  }
  assert.equal(bumpSemver('0.1.1', 'prerelease', 'rc'), '0.1.2-rc.1')
  assert.equal(resolveTargetVersion('0.1.1', { bumpType: 'prerelease', preId: 'rc' }), '0.1.2-rc.1')

  const fixture = makeFixtureRepo(useTempDir(t, 'helmx-release-script-'), '0.1.1')
  for (const args of [['1.2.3+build.1', '--dry-run', '--skip-verify'], ['--prerelease', '01', '--dry-run', '--skip-verify']]) {
    const r = fixture.runRelease(args)
    assert.notEqual(r.status, 0); assert.match(r.stderr, /严格 SemVer/)
  }
  assert.equal(fixture.runRelease(['1.2.3-beta.1', '--dry-run', '--skip-verify']).status, 0)
  const validPre = fixture.runRelease(['--prerelease', 'rc', '--dry-run', '--skip-verify'])
  assert.equal(validPre.status, 0, validPre.stderr)
  assert.match(validPre.stdout, /目标版本: 0\.1\.2-rc\.1/)
})

test('release.mjs: checks existing tag before modifying version files, CHANGELOG.md, or committing', (t) => {
  const fixture = makeFixtureRepo(useTempDir(t, 'helmx-release-script-'), '0.1.1')
  fixture.git(['tag', 'v0.1.2'])
  const headBefore = fixture.git(['rev-parse', 'HEAD']).trim()
  const payloadBefore = readFileSync(path.join(fixture.dir, 'packages/payload/package.json'), 'utf8')
  const cliBefore = readFileSync(path.join(fixture.dir, 'packages/cli/package.json'), 'utf8')
  for (const args of [['0.1.2', '--dry-run', '--skip-verify'], ['0.1.2', '--skip-verify']]) {
    const res = fixture.runRelease(args)
    assert.notEqual(res.status, 0); assert.match(res.stderr, /tag v0\.1\.2 已存在/)
  }
  assert.equal(fixture.git(['rev-parse', 'HEAD']).trim(), headBefore)
  assert.equal(readFileSync(path.join(fixture.dir, 'packages/payload/package.json'), 'utf8'), payloadBefore)
  assert.equal(readFileSync(path.join(fixture.dir, 'packages/cli/package.json'), 'utf8'), cliBefore)
  assert.equal(existsSync(path.join(fixture.dir, 'CHANGELOG.md')), false)
  assert.equal(fixture.git(['status', '--porcelain']).trim(), '')
})

test('release.mjs --allow-dirty: commits only release files via --only and preserves user staged changes', (t) => {
  const releaseFiles = ['CHANGELOG.md', 'packages/cli/package.json', 'packages/payload/package.json']
  const fresh = makeFixtureRepo(useTempDir(t, 'helmx-release-script-'), '0.1.1', { withChangelog: false })
  writeTree(fresh.dir, { 'notes.txt': 'staged-edit\n', 'user-staged-new.txt': 'keep-staged\n', 'user-unstaged.txt': 'leave-untracked\n' })
  fresh.git(['add', 'notes.txt', 'user-staged-new.txt'])
  const res1 = fresh.runRelease(['0.1.2', '--allow-dirty', '--skip-verify'])
  assert.equal(res1.status, 0, `${res1.stdout}\n${res1.stderr}`)
  assert.deepEqual(fresh.git(['show', '--name-only', '--pretty=format:', 'HEAD']).trim().split('\n').sort(), releaseFiles)
  assert.equal(fresh.git(['log', '-1', '--pretty=format:%B']).trim(), 'chore(release): v0.1.2')
  assert.equal(fresh.git(['rev-parse', 'v0.1.2']).trim(), fresh.git(['rev-parse', 'HEAD']).trim())
  assert.deepEqual(fresh.git(['diff', '--cached', '--name-only']).trim().split('\n').sort(), ['notes.txt', 'user-staged-new.txt'])
  assert.match(fresh.git(['status', '--porcelain']), /\?\? user-unstaged\.txt/)

  const tracked = makeFixtureRepo(useTempDir(t, 'helmx-release-script-'), '0.1.1', { withChangelog: true })
  tracked.git(['tag', 'v0.1.1'])
  tracked.commitFile('notes.txt', 'v2-feature\n', 'feat(cli): add feature')
  writeFileSync(path.join(tracked.dir, 'notes.txt'), 'wip-staged\n')
  tracked.git(['add', 'notes.txt'])
  const res2 = tracked.runRelease(['--patch', '--allow-dirty', '--skip-verify'])
  assert.equal(res2.status, 0, `${res2.stdout}\n${res2.stderr}`)
  assert.deepEqual(tracked.git(['show', '--name-only', '--pretty=format:', 'HEAD']).trim().split('\n').sort(), releaseFiles)
  assert.equal(tracked.git(['log', '-1', '--pretty=format:%B']).trim(), 'chore(release): v0.1.2')
  assert.deepEqual(tracked.git(['diff', '--cached', '--name-only']).trim().split('\n'), ['notes.txt'])
  assert.match(readFileSync(path.join(tracked.dir, 'CHANGELOG.md'), 'utf8'), /## v0\.1\.2 \(\d{4}-\d{2}-\d{2}\)\n\n- feat\(cli\): add feature/)
})

test('release.mjs: reuses pre-written CHANGELOG.md section and supports --notes-file cleanly', (t) => {
  const curated = makeFixtureRepo(useTempDir(t, 'helmx-release-curated-'), '0.1.1', { withChangelog: true })
  curated.git(['tag', 'v0.1.1'])
  curated.commitFile('CHANGELOG.md', '# Changelog\n\n## v0.2.0 (2026-11-24)\n\n### 工作台\n\n- **会话总览**：主舞台支持筛选与批量管理。\n\n## v0.1.1 (2026-01-01)\n\n- init\n', 'docs: add v0.2.0 curated changelog')

  const dry = curated.runRelease(['--minor', '--dry-run', '--skip-verify'])
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /CHANGELOG\.md 已有 v0\.2\.0 \(2026-11-24\) 小节（直接沿用）/)
  assert.match(dry.stdout, /会话总览/)

  writeFileSync(path.join(curated.dir, 'notes.md'), '- override attempt\n')
  const conflict = curated.runRelease(['0.2.0', '--notes-file', 'notes.md', '--allow-dirty', '--skip-verify'])
  assert.notEqual(conflict.status, 0); assert.match(conflict.stderr, /冲突/)

  curated.git(['clean', '-fd'])
  assert.equal(curated.runRelease(['0.2.0', '--skip-verify']).status, 0)
  const changelogAfter = readFileSync(path.join(curated.dir, 'CHANGELOG.md'), 'utf8')
  assert.equal(changelogAfter.match(/^## v0\.2\.0 \(/gm)?.length, 1)
  assert.match(changelogAfter, /主舞台支持筛选与批量管理/)

  const assembled = assembleReleaseNotes({
    tag: 'v0.2.0', prevTag: 'v0.1.1', payloadStatus: 'published @helmx/hub@0.2.0', cliStatus: 'published @helmx/cli@0.2.0',
    nodeStatus: 'published @helmx/node@0.2.0', changelogPath: path.join(curated.dir, 'CHANGELOG.md'),
  })
  assert.match(assembled, /## 变更明细（v0\.1\.1\.\.v0\.2\.0）/); assert.match(assembled, /主舞台支持筛选与批量管理/)
  assert.doesNotMatch(assembled, /docs: add v0\.2\.0 curated changelog/)

  const fromFile = makeFixtureRepo(useTempDir(t, 'helmx-release-notes-file-'), '0.1.1', { withChangelog: true })
  fromFile.git(['tag', 'v0.1.1'])
  fromFile.commitFile('notes.txt', 'internal change\n', 'refactor: internal plumbing')

  const extNotesDir = useTempDir(t, 'helmx-release-notes-src-')
  writeTree(extNotesDir, {
    'mismatch.md': '## v0.9.9 (2026-11-24)\n\n- wrong version\n', 'empty.md': '   \n',
    'v0.2.0.md': '## v0.2.0 (2026-11-24)\n\n### 新特性\n\n- 用户可感知亮点。\n',
  })
  for (const [file, errRe] of [['mismatch.md', /不一致/], ['empty.md', /为空/]] as const) {
    const r = fromFile.runRelease(['0.2.0', '--notes-file', path.join(extNotesDir, file), '--skip-verify'])
    assert.notEqual(r.status, 0); assert.match(r.stderr, errRe)
  }
  assert.equal(fromFile.runRelease(['0.2.0', '--notes-file', path.join(extNotesDir, 'v0.2.0.md'), '--skip-verify']).status, 0)
  const written = readFileSync(path.join(fromFile.dir, 'CHANGELOG.md'), 'utf8')
  assert.equal(written.match(/^## v0\.2\.0 \(/gm)?.length, 1)
  assert.match(written, /### 新特性\n\n- 用户可感知亮点。/); assert.doesNotMatch(written, /internal plumbing/)
})

test.for([true, false])('release.mjs keeps five versions with pre-written notes: %s', (preWritten, t) => {
  const fixture = makeFixtureRepo(useTempDir(t, 'helmx-release-retention-'), '0.1.5')
  const intro = '# Changelog\n\n请查阅 [GitHub Releases](https://example.test/releases)。\n'
  const section = (patch: number) => `\n## v0.1.${patch} (2026-01-01)\n\n- 第 ${patch} 版\n`
  const history = [5, 4, 3, 2, 1].map(section).join('')
  const changelog = intro + (preWritten ? section(6) : '') + history
  fixture.commitFile('CHANGELOG.md', changelog, 'docs: add changelog history')
  fixture.git(['tag', 'v0.1.5'])
  const args = preWritten ? [] : ['--notes-file', 'notes.txt']

  const preview = fixture.runRelease([...args, '--dry-run', '--skip-verify'])
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /移除版本: v0\.1\.1/)
  assert.equal(readFileSync(path.join(fixture.dir, 'CHANGELOG.md'), 'utf8'), changelog)
  assert.equal(fixture.git(['status', '--porcelain']).trim(), '')

  const result = fixture.runRelease([...args, '--skip-verify'])
  assert.equal(result.status, 0, result.stderr)
  const released = fixture.git(['show', 'v0.1.6:CHANGELOG.md'])
  const newHeading = /^## v0\.1\.6 \(\d{4}-\d{2}-\d{2}\)$/m
  assert.match(released, newHeading)
  const target = preWritten ? section(6) : section(6).replace('2026-01-01', released.match(newHeading)![0].slice(-11, -1)).replace('- 第 6 版', 'initial')
  assert.equal(released, intro + target + [5, 4, 3, 2].map(section).join(''))
  assert.ok(preview.stdout.includes(`裁剪后 ${Buffer.byteLength(released, 'utf8')} 字节`))
})

test('release.mjs rejects oversized UTF-8 changelog before updating version files', (t) => {
  const fixture = makeFixtureRepo(useTempDir(t, 'helmx-release-changelog-size-'))
  fixture.commitFile('CHANGELOG.md', `# Changelog\n\n## v0.1.2 (2026-01-01)\n\n${'字'.repeat(180_000)}\n`, 'docs: add large release notes')
  const headBefore = fixture.git(['rev-parse', 'HEAD'])
  for (const args of [['--dry-run', '--skip-verify'], ['--skip-verify']]) {
    const result = fixture.runRelease(args)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /超过 Hub 离线读取上限 524288 字节/)
  }
  assert.equal(fixture.git(['rev-parse', 'HEAD']), headBefore)
  assert.equal(fixture.git(['status', '--porcelain']).trim(), '')
})

test('release.mjs auto-summary: merge commits are excluded structurally, whatever their subject', (t) => {
  const fixture = makeFixtureRepo(useTempDir(t, 'helmx-release-merges-'), '0.1.1', { withChangelog: true })
  fixture.git(['tag', 'v0.1.1'])
  const mergeTopic = (branch: string, message: string | null) => {
    fixture.git(['checkout', '-b', branch]); fixture.commitFile('notes.txt', `${branch}\n`, `feat(${branch}): work on branch`)
    fixture.git(['checkout', 'main']); fixture.git(['merge', '--no-ff', '--no-edit', ...(message === null ? [] : ['-m', message]), branch])
  }
  fixture.commitFile('notes.txt', 'real\n', 'feat(cli): real change')
  mergeTopic('topic-default', null); mergeTopic('topic-zh', 'merge(main): 同步集成分支'); mergeTopic('topic-plain', 'fix: 看起来像普通提交的 merge')
  fixture.commitFile('notes.txt', 'rel\n', 'chore(release): v0.1.2')

  const forbidden = /Merge branch|merge\(main\)|看起来像普通提交的 merge|chore\(release\)/
  const dry = fixture.runRelease(['0.2.0', '--dry-run', '--skip-verify'])
  assert.equal(dry.status, 0, dry.stderr)
  const summary = (dry.stdout.split('将写入/复用的变更明细:')[1] ?? '').split('\n\n')[0] ?? ''
  assert.match(summary, /- feat\(cli\): real change/); assert.match(summary, /- feat\(topic-zh\): work on branch/); assert.doesNotMatch(summary, forbidden)

  const notes = runScriptSync(releaseNotesSrc, ['--tag', 'v0.2.0', '--out', 'notes-out.md'], {
    cwd: fixture.dir, timeout: 30_000,
    env: { ...fixture.env, HELMX_RELEASE_PAYLOAD_STATUS: 'published @helmx/hub@0.2.0', HELMX_RELEASE_CLI_STATUS: 'published @helmx/cli@0.2.0', HELMX_RELEASE_NODE_STATUS: 'published @helmx/node@0.2.0' },
  })
  assert.equal(notes.status, 0, notes.stderr)
  const body = readFileSync(path.join(fixture.dir, 'notes-out.md'), 'utf8')
  assert.match(body, /## 变更明细（v0\.1\.1\.\.v0\.2\.0）/); assert.match(body, /- feat\(cli\): real change/); assert.doesNotMatch(body, forbidden)
})

test('release.mjs --dry-run: previews without running the local gate even when --skip-verify is absent', (t) => {
  const fixture = makeFixtureRepo(useTempDir(t, 'helmx-release-dry-run-'), '0.1.1', { withChangelog: true })
  const payloadBefore = readFileSync(path.join(fixture.dir, 'packages/payload/package.json'), 'utf8')
  const res = fixture.runRelease(['--minor', '--dry-run'])
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /\[模拟运行\] 未修改任何文件，也未运行本地门禁/)
  assert.match(res.stdout, /正式运行计划: 本地门禁（build \/ typecheck \/ lint \/ check:hygiene \/ test:all）/)
  assert.doesNotMatch(res.stdout, /^- build\.\.\.$/m)
  assert.equal(readFileSync(path.join(fixture.dir, 'packages/payload/package.json'), 'utf8'), payloadBefore)
  assert.doesNotMatch(readFileSync(path.join(fixture.dir, 'CHANGELOG.md'), 'utf8'), /## v0\.2\.0/)
  assert.equal(fixture.git(['status', '--porcelain']).trim(), '')

  const skipped = fixture.runRelease(['--minor', '--dry-run', '--skip-verify'])
  assert.equal(skipped.status, 0, skipped.stderr)
  assert.match(skipped.stdout, /正式运行计划: 跳过本地门禁（--skip-verify）/)
})

test('assertPnpmArgsShellSafe: pnpm gate arguments stay shell-inert (the .cmd shim must go through cmd.exe)', () => {
  for (const ok of ['build', 'typecheck:only', 'check:hygiene', 'test:all:run']) assert.doesNotThrow(() => assertPnpmArgsShellSafe([ok]))
  for (const bad of ['--foo bar', 'a&b', 'a|b', 'a>b', 'a(b)', 'a;b', 'x\ny', '', '--run=echo hi']) {
    assert.throws(() => assertPnpmArgsShellSafe([bad]), /pnpm 参数含 shell 元字符/, JSON.stringify(bad))
  }
})
