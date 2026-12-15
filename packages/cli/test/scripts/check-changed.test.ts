/** Unit tests for scripts/check-changed.mjs, scripts/check-test-hygiene.mjs, scripts/lib/*, process discipline, and @helmx/plugin-build UI hygiene. */
import { useTempDir as makeDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import { scanPluginCssUiHygiene, scanPluginTsxUiHygiene } from '@helmx/plugin-build'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as ts from 'typescript'
import { afterAll, describe, test } from 'vitest'
import { GitChangeError, collectChangedFiles, parseNameStatusZ, resolveBaseline } from '../../../../scripts/lib/git-changes.mjs'
import { PACKAGE_TIERS, TEST_SUFFIXES, classifyChange, computeAffectedPackages, loadWorkspacePackages, planCheckCommands, testFilesOfPackage } from '../../../../scripts/lib/workspace-meta.mjs'
import { ALL_SUITE_ENTRIES, PACKAGE_TIERS as TIERS_PACKAGE_TIERS, SUITES, TEST_SUFFIXES as TIERS_TEST_SUFFIXES } from '../../../../scripts/lib/test-tiers.mjs'
import { analyzeTestSource, collectSourceCssFiles, collectSourceUiFiles, isCrossPackageTestHelperImport, parseTestSourceFile, resolveInRepoRelativePath } from '../../../../scripts/lib/test-hygiene.mjs'
import { formatDurationMs, resolvePackageManagerInvoke, runManagedCommand, runSequentiallyDetailed } from '../../../../scripts/lib/spawn-checked.mjs'
import { gitExec, makeCyclicDomEl, repoRoot, runScriptSync, scriptsDir, writeRel, writeTree } from './helpers.js'

const git = (dir: string, ...args: string[]) => gitExec(dir, ['-c', 'user.email=dev@example.com', '-c', 'user.name=dev', ...args])

let cachedTemplateRepo: string | undefined
function getTemplateRepo(): string {
  if (cachedTemplateRepo) return cachedTemplateRepo
  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-check-changed-tpl-'))
  git(dir, 'init', '-b', 'main')
  writeTree(dir, { 'base.txt': 'v1', 'space dir/f.txt': 'v1', 'src/one.ts': 'export const one = 1', 'old.txt': 'bye' })
  git(dir, 'add', '.'); git(dir, 'commit', '-m', 'c0')
  writeRel(dir, 'base.txt', 'v2'); git(dir, 'add', '.'); git(dir, 'commit', '-m', 'c1')
  git(dir, 'mv', 'src/one.ts', 'src/two renamed.ts'); git(dir, 'rm', '-q', 'old.txt'); git(dir, 'commit', '-m', 'c2: rename + delete')
  writeTree(dir, { 'space dir/f.txt': 'v2', 'staged file.ts': 's', 'untracked file.ts': 'u' })
  git(dir, 'add', 'staged file.ts')
  cachedTemplateRepo = dir
  return dir
}
afterAll(() => { if (cachedTemplateRepo) { rmSync(cachedTemplateRepo, { recursive: true, force: true }); cachedTemplateRepo = undefined } })

function makeFixtureRepo(t: CleanupRegistrar): string {
  const dir = makeDir(t, 'helmx-check-changed-')
  cpSync(getTemplateRepo(), dir, { recursive: true })
  return dir
}

const configureOriginMain = (dir: string, commit: string, withHead = false) => {
  git(dir, 'update-ref', 'refs/remotes/origin/main', commit)
  if (withHead) git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  git(dir, 'config', 'remote.origin.url', 'https://example.com/probe.git')
  git(dir, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
  git(dir, 'config', 'branch.main.remote', 'origin')
  git(dir, 'config', 'branch.main.merge', 'refs/heads/main')
}

// ---------------------------------------------------------------- changeset collection

test('changeset: committed U worktree U untracked, recording both sides of renames + deletions + paths with spaces', (t) => {
  const { baseline, files } = collectChangedFiles({ base: 'HEAD~2', cwd: makeFixtureRepo(t) })
  assert.deepEqual([baseline.kind, baseline.ref], ['explicit', 'HEAD~2'])
  const byPath = new Map(files.map((f) => [f.path, f]))
  assert.equal(byPath.get('base.txt')?.origin, 'committed')
  assert.ok(byPath.has('src/one.ts') && byPath.has('src/two renamed.ts') && byPath.get('src/two renamed.ts')?.status.startsWith('R'))
  assert.deepEqual([byPath.get('old.txt')?.origin, byPath.get('old.txt')?.status], ['committed', 'D'])
  assert.deepEqual([byPath.get('space dir/f.txt')?.origin, byPath.get('staged file.ts')?.origin, byPath.get('untracked file.ts')?.origin], ['worktree', 'worktree', 'untracked'])
  assert.deepEqual([files.filter((f) => f.origin === 'committed').length, files.filter((f) => f.origin === 'untracked').length], [4, 1])
})

test('baseline resolution: upstream takes precedence over origin/HEAD; errors explicitly when none exists instead of falling back to HEAD~1', (t) => {
  const dir = makeFixtureRepo(t)
  assert.deepEqual(resolveBaseline({ cwd: dir }), { kind: 'none', ref: null, mergeBase: null })
  assert.throws(() => collectChangedFiles({ cwd: dir }), (e: unknown) => e instanceof GitChangeError && e.message.includes('--base'))
  const c1 = git(dir, 'rev-parse', 'HEAD~1').trim()
  configureOriginMain(dir, c1)
  const { baseline, files } = collectChangedFiles({ cwd: dir })
  assert.deepEqual(baseline, { kind: 'upstream', ref: 'refs/remotes/origin/main', mergeBase: c1 })
  const paths = files.map((f) => f.path)
  assert.ok(!paths.includes('base.txt') && paths.includes('old.txt'))
})

test('baseline resolution: worktree branch without upstream prefers closer local default branch over stale origin/HEAD and advances after merging main', (t) => {
  const dir = makeFixtureRepo(t)
  const c1 = git(dir, 'rev-parse', 'HEAD~1').trim()
  const c2 = git(dir, 'rev-parse', 'HEAD').trim()
  configureOriginMain(dir, c1, true)
  assert.deepEqual(resolveBaseline({ cwd: dir }), { kind: 'upstream', ref: 'refs/remotes/origin/main', mergeBase: c1 })

  git(dir, 'checkout', '-q', '-b', 'helmx/spawn-test', c2)
  writeRel(dir, 'topic-only.ts', 'export const t = 1\n'); git(dir, 'add', 'topic-only.ts'); git(dir, 'commit', '-q', '-m', 'topic change')
  assert.deepEqual(resolveBaseline({ cwd: dir }), { kind: 'local-default', ref: 'main', mergeBase: c2 })
  const changed1 = collectChangedFiles({ cwd: dir }).files.map((f) => f.path)
  assert.ok(changed1.includes('topic-only.ts') && !changed1.includes('old.txt'))

  git(dir, 'checkout', '-q', 'main')
  writeRel(dir, 'other-on-main.ts', 'export const m = 1\n'); git(dir, 'add', 'other-on-main.ts'); git(dir, 'commit', '-q', '-m', 'c3 on main')
  const c3 = git(dir, 'rev-parse', 'HEAD').trim()
  git(dir, 'checkout', '-q', 'helmx/spawn-test'); git(dir, 'merge', '-q', '--no-edit', 'main')
  assert.deepEqual(resolveBaseline({ cwd: dir }), { kind: 'local-default', ref: 'main', mergeBase: c3 })
  const changed2 = collectChangedFiles({ cwd: dir }).files.map((f) => f.path)
  assert.ok(changed2.includes('topic-only.ts') && !changed2.includes('other-on-main.ts'))

  git(dir, 'update-ref', 'refs/remotes/origin/main', c3)
  assert.deepEqual(resolveBaseline({ cwd: dir }), { kind: 'origin-head', ref: 'origin/main', mergeBase: c3 })
})

test('parseNameStatusZ: splits -z stream by NUL and expands both sides of renames/copies', () => {
  assert.deepEqual(parseNameStatusZ(['M\0a.txt\0', 'R100\0new dir/two.ts\0old dir/one.ts\0', 'D\0gone.ts\0'].join('')), [
    { path: 'a.txt', status: 'M' }, { path: 'new dir/two.ts', status: 'R100' }, { path: 'old dir/one.ts', status: 'R100' }, { path: 'gone.ts', status: 'D' },
  ])
})

// ---------------------------------------------------------------- affected package selection

const synthPkg = (dir: string, prod: string[], dev: string[] = []) => ({
  name: `@helmx/${dir}`, dir, workspaceDeps: [...prod, ...dev].map((d) => `@helmx/${d}`),
  prodDeps: prod.map((d) => `@helmx/${d}`), devDeps: dev.map((d) => `@helmx/${d}`),
})
const SYNTH_PKGS = [
  synthPkg('protocol', []), synthPkg('ui', ['protocol']), synthPkg('plugin-client', ['protocol', 'ui']),
  synthPkg('kernel', ['protocol'], ['node']), synthPkg('plugins', ['protocol'], ['kernel', 'ui', 'plugin-client']),
  synthPkg('hub', ['protocol', 'kernel', 'plugins'], ['node']), synthPkg('node', ['protocol']),
  synthPkg('cli', ['protocol'], ['kernel']), synthPkg('web', ['protocol', 'ui', 'plugin-client'], ['plugins']),
  synthPkg('payload', [], ['cli', 'kernel', 'plugins', 'hub', 'web']),
]

test('dependency closure: prod dependencies propagate transitively while devDependencies propagate 1 hop only', () => {
  assert.deepEqual([...computeAffectedPackages(['packages/protocol/src/index.ts'], SYNTH_PKGS).affected].sort(), SYNTH_PKGS.map((p) => p.dir).sort())
  assert.deepEqual([...computeAffectedPackages(['packages/node/src/cli.ts'], SYNTH_PKGS).affected].sort(), ['hub', 'kernel', 'node'])
  const rUi = computeAffectedPackages(['packages/ui/src/primitives/Select.tsx'], SYNTH_PKGS)
  assert.deepEqual([...rUi.affected].sort(), ['payload', 'plugin-client', 'plugins', 'ui', 'web'])
  assert.equal(rUi.cssOnly, false)
  const rCss = computeAffectedPackages(['packages/ui/src/primitives/Select.css'], SYNTH_PKGS)
  assert.deepEqual([...rCss.affected].sort(), ['payload', 'plugin-client', 'plugins', 'ui', 'web'])
  assert.equal(rCss.cssOnly, true)
  assert.equal(computeAffectedPackages(['packages/ui/src/primitives/Select.css', 'packages/ui/test/select.test.ts'], SYNTH_PKGS).cssOnly, false)
})

test('test-only changes select only that package; non-test package files (including test helpers) trigger closure; root configs trigger full tier', () => {
  const t1 = computeAffectedPackages(['packages/kernel/test/foo.test.ts'], SYNTH_PKGS)
  assert.deepEqual([[...t1.affected], t1.fullTier], [['kernel'], false])
  assert.deepEqual([...computeAffectedPackages(['packages/kernel/test/helpers.ts'], SYNTH_PKGS).affected].sort(), ['cli', 'hub', 'kernel', 'payload', 'plugins'])
  for (const trigger of ['pnpm-lock.yaml', 'scripts/lib/spawn-checked.mjs']) {
    const res = computeAffectedPackages([trigger], SYNTH_PKGS)
    assert.deepEqual([res.fullTier, res.affected.size], [true, SYNTH_PKGS.length])
  }
  const t4 = computeAffectedPackages(['docs/foo.md', 'AGENTS.md'], SYNTH_PKGS)
  assert.deepEqual([t4.affected.size, t4.outside], [0, ['AGENTS.md', 'docs/foo.md']])
})

test('classifyChange: file classification and boundaries (scripts source triggers full tier, docs-only does not trigger)', () => {
  for (const [file, pkg, kind] of [
    ['packages/kernel/src/a.ts', 'kernel', 'source'], ['packages/kernel/test/a.test.ts', 'kernel', 'test'],
    ['packages/web/test/a.test.tsx', 'web', 'test'], ['packages/kernel/tsconfig.json', 'kernel', 'source'],
    ['docs/x.md', null, 'outside'], ['scripts/run-tests.mjs', null, 'root-trigger'], ['scripts/check-changed.mjs', null, 'root-trigger'],
    ['scripts/lib/git-changes.mjs', null, 'root-trigger'], ['packages/plugin-build/src/plugin-ui-hygiene.ts', null, 'root-trigger'],
    ['scripts/README-herdr-smoke.md', null, 'outside'], ['tsconfig.build.json', null, 'root-trigger'], ['tsconfig.check.json', null, 'root-trigger'],
    ['tsconfig.dev.json', null, 'root-trigger'], ['.oxlintrc.json', null, 'root-trigger'], ['tsconfig.json', null, 'outside'],
  ] as const) assert.deepEqual(classifyChange(file), { pkg, kind }, file)
})

test('test-tiers single source of truth: SUITES, ALL_SUITE_ENTRIES, PACKAGE_TIERS, and workspace coverage invariants hold', () => {
  assert.deepEqual([PACKAGE_TIERS, TEST_SUFFIXES], [TIERS_PACKAGE_TIERS, TIERS_TEST_SUFFIXES])
  const unitSet = new Set(SUITES.unit), integrationSet = new Set(SUITES.integration)
  assert.deepEqual([unitSet.size, integrationSet.size], [SUITES.unit.length, SUITES.integration.length])
  for (const entry of SUITES.unit) assert.equal(integrationSet.has(entry), false, entry)
  assert.deepEqual(ALL_SUITE_ENTRIES, [...SUITES.unit, ...SUITES.integration])

  const expected: Record<string, 'unit' | 'integration'> = {}
  for (const e of SUITES.unit) expected[e] = 'unit'
  for (const e of SUITES.integration) expected[e] = 'integration'
  assert.deepEqual(PACKAGE_TIERS, expected)

  const workspacePackages = loadWorkspacePackages(repoRoot)
  const workspaceDirs = new Set(workspacePackages.map((p) => p.dir))
  for (const p of workspacePackages) assert.ok(PACKAGE_TIERS[p.dir], p.dir)
  for (const entry of ALL_SUITE_ENTRIES) {
    assert.ok(workspaceDirs.has(entry.split('/')[0] ?? ''), entry)
    if (entry.includes('/')) assert.ok(existsSync(path.join(repoRoot, 'packages', entry)), entry)
  }
  assert.ok(testFilesOfPackage(repoRoot, 'cli').some((f) => f.endsWith('.test.ts')))
})

test('Dockerfile copies every workspace package manifest before pnpm install', () => {
  const lines = readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8').split(/\r?\n/)
  const installIdx = lines.findIndex((line) => !/^\s*#/.test(line) && /\bpnpm install\b/.test(line))
  assert.ok(installIdx > 0)
  const copiedDirs = [...lines.slice(0, installIdx).join('\n').matchAll(/^COPY\s+packages\/([^/\s]+)\/package\.json\s+packages\/\1\/[ \t]*\r?$/gm)].map((m) => m[1] ?? '').sort()
  assert.deepEqual(copiedDirs, loadWorkspacePackages(repoRoot).map((p) => p.dir).sort())
})

test('planCheckCommands: pre-runs check-hygiene, routes tests through test-suites --files, and builds cli/web when needed', () => {
  const pm = { cmd: 'node', args: ['/pnpm/bin/pnpm.cjs'] }
  const plan = (affectedDirs: string[], testFiles: string[], cssOnly?: boolean) =>
    planCheckCommands({ affectedDirs, testFiles, pm, execPath: '/node', repoRoot: '/repo', ...(cssOnly ? { cssOnly } : {}) })

  const withTests = plan(['kernel'], ['packages/kernel/test/http.test.ts'])
  assert.deepEqual([withTests.length, withTests[0]?.cmd], [3, '/node'])
  assert.deepEqual(withTests[0]?.args, [path.join('/repo', 'scripts', 'check-test-hygiene.mjs'), '--files', 'packages/kernel/test/http.test.ts'])
  assert.deepEqual(withTests[1]?.args, ['/pnpm/bin/pnpm.cjs', 'typecheck'])
  assert.deepEqual(withTests[2]?.args, [path.join('/repo', 'scripts', 'test-suites.mjs'), '--files', 'packages/kernel/test/http.test.ts'])

  const withCliAndWeb = plan(['cli', 'payload'], ['packages/cli/test/cli.test.ts', 'packages/payload/test/payload.test.ts'])
  assert.deepEqual([withCliAndWeb.length, withCliAndWeb[3]?.cmd], [5, '/node'])
  assert.deepEqual(withCliAndWeb[2]?.args, ['/pnpm/bin/pnpm.cjs', '--filter', '@helmx/cli', 'run', 'build'])
  assert.deepEqual(withCliAndWeb[3]?.args, [path.join('/repo', 'packages', 'web', 'scripts', 'build-web.mjs')])
  assert.deepEqual(withCliAndWeb[4]?.args, [path.join('/repo', 'scripts', 'test-suites.mjs'), '--files', 'packages/cli/test/cli.test.ts', 'packages/payload/test/payload.test.ts'])

  const cssOnlyWeb = plan(['ui', 'web'], ['packages/ui/test/select.test.ts'], true)
  assert.equal(cssOnlyWeb.length, 3)
  assert.ok(cssOnlyWeb.every((c) => !c.args.includes('typecheck')))
  assert.deepEqual(cssOnlyWeb[1]?.args, [path.join('/repo', 'packages', 'web', 'scripts', 'build-web.mjs')])
  assert.equal(plan([], []).length, 0)
})

// ---------------------------------------------------------------- hygiene AST

const rulesOf = (source: string, filePath = 'sample.test.ts') => analyzeTestSource(ts, filePath, source).violations.map((v) => v.rule)
const repeatRule = (rule: string, n: number) => Array.from({ length: n }, () => rule)

test('hygiene: no-node-test-import rejects all node:test import/export/require/dynamic-import/type-import forms while allowing timeout-free Vitest tests', () => {
  for (const [src, count] of [
    ["import test from 'node:test'\ntest('a', () => {})", 1],
    ["import { describe, it } from 'node:test'\ndescribe('d', () => { it('a', () => {}) })", 1],
    ["import type { TestContext } from 'node:test'\nexport type Ctx = TestContext", 1],
    ["export { test } from 'node:test'", 1],
    ["type Ctx = import('node:test').TestContext\nlet _c: Ctx | undefined; void _c", 1],
    ["import { test } from 'vitest'\ntest('dyn', async () => { await import('node:test'); const nt = require('node:test'); void nt })", 2],
    ["import 'node:test/reporters'", 1],
  ] as const) assert.deepEqual(rulesOf(src), repeatRule('no-node-test-import', count))

  const cleanSrc = `import { afterAll, beforeAll, describe, it, test } from 'vitest'
beforeAll(async () => { await Promise.resolve() }); afterAll(async () => { await Promise.resolve() })
describe('suite', () => { it('runs without timeout option', () => {}) })
test('standalone', async (t) => { t.onTestFinished(async () => {}) })`
  const report = analyzeTestSource(ts, 'sample.test.ts', cleanSrc, parseTestSourceFile(ts, 'sample.test.ts', cleanSrc))
  assert.deepEqual([report.violations, report.stats.testCalls], [[], 2])
})

test('hygiene: skip-without-reason rejects static skip/skipIf, options { skip }, and blank t.skip() while allowing t.skip with non-empty reason', () => {
  for (const [src, count] of [
    [`import { describe, it, test } from 'vitest'
test.skip('s1', () => {}); it.skip('s2', () => {}); describe.skip('s3', () => {})
test.skipIf(true)('s4', () => {}); it.skipIf(process.platform === 'win32')('s5', () => {}); describe.skipIf(process.platform === 'win32')('s6', () => {})
test.concurrent.skip('s7', () => {}); describe.concurrent.skipIf(true)('s8', () => {})`, 8],
    [`import { test as myTest, describe as d } from 'vitest'; import * as v from 'vitest'
myTest.skip('a', () => {}); d.skipIf(true)('b', () => {}); v.test.skip('c', () => {}); v.it.skipIf(true)('d', () => {}); v.describe.skip('e', () => {})`, 5],
    [`import { describe, test } from 'vitest'; const skipOpts = { skip: true } as const
test('s1', { skip: true }, () => {}); test('s2', { skip: someFlag }, () => {}); test('s3', { skip: 'old node:test form' }, () => {})
test('s4', skipOpts, () => {}); describe('d1', { skip: true }, () => {}); test('ok', { skip: false }, () => {})`, 5],
    [`import { beforeEach, test, type TestContext } from 'vitest'; const BLANK = '   '
function helper(ctx: TestContext) { ctx.skip() }; beforeEach((ctx) => { ctx.skip('') })
test('bad', (t) => { t.skip(); t.skip(''); t.skip('   \\t '); t.skip(\`  \`); t.skip(true); t.skip(someFlag); t.skip(BLANK); t.skip(process.platform === 'win32', '') })`, 10],
  ] as const) assert.deepEqual(rulesOf(src), repeatRule('skip-without-reason', count))

  const valid = analyzeTestSource(ts, 'sample.test.ts', `import { beforeEach, it, test } from 'vitest'; const SKIP_REASON = 'requires linux /proc'
function createOrSkip(t: { skip: (r: string) => void }, code: string) { t.skip(\`unsupported (\${code})\`) }
beforeEach((ctx) => { if (process.platform === 'win32') ctx.skip('POSIX only') })
test('valid', (t) => { if (process.platform !== 'linux') t.skip(SKIP_REASON); t.skip(process.platform === 'win32', 'POSIX'); stream.skip() })
it('valid direct', (ctx) => { ctx.skip('environment not provisioned') })`)
  assert.deepEqual([valid.violations, valid.stats.testCalls, valid.stats.skipCalls], [[], 2, 5])
})

test('hygiene: todo exempts skip checks and tracks stats; suite-timeout-env flags process.env.HELMX_TEST_SUITE_TIMEOUT_MS', () => {
  const report = analyzeTestSource(ts, 'sample.test.ts', `import { it, test } from 'vitest'
test.todo('t1'); it.todo('t2'); test('outer', (t) => { if (process.platform === 'win32') t.skip('POSIX only') })
process.env.HELMX_TEST_SUITE_TIMEOUT_MS = '999'; process.env['HELMX_TEST_SUITE_TIMEOUT_MS'] = '123'`)
  assert.deepEqual(report.violations.map((v) => v.rule), repeatRule('suite-timeout-env', 2))
  assert.deepEqual([report.stats.todoCalls, report.stats.skipCalls, report.stats.testCalls], [2, 1, 1])
})

test('hygiene: cross-package-test-helper detects all import forms unconditionally', () => {
  const report = analyzeTestSource(ts, 'packages/plugins/test/example.test.ts', `import { test } from 'vitest'
import { a } from '../../kernel/test/helpers/a.js'; export { b } from '../../kernel/test/helpers/b.js'
import { local } from './helpers/local.js'; import { prod } from '../../hub/src/app.js'
type C = import('../../kernel/test/helpers/c.js').Foo
test('imports', async () => { await import('../../kernel/test/helpers/d.js'); const e = require('../../kernel/test/helpers/e.js'); void a; void local; void prod; void e; let _c: C | undefined; void _c })`)
  assert.equal(report.stats.helperImports, 5)
  assert.deepEqual(report.violations.map((v) => v.rule), repeatRule('cross-package-test-helper', 5))
})

test('hygiene: Windows backslash paths normalize to POSIX repo-relative paths and still detect cross-package helpers', () => {
  const winRepo = 'D:\\a\\helmx\\helmx'
  for (const [input, expected] of [
    ['D:\\a\\helmx\\helmx\\packages\\web\\test\\.helmx-hygiene-gate-fixture\\new.test.ts', 'packages/web/test/.helmx-hygiene-gate-fixture/new.test.ts'],
    ['d:\\a\\helmx\\helmx\\packages\\cli\\test\\foo.test.ts', 'packages/cli/test/foo.test.ts'],
    ['packages\\web\\test\\new.test.ts', 'packages/web/test/new.test.ts'],
    ['C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\outside.test.ts', null],
    ['..\\other-repo\\x.test.ts', null], ['.', null],
  ] as const) assert.equal(resolveInRepoRelativePath(winRepo, input, winRepo, path.win32), expected)
  assert.equal(isCrossPackageTestHelperImport('packages\\web\\test\\.helmx-hygiene-gate-fixture\\new.test.ts', '../../../kernel/test/helpers/fixture.js'), true)
  assert.equal(isCrossPackageTestHelperImport('packages\\web\\test\\foo.test.ts', './helpers/store.js'), false)
})

// ---------------------------------------------------------------- CLI exit code & spawn-checked

test('check-test-hygiene CLI: exits 1 on violations, 0 on clean files, and 2 on unknown arguments', () => {
  const dir = path.join(repoRoot, 'node_modules', '.helmx-hygiene-cli-fixtures')
  mkdirSync(dir, { recursive: true })
  try {
    const bad = writeRel(dir, 'bad.test.ts', "import test from 'node:test'\ntest('x', () => {})\n")
    const good = writeRel(dir, 'good.test.ts', "import { test } from 'vitest'\ntest('x', () => {})\n")
    const r1 = runScriptSync('check-test-hygiene.mjs', ['--files', bad], { timeout: 120_000 })
    assert.ok(r1.status === 1 && r1.stderr.includes('[no-node-test-import]'), r1.stderr)
    assert.equal(runScriptSync('check-test-hygiene.mjs', ['--files', good], { timeout: 120_000 }).status, 0)
    const r3 = runScriptSync('check-test-hygiene.mjs', ['--wat'], { timeout: 120_000 })
    assert.ok(r3.status === 2 && r3.stderr.includes('Unknown argument'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('check-changed CLI: exits 2 on missing --base ref; --list prints selection without running commands', () => {
  const r1 = runScriptSync('check-changed.mjs', ['--base', 'no-such-ref', '--list'], { timeout: 120_000 })
  assert.ok(r1.status === 2 && r1.stderr.includes('--base'), r1.stderr)
  const r2 = runScriptSync('check-changed.mjs', ['--list', '--base', 'HEAD'], { timeout: 120_000 })
  assert.equal(r2.status, 0, r2.stderr)
  for (const s of ['[check-changed] baseline:', 'Commands to run', '[check-changed] --list mode: printed the selection only; no commands executed']) assert.ok(r2.stderr.includes(s))
  assert.equal(runScriptSync('check-changed.mjs', ['--bogus'], { timeout: 120_000 }).status, 2)
  const r4 = runScriptSync('check-changed.mjs', ['--list', '--base', '4d7afc427'], { timeout: 120_000 })
  if (r4.status === 0) assert.ok(r4.stderr.includes('<') && r4.stderr.includes(' files: '))
})

test('runSequentiallyDetailed: records per-stage durationMs and short-circuits on first failure', async () => {
  assert.deepEqual([formatDurationMs(250), formatDurationMs(1540)], ['250ms', '1.5s'])
  const stage = (code: number, label: string) => ({ cmd: process.execPath, args: ['-e', `process.exit(${code})`], label })
  const resOk = await runSequentiallyDetailed([stage(0, 'stage-a'), stage(0, 'stage-b')], { cwd: repoRoot })
  assert.ok(resOk.code === 0 && resOk.stages.length === 2 && resOk.totalMs >= 0 && resOk.stages.every((s) => s.code === 0 && s.durationMs >= 0))
  const resFail = await runSequentiallyDetailed([stage(4, 'stage-fail'), stage(0, 'stage-skipped')], { cwd: repoRoot })
  assert.deepEqual([resFail.code, resFail.stages.length, resFail.stages[0]?.label], [4, 1, 'stage-fail'])
})

test('check-test-hygiene CLI: exits 2 for out-of-repo paths and empty --files rather than falling back silently', () => {
  const r1 = runScriptSync('check-test-hygiene.mjs', ['--files', path.join(tmpdir(), `helmx-outside-${Date.now()}`, 'x.test.ts')], { timeout: 120_000 })
  assert.ok(r1.status === 2 && r1.stderr.includes('[check-hygiene] Rejected path outside repository:'), r1.stderr)
  const r2 = runScriptSync('check-test-hygiene.mjs', ['--files'], { timeout: 120_000 })
  assert.ok(r2.status === 2 && r2.stderr.includes('[check-hygiene] --files requires at least one in-repository test path (refusing to scan the whole repository)'), r2.stderr)

  const r3 = runScriptSync('check-test-hygiene.mjs', ['--', '--files', 'packages/cli/test/cli.test.ts'], { timeout: 120_000 })
  assert.equal(r3.status, 0, r3.stderr)
  assert.ok(existsSync(path.join(repoRoot, 'node_modules', '.cache', 'helmx-test-hygiene-cache.json')))
  const r4 = runScriptSync('check-test-hygiene.mjs', ['--files', 'packages/cli/test/cli.test.ts'], { timeout: 120_000 })
  assert.equal(r4.status, 0, r4.stderr)
  const statsLine = (stderr: string) => stderr.split('\n').find((l) => l.includes('[check-hygiene] stats:'))
  assert.equal(statsLine(r4.stderr), statsLine(r3.stderr))
})

test('pnpm real invocation: pnpm check:changed -- --base HEAD --list strips leading -- separator', () => {
  const pm = resolvePackageManagerInvoke(process.env)
  const res = spawnSync(pm.cmd, [...pm.args, 'check:changed', '--', '--base', 'HEAD', '--list'], { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 })
  assert.ok(res.status === 0 && res.stderr.includes('[check-changed] baseline:') && res.stderr.includes('[check-changed] --list mode: printed the selection only; no commands executed'), res.stderr)
})

test('resolvePackageManagerInvoke: executes via Node after validating npm_execpath suffix; falls back to PATH pnpm otherwise', () => {
  for (const [env, expected] of [
    [{}, { cmd: 'pnpm', args: [] }], [{ npm_execpath: '/x/pnpm/bin/pnpm.cjs' }, { cmd: process.execPath, args: ['/x/pnpm/bin/pnpm.cjs'] }],
    [{ npm_execpath: '/x/pnpm/bin/pnpm.mjs' }, { cmd: process.execPath, args: ['/x/pnpm/bin/pnpm.mjs'] }],
    [{ npm_execpath: '/x/pnpm/bin/pnpm.js' }, { cmd: process.execPath, args: ['/x/pnpm/bin/pnpm.js'] }],
    [{ npm_execpath: 'C:\\Tools\\pnpm.exe' }, { cmd: 'C:\\Tools\\pnpm.exe', args: [] }],
    [{ npm_execpath: '/x/pnpm.cmd' }, { cmd: 'pnpm', args: [] }], [{ npm_execpath: '/x/evil.sh' }, { cmd: 'pnpm', args: [] }], [{ npm_execpath: '' }, { cmd: 'pnpm', args: [] }],
  ] as Array<[NodeJS.ProcessEnv, { cmd: string; args: string[] }]>) assert.deepEqual(resolvePackageManagerInvoke(env), expected)
})

test('runManagedCommand: passes through failure exit codes and returns 127 when command is missing', async () => {
  assert.equal(await runManagedCommand({ cmd: process.execPath, args: ['-e', 'process.exit(3)'], label: 't-exit-3' }, { cwd: repoRoot }), 3)
  assert.equal(await runManagedCommand({ cmd: 'helmx-no-such-cmd-xyz', args: [], label: 't-missing' }, { cwd: repoRoot }), 127)
})

// ---------------------------------------------------------------- process discipline & watchdog

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0) } catch { return false }
  if (process.platform === 'linux') {
    try { if (/\) (\w)/.exec(readFileSync(`/proc/${pid}/stat`, 'utf8'))?.[1] === 'Z') return false } catch { return false }
  }
  return true
}

async function waitForPidMarker(marker: string, timeoutMs: number): Promise<number | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try { const n = Number(readFileSync(marker, 'utf8').trim()); if (Number.isInteger(n) && n > 0) return n } catch { /* pending */ }
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, 50))
  }
}

async function waitPidGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (pidAlive(pid)) { if (Date.now() >= deadline) return false; await new Promise((r) => setTimeout(r, 100)) }
  return true
}

async function terminateIfRunning(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((r) => child.once('exit', () => r()))
  child.kill(signal); await exited
}

const makeGrandchildCode = (marker: string, signals: readonly string[] = ['SIGTERM', 'SIGINT']) =>
  `${signals.map((s) => `process.on('${s}', () => {});`).join('')}require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));setInterval(() => {}, 1000);`

function spawnWithStderr(args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, args, { cwd, ...(env ? { env } : {}), stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.on('data', (d) => { stderr += String(d) })
  return { child, getStderr: () => stderr }
}

const spawnCheckedHref = pathToFileURL(path.join(scriptsDir, 'lib', 'spawn-checked.mjs')).href

function writeHolderTest(dirName: string, testName: string, signals: readonly string[]) {
  const dir = path.join(repoRoot, '.helmx', 'test-scratch', dirName)
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
  const marker = path.join(dir, 'grandchild.pid')
  const holder = writeRel(dir, 'hold.test.ts', `import { test } from 'vitest'\nimport { spawn } from 'node:child_process'\ntest(${JSON.stringify(testName)}, () => {\n  const g = spawn(process.execPath, ['-e', ${JSON.stringify(makeGrandchildCode(marker, signals))}], { stdio: 'ignore' })\n  if (g.pid == null) throw new Error('grandchild spawn failed')\n  return new Promise(() => {})\n})\n`)
  return { dir, marker, holder }
}

describe('process discipline and concurrent watchdog teardown', { concurrent: true }, () => {
  test.for([
    { signal: 'SIGTERM' as const, expectedCode: 143 },
    { signal: 'SIGINT' as const, expectedCode: 130 },
  ])('process discipline: kills entire group (exit $expectedCode) when grandchild ignores $signal; duplicate signal is idempotent', async ({ signal, expectedCode }, t) => {
    if (process.platform === 'win32') t.skip('POSIX process group signal semantics (128+n / kill(-pid)); Windows uses taskkill')
    const dir = makeDir(t, 'helmx-orphan-')
    const marker = path.join(dir, 'grandchild.pid')
    const childScript = writeRel(dir, 'child.mjs', `import { spawn } from 'node:child_process'\nconst g = spawn(process.execPath, ['-e', ${JSON.stringify(makeGrandchildCode(marker))}], { stdio: 'ignore' })\nif (g.pid == null) process.exit(9)\nsetInterval(() => {}, 1000)\n`)
    const wrapperCode = `const m = await import(${JSON.stringify(spawnCheckedHref)}); process.exit(await m.runManagedCommand({ cmd: process.execPath, args: [${JSON.stringify(childScript)}], label: 't-tree' }, { cwd: ${JSON.stringify(dir)}, timings: { pollMs: 50, cleanupGraceMs: 800, lastResortMs: 8000 } }))`
    const { child: wrapper, getStderr } = spawnWithStderr(['--input-type=module', '-e', wrapperCode], dir)
    try {
      const grandchildPid = await waitForPidMarker(marker, 15_000)
      assert.ok(grandchildPid !== null)
      wrapper.kill(signal); wrapper.kill(signal)
      const exitCode = await new Promise<number | null>((r) => wrapper.on('exit', (c, s) => r(c ?? (s === signal ? expectedCode : -1))))
      assert.equal(exitCode, expectedCode, getStderr())
      assert.equal(getStderr().split(`received ${signal}, terminating the child process tree`).length - 1, 1, getStderr())
      assert.ok(await waitPidGone(grandchildPid, 12_000))
    } finally { await terminateIfRunning(wrapper, signal) }
  })

  test('regression: runManagedCommand -> run-tests.mjs -> SIGTERM-ignoring grandchild leaves no orphans in live topology', async (t) => {
    if (process.platform === 'win32') t.skip('POSIX process group signal semantics (128+n / kill(-pid)); Windows uses taskkill')
    assert.equal(runScriptSync('run-tests.mjs', ['--kill-grace-ms=0'], { timeout: 30_000 }).status, 2)
    const { dir, marker, holder } = writeHolderTest('runtests-regression', 'hold', ['SIGTERM'])
    const wrapperCode = `const m = await import(${JSON.stringify(spawnCheckedHref)}); process.exit(await m.runManagedCommand({ cmd: process.execPath, args: [${JSON.stringify(path.join(scriptsDir, 'run-tests.mjs'))}, '--kill-grace-ms=400', ${JSON.stringify(holder)}], label: 't-runtests' }, { cwd: ${JSON.stringify(repoRoot)}, env: { ...process.env } }))`
    const { child: wrapper, getStderr } = spawnWithStderr(['--input-type=module', '-e', wrapperCode], repoRoot)
    try {
      const grandchildPid = await waitForPidMarker(marker, 30_000)
      assert.ok(grandchildPid !== null, getStderr())
      wrapper.kill('SIGTERM')
      const exitCode = await new Promise<number | null>((r) => wrapper.on('exit', (c, s) => r(c ?? (s === 'SIGTERM' ? 143 : -1))))
      assert.ok(exitCode === 143 && getStderr().includes('owned test process group drained'), getStderr())
      assert.ok(await waitPidGone(grandchildPid, 15_000))
    } finally { await terminateIfRunning(wrapper, 'SIGTERM'); rmSync(dir, { recursive: true, force: true }) }
  })

  test('process discipline: parent-death watchdog kills detached test process group when run-tests.mjs is killed with SIGKILL', async (t) => {
    if (process.platform === 'win32') t.skip('POSIX parent-death watchdog and process group signal semantics; Windows unsupported')
    const { dir, marker, holder } = writeHolderTest('runtests-sigkill', 'hold-sigkill', ['SIGTERM', 'SIGINT'])
    const { child: runner, getStderr } = spawnWithStderr([path.join(scriptsDir, 'run-tests.mjs'), holder], repoRoot, { ...process.env })
    try {
      const grandchildPid = await waitForPidMarker(marker, 30_000)
      assert.ok(grandchildPid !== null && pidAlive(grandchildPid), getStderr())
      runner.kill('SIGKILL')
      assert.equal(await new Promise<string | null>((r) => runner.on('exit', (_c, s) => r(s))), 'SIGKILL')
      assert.ok(await waitPidGone(grandchildPid, 10_000))
    } finally { await terminateIfRunning(runner, 'SIGKILL'); rmSync(dir, { recursive: true, force: true }) }
  })
})

// ---------------------------------------------------------------- CSS & TSX UI hygiene gates (@helmx/plugin-build)

const cssPairs = (vs: ReturnType<typeof scanPluginCssUiHygiene>) => vs.map((v) => [v.line, v.rule, v.message.slice(v.message.lastIndexOf(': ') + 2)] as const)
const tsxPairs = (vs: ReturnType<typeof scanPluginTsxUiHygiene>) => vs.map((v) => [v.line, v.rule] as const)

test('css-hygiene: scanPluginCssUiHygiene reports every ungated :hover rule with exact line numbers, mixed selector lists counted once, comma-OR media lists and `not` branches never gate', () => {
  const violations = scanPluginCssUiHygiene('sample.css', `/* 1: comment mentioning :hover */
.a:hover { color: red; }
@media (max-width: 680px) { .m:hover { color: blue; } }
@container card (min-width: 100px) { .c:hover { color: green; } }
@supports (display: grid) { .s:hover { color: teal; } }
@media (any-hover: hover) { .any:hover { color: pink; } }
.outer:has(.inner:hover) { color: orange; }
.b:hover,
.c:focus-visible { color: purple; }
@media (max-width: 680px), (hover: none) and (pointer: coarse) { .a:hover { color: red; } }
@media (max-width: 680px), (hover: hover) { .b:hover { color: red; } }
@media not all and (hover: hover) { .c:hover { color: red; } }
@media (hover: hover), (hover: none) { .e:hover { color: red; } }`)
  assert.deepEqual(cssPairs(violations), [
    [2, 'hover-media-gate', '.a:hover'], [3, 'hover-media-gate', '.m:hover'], [4, 'hover-media-gate', '.c:hover'],
    [5, 'hover-media-gate', '.s:hover'], [6, 'hover-media-gate', '.any:hover'], [7, 'hover-media-gate', '.outer:has(.inner:hover)'],
    [8, 'hover-media-gate', '.b:hover, .c:focus-visible'], [10, 'hover-media-gate', '.a:hover'],
    [11, 'hover-media-gate', '.b:hover'], [12, 'hover-media-gate', '.c:hover'], [13, 'hover-media-gate', '.e:hover'],
  ])
})

test('css-hygiene: rules gated by (hover: hover)/(hover: none) in every OR branch, :not(:hover), comments, string literals and @keyframes frames are not reported', () => {
  assert.deepEqual(scanPluginCssUiHygiene('clean.css', `@media (hover: hover) { .g1:hover { color: red; } }
@media (max-width: 680px) and (hover: hover) { .g2:hover { color: blue; } }
@media (hover: hover) and (pointer: fine), (hover: hover) and (min-width: 1200px) { .g5:hover { color: navy; } }
@media screen and (hover: none), (hover: none) and (pointer: coarse) { .g6:hover { background: transparent; } }
@layer base { @media ( hover : hover ) { .g4:hover { color: green; } } }
@media (hover: none) { .g3:hover { background: transparent; } }
.x:not(:hover) { color: gray; } /* .commented:hover { color: black; } */ .y::after { content: ':hover'; } .z[data-x="a:hover"] { color: olive; }
@keyframes pulse { 0% { opacity: 0.4; } .k:hover { color: red; } }`), [])
})

test('css-hygiene: collectSourceCssFiles returns only packages/<pkg>/src/**/*.css, sorted, and tolerates a missing root', (t) => {
  const root = makeDir(t, 'helmx-css-hygiene-')
  writeTree(root, { 'packages/web/src/a.css': '', 'packages/web/src/deep/b.css': '', 'packages/web/dist/x.css': '', 'packages/web/test/fixtures/x.css': '', 'packages/ui/src/tokens.css': '', 'packages/ui/src/primitives/Button.css': '', 'packages/plugins/src/client/styles.css': '', 'packages/kernel/package.json': '{}', 'packages/not-a-dir.css': '', 'docs/x.css': '' })
  assert.deepEqual(collectSourceCssFiles(root), ['packages/plugins/src/client/styles.css', 'packages/ui/src/primitives/Button.css', 'packages/ui/src/tokens.css', 'packages/web/src/a.css', 'packages/web/src/deep/b.css'])
  assert.deepEqual(collectSourceCssFiles(path.join(root, 'missing')), [])
})

test('ui-hygiene: reports native <select>, <input type="search">, UI Emoji in JSX/strings, and raw .btn/.input on intrinsic tags', () => {
  const violations = scanPluginTsxUiHygiene('sample.tsx', `import { Button, CopyButton, Select } from '@helmx/ui'
export function BadView({ active, kind, variant }: { active: boolean; kind: string; variant: string }) {
  const greeting = 'Launch 🚀 now'
  const status = \`Done ✅ \${kind}\`
  return (<div className="input">
    <select value={kind}><option value="a">A</option></select>
    <input type="search" />
    <input type={'SEARCH'} />
    <input type={active ? 'search' : 'text'} />
    <input type="text" className="input input-sm" />
    <button type="button" className="btn btn-ghost btn-icon-xs">X</button>
    <button type="button" className={\`btn-\${variant}\`}>Y</button>
    <a className={active ? 'btn-inline' : 'link'} href="#x">Link</a>
    <span>Hello 🔥 world</span>
    <p title="Warning ⚠️">text</p>
    <CopyButton className="btn btn-ghost" text="ok" /><Select value="a" options={[{ value: 'a', label: 'A' }]} onChange={() => {}} />
  </div>)
}`)
  assert.deepEqual(tsxPairs(violations), [
    [3, 'no-ui-emoji'], [4, 'no-ui-emoji'], [5, 'no-raw-control-class'], [6, 'no-native-select'],
    [7, 'no-search-input'], [8, 'no-search-input'], [9, 'no-search-input'],
    [10, 'no-raw-control-class'], [11, 'no-raw-control-class'], [12, 'no-raw-control-class'], [13, 'no-raw-control-class'],
    [14, 'no-ui-emoji'], [15, 'no-ui-emoji'],
  ])
})

test('ui-hygiene: clean SDK components, comments with Emoji, typography glyphs, hyphenated domain classes, and ternary conditions produce zero violations', () => {
  assert.deepEqual(scanPluginTsxUiHygiene('clean.tsx', `// Emoji 🚀 ✅ 🔥 <select> type="search"
/* Block 🎉 <button className="btn"> */
import { Button, CopyButton, SearchBox, Select } from '@helmx/ui'
const EMOJI_STRIP = /[\\u{1F000}-\\u{1FAFF}]/u
export function CleanView({ kind, prefix, mode }: { kind: string; prefix: string; mode: string }) {
  const hint = 'localhost:3000 → 127.0.0.1:8080 • ⌘K — ✓ ✕ × …'
  return (<div className={kind === 'input' ? 'field-row' : 'output-row'}>
    {/* JSX comment 🚀 <select> */}<p>Don&apos;t use native controls: {hint}</p><p>Visit https://example.com/docs</p>
    <CopyButton className="btn btn-ghost btn-sm" text={hint} /><Button variant="danger" size="sm" className="custom-danger-action">Delete</Button>
    <SearchBox variant="toolbar" size="sm" value="" onChange={() => {}} /><Select value={kind} options={[{ value: 'a', label: 'A' }]} onChange={() => {}} />
    <button type="button" className="chg-compact-slot-btn">Domain</button><button type="button" className={\`\${prefix}-btn\`}>Prefixed</button>
    <input /* never type="search" */ type={mode === 'search' ? 'text' : 'password'} className="sidebar-search-input" /><span>{String(EMOJI_STRIP.test('ok'))}</span>
  </div>)
}`), [])
})

test('ui-hygiene: reports legacy container/modal/tab/kbd classes on intrinsic tags while allowing React components, hyphenated classes, and prefixed/suffixed templates', () => {
  const bad = scanPluginTsxUiHygiene('legacy-bad.tsx', `import { Card, ModalDialog, TabsList, TabsTrigger } from '@helmx/ui'
export function LegacyBad({ active }: { active: boolean }) {
  return (<div className="section-flat">
    <div className="form-grid" /><div className="kv-list trace-kv" />
    <div className="tabs-bar"><button type="button" className={\`tab-btn\${active ? ' tab-btn-active' : ''}\`}>Tab</button></div>
    <div className="modal-header custom-header" /><div className="modal-footer" /><div className="modal-backdrop custom-backdrop" />
    <div className="modal modal-confirm" /><h2 className="modal-title">Title</h2><div className="modal-body" /><div className="modal modal-fullscreen" />
    <div className="dropdown-panel" /><kbd className="kbd-hint">Esc</kbd>
    <div className="card jr-accordion" /><div className={\`card\${active ? ' is-selected' : ''}\`} /><div className={\`\${active ? 'card ' : ''}extra\`} />
    <Card className="card">Ok</Card><TabsList className="tabs-bar"><TabsTrigger value="a" className="tab-btn">Ok</TabsTrigger></TabsList>
    <ModalDialog open={false} onClose={() => {}} title="Ok" className="modal-header">Body</ModalDialog>
  </div>)
}`)
  assert.deepEqual(tsxPairs(bad), [3, 4, 4, 5, 5, 6, 6, 6, 7, 7, 7, 7, 8, 8, 9, 9, 9].map((line) => [line, 'no-raw-control-class']))

  assert.deepEqual(scanPluginTsxUiHygiene('legacy-clean.tsx', `import { Card, Kbd, ModalDialog, Tabs, TabsList, TabsTrigger } from '@helmx/ui'
export function LegacyClean({ active, variant, suffix }: { active: boolean; variant: string; suffix: string }) {
  return (<div className="overview-card">
    <div className="plan-draft-card hub-update-card" /><div className="section-flat-title form-grid-value" />
    <div className="mermaid-modal-header custom-modal-footer" /><div className="preview-modal-body mermaid-modal-actions hub-changelog-modal" />
    <div className="popover-kbd-hint my-dropdown-panel my-tabs-bar my-kv-list" /><button type="button" className="my-tab-btn tab-btn-active">Scoped</button>
    <div className={\`overview-\${active ? 'card' : 'row'}\`} /><div className={\`\${active ? 'card' : 'row'}-item\`} /><div className={\`card-\${variant}\`} /><div className={\`card\${suffix}\`} />
    <div className={variant === 'card' ? 'domain-row' : 'other-row'} /><Card className="card">SDK Card</Card>
    <Tabs value="a" variant="underline"><TabsList className="tabs-bar"><TabsTrigger value="a" className="tab-btn">Tab</TabsTrigger></TabsList></Tabs>
    <ModalDialog open={false} onClose={() => {}} title="Title" className="modal-backdrop modal modal-fullscreen"><Kbd className="kbd-hint">Esc</Kbd></ModalDialog>
  </div>)
}`), [])
})

test('css-hygiene: scanPluginCssUiHygiene rejects :focus-visible erasing both outline & box-shadow without focus ring/border or delegation, while allowing explicit rings, borders, :not(:focus-visible), :has() delegation, and ::after focus bars', () => {
  const bad = scanPluginCssUiHygiene('focus-bad.css', `/* 1 */
.bad-both:focus-visible { outline: none; box-shadow: none; }
.bad-zero:focus-visible { outline: 0; background: var(--bg-hover); box-shadow: none !important; }
.bad-has-no-ring:focus-visible { outline: none; box-shadow: none; }
.parent:has(.bad-has-no-ring:focus-visible) { background: var(--bg-hover); }
.bad-partial-a:focus-visible,
.bad-partial-b:focus-visible { outline: none; box-shadow: none; }
.wrap:has(.bad-partial-a:focus-visible) { box-shadow: 0 0 0 1px var(--border-focus); }`)
  assert.deepEqual(cssPairs(bad), [
    [2, 'focus-ring-erasure', '.bad-both:focus-visible'], [3, 'focus-ring-erasure', '.bad-zero:focus-visible'],
    [4, 'focus-ring-erasure', '.bad-has-no-ring:focus-visible'], [6, 'focus-ring-erasure', '.bad-partial-a:focus-visible, .bad-partial-b:focus-visible'],
  ])

  assert.deepEqual(scanPluginCssUiHygiene('focus-clean.css', `.ok-shadow:focus-visible { outline: none; box-shadow: 0 0 0 1px var(--border-focus); }
.ok-border:focus-visible { outline: none; box-shadow: none; border-color: var(--border-focus); }
.ok-border-shorthand:focus-visible { outline: 0; box-shadow: none; border: 1px solid var(--accent); }
.ok-outline-only:focus-visible { outline: none; } .ok-not-focus-visible:focus:not(:focus-visible) { outline: none; box-shadow: none; }
.row:has(.row-btn:focus-visible) { box-shadow: inset 0 0 0 1px var(--border-focus); } .row-btn:focus-visible { outline: none; box-shadow: none; }
.resizer:focus-visible { outline: none; box-shadow: none; } .resizer:focus-visible::after { opacity: 1; background: var(--accent); }
@keyframes spin { from { outline: none; box-shadow: none; } to { opacity: 1; } }`), [])
})

test('ui-hygiene: keyboard hygiene rules enforce no-positive-tabindex, no-nested-interactive, no-unconditional-keydown-stop, and no-raw-global-keydown-in-plugin', () => {
  const badPlugin = scanPluginTsxUiHygiene('packages/plugins/src/demo/client/index.tsx', `import { Button, IconButton } from '@helmx/ui'
export function BadKeyboard({ active }: { active: boolean }) {
  window.addEventListener('keydown', () => {})
  document.addEventListener("keyup", () => {})
  globalThis.window?.addEventListener(\`keydown\`, () => {})
  // helmx-hygiene-allow(no-raw-global-keydown-in-plugin):
  window.addEventListener('keydown', () => {})
  return (<div tabIndex={1} onKeyDown={(e) => e.stopPropagation()}>
    <span tabIndex="2" onKeyDown={(e) => { e.stopPropagation() }} />
    <div tabIndex={active ? 3 : -1} onKeyDown={function (e) { e.preventDefault(); e.stopImmediatePropagation() }} />
    <button type="button"><span><a href="#x">Nested link</a></span><Button>Nested button</Button></button>
    <a href="#y"><IconButton icon="x" label="Close" /></a>
  </div>)
}`)
  assert.deepEqual(tsxPairs(badPlugin), [
    [3, 'no-raw-global-keydown-in-plugin'], [4, 'no-raw-global-keydown-in-plugin'], [5, 'no-raw-global-keydown-in-plugin'], [7, 'no-raw-global-keydown-in-plugin'],
    [8, 'no-positive-tabindex'], [8, 'no-unconditional-keydown-stop'], [9, 'no-positive-tabindex'], [9, 'no-unconditional-keydown-stop'],
    [10, 'no-positive-tabindex'], [10, 'no-unconditional-keydown-stop'], [11, 'no-nested-interactive'], [11, 'no-nested-interactive'], [12, 'no-nested-interactive'],
  ])

  assert.deepEqual(scanPluginTsxUiHygiene('packages/plugins/src/demo/client/clean.tsx', `import { Button, IconButton, Screen } from '@helmx/ui'
export function CleanKeyboard({ active, refEl }: { active: boolean; refEl: HTMLElement | null }) {
  refEl?.addEventListener('keydown', () => {}); window.addEventListener('resize', () => {}); window.removeEventListener('keydown', () => {})
  // helmx-hygiene-allow(no-raw-global-keydown-in-plugin): capture-phase macro chord recorder
  window.addEventListener('keydown', () => {}, true)
  return (<Screen title="Ok" actions={<Button>Sibling action</Button>}>
    <div tabIndex={active ? 0 : -1} onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation() }}>
      <div tabIndex={0} onKeyDown={(e) => { if (e.key === 'Escape') return; e.stopPropagation() }} />
      <div tabIndex={-1} onKeyDown={(e) => { e.key === 'Enter' && e.stopPropagation() }} />
      <Button onClick={() => {}} tooltip={<a href="#help">Help</a>}>Open</Button><IconButton icon="x" label="Close" />
    </div>
  </Screen>)
}`), [])

  assert.deepEqual(scanPluginTsxUiHygiene('packages/web/src/shell/global-keys.tsx', `export function HostShell() { window.addEventListener('keydown', () => {}); document.addEventListener('keyup', () => {}); return <div tabIndex={0} /> }`), [])
})

test('ui-hygiene: collectSourceUiFiles returns only packages/web/src/**/*.tsx and packages/plugins/src/*/client/**/*.tsx, sorted', (t) => {
  const root = makeDir(t, 'helmx-ui-hygiene-')
  writeTree(root, {
    'packages/web/src/App.tsx': '', 'packages/web/src/ui/Panel.tsx': '', 'packages/web/src/model.ts': '', 'packages/web/test/App.test.tsx': '',
    'packages/web/dist/App.tsx': '', 'packages/ui/src/primitives/Button.tsx': '', 'packages/plugin-client/src/ui/ModelPicker.tsx': '',
    'packages/plugins/src/tiers/client/manager.tsx': '', 'packages/plugins/src/tiers/client/sub/Row.tsx': '',
    'packages/plugins/src/tiers/client/models.ts': '', 'packages/plugins/src/tiers/index.ts': '', 'packages/plugins/test/tiers.test.tsx': '',
  })
  assert.deepEqual(collectSourceUiFiles(root), ['packages/plugins/src/tiers/client/manager.tsx', 'packages/plugins/src/tiers/client/sub/Row.tsx', 'packages/web/src/App.tsx', 'packages/web/src/ui/Panel.tsx'])
  assert.deepEqual(collectSourceUiFiles(path.join(root, 'missing')), [])
})

// ---------------------------------------------------------------- unsafe-dom-assert & safe-test-assert

test('hygiene: unsafe-dom-assert catches DOM node assertions while allowing text/ordinary body/ok/notEqual null', () => {
  assert.deepEqual(rulesOf(`import { test } from 'vitest'; import assert from 'node:assert/strict'; import { strictEqual } from 'node:assert'
test('bad', () => { assert.equal(document.querySelector('.a'), null); strictEqual(document.getElementById('x'), null); const el = document.querySelector('.b'); assert.equal(el, null); assert.notStrictEqual(document.activeElement, el); assert.deepEqual(document.body, null) })`), repeatRule('unsafe-dom-assert', 5))

  assert.deepEqual(rulesOf(`import { test } from 'vitest'; import assert from 'node:assert/strict'
test('clean', () => { const el = document.querySelector('.a'); assert.equal(el?.textContent, 'ok'); assert.equal(el?.innerHTML, '<span>ok</span>'); assert.equal(el?.getAttribute('role'), 'dialog'); assert.equal(document.querySelectorAll('.item').length, 2); assert.equal(hit.body, 'payload'); assert.equal(req.body, 'raw'); assert.equal(draft.body, 'draft'); assert.ok(el === null); assert.notEqual(el, null); assert.notStrictEqual(document.activeElement, null) })`), [])
})

test('safe-test-assert: throws summary AssertionError in <500ms for assert.equal(el, null) and assert.deepEqual([el], []) on cyclic __reactFiber$ DOM nodes', async () => {
  await import(pathToFileURL(path.join(scriptsDir, 'lib', 'safe-test-assert.mjs')).href)
  const { equal, deepEqual } = await import('node:assert/strict')
  const el = makeCyclicDomEl('card')
  const tag = '[DOM <div#card.box.active>]'
  const t0 = performance.now()
  for (const fn of [() => assert.equal(el, null), () => equal(el, null)]) {
    assert.throws(fn, (err: unknown) => err instanceof assert.AssertionError && err.message.includes(tag))
  }
  assert.throws(() => assert.deepEqual([el], []), (err: unknown) => {
    assert.ok(err instanceof assert.AssertionError && err.message.includes(tag))
    assert.deepEqual(err.actual, [tag])
    return true
  })
  assert.throws(() => deepEqual([el], []), (err: unknown) => err instanceof assert.AssertionError && err.message.includes(tag))
  assert.ok(performance.now() - t0 < 500)
  assert.throws(() => assert.deepEqual({ alpha: 1 }, { alpha: 2 }), (err: unknown) => err instanceof assert.AssertionError && err.message.includes('alpha'))
})
