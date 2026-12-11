/**
 * Unit tests for the top-level scripts/build.mjs, scripts/typecheck.mjs and scripts/verify.mjs
 * entry points: argument parsing, build / verify stage planning, usage text and CLI exit 2
 * contracts, plus the typecheck content-fingerprint cache (skip clean reruns, invalidate on
 * edits / adds / errors, honor --force) exercised against a throwaway tsc project.
 *
 * Split out of build-runner.test.ts so the slow fingerprint test runs in its own worker.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import {
  BuildArgError,
  buildUsageText,
  parseBuildArgs,
  planBuildStages,
} from '../../../../scripts/build.mjs'
import {
  EARLY_TYPECHECK_TARGETS,
  POST_TSC_TYPECHECK_TARGETS,
  parseTypecheckArgs,
  runParallelTypecheck,
  TYPECHECK_TARGETS,
  TypecheckArgError,
  type TypecheckTargetResult,
} from '../../../../scripts/typecheck.mjs'
import {
  VerifyArgError,
  parseVerifyArgs,
  planVerifyStages,
  verifyUsageText,
} from '../../../../scripts/verify.mjs'
import {
  EXTRA_PACKAGE_TEST_DEPS,
  forwardTestDependencyClosure,
  planTestCasRun,
  recordTestCasPass,
  REPO_GUARDS_UNIT_ID,
  REPO_WIDE_GUARD_FILES,
} from '../../../../scripts/lib/test-cas.mjs'
import { FULL_TIER_TRIGGERS } from '../../../../scripts/lib/workspace-meta.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')

test('scripts/build.mjs: parseBuildArgs & planBuildStages cover full, --skip-payload, --for-typecheck, --unit-deps, --force, and CLI exit 2', () => {
  assert.deepEqual(parseBuildArgs([], {}), { mode: 'full', force: false, quiet: false })
  assert.deepEqual(parseBuildArgs(['--', '--skip-payload', '-f', '-q'], {}), {
    mode: 'skip-payload',
    force: true,
    quiet: true,
  })
  assert.deepEqual(parseBuildArgs([], { HELMX_CLEAN_DIST: '1' }), { mode: 'full', force: true, quiet: false })
  assert.throws(() => parseBuildArgs(['--skip-payload', '--unit-deps'], {}), BuildArgError)
  assert.throws(() => parseBuildArgs(['--bogus'], {}), BuildArgError)

  const fullPlan = planBuildStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', mode: 'full', force: true })
  assert.deepEqual(fullPlan.cleanPackages, ['protocol', 'env-io', 'envfabric', 'platform', 'node', 'plugin-build', 'kernel', 'hub-http', 'plugins', 'hub', 'cli'])
  assert.deepEqual(fullPlan.tscCommand.args, ['/tsc.js', '-b', 'tsconfig.build.json', '--force'])
  assert.ok(fullPlan.webCommand && fullPlan.webCommand.args.includes('--force'))
  assert.deepEqual(fullPlan.postTscCommands.map((c) => c.label), ['copy-plugin-clients', 'generate-sdk-types'])
  assert.ok(fullPlan.payloadCommand && fullPlan.payloadCommand.args.includes('--force'))

  const skipPayloadPlan = planBuildStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', mode: 'skip-payload' })
  assert.equal(skipPayloadPlan.payloadCommand, null)
  assert.ok(skipPayloadPlan.webCommand)
  assert.deepEqual(skipPayloadPlan.postTscCommands.map((c) => c.label), ['copy-plugin-clients', 'generate-sdk-types'])

  const typecheckPlan = planBuildStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', mode: 'for-typecheck' })
  assert.deepEqual(typecheckPlan.cleanPackages, ['protocol', 'env-io', 'envfabric', 'platform', 'node', 'plugin-build', 'kernel', 'hub-http', 'plugins', 'hub'])
  assert.equal(typecheckPlan.cleanPackages.includes('cli'), false, 'for-typecheck must not touch cli/dist/sdk-types-snapshot.js')
  assert.deepEqual(typecheckPlan.tscCommand.args, ['/tsc.js', '-b', 'packages/hub', 'packages/node'])
  assert.equal(typecheckPlan.webCommand, null)
  assert.equal(typecheckPlan.postTscCommands.length, 1)
  assert.equal(typecheckPlan.payloadCommand, null)

  const unitPlan = planBuildStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', mode: 'unit-deps' })
  assert.deepEqual(unitPlan.cleanPackages, ['protocol', 'env-io', 'envfabric', 'platform', 'plugin-build', 'kernel'])
  assert.deepEqual(unitPlan.tscCommand.args, ['/tsc.js', '-b', 'packages/platform', 'packages/plugin-build', 'packages/kernel'])
  assert.equal(unitPlan.webCommand, null)
  assert.equal(unitPlan.postTscCommands.length, 0)
  assert.equal(unitPlan.payloadCommand, null)

  const cliErr = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'build.mjs'), '--unknown-flag'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(cliErr.status, 2)
  assert.ok(cliErr.stderr.includes('Unknown argument'))
  assert.ok(buildUsageText().includes('--for-typecheck'))
})

test('scripts/typecheck.mjs & scripts/verify.mjs: TYPECHECK_TARGETS, parseVerifyArgs, planVerifyStages, and CLI exit 2', () => {
  assert.deepEqual(
    TYPECHECK_TARGETS.map((t) => t.project),
    [
      'tsconfig.check.json',
      'packages/web/tsconfig.test.json',
      'packages/plugins/tsconfig.client.json',
      'packages/web/tsconfig.json',
      'packages/ui/tsconfig.test.json',
      'packages/plugin-client/tsconfig.json',
      'packages/ui/tsconfig.json',
      'tsconfig.scripts.json',
    ],
  )
  assert.deepEqual(
    EARLY_TYPECHECK_TARGETS.map((t) => t.project),
    ['packages/web/tsconfig.json'],
  )
  const earlySet = new Set(EARLY_TYPECHECK_TARGETS.map((t) => t.project))
  const postSet = new Set(POST_TSC_TYPECHECK_TARGETS.map((t) => t.project))
  for (const p of earlySet) {
    assert.equal(postSet.has(p), false, `early and post-tsc typecheck targets must not overlap: ${p}`)
  }
  assert.deepEqual(
    [...earlySet, ...postSet].sort(),
    TYPECHECK_TARGETS.map((t) => t.project).sort(),
    'EARLY_TYPECHECK_TARGETS and POST_TSC_TYPECHECK_TARGETS must partition TYPECHECK_TARGETS completely',
  )
  assert.ok(FULL_TIER_TRIGGERS.has('tsconfig.scripts.json'), 'tsconfig.scripts.json must trigger full-tier checks')
  assert.ok(FULL_TIER_TRIGGERS.has('vitest.config.ts'), 'vitest.config.ts must trigger full-tier checks')
  assert.ok(FULL_TIER_TRIGGERS.has('scripts/vitest-setup.mjs'), 'scripts/vitest-setup.mjs must trigger full-tier checks')
  assert.ok(FULL_TIER_TRIGGERS.has('scripts/vitest-dom-setup.mjs'), 'scripts/vitest-dom-setup.mjs must trigger full-tier checks')
  assert.ok(
    FULL_TIER_TRIGGERS.has('packages/plugin-build/src/plugin-ui-hygiene.ts'),
    'packages/plugin-build/src/plugin-ui-hygiene.ts must trigger full-tier checks',
  )
  const scriptsTsconfig = JSON.parse(readFileSync(path.join(repoRoot, 'tsconfig.scripts.json'), 'utf8')) as {
    compilerOptions?: { allowJs?: boolean; checkJs?: boolean; noEmit?: boolean; allowImportingTsExtensions?: boolean }
    include?: string[]
  }
  assert.equal(scriptsTsconfig.compilerOptions?.allowJs, true)
  assert.equal(scriptsTsconfig.compilerOptions?.checkJs, true)
  assert.equal(scriptsTsconfig.compilerOptions?.noEmit, true)
  assert.equal(scriptsTsconfig.compilerOptions?.allowImportingTsExtensions, true)
  assert.ok(scriptsTsconfig.include?.includes('scripts/*.mjs'))
  assert.ok(scriptsTsconfig.include?.includes('scripts/lib/*.mjs'))

  const syntaxCheck = spawnSync(process.execPath, ['--check', path.join(repoRoot, 'scripts', 'web-acceptance.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(syntaxCheck.status, 0, `web-acceptance.mjs syntax check failed: ${syntaxCheck.stderr}`)

  assert.deepEqual(parseVerifyArgs([], {}), { force: false, skipTests: false, quiet: false })
  assert.deepEqual(parseVerifyArgs(['--', '-f', '--skip-tests', '-q'], {}), {
    force: true,
    skipTests: true,
    quiet: true,
  })
  assert.deepEqual(parseVerifyArgs([], { HELMX_CLEAN_DIST: '1' }), { force: true, skipTests: false, quiet: false })
  assert.throws(() => parseVerifyArgs(['--bogus'], {}), VerifyArgError)

  const fullVerify = planVerifyStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', oxlintBin: '/oxlint', force: true })
  assert.equal(fullVerify.buildPlan.mode, 'full')
  assert.equal(fullVerify.buildPlan.force, true)
  assert.deepEqual(fullVerify.lintCommand.args, ['/oxlint'])
  assert.deepEqual(fullVerify.hygieneCommand.args, [path.join(repoRoot, 'scripts', 'check-test-hygiene.mjs')])
  assert.deepEqual(fullVerify.testsCommand?.args, [path.join(repoRoot, 'scripts', 'test-suites.mjs'), 'all'])

  const skipVerify = planVerifyStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', oxlintBin: '/oxlint', skipTests: true })
  assert.equal(skipVerify.testsCommand, null)

  const cliErr = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'verify.mjs'), '--unknown-flag'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(cliErr.status, 2)
  assert.ok(cliErr.stderr.includes('Unknown argument'))
  assert.ok(verifyUsageText().includes('--skip-tests'))
})

test('scripts/typecheck.mjs: content SHA-256 fingerprint cache skips clean reruns, invalidates on edits/adds/errors, and honors force', async () => {
  assert.deepEqual(parseTypecheckArgs([]), { force: false })
  assert.deepEqual(parseTypecheckArgs(['--', '--force']), { force: true })
  assert.deepEqual(parseTypecheckArgs(['-f']), { force: true })
  assert.throws(() => parseTypecheckArgs(['--bogus']), TypecheckArgError)

  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-tc-fp-'))
  const cacheRel = path.join('.cache', 'typecheck-fingerprints.json')
  const target = { label: 'fixture', project: 'tsconfig.json' }
  try {
    mkdirSync(path.join(dir, 'src'), { recursive: true })
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n')
    // Lightweight fake tsc binary: verifies runParallelTypecheck's SHA-256 fingerprint cache,
    // tsbuildinfo dependency hashing, invalidation, failure purging, and --force bypass without
    // spawning 6 full TypeScript compiler cold starts (~7s -> ~0.3s).
    const fakeTscBin = path.join(dir, 'fake-tsc.mjs')
    writeFileSync(
      fakeTscBin,
      [
        "import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
        "import path from 'node:path';",
        'const extra = path.join(process.cwd(), "src", "extra.ts");',
        'if (existsSync(extra) && readFileSync(extra, "utf8").includes("oops")) {',
        '  console.error("src/extra.ts(1,14): error TS2322: Type string is not assignable to type number.");',
        '  process.exit(1);',
        '}',
        'mkdirSync(path.join(process.cwd(), ".cache"), { recursive: true });',
        'const helper = path.join(process.cwd(), "src", "helper.ts");',
        'const index = path.join(process.cwd(), "src", "index.ts");',
        'const fileNames = [helper, index, ...(existsSync(extra) ? [extra] : [])].map((f) => path.relative(path.join(process.cwd(), ".cache"), f).split(path.sep).join("/"));',
        'writeFileSync(path.join(process.cwd(), ".cache", "test.tsbuildinfo"), JSON.stringify({ program: { fileNames } }), "utf8");',
      ].join('\n'),
    )
    writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          incremental: true,
          tsBuildInfoFile: '.cache/test.tsbuildinfo',
        },
        include: ['src/**/*.ts'],
      }),
    )
    writeFileSync(path.join(dir, 'src', 'helper.ts'), 'export const answer: number = 42;\n')
    writeFileSync(path.join(dir, 'src', 'index.ts'), "import { answer } from './helper.js';\nexport const total: number = answer + 1;\n")

    const events1: TypecheckTargetResult[] = []
    const code1 = await runParallelTypecheck({
      repoRoot: dir,
      execPath: process.execPath,
      tscBin: fakeTscBin,
      targets: [target],
      cachePath: cacheRel,
      handleSignals: false,
      onTargetResult: (r) => events1.push(r),
    })
    assert.equal(code1, 0)
    assert.equal(events1.length, 1)
    assert.equal(events1[0]?.skipped, false)

    const cacheJson1 = JSON.parse(readFileSync(path.join(dir, cacheRel), 'utf8')) as {
      targets: Record<string, { fingerprint: string; files: string[] }>
    }
    const fp1 = cacheJson1.targets.fixture?.fingerprint
    assert.ok(typeof fp1 === 'string' && fp1.length === 64)
    assert.ok(cacheJson1.targets.fixture?.files.includes('src/helper.ts'))

    // Warm hit: intentionally point execPath to a nonexistent binary to prove tsc is never spawned
    const events2: TypecheckTargetResult[] = []
    const code2 = await runParallelTypecheck({
      repoRoot: dir,
      execPath: path.join(dir, 'never-spawned-node'),
      tscBin: fakeTscBin,
      targets: [target],
      cachePath: cacheRel,
      handleSignals: false,
      onTargetResult: (r) => events2.push(r),
    })
    assert.equal(code2, 0)
    assert.equal(events2[0]?.skipped, true)

    // Modify imported helper file -> fingerprint misses and reruns tsc cleanly
    writeFileSync(path.join(dir, 'src', 'helper.ts'), 'export const answer: number = 43;\n')
    const events3: TypecheckTargetResult[] = []
    const code3 = await runParallelTypecheck({
      repoRoot: dir,
      execPath: process.execPath,
      tscBin: fakeTscBin,
      targets: [target],
      cachePath: cacheRel,
      handleSignals: false,
      onTargetResult: (r) => events3.push(r),
    })
    assert.equal(code3, 0)
    assert.equal(events3[0]?.skipped, false)
    const cacheJson3 = JSON.parse(readFileSync(path.join(dir, cacheRel), 'utf8')) as {
      targets: Record<string, { fingerprint: string; files: string[] }>
    }
    assert.notEqual(cacheJson3.targets.fixture?.fingerprint, fp1)

    // Add a new matched file -> parsed.fileNames changes -> misses and reruns
    writeFileSync(path.join(dir, 'src', 'extra.ts'), 'export const extra: number = 7;\n')
    const events4: TypecheckTargetResult[] = []
    const code4 = await runParallelTypecheck({
      repoRoot: dir,
      execPath: process.execPath,
      tscBin: fakeTscBin,
      targets: [target],
      cachePath: cacheRel,
      handleSignals: false,
      onTargetResult: (r) => events4.push(r),
    })
    assert.equal(code4, 0)
    assert.equal(events4[0]?.skipped, false)

    // Type error -> fails non-zero and clears cached fingerprint for that target
    writeFileSync(path.join(dir, 'src', 'extra.ts'), "export const extra: number = 'oops';\n")
    const code5 = await runParallelTypecheck({
      repoRoot: dir,
      execPath: process.execPath,
      tscBin: fakeTscBin,
      targets: [target],
      cachePath: cacheRel,
      handleSignals: false,
    })
    assert.notEqual(code5, 0)
    const cacheJson5 = JSON.parse(readFileSync(path.join(dir, cacheRel), 'utf8')) as {
      targets: Record<string, unknown>
    }
    assert.equal(cacheJson5.targets.fixture, undefined, 'failed typecheck must purge stale fingerprint')

    // Fix error + repopulate cache, then force: true bypasses warm cache
    writeFileSync(path.join(dir, 'src', 'extra.ts'), 'export const extra: number = 9;\n')
    const sharedCasDir = path.join(dir, 'shared-cas')
    assert.equal(
      await runParallelTypecheck({
        repoRoot: dir,
        execPath: process.execPath,
        tscBin: fakeTscBin,
        targets: [target],
        cachePath: cacheRel,
        casRoot: sharedCasDir,
        handleSignals: false,
      }),
      0,
    )
    // Simulate a fresh sibling worktree with zero local cache: shared CAS must skip spawning tsc
    // after strictly verifying every file SHA-256 on disk.
    rmSync(path.join(dir, '.cache'), { recursive: true, force: true })
    const eventsCas: TypecheckTargetResult[] = []
    assert.equal(
      await runParallelTypecheck({
        repoRoot: dir,
        execPath: path.join(dir, 'never-spawned-node'),
        tscBin: fakeTscBin,
        targets: [target],
        cachePath: cacheRel,
        casRoot: sharedCasDir,
        handleSignals: false,
        onTargetResult: (r) => eventsCas.push(r),
      }),
      0,
    )
    assert.equal(eventsCas[0]?.skipped, true)

    const eventsForce: TypecheckTargetResult[] = []
    const codeForce = await runParallelTypecheck({
      repoRoot: dir,
      execPath: process.execPath,
      tscBin: fakeTscBin,
      targets: [target],
      cachePath: cacheRel,
      casRoot: sharedCasDir,
      force: true,
      handleSignals: false,
      onTargetResult: (r) => eventsForce.push(r),
    })
    assert.equal(codeForce, 0)
    assert.equal(eventsForce[0]?.skipped, false)

    // Disjoint concurrent runs sharing the same cachePath merge their own targets without clobbering
    const secondTarget = { label: 'fixture-second', project: 'tsconfig.second.json' }
    writeFileSync(
      path.join(dir, 'tsconfig.second.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true },
        include: ['src/helper.ts'],
      }),
    )
    const [cA, cB] = await Promise.all([
      runParallelTypecheck({
        repoRoot: dir,
        execPath: process.execPath,
        tscBin: fakeTscBin,
        targets: [target],
        cachePath: cacheRel,
        casRoot: null,
        force: true,
        handleSignals: false,
      }),
      runParallelTypecheck({
        repoRoot: dir,
        execPath: process.execPath,
        tscBin: fakeTscBin,
        targets: [secondTarget],
        cachePath: cacheRel,
        casRoot: null,
        force: true,
        handleSignals: false,
      }),
    ])
    assert.equal(cA, 0)
    assert.equal(cB, 0)
    const mergedCache = JSON.parse(readFileSync(path.join(dir, cacheRel), 'utf8')) as {
      targets: Record<string, { fingerprint: string }>
    }
    assert.ok(mergedCache.targets.fixture?.fingerprint, 'first target cache entry preserved after concurrent merge')
    assert.ok(mergedCache.targets['fixture-second']?.fingerprint, 'second target cache entry preserved after concurrent merge')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('scripts/lib/test-cas.mjs: deterministic package CAS hits, transitive invalidation, test-only isolation, repo guards, bypass flags, and cross-worktree sharing', () => {
  // Real-repo sanity: every repo-wide guard is isolated and extra audited edges resolve cleanly.
  const realPlan = planTestCasRun({ repoRoot, casRoot: null, env: {} })
  assert.ok(realPlan.totalFiles >= 600, `expected >=600 test files in repo, got ${realPlan.totalFiles}`)
  const realGuardUnit = realPlan.units.find((u) => u.id === REPO_GUARDS_UNIT_ID)
  assert.ok(realGuardUnit, 'real repo plan must contain __repo-guards unit')
  assert.deepEqual(realGuardUnit.files, [...REPO_WIDE_GUARD_FILES].sort())
  assert.ok(EXTRA_PACKAGE_TEST_DEPS.hub?.includes('cli'))
  assert.ok(EXTRA_PACKAGE_TEST_DEPS.plugins?.includes('hub'))

  const writeTree = (root: string, files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel)
      mkdirSync(path.dirname(abs), { recursive: true })
      writeFileSync(abs, content, 'utf8')
    }
  }

  const fixtureFiles: Record<string, string> = {
    'package.json': '{"name":"fixture-monorepo","private":true}\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'vitest.config.ts': 'export default {}\n',
    'scripts/verify.mjs': 'export const v = 1\n',
    'packages/core/package.json': JSON.stringify({ name: '@helmx/core' }),
    'packages/core/src/index.ts': 'export const core = 1\n',
    'packages/core/test/core.test.ts': 'export {}\n',
    'packages/core/test/repo-guard.test.ts': 'export {}\n',
    'packages/app/package.json': JSON.stringify({ name: '@helmx/app', dependencies: { '@helmx/core': 'workspace:*' } }),
    'packages/app/src/index.ts': 'export const app = 1\n',
    'packages/app/test/app.test.ts': 'export {}\n',
    'packages/leaf/package.json': JSON.stringify({ name: '@helmx/leaf', devDependencies: { '@helmx/app': 'workspace:*' } }),
    'packages/leaf/src/index.ts': 'export const leaf = 1\n',
    'packages/leaf/test/leaf.test.ts': 'export {}\n',
  }

  const dirA = mkdtempSync(path.join(tmpdir(), 'helmx-test-cas-a-'))
  const dirB = mkdtempSync(path.join(tmpdir(), 'helmx-test-cas-b-'))
  const casRoot = mkdtempSync(path.join(tmpdir(), 'helmx-test-cas-store-'))
  const guards = ['packages/core/test/repo-guard.test.ts']

  try {
    writeTree(dirA, fixtureFiles)
    writeTree(dirB, fixtureFiles)

    // Verify forward dependency closure handles dependencies, devDependencies, and extraDeps transitively.
    const closure = forwardTestDependencyClosure(
      'leaf',
      [
        { name: '@helmx/core', dir: 'core', workspaceDeps: [] },
        { name: '@helmx/app', dir: 'app', workspaceDeps: ['@helmx/core'] },
        { name: '@helmx/leaf', dir: 'leaf', workspaceDeps: ['@helmx/app'] },
      ],
      {},
    )
    assert.deepEqual(closure, ['app', 'core', 'leaf'])

    // 1. Cold run: all 4 units miss (core, app, leaf, __repo-guards).
    const cold = planTestCasRun({ repoRoot: dirA, casRoot, env: {}, repoWideGuardFiles: guards, extraDeps: {} })
    assert.equal(cold.enabled, true)
    assert.equal(cold.allowWrite, true)
    assert.equal(cold.cachedUnits.length, 0)
    assert.deepEqual(cold.missedUnits.map((u) => u.id).sort(), [REPO_GUARDS_UNIT_ID, 'app', 'core', 'leaf'])
    assert.equal(cold.runAll, true)
    assert.equal(recordTestCasPass(cold), 4)

    // 2. Warm rerun & cross-worktree sibling (dirB): 100% cache hit.
    const warmA = planTestCasRun({ repoRoot: dirA, casRoot, env: {}, repoWideGuardFiles: guards, extraDeps: {} })
    assert.equal(warmA.filesToRun.length, 0)
    assert.equal(warmA.cachedUnits.length, 4)

    const warmSibling = planTestCasRun({ repoRoot: dirB, casRoot, env: {}, repoWideGuardFiles: guards, extraDeps: {} })
    assert.equal(warmSibling.filesToRun.length, 0)
    assert.equal(warmSibling.cachedUnits.length, 4)

    // 3. Test-only edit in core: only `core` misses (downstream app/leaf & __repo-guards remain cached).
    writeFileSync(path.join(dirA, 'packages/core/test/core.test.ts'), 'export const edited = true\n', 'utf8')
    const afterCoreTestEdit = planTestCasRun({ repoRoot: dirA, casRoot, env: {}, repoWideGuardFiles: guards, extraDeps: {} })
    assert.deepEqual(afterCoreTestEdit.missedUnits.map((u) => u.id), ['core'])
    assert.deepEqual(afterCoreTestEdit.filesToRun, ['packages/core/test/core.test.ts'])
    assert.equal(recordTestCasPass(afterCoreTestEdit), 1)

    // 4. Source edit in app: invalidates app, downstream leaf, and __repo-guards — upstream core stays cached.
    writeFileSync(path.join(dirA, 'packages/app/src/index.ts'), 'export const app = 2\n', 'utf8')
    const afterAppSrcEdit = planTestCasRun({ repoRoot: dirA, casRoot, env: {}, repoWideGuardFiles: guards, extraDeps: {} })
    assert.deepEqual(afterAppSrcEdit.missedUnits.map((u) => u.id).sort(), [REPO_GUARDS_UNIT_ID, 'app', 'leaf'])
    assert.deepEqual(afterAppSrcEdit.cachedUnits.map((u) => u.id), ['core'])
    assert.equal(recordTestCasPass(afterAppSrcEdit), 3)

    // 5. Adding a new test file in leaf: invalidates leaf and __repo-guards (all-tests list changed).
    writeFileSync(path.join(dirA, 'packages/leaf/test/extra.test.ts'), 'export {}\n', 'utf8')
    const afterAddedTest = planTestCasRun({ repoRoot: dirA, casRoot, env: {}, repoWideGuardFiles: guards, extraDeps: {} })
    assert.deepEqual(afterAddedTest.missedUnits.map((u) => u.id).sort(), [REPO_GUARDS_UNIT_ID, 'leaf'])
    assert.equal(recordTestCasPass(afterAddedTest), 2)

    // 6. Mode flip (forceIsolate: true) or global config edit invalidates all units.
    const isoFlip = planTestCasRun({
      repoRoot: dirA,
      casRoot,
      env: {},
      forceIsolate: true,
      repoWideGuardFiles: guards,
      extraDeps: {},
    })
    assert.equal(isoFlip.cachedUnits.length, 0)
    assert.equal(isoFlip.missedUnits.length, 4)

    writeFileSync(path.join(dirA, 'vitest.config.ts'), 'export default { changed: true }\n', 'utf8')
    const afterGlobalEdit = planTestCasRun({ repoRoot: dirA, casRoot, env: {}, repoWideGuardFiles: guards, extraDeps: {} })
    assert.equal(afterGlobalEdit.cachedUnits.length, 0)
    assert.equal(afterGlobalEdit.missedUnits.length, 4)
    assert.equal(recordTestCasPass(afterGlobalEdit), 4)

    // 7. Bypass flags: --force bypasses read but allows write; HELMX_TEST_CAS=0 and CI=true disable both.
    const forced = planTestCasRun({ repoRoot: dirA, casRoot, env: {}, force: true, repoWideGuardFiles: guards, extraDeps: {} })
    assert.equal(forced.enabled, false)
    assert.equal(forced.allowWrite, true)
    assert.equal(forced.missedUnits.length, 4)

    const disabledEnv = planTestCasRun({
      repoRoot: dirA,
      casRoot,
      env: { HELMX_TEST_CAS: '0' },
      repoWideGuardFiles: guards,
      extraDeps: {},
    })
    assert.equal(disabledEnv.enabled, false)
    assert.equal(disabledEnv.allowWrite, false)
    assert.equal(recordTestCasPass(disabledEnv), 0)

    const ciEnv = planTestCasRun({
      repoRoot: dirA,
      casRoot,
      env: { CI: 'true' },
      repoWideGuardFiles: guards,
      extraDeps: {},
    })
    assert.equal(ciEnv.enabled, false)
    assert.equal(ciEnv.allowWrite, false)
  } finally {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    rmSync(casRoot, { recursive: true, force: true })
  }
})
