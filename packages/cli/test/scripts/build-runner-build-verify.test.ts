/** Unit tests for scripts/build.mjs, scripts/typecheck.mjs, scripts/verify.mjs, and scripts/lib/test-cas.mjs. */
import { useTempDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test, vi } from 'vitest'
import { BuildArgError, buildUsageText, computeBackendTscFingerprint, parseBuildArgs, planBuildStages, prepareBuildDist, runBuildPlan } from '../../../../scripts/build.mjs'
import { EARLY_TYPECHECK_TARGETS, POST_TSC_TYPECHECK_TARGETS, parseTypecheckArgs, runParallelTypecheck, TYPECHECK_TARGETS, TypecheckArgError, type TypecheckTargetResult } from '../../../../scripts/typecheck.mjs'
import { VerifyArgError, parseVerifyArgs, planVerifyStages, verifyUsageText } from '../../../../scripts/verify.mjs'
import { forwardTestDependencyClosure, pendingTestFiles, planTestCasRun, recordTestCasPass, REPO_GUARDS_UNIT_ID, REPO_WIDE_GUARD_FILES } from '../../../../scripts/lib/test-cas.mjs'
import { classifyChange, computeAffectedPackages, FULL_TIER_TRIGGERS, loadWorkspacePackages } from '../../../../scripts/lib/workspace-meta.mjs'
import { localTestFilter } from '../../../../scripts/lib/verify-scope.mjs'
import { repoRoot, runScriptSync, writeTree } from './helpers.js'

const modulesFile = 'node_modules/.modules.yaml'
const installManifest = (prunedAt: string, nodeLinker = 'isolated') => JSON.stringify({ nodeLinker, prunedAt, layoutVersion: 5 })

const ALL_CLEAN_PKGS = ['protocol', 'env-io', 'envfabric', 'platform', 'node', 'plugin-build', 'kernel', 'hub-http', 'plugins', 'hub', 'cli']

test('scripts/build.mjs: parseBuildArgs & planBuildStages cover full, --skip-payload, --for-typecheck, --unit-deps, --force, and CLI exit 2', () => {
  assert.deepEqual(parseBuildArgs([], {}), { mode: 'full', force: false, quiet: false })
  assert.deepEqual(parseBuildArgs(['--', '--skip-payload', '-f', '-q'], {}), { mode: 'skip-payload', force: true, quiet: true })
  assert.deepEqual(parseBuildArgs([], { HELMX_CLEAN_DIST: '1' }), { mode: 'full', force: true, quiet: false })
  for (const bad of [['--skip-payload', '--unit-deps'], ['--bogus']]) assert.throws(() => parseBuildArgs(bad, {}), BuildArgError)

  const plan = (mode: 'full' | 'skip-payload' | 'for-typecheck' | 'unit-deps', force?: boolean) =>
    planBuildStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', mode, ...(force ? { force } : {}) })

  const fullPlan = plan('full', true)
  assert.deepEqual(fullPlan.cleanPackages, ALL_CLEAN_PKGS)
  assert.deepEqual(fullPlan.tscCommand.args, ['/tsc.js', '-b', 'tsconfig.build.json', '--force'])
  assert.ok(fullPlan.webCommand?.args.includes('--force') && fullPlan.payloadCommand?.args.includes('--force'))
  assert.deepEqual(fullPlan.postTscCommands.map((c) => c.label), ['copy-core-skill-assets', 'copy-plugin-clients', 'generate-sdk-types'])

  const skipPlan = plan('skip-payload')
  assert.ok(skipPlan.payloadCommand === null && skipPlan.webCommand !== null)
  assert.deepEqual(skipPlan.postTscCommands.map((c) => c.label), ['copy-core-skill-assets', 'copy-plugin-clients', 'generate-sdk-types'])

  const tcPlan = plan('for-typecheck')
  assert.deepEqual(tcPlan.cleanPackages, ALL_CLEAN_PKGS.slice(0, -1))
  assert.equal(tcPlan.cleanPackages.includes('cli'), false)
  assert.deepEqual(tcPlan.tscCommand.args, ['/tsc.js', '-b', 'packages/hub', 'packages/node'])
  assert.deepEqual([tcPlan.webCommand, tcPlan.postTscCommands.length, tcPlan.payloadCommand], [null, 2, null])

  const unitPlan = plan('unit-deps')
  assert.deepEqual(unitPlan.cleanPackages, ['protocol', 'env-io', 'envfabric', 'platform', 'plugin-build', 'kernel', 'hub-http'])
  assert.deepEqual(unitPlan.tscCommand.args, ['/tsc.js', '-b', 'packages/platform', 'packages/plugin-build', 'packages/hub-http'])
  assert.deepEqual([unitPlan.webCommand, unitPlan.postTscCommands.map((c) => c.label), unitPlan.payloadCommand], [null, ['copy-core-skill-assets'], null])

  const cliErr = runScriptSync('build.mjs', ['--unknown-flag'])
  assert.equal(cliErr.status, 2)
  assert.ok(cliErr.stderr.includes('Unknown argument') && buildUsageText().includes('--for-typecheck'))
})

test.for(['success', 'tsc', 'generate', 'typecheck', 'tests'] as const)('build dependency failures and exit codes: %s', async (failure, t) => {
  const root = useTempDir(t, 'helmx-build-plan-')
  const steps = () => readdirSync(root)
  const mark = (label: string) => writeFileSync(path.join(root, label), '')
  const command = (label: string, ...deps: string[]) => ({
    cmd: process.execPath, label,
    args: ['-e', `
      const fs = require('node:fs')
      const [, name, code, ...deps] = process.argv
      if (!deps.every(file => fs.existsSync(file))) process.exit(99)
      fs.writeFileSync(name, '')
      process.exit(Number(code))
    `, label, failure === label ? '17' : '0', ...deps],
  })
  const code = await runBuildPlan({
    mode: 'full', cleanPackages: [], force: true,
    webCommand: command('web'), tscCommand: command('tsc'),
    postTscCommands: [command('generate', 'tsc'), command('sdk', 'tsc')],
    payloadCommand: command('payload', 'web', 'generate', 'sdk'),
  }, { repoRoot: root }, {
    timings: {}, lint: command('lint'), hygiene: command('hygiene'),
    async typecheck(early) {
      if (!early) assert.ok(steps().includes('tsc'))
      mark(early ? 'early' : 'late')
      return !early && failure === 'typecheck' ? 23 : 0
    },
    async tests() {
      assert.deepEqual(steps().sort(), ['early', 'generate', 'hygiene', 'late', 'lint', 'payload', 'sdk', 'tsc', 'web'])
      mark('tests')
      return failure === 'tests' ? 31 : 0
    },
  })
  const expected = { success: 0, tsc: 17, generate: 17, typecheck: 23, tests: 31 }[failure]
  assert.equal(code, expected)
  assert.equal(steps().includes('tests'), failure === 'success' || failure === 'tests')
  if (failure === 'tsc' || failure === 'generate') assert.ok(!steps().includes('payload'))
  if (failure === 'tsc') assert.ok(!steps().some(name => ['generate', 'sdk', 'late'].includes(name)))
})

test('HIG Markdown is a kernel build input and unchanged generation preserves the incremental timestamp', (t) => {
  const root = useTempDir(t, 'helmx-hig-build-')
  const skill = '.helmx/skills/helmx-ui/SKILL.md'
  const patterns = '.helmx/skills/helmx-ui/references/patterns.md'
  const generated = 'packages/kernel/src/runtime/core-skills/assets/plugin-dev/references/ui-hig.md'
  const generatedPatterns = 'packages/kernel/src/runtime/core-skills/assets/plugin-dev/references/ui-patterns.md'
  const body = '# Guidelines\r\nUse `label` and ${value} here.\r\n'
  writeTree(root, {
    [skill]: `---\r\nname: helmx-ui\r\n---\r\n\r\n${body}`,
    [patterns]: '# Patterns\n',
    'packages/kernel/src/runtime/core-skills/index.ts': 'export {}\n',
  })
  for (const source of [skill, patterns]) assert.deepEqual(classifyChange(source), { pkg: 'kernel', kind: 'source' })
  const plan = { mode: 'unit-deps' as const, cleanPackages: ['kernel'], force: false }
  const build = () => {
    prepareBuildDist(root, plan)
    return computeBackendTscFingerprint(root, plan)
  }
  const first = build()
  const generatedPath = path.join(root, generated)
  assert.equal(readFileSync(generatedPath, 'utf8'), body.replace(/\r\n/g, '\n'))
  assert.equal(readFileSync(path.join(root, generatedPatterns), 'utf8'), '# Patterns\n')
  utimesSync(generatedPath, 1, 1)
  assert.equal(build(), first)
  assert.equal(statSync(generatedPath).mtimeMs, 1000)

  writeFileSync(path.join(root, patterns), '# New patterns\n')
  assert.notEqual(build(), first)
  assert.equal(readFileSync(path.join(root, generatedPatterns), 'utf8'), '# New patterns\n')
})

test('scripts/typecheck.mjs & scripts/verify.mjs: TYPECHECK_TARGETS, parseVerifyArgs, planVerifyStages, and CLI exit 2', () => {
  assert.deepEqual(TYPECHECK_TARGETS.map((t) => t.project), [
    'tsconfig.check.json', 'packages/web/tsconfig.test.json', 'packages/plugins/tsconfig.client.json',
    'packages/web/tsconfig.json', 'packages/ui/tsconfig.test.json', 'packages/plugin-client/tsconfig.test.json',
    'packages/ui/tsconfig.json', 'tsconfig.scripts.json',
  ])
  assert.deepEqual(EARLY_TYPECHECK_TARGETS.map((t) => t.project), ['packages/web/tsconfig.json'])
  const earlySet = new Set(EARLY_TYPECHECK_TARGETS.map((t) => t.project))
  const postSet = new Set(POST_TSC_TYPECHECK_TARGETS.map((t) => t.project))
  for (const p of earlySet) assert.equal(postSet.has(p), false)
  assert.deepEqual([...earlySet, ...postSet].sort(), TYPECHECK_TARGETS.map((t) => t.project).sort())

  for (const trigger of ['tsconfig.scripts.json', 'scripts/typecheck/package.json', 'vitest.config.ts', 'scripts/vitest-setup.mjs', 'scripts/vitest-dom-setup.mjs', 'packages/plugin-build/src/plugin-ui-hygiene.ts']) {
    assert.ok(FULL_TIER_TRIGGERS.has(trigger), trigger)
  }

  const scriptsTsconfig = JSON.parse(readFileSync(path.join(repoRoot, 'tsconfig.scripts.json'), 'utf8')) as {
    compilerOptions?: Record<string, unknown>; include?: string[]
  }
  for (const k of ['allowJs', 'checkJs', 'noEmit', 'allowImportingTsExtensions']) assert.equal(scriptsTsconfig.compilerOptions?.[k], true)
  assert.ok(scriptsTsconfig.include?.includes('scripts/*.mjs') && scriptsTsconfig.include?.includes('scripts/lib/*.mjs'))

  assert.deepEqual(parseVerifyArgs([], {}), { force: false, skipTests: false, quiet: false })
  assert.deepEqual(parseVerifyArgs(['--', '-f', '--skip-tests', '-q'], {}), { force: true, skipTests: true, quiet: true })
  assert.deepEqual(parseVerifyArgs([], { HELMX_CLEAN_DIST: '1' }), { force: true, skipTests: false, quiet: false })
  assert.throws(() => parseVerifyArgs(['--bogus'], {}), VerifyArgError)

  const fullVerify = planVerifyStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', oxlintBin: '/oxlint', force: true })
  assert.deepEqual([fullVerify.buildPlan.mode, fullVerify.buildPlan.force], ['full', true])
  assert.deepEqual(fullVerify.lintCommand.args, ['/oxlint'])
  assert.deepEqual(fullVerify.hygieneCommand.args, [path.join(repoRoot, 'scripts', 'check-test-hygiene.mjs')])
  assert.deepEqual(fullVerify.testsCommand?.args, [path.join(repoRoot, 'scripts', 'test-suites.mjs'), 'all', '--use-dist'])
  assert.equal(planVerifyStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', oxlintBin: '/oxlint', skipTests: true }).testsCommand, null)

  const cliErr = runScriptSync('verify.mjs', ['--unknown-flag'])
  assert.equal(cliErr.status, 2)
  assert.ok(cliErr.stderr.includes('Unknown argument') && verifyUsageText().includes('--skip-tests'))
})

function typecheckInfo(dir: string, name: string) {
  const cache = path.join(dir, '.cache')
  const subdir = readdirSync(cache, { withFileTypes: true }).find((e) => e.isDirectory())
  assert.ok(subdir)
  return path.join(cache, subdir.name, name)
}

test('scripts/typecheck.mjs: content SHA-256 fingerprint cache skips clean reruns, invalidates on edits/adds/errors, and honors force', async (t) => {
  for (const [args, force] of [[[], false], [['--', '--force'], true], [['-f'], true]] as const) assert.deepEqual(parseTypecheckArgs([...args]), { force })
  assert.throws(() => parseTypecheckArgs(['--bogus']), TypecheckArgError)

  const dir = useTempDir(t, 'helmx-tc-fp-')
  const cacheRel = path.join('.cache', 'typecheck-fingerprints.json')
  const target = { label: 'fixture', project: 'tsconfig.json' }
  const fakeTscBin = path.join(dir, 'fake-tsc.mjs')
  writeTree(dir, {
    'package.json': '{"type":"module"}\n',
    [modulesFile]: installManifest('yesterday'),
    'fake-tsc.mjs': [
      "import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'; import path from 'node:path';",
      'const extra = path.join(process.cwd(), "src", "extra.ts");',
      'const info = process.argv[process.argv.indexOf("--tsBuildInfoFile") + 1];',
      'if (existsSync(info)) writeFileSync("seeded", readFileSync(info));',
      'if (existsSync("no-write")) process.exit(0);',
      'if (existsSync(extra) && readFileSync(extra, "utf8").includes("oops")) { console.error("src/extra.ts(1,14): error TS2322: Type string is not assignable to type number."); process.exit(1); }',
      'mkdirSync(path.dirname(info), { recursive: true });',
      'const fileNames = ["src/helper.ts", "src/index.ts", ...(existsSync(extra) ? [extra] : [])];',
      'const fileInfos = fileNames.map((f) => readFileSync(f, "utf8"));',
      'writeFileSync(info, JSON.stringify({ version: "fake", fileInfos, fileNames: fileNames.map((f) => path.resolve(f)) }));',
    ].join('\n'),
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true, incremental: true, tsBuildInfoFile: '.cache/test.tsbuildinfo' },
      include: ['src/**/*.ts'],
    }),
    'src/helper.ts': 'export const answer: number = 42;\n',
    'src/index.ts': "import { answer } from './helper.js';\nexport const total: number = answer + 1;\n",
  })

  type CacheShape = { targets: Record<string, { fingerprint: string; files: string[] } | undefined> }
  const readCache = () => JSON.parse(readFileSync(path.join(dir, cacheRel), 'utf8')) as CacheShape
  const runTc = async (opts: Partial<Parameters<typeof runParallelTypecheck>[0]> = {}) => {
    const events: TypecheckTargetResult[] = []
    const code = await runParallelTypecheck({
      repoRoot: dir, execPath: process.execPath, tscBin: fakeTscBin, targets: [target], cachePath: cacheRel, handleSignals: false,
      onTargetResult: (r) => events.push(r), ...opts,
    })
    return { code, skipped: events[0]?.skipped, count: events.length }
  }

  assert.deepEqual(await runTc(), { code: 0, skipped: false, count: 1 })
  const fp1 = readCache().targets.fixture?.fingerprint
  assert.ok(typeof fp1 === 'string' && fp1.length === 64 && readCache().targets.fixture?.files.includes('src/helper.ts'))
  writeFileSync(path.join(dir, modulesFile), installManifest('today'))
  // Warm hit proves tsc is never spawned
  assert.deepEqual(await runTc({ execPath: path.join(dir, 'never-spawned-node') }), { code: 0, skipped: true, count: 1 })

  writeFileSync(path.join(dir, modulesFile), installManifest('today', 'hoisted'))
  assert.deepEqual(await runTc(), { code: 0, skipped: false, count: 1 })

  writeFileSync(path.join(dir, 'src/helper.ts'), 'export const answer: number = 43;\n')
  assert.deepEqual(await runTc(), { code: 0, skipped: false, count: 1 })
  assert.notEqual(readCache().targets.fixture?.fingerprint, fp1)

  writeFileSync(path.join(dir, 'src/extra.ts'), 'export const extra: number = 7;\n')
  assert.deepEqual(await runTc(), { code: 0, skipped: false, count: 1 })

  writeFileSync(path.join(dir, 'src/extra.ts'), "export const extra: number = 'oops';\n")
  assert.notEqual((await runTc()).code, 0)
  assert.equal(readCache().targets.fixture, undefined)

  // Shared CAS hit after local .cache wipe + --force bypass
  writeFileSync(path.join(dir, 'src/extra.ts'), 'export const extra: number = 9;\n')
  const sharedCasDir = path.join(dir, 'shared-cas')
  assert.equal((await runTc({ casRoot: sharedCasDir })).code, 0)
  rmSync(path.join(dir, '.cache'), { recursive: true, force: true })
  assert.deepEqual(await runTc({ execPath: path.join(dir, 'never-spawned-node'), casRoot: sharedCasDir }), { code: 0, skipped: true, count: 1 })
  assert.deepEqual(await runTc({ casRoot: sharedCasDir, force: true }), { code: 0, skipped: false, count: 1 })

  // On a shared miss, tsc still runs with the previous build info and rejects invalid edits.
  const previous = readFileSync(typecheckInfo(dir, 'test.tsbuildinfo'), 'utf8')
  rmSync(path.join(dir, 'seeded'), { force: true })
  rmSync(path.join(dir, '.cache'), { recursive: true, force: true })
  writeFileSync(path.join(dir, 'src/extra.ts'), "export const extra: number = 'oops';\n")
  assert.deepEqual(await runTc({ casRoot: sharedCasDir }), { code: 1, skipped: false, count: 1 })
  assert.equal(readFileSync(path.join(dir, 'seeded'), 'utf8'), previous)

  // A new candidate outside `include` must block both local and shared seeds.
  rmSync(path.join(dir, 'seeded'))
  writeFileSync(path.join(dir, 'src/extra.ts'), 'export const extra: number = 9;\n')
  assert.equal((await runTc({ casRoot: sharedCasDir })).skipped, true)
  writeFileSync(path.join(dir, 'sibling.ts'), 'export {}')
  assert.deepEqual(await runTc({ casRoot: sharedCasDir }), { code: 0, skipped: false, count: 1 })
  assert.throws(() => readFileSync(path.join(dir, 'seeded')), { code: 'ENOENT' })

  // Exit zero without refreshing the seeded graph must not publish a new pass.
  writeTree(dir, { 'no-write': '', 'src/extra.ts': 'export const extra: number = 10;\n' })
  for (let i = 0; i < 2; i++) assert.deepEqual(await runTc({ casRoot: sharedCasDir }), { code: 0, skipped: false, count: 1 })
  rmSync(path.join(dir, 'no-write'))

  // A changed compiler can neither reuse a previous pass nor seed from its shared graph.
  const fake = readFileSync(fakeTscBin, 'utf8')
  writeTree(dir, { '.cache/test.tsbuildinfo': previous })
  writeFileSync(fakeTscBin, 'process.exit(3)')
  assert.equal((await runTc({ casRoot: sharedCasDir })).code, 3)
  assert.equal(readFileSync(path.join(dir, '.cache/test.tsbuildinfo'), 'utf8'), previous)
  writeFileSync(fakeTscBin, 'process.exit(0)')
  assert.equal((await runTc({ casRoot: sharedCasDir })).skipped, false)
  assert.equal((await runTc({ casRoot: sharedCasDir })).skipped, false)
  writeFileSync(fakeTscBin, fake)

  // Concurrent disjoint runs merge targets without clobbering
  const secondTarget = { label: 'fixture-second', project: 'tsconfig.second.json' }
  writeFileSync(path.join(dir, 'tsconfig.second.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true, incremental: true, tsBuildInfoFile: '.cache/second.tsbuildinfo' }, include: ['src/helper.ts'] }))
  const [rA, rB] = await Promise.all([runTc({ casRoot: null, force: true }), runTc({ targets: [secondTarget], casRoot: null, force: true })])
  assert.deepEqual([rA.code, rB.code], [0, 0])
  const merged = readCache()
  assert.ok(merged.targets.fixture?.fingerprint && merged.targets['fixture-second']?.fingerprint)
})

async function nativeCheck(repoRoot: string, casRoot: string) {
  const project = 'tsconfig.json'
  const events: TypecheckTargetResult[] = []
  const code = await runParallelTypecheck({
    repoRoot, casRoot, cachePath: '.cache/pass.json', targets: [{ project, label: project }], handleSignals: false,
    onTargetResult: (result) => events.push(result),
  })
  return { code, skipped: events[0]?.skipped }
}

test.for([
  { specifier: './dep.js', added: 'dep.ts' },
  { specifier: 'dep', added: 'generated/dep.ts', paths: { dep: ['./generated/dep.ts', './dep.d.ts'] } },
])('native typecheck re-resolves $specifier when $added shadows dep.d.ts locally and across worktrees', async ({ specifier, added, paths }, t) => {
  const local = useTempDir(t, 'helmx-tc-local-')
  const peer = useTempDir(t, 'helmx-tc-peer-')
  const casRoot = useTempDir(t, 'helmx-tc-shared-')
  for (const dir of [local, peer]) writeTree(dir, {
    'tsconfig.json': JSON.stringify({
      files: ['index.ts'],
      compilerOptions: { module: 'NodeNext', paths, incremental: true, tsBuildInfoFile: '.cache/project.tsbuildinfo' },
    }),
    'index.ts': `import { answer } from '${specifier}'; export const v: number = answer`,
    'dep.d.ts': 'export declare const answer: number',
  })
  assert.deepEqual(await nativeCheck(local, casRoot), { code: 0, skipped: false })
  assert.deepEqual(await nativeCheck(local, casRoot), { code: 0, skipped: true })
  assert.deepEqual(await nativeCheck(peer, casRoot), { code: 0, skipped: true })
  rmSync(path.join(peer, '.cache'), { recursive: true, force: true })
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    for (const dir of [local, peer]) {
      writeTree(dir, { [added]: "export const answer: number = 'bad'" })
      const result = await nativeCheck(dir, casRoot)
      assert.equal(result.skipped, false)
      assert.notEqual(result.code, 0)
      assert.match(errors.mock.calls.flat().join(' '), /dep\.ts.*TS2322/)
      errors.mockClear()
    }
  } finally { errors.mockRestore() }
})

test('native typecheck tracks imported declarations and matches strict workspace diagnostics', async (t) => {
  const dir = useTempDir(t, 'helmx-tc-native-')
  const project = 'tsconfig.json'
  const legacy = path.join(dir, '.cache/project.tsbuildinfo')
  const dependency = 'node_modules/example/index.d.ts'
  writeTree(dir, {
    [modulesFile]: installManifest('today'),
    [dependency]: 'export declare const answer: number',
    'base.json': JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true, checkJs: true, allowJs: true } }),
    [project]: JSON.stringify({
      extends: './base.json', files: ['index.ts', 'script.mjs'],
      compilerOptions: { target: 'ES2022', module: 'NodeNext', incremental: true, tsBuildInfoFile: '.cache/project.tsbuildinfo' },
    }),
    'index.ts': "import { answer } from 'example'; export const v: number = answer",
    'script.mjs': 'export const value = 1',
  })
  const original = 'unrelated compiler cache'
  writeTree(dir, { '.cache/project.tsbuildinfo': original })
  const run = () => nativeCheck(dir, path.join(dir, 'shared'))
  assert.deepEqual(await run(), { code: 0, skipped: false })
  const info = typecheckInfo(dir, 'project.tsbuildinfo')
  assert.match(JSON.parse(readFileSync(info, 'utf8')).version, /^7\./)
  assert.equal(readFileSync(legacy, 'utf8'), original)
  assert.deepEqual(await run(), { code: 0, skipped: true })
  writeFileSync(path.join(dir, 'node_modules/example/package.json'), JSON.stringify({ types: 'index.d.ts' }))
  assert.deepEqual(await run(), { code: 0, skipped: false })
  writeFileSync(path.join(dir, dependency), 'export declare const answer: string')
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    assert.notEqual((await run()).code, 0)
    assert.match(errors.mock.calls.flat().join(' '), /TS2322/)
    errors.mockClear()
    writeFileSync(path.join(dir, 'script.mjs'), '/** @type {number} */ export const value = "bad"')
    writeFileSync(path.join(dir, 'index.ts'), 'declare const xs: string[]; export const v: string = xs[0]; export function f(x) { return x }')
    assert.notEqual((await run()).code, 0)
    assert.deepEqual(errors.mock.calls.flat().join(' ').match(/TS\d+/g)?.sort(), ['TS2322', 'TS2322', 'TS7006'])
  } finally { errors.mockRestore() }
})

test('scripts/lib/test-cas.mjs: deterministic package CAS hits, transitive invalidation, test-only isolation, repo guards, bypass flags, and cross-worktree sharing', (t) => {
  const realPlan = planTestCasRun({ repoRoot, casRoot: null, env: {} })
  assert.deepEqual(realPlan.units.find((u) => u.id === REPO_GUARDS_UNIT_ID)?.files, [...REPO_WIDE_GUARD_FILES].sort())
  const packages = loadWorkspacePackages(repoRoot)
  for (const [consumer, dependency] of [['kernel', 'hub-http'], ['hub', 'cli'], ['plugins', 'hub']] as const) {
    assert.ok(forwardTestDependencyClosure(consumer, packages).includes(dependency))
    assert.ok(computeAffectedPackages([`packages/${dependency}/src/index.ts`], packages).affected.has(consumer))
  }

  const fixtureFiles: Record<string, string> = {
    'package.json': '{"name":"fixture-monorepo","private":true}\n', 'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'vitest.config.ts': 'export default {}\n', 'scripts/verify.mjs': 'export const v = 1\n',
    'packages/core/test/sibling.test.ts': 'export {}',
    'packages/core/package.json': JSON.stringify({ name: '@helmx/core' }),
    'packages/core/src/index.ts': 'export const core = 1\n', 'packages/core/test/core.test.ts': 'export {}\n', 'packages/core/test/repo-guard.test.ts': 'export {}\n',
    'packages/app/package.json': JSON.stringify({ name: '@helmx/app', dependencies: { '@helmx/core': 'workspace:*' } }),
    'packages/app/src/index.ts': 'export const app = 1\n', 'packages/app/test/app.test.ts': 'export {}\n',
    'packages/leaf/package.json': JSON.stringify({ name: '@helmx/leaf', devDependencies: { '@helmx/app': 'workspace:*' } }),
    'packages/leaf/src/index.ts': 'export const leaf = 1\n', 'packages/leaf/test/leaf.test.ts': 'export {}\n',
  }
  const dirA = useTempDir(t, 'helmx-test-cas-a-')
  const dirB = useTempDir(t, 'helmx-test-cas-b-')
  const casRoot = useTempDir(t, 'helmx-test-cas-store-')
  const guards = ['packages/core/test/repo-guard.test.ts']
  writeTree(dirA, { ...fixtureFiles, [modulesFile]: installManifest('yesterday') })
  writeTree(dirB, { ...fixtureFiles, [modulesFile]: installManifest('today') })

  assert.deepEqual(forwardTestDependencyClosure('leaf', [
    { name: '@helmx/core', dir: 'core', workspaceDeps: [] },
    { name: '@helmx/app', dir: 'app', workspaceDeps: ['@helmx/core'] },
    { name: '@helmx/leaf', dir: 'leaf', workspaceDeps: ['@helmx/app'] },
  ]), ['app', 'core', 'leaf'])

  const plan = (opts: Partial<Parameters<typeof planTestCasRun>[0]> = {}) =>
    planTestCasRun({ repoRoot: dirA, casRoot, env: {}, repoWideGuardFiles: guards, extraDeps: {}, ...opts })
  const ids = (units: Array<{ id: string }>) => units.map((u) => u.id).sort()

  const cold = plan()
  assert.deepEqual([cold.enabled, cold.allowWrite, cold.cachedUnits.length], [true, true, 0])
  assert.deepEqual(ids(cold.missedUnits), [REPO_GUARDS_UNIT_ID, 'app', 'core', 'leaf'])
  const one = 'packages/core/test/core.test.ts'
  assert.equal(recordTestCasPass(cold, [one]), 1)
  const partial = plan({ repoRoot: dirB })
  assert.deepEqual(partial.filesToRun, cold.filesToRun.filter(file => file !== one))
  // A second worktree planned before the first pass was published.
  assert.equal(recordTestCasPass(cold, partial.filesToRun), 4)

  for (const warm of [plan(), plan({ repoRoot: dirB })]) assert.deepEqual([warm.filesToRun.length, warm.cachedUnits.length], [0, 4])

  for (const changed of [installManifest('today', 'hoisted'), 'malformed']) {
    writeFileSync(path.join(dirB, modulesFile), changed)
    assert.equal(plan({ repoRoot: dirB }).cachedUnits.length, 0)
  }

  writeTree(dirA, { 'packages/core/test/helpers/fixture.ts': 'export {}' })
  const afterHelper = plan()
  assert.deepEqual(ids(afterHelper.missedUnits), [REPO_GUARDS_UNIT_ID, 'core'])
  assert.ok(afterHelper.filesToRun.includes('packages/core/test/sibling.test.ts'))
  assert.equal(recordTestCasPass(afterHelper), 2)

  writeFileSync(path.join(dirA, 'packages/core/test/core.test.ts'), 'export const edited = true\n', 'utf8')
  const afterCoreTest = plan()
  assert.deepEqual(ids(afterCoreTest.missedUnits), ['core'])
  assert.deepEqual(afterCoreTest.filesToRun, ['packages/core/test/core.test.ts'])
  assert.equal(recordTestCasPass(afterCoreTest), 1)
  assert.deepEqual(plan().filesToRun, [])
  writeFileSync(path.join(dirA, 'packages/core/test/sibling.test.ts'), 'export const second = true')
  assert.deepEqual(plan().filesToRun, ['packages/core/test/sibling.test.ts'])
  assert.equal(recordTestCasPass(plan()), 1)

  writeFileSync(path.join(dirA, 'packages/app/src/index.ts'), 'export const app = 2\n', 'utf8')
  const afterAppSrc = plan()
  assert.deepEqual(ids(afterAppSrc.missedUnits), [REPO_GUARDS_UNIT_ID, 'app', 'leaf'])
  assert.deepEqual(ids(afterAppSrc.cachedUnits), ['core'])
  assert.equal(recordTestCasPass(afterAppSrc), 3)

  writeFileSync(path.join(dirA, 'packages/leaf/test/extra.test.ts'), 'export {}\n', 'utf8')
  const afterAdded = plan()
  assert.deepEqual(ids(afterAdded.missedUnits), [REPO_GUARDS_UNIT_ID, 'leaf'])
  assert.equal(recordTestCasPass(afterAdded), 2)

  assert.deepEqual([plan({ forceIsolate: true }).cachedUnits.length, plan({ forceIsolate: true }).missedUnits.length], [0, 4])
  writeFileSync(path.join(dirA, 'vitest.config.ts'), 'export default { changed: true }\n', 'utf8')
  const afterGlobal = plan()
  assert.deepEqual([afterGlobal.cachedUnits.length, afterGlobal.missedUnits.length], [0, 4])
  assert.equal(recordTestCasPass(afterGlobal), 4)

  writeTree(dirA, {
    'packages/payload/package.json': JSON.stringify({ name: '@helmx/payload' }),
    'packages/payload/test/payload.test.ts': 'export {}',
  })
  assert.equal(recordTestCasPass(plan()), 5)
  const smoke = plan({ env: { PAYLOAD_NPM_SMOKE: '1' } })
  assert.deepEqual(ids(smoke.missedUnits), ['payload'])
  assert.deepEqual(pendingTestFiles(smoke, smoke.filesToRun), smoke.filesToRun)
  assert.deepEqual(plan().filesToRun, [])

  for (const rel of ['Dockerfile', '.github/workflows/isolation.yml']) {
    writeTree(dirA, { [rel]: 'updated' })
    assert.deepEqual(ids(plan().missedUnits), [REPO_GUARDS_UNIT_ID])
    assert.equal(recordTestCasPass(plan()), 1)
  }

  const forced = plan({ force: true })
  assert.deepEqual([forced.enabled, forced.allowWrite, forced.missedUnits.length], [false, true, 5])
  assert.deepEqual(pendingTestFiles(forced, forced.filesToRun), forced.filesToRun)
  for (const env of [{ HELMX_TEST_CAS: '0' }, { CI: 'true' }] as NodeJS.ProcessEnv[]) {
    const disabled = plan({ env })
    assert.deepEqual([disabled.enabled, disabled.allowWrite, recordTestCasPass(disabled)], [false, false, 0])
  }
})

test('test CAS preserves exact passes across interleaved worktree subsets and rechecks the original snapshot', (t) => {
  const a = useTempDir(t, 'helmx-pass-a-')
  const b = useTempDir(t, 'helmx-pass-b-')
  const casRoot = useTempDir(t, 'helmx-pass-cache-')
  const left = 'packages/web/test/left.test.tsx'
  const right = 'packages/web/test/right.test.ts'
  const common = 'packages/web/test/common.test.ts'
  const leaf = 'packages/web/src/leaf.tsx'
  const entry = 'packages/web/src/right.ts'
  const helper = 'packages/web/test/helpers/fixture.ts'
  const external = 'packages/core/src/index.ts'
  const files = {
    'packages/web/package.json': JSON.stringify({ name: '@helmx/web', dependencies: { '@helmx/core': '*' } }),
    'packages/core/package.json': JSON.stringify({ name: '@helmx/core' }),
    [external]: 'export {}',
    [left]: `import './helpers/fixture.js'`, [helper]: `export * from '../../src/barrel.js'`,
    'packages/web/src/barrel.ts': `export * from './leaf.js'`,
    [leaf]: `import './barrel.js'; export const value = <span>A</span>`,
    [right]: `import '../src/right.js'`, [entry]: `export const value = 'A'`,
    [common]: `/* ${'x'.repeat(5000)} */ await import('../src/common.js')`, 'packages/web/src/common.ts': 'export {}',
  }
  writeTree(a, files)
  writeTree(b, { ...files, [leaf]: `export const value = <span>B</span>`, [entry]: `export const value = 'B'` })
  const plan = (repoRoot: string) => planTestCasRun({ repoRoot, casRoot, env: {} })
  const first = plan(a)
  const second = plan(b)
  assert.equal(recordTestCasPass(first, [left, common]), 1)
  assert.deepEqual(pendingTestFiles(second, [right, common, left]), [right, left])
  assert.equal(recordTestCasPass(second, [right]), 1)
  assert.deepEqual(plan(a).filesToRun, [right])
  assert.deepEqual(plan(b).filesToRun, [left])
  assert.equal(recordTestCasPass(second, [left]), 1)
  assert.deepEqual(plan(a).filesToRun, [right])
  assert.deepEqual(plan(b).filesToRun, [])

  writeTree(a, { [entry]: `export const value = 'B'` })
  assert.deepEqual(plan(a).filesToRun, [])
  assert.deepEqual(pendingTestFiles(first, [right, left, 'unknown']), [right, 'unknown'])
  assert.deepEqual(first.filesToRun, [common, left, right])
  writeTree(a, { [leaf]: `export const value = <span>C</span>` })
  assert.deepEqual(plan(a).filesToRun, [left])
  writeTree(a, { [leaf]: files[leaf] })
  for (const file of [helper, external, 'packages/web/src/lib/server-clock.ts', 'packages/web/tsconfig.json']) {
    const original = file === helper || file === external ? files[file] : undefined
    writeTree(a, { [file]: 'changed' })
    assert.deepEqual(plan(a).filesToRun, first.filesToRun, file)
    if (original === undefined) rmSync(path.join(a, file))
    else writeTree(a, { [file]: original })
    assert.deepEqual(plan(a).filesToRun, [])
  }
})

test('test CAS keeps opaque dependency paths, integration suites and ambiguous resolutions package-wide', (t) => {
  const repoRoot = useTempDir(t, 'helmx-pass-opaque-')
  const casRoot = useTempDir(t, 'helmx-pass-store-')
  const safe = 'packages/cli/test/safe.test.ts'
  const source = 'packages/cli/src/safe.tsx'
  const local = `import '../src/safe.js'\n`
  const opaque = [
    `import /* expression */ ('../src/' + name)`, `import.meta.glob('../src/*')`, `require(name)`,
    `import { readFileSync as read } from 'node:fs'`, `import 'node:child_process'`,
    `import 'unknown-loader'`, `import './missing.js'`, `import './helpers/loader.js'`,
    `import '../src/opaque.js'`, `import '../src/broken.js'`,
    `/* ${'x'.repeat(5000)} */ await import(name)`, `/* ${'x'.repeat(5000)} */ import './helpers/loader.js'`,
  ]
  writeTree(repoRoot, {
    'packages/cli/package.json': JSON.stringify({ name: '@helmx/cli' }),
    'packages/kernel/package.json': JSON.stringify({ name: '@helmx/kernel' }),
    'packages/kernel/src/safe.ts': 'export {}', 'packages/kernel/test/unit.test.ts': local,
    [source]: 'export {}', [safe]: local,
    'packages/cli/test/helpers/loader.ts': `export * from 'node:fs/promises'`,
    'packages/cli/src/opaque.ts': `export const load = () => import(name)`,
    'packages/cli/src/broken.ts': `export const x = `,
    'packages/cli/test/launcher/start.test.ts': local.replace('../', '../../'),
    'packages/cli/test/feature.integration.test.ts': local,
    ...Object.fromEntries(opaque.map((body, i) => [`packages/cli/test/case-${i}.test.ts`, local + body])),
  })
  const plan = () => planTestCasRun({ repoRoot, casRoot, env: {}, extraDeps: {} })
  const cold = plan()
  assert.equal(recordTestCasPass(cold), 2)
  const index = path.join(casRoot, 'test-imports')
  const record = path.join(index, readdirSync(index)[0]!)
  const cache = JSON.parse(readFileSync(record, 'utf8'))
  for (const key of Object.keys(cache.entries)) cache.entries[key] = []
  writeFileSync(record, JSON.stringify(cache))
  assert.deepEqual(plan().filesToRun, [])
  writeTree(repoRoot, { 'packages/cli/src/other.ts': 'export {}', 'packages/kernel/src/other.ts': 'export {}' })
  assert.deepEqual(plan().filesToRun, cold.filesToRun.filter(f => f !== safe))
  writeTree(repoRoot, { 'packages/cli/src/safe.ts': 'export {}' })
  assert.deepEqual(plan().filesToRun, cold.filesToRun)
})

test('local verify follows shared fixtures, runtime consumers and test-only imports', (t) => {
  const dir = useTempDir(t, 'helmx-verify-scope-')
  const helper = 'packages/app/test/helpers/data.ts'
  const first = 'packages/app/test/first.test.ts'
  const second = 'packages/app/test/second.test.ts'
  const core = 'packages/core/test/core.test.ts'
  const dependent = 'packages/server/test/server.test.ts'
  const manifest = (name: string, deps = {}) => JSON.stringify({ name: `@helmx/${name}`, ...deps })
  writeTree(dir, {
    'packages/core/package.json': manifest('core'),
    'packages/server/package.json': manifest('server', { dependencies: { '@helmx/core': '*' } }),
    'packages/app/package.json': manifest('app', { devDependencies: { '@helmx/server': '*' } }),
    [helper]: `import '@helmx/server'`,
    'packages/app/test/helpers/wrapper.ts': `export * from './data.js'`,
    [first]: `import './helpers/wrapper.js'`, [second]: 'export {}',
  })
  const select = (...paths: string[]) => [core, dependent, first, second].filter(localTestFilter(dir, paths) ?? (() => true))
  assert.deepEqual(select(helper), [first])
  assert.deepEqual(select(helper, second), [first, second])
  assert.deepEqual(select('packages/core/src/entry.ts'), [core, dependent, first])
  assert.deepEqual(select('packages/app/test/helpers/unresolved.ts'), [first, second])
  assert.equal(localTestFilter(dir, ['pnpm-lock.yaml']), undefined)
  assert.equal(localTestFilter(dir, ['scripts/run-tests.mjs']), undefined)
  const scripts = localTestFilter(dir, ['scripts/lib/test-dependencies.mjs'])!
  assert.ok(scripts('packages/cli/test/scripts/build-runner-build-verify.test.ts'))
  assert.ok(!scripts(first))

  const cli = localTestFilter(repoRoot, ['packages/cli/src/index.ts'])!
  assert.ok(cli('packages/plugins/test/workflow-list-integrity.test.ts'))
  assert.ok(cli('packages/hub/test/cli-bin-shim.test.ts'))
  const shared = localTestFilter(repoRoot, ['packages/plugins/src/mentions/workspace-files.ts'])!
  assert.ok(shared('packages/plugins/test/terminal-core.test.ts'))
  assert.ok(shared('packages/hub/test/terminal-e2e.integration.test.ts'))
  assert.ok(shared('packages/payload/test/payload.test.ts'))
})

test('an edited test invalidates itself and the architecture guard that reads its source', (t) => {
  const repoRoot = useTempDir(t, 'helmx-guard-source-')
  const casRoot = useTempDir(t, 'helmx-guard-cache-')
  const edited = 'packages/cli/test/cli.test.ts'
  const boundary = 'packages/kernel/test/package-boundaries.test.ts'
  writeTree(repoRoot, {
    'packages/kernel/package.json': JSON.stringify({ name: '@helmx/kernel' }),
    'packages/cli/package.json': JSON.stringify({ name: '@helmx/cli' }),
    [boundary]: 'export {}', 'packages/kernel/test/services.test.ts': 'export {}',
    [edited]: 'export {}', 'packages/cli/test/other.test.ts': 'export {}',
  })
  const plan = () => planTestCasRun({ repoRoot, casRoot, env: {} })
  assert.equal(recordTestCasPass(plan()), 2)
  writeFileSync(path.join(repoRoot, edited), 'export const edited = true')
  assert.deepEqual(plan().filesToRun, [edited, boundary])
})
